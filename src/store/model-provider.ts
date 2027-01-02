import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { provider_test_change, provider_test_receipt } from "../contracts/model-provider.js";
import { fingerprint_config, get_config_confirmation_conflict, get_config_preview_id } from "./config-confirmation.js";
import { define_operation } from "./db-operation.js";

export const model_provider_operations = {
  get_provider_test_preview_id: define_operation("read", z.string(), (db, payload) => get_config_preview_id(db, payload)),
  claim_provider_test: define_operation("write", z.strictObject({ request_id, change: provider_test_change,
    preview_id: z.string().nullable(), version: z.int().positive().nullable() }), (db, { request_id, change, preview_id, version }) => {
    const fingerprint = fingerprint_config(["test", change]);
    const prior = db.prepare(`SELECT fingerprint, receipt_json FROM provider_test_requests WHERE request_id=?
      UNION ALL SELECT fingerprint, receipt_json FROM model_provider_requests WHERE request_id=? LIMIT 1`).get(request_id, request_id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
      const receipt = provider_test_receipt.safeParse(JSON.parse(String(prior.receipt_json)));
      return receipt.success ? receipt.data : { kind: "idempotency_conflict" } as const;
    }
    if (version === null) return { kind: "provider_unavailable" } as const;
    const conflict = get_config_confirmation_conflict({ expected_version: version, preview_id }, change);
    if (conflict) return conflict;
    const receipt = { kind: "provider_test", name: change.name, model: change.model, version, outcome: "unknown" } as const;
    db.prepare("INSERT INTO provider_test_requests (request_id,fingerprint,receipt_json) VALUES (?,?,?)")
      .run(request_id, fingerprint, JSON.stringify(receipt));
    return { kind: "provider_test_claimed", receipt } as const;
  }),
  record_provider_test_result: define_operation("write", z.strictObject({ request_id, receipt: provider_test_receipt }),
    (db, { request_id, receipt }) => {
      if (receipt.outcome !== "unknown") db.prepare("UPDATE provider_test_requests SET receipt_json=? WHERE request_id=?")
        .run(JSON.stringify(receipt), request_id);
      return null;
    }),
};
