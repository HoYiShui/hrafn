import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { TestContext } from "node:test";

export const entry_query = "我常提前入场吗？";
export const entry_exception = "本次按计划准时开仓，没有抢跑";
export const entry_recap = [
  "逐笔核对盘口深度，清点隔夜仓位。".repeat(32),
  "逐项登记资金费率，复核账户流水。".repeat(32),
  "对照图表与日志，补录标记价格。".repeat(8),
  entry_exception,
].join("\n");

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
