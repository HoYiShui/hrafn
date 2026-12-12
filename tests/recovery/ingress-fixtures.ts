import type { InboundEvent, IngressAuthorization } from "../../src/runtime/ingress.js";

export const general = {
  source: "synthetic",
  scope_ref: "general",
  principal: { kind: "user", id: "sample-user" },
} satisfies IngressAuthorization;

export const event = {
  source_event_id: "first",
  kind: "user_message",
  payload_json: '{"text":"hello","meta":{"a":1,"z":2}}',
} satisfies InboundEvent;
