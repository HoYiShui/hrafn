import type { z } from "zod";
import { reject_http, type ApiRequest } from "./server.js";

const config_errors = {
  not_found: [404, "NOT_FOUND"],
  session_archived: [409, "SESSION_ARCHIVED"],
  revision_conflict: [409, "REVISION_CONFLICT"],
  preview_conflict: [409, "PREVIEW_CONFLICT"],
  idempotency_conflict: [409, "IDEMPOTENCY_CONFLICT"],
  provider_disabled: [409, "PROVIDER_DISABLED"],
  unsupported_model_parameters: [400, "UNSUPPORTED_MODEL_PARAMETERS"],
} as const;

export function reject_config_error(kind: keyof typeof config_errors): never {
  const [status, code] = config_errors[kind];
  return reject_http(status, code);
}

export async function read_config_input<T extends z.ZodType>(request: ApiRequest, schema: T, code: string): Promise<z.output<T>> {
  const input = schema.safeParse(await request.read_json());
  if (!input.success) reject_http(400, code);
  return input.data;
}
