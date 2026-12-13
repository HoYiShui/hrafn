import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const demo_empty_btc_execution_facts = {
  positions: [],
  open_orders: [],
  margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
  execution: { frozen: false, combination: "independent", reducible: [] },
};

export function record_execution_observation_for_tests(db: DatabaseSync, args: {
  account_ref: "demo-empty" | "demo-open"; session_ref: string; binding_ref: string; generation: number;
  observed_at: number; created_at?: number; content: object; supersedes?: { record_ref: string; revision: number };
}) {
  const record_ref = randomUUID();
  const revision = (args.supersedes?.revision ?? 0) + 1;
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,supersedes_id,
    content_json,schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',?,?,?,1,?,?)`)
    .run(record_ref, args.session_ref, args.account_ref, JSON.stringify({ binding_ref: args.binding_ref, generation: args.generation }),
      revision, args.supersedes?.record_ref ?? null, JSON.stringify(args.content), args.observed_at, args.created_at ?? args.observed_at);
  return { record_ref, revision };
}
