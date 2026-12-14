import { setTimeout } from "node:timers/promises";
import { read_testnet_order, read_testnet_snapshot } from "../adapters/exchanges/hyperliquid/testnet-info.js";
import type { create_testnet_sender } from "../adapters/exchanges/hyperliquid/testnet-sender.js";
import type { TestnetGrant } from "../contracts/hl-testnet.js";
import type { DatabaseClient } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import type { testnet_execution_operations } from "../trading/hl-testnet-execution.js";
import type { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";
import { reconcile_due_testnet_attempt } from "./testnet-reconciliation.js";

type Db = Pick<DatabaseClient<typeof testnet_execution_operations & typeof testnet_reconciliation_operations>, "execute">;
export type TestnetExecution = { grant: TestnetGrant; send: ReturnType<typeof create_testnet_sender>; notify_telegram?: boolean };

type EnterSession = <T>(session_ref: string, enter: () => Promise<T>) => Promise<T>;

export async function run_testnet_execution(db: Db, { grant, send, notify_telegram }: TestnetExecution,
  enter_session: EnterSession, signal: AbortSignal) {
  const access = { account_ref: grant.account_ref, account_address: grant.account_address, read_revision: grant.read_revision };
  while (!signal.aborted) {
    await reconcile_due_testnet_attempt(db, access, signal, notify_telegram);
    const next = await retry_database_while_busy(() => db.execute("get_next_testnet_submission", grant, signal), signal);
    if (!next) {
      await setTimeout(250, undefined, { signal });
      continue;
    }
    if (next.kind !== "inapplicable") {
      const facts = await read_testnet_snapshot(next.scope, grant.market, grant.signer_address, signal,
        next.kind === "place" ? next.position_effect : "cancel").catch(() => undefined);
      const cancel = next.kind === "cancel" && facts
        ? await read_testnet_order(next.scope, grant.market, { kind: "oid", value: next.target.oid }, signal).catch(() => undefined)
        : undefined;
      if (facts && (next.kind === "place" || cancel)) {
        const started = await enter_session(next.session_ref, async () => {
          const dispatch = await retry_database_while_busy(() => db.execute("start_testnet_submission", {
            grant, item_ref: next.item_ref, facts, cancel, notify_telegram: notify_telegram === true,
          }, signal), signal);
          if (dispatch?.kind !== "dispatch") return dispatch;
          const reply = send(dispatch.prepared, dispatch.request, signal).catch(() => undefined);
          return { kind: "sent", attempt_ref: dispatch.scope.attempt_ref, reply } as const;
        });
        if (started?.kind === "settled") continue;
        if (started?.kind === "sent") {
          const receipt = await started.reply;
          const evidence = receipt?.kind === "order_reports" ? { kind: receipt.kind, orders: receipt.reports.map(report => ({
            role: report.role, cloid: report.client_order_id, state: report.state.kind,
            ...("exchange_order_id" in report.state && { exchange_order_id: report.state.exchange_order_id,
              echoed_cloid: report.state.echoed_cloid }),
          })) } : { kind: receipt?.kind ?? "unresolved", ...(receipt?.kind === "cancel_report" && { state: receipt.state }) };
          await retry_database_while_busy(() => db.execute("record_testnet_submission", {
            attempt_ref: started.attempt_ref, receipt: evidence,
          }, signal), signal);
          continue;
        }
      }
    }
    await retry_database_while_busy(() => db.execute("delay_testnet_submission", { item_ref: next.item_ref, grant }, signal), signal);
  }
}