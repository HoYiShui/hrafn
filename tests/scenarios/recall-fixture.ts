import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { TestContext } from "node:test";

export async function start_recall_ranker_for_tests(t: TestContext, score: (query: string, text: string) => number | null) {
  const dir = await mkdtemp("/tmp/hrafn-replay-");
  const socket = `${dir}/rank`;
  const ranker = createServer({ allowHalfOpen: true }, client => {
    let body = "";
    client.setEncoding("utf8").on("data", chunk => { body += chunk; });
    client.on("error", () => client.destroy());
    client.on("end", () => {
      const [query, ...texts]: [string, ...string[]] = JSON.parse(body);
      client.end(JSON.stringify(texts.map(text => score(query, text))));
    });
  });
  ranker.listen(socket);
  await once(ranker, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => ranker.close(() => resolve()));
    await rm(dir, { recursive: true });
  });
  await chmod(socket, 0o600);
  return socket;
}
