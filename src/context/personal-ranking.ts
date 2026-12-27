import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { z } from "zod";

export const personal_ranking = z.strictObject({ input_ref: z.uuid(), refs: z.array(z.uuid()), more: z.boolean() });
export type PersonalRanking = z.infer<typeof personal_ranking>;
export type PersonalCandidates = {
  input_ref: string;
  query: string;
  candidates: { ref: string; text: string }[];
  more: boolean;
};

// Only the current query and authorized texts cross this boundary. The service cannot supply refs or quotes.
export async function rank_personal_candidates(batch: PersonalCandidates, path: string, signal: AbortSignal): Promise<PersonalRanking | undefined> {
  if (!batch.candidates.length) return;
  const parent = await lstat(dirname(path)).catch(() => null);
  const endpoint = await lstat(path).catch(() => null);
  if (!parent?.isDirectory() || !endpoint?.isSocket() || parent.uid !== process.getuid?.() || endpoint.uid !== parent.uid
    || (parent.mode & 0o077) || (endpoint.mode & 0o077)) return;
  const output = await new Promise<string>(resolve => {
    const socket = createConnection({ path, signal: AbortSignal.any([signal, AbortSignal.timeout(2800)]) });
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
  if (!scores.success || scores.data.every(score => score === null)) return;
  const refs = batch.candidates.map(({ ref }, index) => ({ ref, similarity: scores.data[index] ?? -1 }))
    .filter(item => item.similarity >= 0.56).sort((a, b) => b.similarity - a.similarity).map(item => item.ref);
  return { input_ref: batch.input_ref, refs, more: batch.more || scores.data.includes(null) };
}
