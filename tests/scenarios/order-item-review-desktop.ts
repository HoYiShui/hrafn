import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { order_item_review } from "../../src/contracts/entry-review.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

type Core = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
const read_page = z.object({ session_ref: z.uuid(), as_of_ms: z.int(), order_item_reviews: z.array(order_item_review) });
const shell = promisify(execFile);

export async function replay_order_item_review_for_tests(app: Core, evidence: string, session: string, episode: string,
  proposal: string, restart_core: () => Promise<void>) {
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "隔离空会话" } });
  assert.equal(created.status, 200);
  const other = z.object({ session_ref: z.uuid() }).parse(await created.json()).session_ref;
  const desktop = resolve(import.meta.dirname, "../../desktop");
  const binary = join(process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(desktop, "target"), "debug/examples/window");
  const out = resolve(evidence);
  await mkdir(out, { recursive: true });
  const home = await mkdtemp(join(tmpdir(), "hrafn-item-review-desktop-"));
  const token = randomUUID();
  const reads: { phase: string; episode: string | null; page: z.infer<typeof read_page> }[] = [];
  const computer_use: { phase: string; result: string[] | string }[] = [];
  const attempts: string[] = [];
  let phase = "before";
  let legacy = false;
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method !== "GET") {
      attempts.push(`${req.method} ${new URL(req.url!, "http://localhost").pathname}`);
      return send(405, {});
    }
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, {});
    const url = new URL(req.url!, "http://localhost");
    const match = /^\/v1\/sessions\/([^/]+)(?:\/(messages|review))?$/.exec(url.pathname);
    const directory = url.pathname === "/v1/sessions";
    if ((!directory && (!match || ![session, other].includes(match[1]!))) || url.searchParams.has("refresh")) {
      return send(404, {});
    }
    try {
      const response = await app.api(`${url.pathname}${url.search}`, { order_cards: req.headers["hrafn-order-cards"] === "1" });
      const body = await response.json();
      if (response.ok && match?.[2] === "review") {
        reads.push({ phase, episode: url.searchParams.get("episode_ref"), page: read_page.parse(body) });
        if (legacy) {
          const { order_item_reviews: _items, ...old_page } = z.looseObject({ order_item_reviews: z.array(order_item_review) }).parse(body);
          return send(response.status, old_page);
        }
      }
      send(response.status, body);
    } catch {
      send(502, {});
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const proxy_port = String(address.port);

  function launch(directory: string) {
    const frames = join(out, directory);
    const child = spawn(binary, ["--watch", "--gpu", frames, "--stdin"], {
      cwd: desktop, stdio: ["pipe", "inherit", "inherit"],
      env: { HOME: home, PATH: process.env.PATH, API_PORT: proxy_port, API_AUTH_TOKEN: token,
        HRAFN_DESKTOP_SESSIONS: `${session},${other}`, HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: home },
    });
    const ended = new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.once("close", done);
    });
    child.stdin.on("error", () => {});
    async function shot(name: string, ...commands: string[]) {
      assert.equal(child.exitCode, null, name);
      child.stdin.write([...commands, "wait,500", `shot,${name}`, ""].join("\n"));
      const path = join(frames, `${name}.png`);
      for (let deadline = Date.now() + 8500; ; ) {
        const file = await stat(path).catch(() => undefined);
        if (file?.size) break;
        assert.equal(child.exitCode, null, name);
        assert.equal(child.signalCode, null, name);
        assert.ok(Date.now() < deadline, `timed out capturing ${name}`);
        await new Promise<void>(done => setTimeout(done, 30));
      }
    }
    async function capture_window(name: string) {
      try {
        const { stdout } = await shell("alma", ["cu", "get_app_state", String(child.pid)], { timeout: 7000 });
        const status = stdout.match(/^(?:window:|screenshot:).*$/gm) ?? [];
        const screenshot = stdout.match(/^screenshot: (\/\S+\.jpg) /m)?.[1];
        computer_use.push({ phase: name, result: status.map(line => line.replace(/^screenshot: \/\S+\.jpg /, "screenshot: ")) });
        if (screenshot) await copyFile(screenshot, join(frames, `window-${name}.jpg`));
      } catch (error) {
        computer_use.push({ phase: name, result: String(error) });
      }
    }
    async function close() {
      child.stdin.end();
      assert.equal(await ended, 0);
    }
    return { child, ended, shot, capture_window, close };
  }

  const windows: ReturnType<typeof launch>[] = [];
  const open = ["button,workspace-more", "wait,220", "button,decision-review"];
  const orders = "button,review-pane-orders";
  const round = "button,review-round-0";
  const back = "button,review-item-back";
  function rows() {
    return reads.findLast(read => read.phase === phase && read.page.session_ref === session)!.page.order_item_reviews
      .filter(row => row.refs.proposal_ref === proposal);
  }
  try {
    const first = launch("01-original");
    windows.push(first);
    await first.shot("01-entry", "wait,1300", "nav,active,Synthetic shorts");
    await first.capture_window("entry");
    await first.shot("02-timeline", ...open);
    await first.shot("03-three-markets", round, "wait,500", orders, "wait,500", "no-button,review-legacy-orders");
    assert.ok(reads.some(read => read.episode === episode));
    const initial = rows();
    assert.deepEqual(initial.map(row => [row.plan.market, row.decision_state, row.submission.state, row.actual_base_quantity]),
      [["BTC", "approved", "accepted", "0.003"], ["ETH", "rejected", "not_sent", null], ["SOL", "withdrawn", "stopped_before_send", null]]);
    await first.shot("04-narrow-three-markets", "resize,650,690");
    await first.shot("05-btc-detail", "button,review-item-0");
    await first.capture_window("btc-detail");
    const [btc] = initial;
    await first.shot("06-btc-evidence", "resize,800,1040", "scroll,490,610,-950");
    await first.shot("07-return-to-group", back, "resize,650,690");
    await first.shot("08-eth-detail", "button,review-item-1");
    await first.shot("08a-source", "button,review-item-source");
    await first.shot("08b-eth-decisions", "button,review-back", "wait,500", "scroll,480,580,-600");
    await first.shot("09-sol-detail", back, "button,review-item-2");
    await first.shot("09a-sol-decisions", "scroll,480,580,-600");
    await first.shot("10-after-session-switch", "button,review-exit", "key,cmd-k", "commit,隔离空会话", "key,enter",
      "nav,active,隔离空会话", "wait,450", ...open, "wait,450", orders, "wait,500", "no-button,review-item-0");
    assert.equal(reads.findLast(read => read.page.session_ref === other)?.page.order_item_reviews.length, 0);
    await first.shot("11-back-to-original-session", "button,review-exit", "key,cmd-k", "commit,Synthetic shorts", "key,enter",
      "nav,active,Synthetic shorts", "wait,500", ...open, "wait,500", orders);
    assert.deepEqual(rows(), initial);
    await first.close();

    await restart_core();
    phase = "after";
    const second = launch("02-restarted");
    windows.push(second);
    await second.shot("01-reopened-three-markets", "wait,1300", ...open, "wait,450", round, "wait,450", orders);
    assert.deepEqual(rows(), initial);
    await second.shot("02-before-terminal", "button,review-item-0", "scroll,480,520,-1450",
      "button,review-order-mask-fill-0", "wait,500", back);
    assert.equal(rows()[0]?.visible_base_quantity, "0.003");
    assert.equal(rows()[0]?.actual_base_quantity, null);
    assert.ok(reads.some(read => read.page.as_of_ms === btc?.executions[0]?.known_at_ms));
    await second.shot("03-revealed", "button,review-reveal");
    assert.deepEqual(rows(), initial);
    phase = "legacy";
    legacy = true;
    await second.shot("04-legacy-core", "button,review-reveal", "wait,500", "no-button,review-item-0", "button,review-order-0");
    await second.close();
    await wait_for_for_tests(() => reads.some(read => read.phase === "legacy"));
    assert.deepEqual(attempts, []);
  } finally {
    await Promise.allSettled(windows.map(async ({ child, ended }) => { child.kill(); await ended; }));
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
    await writeFile(join(out, "review-evidence.json"), JSON.stringify({ session, episode, proposal, computer_use, desktop_writes: attempts, reads }, null, 2));
  }
}
