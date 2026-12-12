import { z } from "zod";

export const loopback = "127.0.0.1";
export const api_port = z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().min(1).max(65535));
export const api_token = z.string().max(4096).regex(/^[!-~]+$/);
export const request_id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
  .refine((id) => id !== "." && id !== "..");
const session_prefix = "session:";
export const scope_selector = z.string().refine((scope) => scope === "general"
  || (scope.startsWith(session_prefix) && scope.length > session_prefix.length && scope.isWellFormed() && !scope.includes("\0")));
export const user_message = z.strictObject({ text: z.string().min(1).max(4096)
  .refine((value) => value.isWellFormed() && !value.includes("\0")) });
export const max_body_bytes = 32 * 1024;
export const api_principal = { kind: "user", id: "api-operator" } as const;
