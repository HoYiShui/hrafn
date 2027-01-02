// Invoked by the isolated Core scenarios with HRAFN_ORDER_REVIEW_FRAMES set.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const [scenario, evidence] = process.argv.slice(2);
const { API_PORT: corePort, API_AUTH_TOKEN: coreToken, HRAFN_DESKTOP_SESSIONS: session } = process.env;
assert(['multicoin', 'delayed'].includes(scenario) && evidence && corePort && coreToken && session);
const root = join(evidence, scenario);
await mkdir(root, { recursive: true });
const frames = join(root, 'frames');
const token = randomUUID();
const base = `/v1/sessions/${session}`;
const reads = [];
let writes = 0;
let grant = 'current';
let latest;
const computerUse = [];
const shell = promisify(execFile);
const useWindow = process.env.HRAFN_ORDER_REVIEW_CU === '1';

const server = createServer(async (req, res) => {
  const send = (body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (req.method !== 'GET') {
    writes++;
    return send({}, 405);
  }
  if (req.headers.authorization !== `Bearer ${token}`) return send({}, 401);
  const url = new URL(req.url, `http://127.0.0.1:${corePort}`);
  if (url.pathname === `${base}/messages`) {
    return send({ session_ref: session, name: '隔离订单复盘', schema_version: 1, next_before: null, messages: [] });
  }
  if (url.pathname === base) {
    return send({ schema_version: 1, kind: 'session_history_page', session_ref: session, next_cursor: null, watches: [], follow_up: [] });
  }
  if (url.pathname !== `${base}/review`) return send({}, 404);
  const cutoff = Number(url.searchParams.get('as_of_ms'));
  const scope = grant;
  try {
    const response = await fetch(`http://127.0.0.1:${corePort}${url.pathname}${url.search}`, {
      headers: { authorization: `Bearer ${scope === 'denied' ? 'invalid' : coreToken}` },
      signal: AbortSignal.timeout(3000),
    });
    const page = await response.json();
    // Exercise the existing approved-order view against a legacy Core response.
    delete page.order_item_reviews;
    if (response.ok && scope === 'account-withdrawn') {
      // Keep the session readable while withholding the review's execution evidence.
      page.order_reviews = [];
      page.timeline = page.timeline.filter(row => row.kind !== 'fill');
    }
    latest = response.ok ? page : undefined;
    reads.push({ cutoff, scope, status: response.status, orders: page.order_reviews?.map(order => ({
      market: order.plan.market, item: order.refs.item_ref, target: order.target_base_quantity,
      visible: order.visible_base_quantity, delta: order.quantity_delta, side: order.plan.side,
      method: order.plan.method, comparison: order.execution_comparison,
      fills: order.executions.map(fill => ({ id: fill.refs.fill_ref, at: fill.at_ms, known: fill.known_at_ms, price: fill.price,
        amount: fill.quantity, cumulative: fill.visible_base_quantity, delta: fill.quantity_delta })),
      cancellation: order.cancellation,
    })) });
    send(page, response.status);
  } catch {
    send({}, 503);
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn('target/debug/examples/window', ['--watch', '--gpu', frames, '--stdin'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, API_PORT: String(server.address().port), API_AUTH_TOKEN: token,
    HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: root, HOME: root },
});
const exit = once(child, 'exit');
const copies = [];
let visible = [];
createInterface({ input: child.stdout }).on('line', line => {
  if (line.startsWith('CHART ')) {
    const state = JSON.parse(line.slice(6));
    visible = state.review_controls;
    copies.push(state.copied);
  }
  else console.log(line);
});

async function reveal_review_control(id, direction) {
  for (let index = 0; index < 10; ++index) {
    const count = copies.length;
    step('inspect-chart');
    await until(() => copies.length > count, `checking ${id}`);
    if (visible.includes(id)) return;
    step(`scroll,310,468,${direction * 128}`, 'wait,120');
  }
  assert.fail(`Could not scroll to ${id}, visible controls ${visible}`);
}

async function verify_average_copy(expected) {
  await reveal_review_control('review-copy-average', 1);
  assert.equal(typeof expected, 'string');
  const count = copies.length;
  step('inspect-chart');
  await until(() => copies.length > count, 'replay clipboard');
  assert.equal(typeof copies.at(-1), 'string', 'build window with replay-gpu,progress-replay');
  step('button,review-copy-average', 'inspect-chart');
  await until(() => copies.length > count + 1, 'copied average');
  assert.equal(copies.at(-1), expected);
  console.log('Copied visible average exactly', expected);
}
const stop = () => child.kill();
const timer = setTimeout(stop, 38_000);
process.once('SIGTERM', stop);
child.stdin.on('error', () => {});

function step(...commands) {
  assert.equal(child.exitCode, null, 'native window exited unexpectedly');
  child.stdin.write(`${commands.join('\n')}\n`);
}

async function until(check, description, timeout = 3800) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    assert.equal(child.exitCode, null, `native window exited while waiting for ${description}`);
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await wait(25);
  }
}

async function shot(name, ...commands) {
  step(...commands, `shot,${name}`);
  await until(async () => (await stat(join(frames, `${name}.png`)).catch(() => undefined))?.size,
    name, name === 'session' ? 9000 : 3800);
}

async function capture_window(name) {
  if (!useWindow) return null;
  try {
    const { stdout } = await shell('alma', ['cu', 'get_app_state', String(child.pid)], { timeout: 8000 });
    const frame = stdout.match(/^screenshot: (\/\S+\.jpg) (\d+)×(\d+)$/m);
    computerUse.push({ pid: child.pid, frame: name, state: stdout.match(/^(?:window:|screenshot:|snapshot:).*$/gm) });
    if (!frame) return null;
    await copyFile(frame[1], join(frames, `window-${name}.jpg`));
    return { width: Number(frame[2]), height: Number(frame[3]) };
  } catch (error) {
    computerUse.push({ frame: name, error: String(error.stderr || error.message).trim() });
    return null;
  }
}

async function click_review(frame, x, y, fallback) {
  if (frame) {
    const before = reads.length;
    try {
      const coords = [Math.round(x * frame.width / 1600), Math.round(y * frame.height / 1059)];
      await shell('alma', ['cu', 'click', '--pixel', ...coords.map(String), `--pid=${child.pid}`], { timeout: 5000 });
      await until(() => reads.length > before, fallback, 1200);
      computerUse.push({ action: fallback, coords, delivered: true });
      return;
    } catch (error) {
      computerUse.push({ action: fallback, delivered: false, error: String(error.stderr || error.message).trim() });
    }
  }
  step(`button,${fallback}`);
}

try {
  await shot('session', 'wait,1100');
  await capture_window('session');
  step('button,dock-review');
  await shot('timeline', 'wait,400');
  await click_review(await capture_window('timeline'), 191, 190, 'review-pane-orders');
  await until(() => reads.length >= 2 && latest?.order_reviews?.length, 'Core order review');
  const orders = latest.order_reviews;
  if (scenario === 'multicoin') {
    const btc = orders.findIndex(order => order.plan.market === 'BTC');
    const eth = orders.findIndex(order => order.plan.market === 'ETH');
    const sol = orders.findIndex(order => order.plan.market === 'SOL' && order.target_base_quantity === '1');
    const otherSol = orders.findIndex(order => order.plan.market === 'SOL' && order.target_base_quantity === '0.2');
    assert([btc, eth, sol, otherSol].every(index => index >= 0));
    for (const [name, index] of [['btc', btc], ['eth', eth], ['sol-separate-order', otherSol], ['sol-cancellation', sol]]) {
      await shot(name, `button,review-order-${index}`, 'wait,180');
    }
    await capture_window('sol-cancellation');
    await shot('sol-narrow', 'resize,650,690', 'wait,350');
    await verify_average_copy(orders[sol].execution_comparison.visible_average);
    await reveal_review_control('review-order-mask-fill-0', -1);
    await shot('sol-fill-actions');
    await shot('sol-first-cutoff', 'button,review-order-mask-fill-0', 'wait,420',
      'no-button,review-order-mask-cancel', 'no-button,review-order-mask-fill-1');
    const cutoff = orders[sol].executions[0].known_at_ms;
    const early = reads.findLast(read => read.cutoff === cutoff)?.orders.find(order => order.item === orders[sol].refs.item_ref);
    assert.deepEqual([early?.visible, early?.delta, early?.fills.length, early?.cancellation], ['0.4', '-0.6', 1, null]);
    await verify_average_copy(early.comparison.visible_average);
    await shot('sol-approval-cutoff', 'button,review-order-mask-approval', 'wait,420',
      'no-button,review-order-mask-fill-0', 'no-button,review-copy-average');
    assert(latest.order_reviews.every(order => order.executions.length === 0 && order.cancellation === null));
    await shot('sol-revealed', 'button,review-reveal', 'wait,420');
    grant = 'account-withdrawn';
    await until(() => reads.some(read => read.scope === grant && read.status === 200), 'readable session with withdrawn account data');
    await shot('account-withdrawn', 'wait,180', 'no-button,review-order-mask-cancel',
      'no-button,review-order-mask-fill-0', 'no-button,review-copy-average');
    grant = 'denied';
    await until(() => reads.some(read => read.scope === grant && read.status === 401), 'Core authorization denial');
    await shot('access-denied', 'wait,180', 'no-button,review-order-0', 'no-button,review-order-mask-cancel');
  } else {
    assert.equal(orders.length, 1);
    const [order] = orders;
    assert.equal(order.cancellation.fills_match_report, true);
    await shot('aligned', 'wait,250');
    await shot('unaligned', 'button,review-order-mask-cancel', 'wait,420', 'no-button,review-order-mask-fill-1');
    const [missing] = reads.findLast(read => read.cutoff === order.cancellation.known_at_ms).orders;
    assert.equal(missing.fills.length, 1);
    assert.notEqual(missing.visible, missing.cancellation.reported_filled_base_quantity);
    assert.equal(missing.cancellation.fills_match_report, false);
    await capture_window('unaligned');
    await shot('aligned-again', 'button,review-reveal', 'wait,420');
    assert.equal(latest.order_reviews[0].executions.length, 2);
    assert.equal(latest.order_reviews[0].cancellation.fills_match_report, true);
  }
  assert.equal(writes, 0);
  child.stdin.end();
  const [code, signal] = await exit;
  assert.equal(code, 0, String(signal));
  await writeFile(join(root, 'status.json'), JSON.stringify({ scenario, computer_use: computerUse, desktop_writes: writes, reads }, null, 2));
  console.log(`Core → GPUI/Metal ${scenario} passed (${reads.length} reads, ${writes} writes)`);
} finally {
  clearTimeout(timer);
  if (child.exitCode === null) stop();
  server.close();
  server.closeAllConnections();
}
