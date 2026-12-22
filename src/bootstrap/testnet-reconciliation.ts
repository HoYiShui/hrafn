import { setTimeout } from "node:timers/promises";
import { read_testnet_fills, read_testnet_order } from "../adapters/exchanges/hyperliquid/testnet-info.js";
import type { ObservationEnvelope } from "../adapters/exchanges/hyperliquid/observations.js";
import type { DatabaseClient } from "../store/db-client.js";
import { retry_database_while_busy } from "../store/db.js";
import { get_hl_network, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import type { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";

type ReconciliationDatabase = Pick<DatabaseClient<typeof testnet_reconciliation_operations>, "execute">;

export async function reconcile_due_testnet_attempt(db: ReconciliationDatabase, access: TestnetReadAccess, signal: AbortSignal,
  notify_telegram = false) {
  const next = await retry_database_while_busy(() => db.execute("get_testnet_reconciliation", access, signal), signal);
  if (!next) return false;
  const { request, row, history } = next;
  if (request.scope.network !== get_hl_network(access.network)) return false;
  const identities = request.operation_key === "place" ? request.orders : [request.target.identity];
  const protected_cancel = request.operation_key === "cancel" && request.target.protection !== undefined;
  const responses = await Promise.allSettled([
    ...identities.map(identity => read_testnet_order(request.scope, request.market, { kind: "cloid", value: identity.cloid }, signal)),
    ...(protected_cancel ? [] : [read_testnet_fills(request.scope, request.market, history, signal)]),
  ]);
  const observations = responses.flatMap<ObservationEnvelope>(response => response.status === "fulfilled" ? [response.value] : []);
  await retry_database_while_busy(() => db.execute("apply_testnet_reconciliation", {
    access, attempt_ref: row.attempt_ref, revision: row.revision, fills_through: history.through_ms, observations, notify_telegram,
  }, signal), signal);
  return true;
}

export async function run_testnet_reconciliation(db: ReconciliationDatabase, access: TestnetReadAccess, signal: AbortSignal,
  notify_telegram = false) {
  while (!signal.aborted) {
    if (!await reconcile_due_testnet_attempt(db, access, signal, notify_telegram)) await setTimeout(250, undefined, { signal });
  }
}
