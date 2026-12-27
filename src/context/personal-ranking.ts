import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { z } from "zod";

// The local socket protocol accepts a query and up to 128 texts per request.
export const recall_candidate_limit = 128;
export const recall_ranking = z.array(z.strictObject({ ref: z.uuid(), text: z.string().max(1000), match: z.boolean() })).max(recall_candidate_limit);
export const personal_ranking = z.strictObject({ input_ref: z.uuid(), scored: recall_ranking });
export type PersonalRanking = z.infer<typeof personal_ranking>;
export type RecallCandidates = {
  query: string;
  candidates: { ref: string; text: string }[];
  more: boolean;
};
export type PersonalCandidates = RecallCandidates & { input_ref: string };

export async function rank_personal_candidates(batch: PersonalCandidates, path: string, signal: AbortSignal): Promise<PersonalRanking | undefined> {
  const ranked = await rank_recall_candidates(batch, path, signal, 2800);
  return { input_ref: batch.input_ref, scored: ranked ?? [] };
}

// Only the current query and authorized texts cross this boundary. The service cannot supply refs or quotes.
export async function rank_recall_candidates(batch: RecallCandidates, path: string, signal: AbortSignal, timeout_ms: number) {
  if (!batch.candidates.length) return;
  const parent = await lstat(dirname(path)).catch(() => null);
  const endpoint = await lstat(path).catch(() => null);
  if (!parent?.isDirectory() || !endpoint?.isSocket() || parent.uid !== process.getuid?.() || endpoint.uid !== parent.uid
    || (parent.mode & 0o077) || (endpoint.mode & 0o077)) return;
  const output = await new Promise<string>(resolve => {
    const socket = createConnection({ path, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]) });
    let reply = "";
    socket.on("error", () => resolve(""));
    socket.on("close", () => resolve(""));
    socket.on("data", chunk => {
      reply += chunk;
      if (reply.length > 16384) socket.destroy();
    });
    socket.on("end", () => resolve(reply));
    socket.end(JSON.stringify([batch.query, ...batch.candidates.map(item => item.text)]) + "\n");
  });
  signal.throwIfAborted();
  if (!output) return;
  let raw: unknown;
  try { raw = JSON.parse(output); } catch { return; }
  const scores = z.array(z.number().min(-1.001).max(1.001).nullable()).length(batch.candidates.length).safeParse(raw);
  if (!scores.success) return;
  // Keep below-threshold scores distinct from missing scores until the final authorized read.
  return scores.data.flatMap((similarity, index) => similarity === null ? [] : [{ candidate: batch.candidates[index]!, similarity }])
    .sort((a, b) => b.similarity - a.similarity)
    .map(({ candidate, similarity }) => ({ ...candidate, match: similarity >= 0.56 }));
}
