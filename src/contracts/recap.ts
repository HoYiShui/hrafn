import { z } from "zod";
import { source_version } from "./facts.js";
import type { BackgroundJobAuthorization, EpisodeRef } from "./protocols.js";

export const recap_sources = z.tuple([source_version], source_version)
  .refine(rows => new Set(rows.map(row => row.record_ref)).size === rows.length);
export const recap_basis = z.strictObject({
  kind: z.literal("recap"), episode_refs: z.tuple([z.custom<EpisodeRef>(value => z.uuid().safeParse(value).success)]),
  sources: recap_sources.refine(rows => rows.length >= 2), target: z.strictObject({ kind: z.literal("create") }),
});
export const generated_recap = recap_basis.extend({ content: z.string().refine(text => text.trim().length > 0) });
export const stored_recap_authorization = z.strictObject({
  job_kind: z.literal("recap"), product_kind: z.literal("recap"),
  format: z.literal("episode_review").optional(),
  authorized: recap_basis.extend({ kind: recap_basis.shape.kind.default("recap") }),
}) satisfies z.ZodType<Extract<BackgroundJobAuthorization, { job_kind: "recap" }>>;
