import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TelegramTarget } from "../contracts/protocols.js";
import { demo_account, type Session } from "../contracts/session.js";
import { has_demo_account } from "../trading/bindings.js";

export function start_session(db: DatabaseSync, name: string, route: TelegramTarget | { channel: "http" }, now: number): Session {
  const system_ref = randomUUID();
  const session_ref = randomUUID();
  const scope_ref = randomUUID();
  db.prepare("INSERT INTO trading_systems (id,name,status,created_at,updated_at) VALUES (?,?,'draft',?,?)")
    .run(system_ref, name, now, now);
  db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,?,'active',?,1,?)`).run(session_ref, system_ref, JSON.stringify(route), now);
  db.prepare("INSERT INTO conversation_scopes (id,kind,session_id,created_at) VALUES (?,'session',?,?)")
    .run(scope_ref, session_ref, now);
  for (const account of demo_account.options) {
    db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
      capabilities_json,read_authorization_json,schema_version,created_at)
      VALUES (?,'backpack','synthetic',?,'disabled','{}','{}',1,?) ON CONFLICT DO NOTHING`).run(account, account, now);
    if (!has_demo_account(db, account)) throw new Error("Synthetic account identity collision");
    const facts = account === "demo-open" ? { positions: [{ market: "DEMO", quantity: "1" }],
      open_orders: [{ market: "DEMO", quantity: "0.25" }] } : { positions: [], open_orders: [] };
    db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      SELECT ?,'observation',?,'{}','synthetic',1,?,1,?,? WHERE NOT EXISTS (SELECT 1 FROM context_records
        WHERE account_id=? AND source='synthetic' AND kind='observation')`)
      .run(randomUUID(), account, JSON.stringify(facts), now, now, account);
  }
  return { system_ref, session_ref, scope_ref, version_ref: null };
}
