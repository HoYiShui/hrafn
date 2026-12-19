import { createHash } from "node:crypto";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { provider_test_change, provider_test_receipt } from "../contracts/model-provider.js";
import { define_operation } from "./db-operation.js";
import { get_model_preview_id } from "./model-config.js";

export const model_provider_operations = {
  get_provider_test_preview_id: define_operation("read", z.string(), get_model_preview_id),
  claim_provider_test: define_operation("write", z.strictObject({ request_id, change: provider_test_change,
    preview_id: z.string().nullable(), version: z.int().positive().nullable() }), (db, { request_id, change, preview_id, version }) => {
    const fingerprint = createHash("sha256").update(JSON.stringify(["test", change])).digest("hex");
    const prior = db.prepare(`SELECT fingerprint, receipt_json FROM provider_test_requests WHERE request_id=?
      UNION ALL SELECT fingerprint, receipt_json FROM model_provider_requests WHERE request_id=? LIMIT 1`).get(request_id, request_id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
      const receipt = provider_test_receipt.safeParse(JSON.parse(String(prior.receipt_json)));
      return receipt.success ? receipt.data : { kind: "idempotency_conflict" } as const;
    }
    if (version === null) return { kind: "provider_unavailable" } as const;
    if (version !== change.expected_version) return { kind: "revision_conflict" } as const;
    if (preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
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
