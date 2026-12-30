// From desktop, build --example window with replay-gpu,progress-replay first.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const root = await mkdtemp(resolve('target/browser-replay-'));
const article = '市场公告 · 仅用于研究。';
const draft = '比较这两次声明';
const hidden = process.argv.includes('--hidden');
const widths = [];
let loads = 0;
const longText = '📉'.repeat(2500) + '不应出现在截短后的尾部';
// Keep the WebKit selection limit in the middle of an emoji for this regression.
assert.equal((article + longText).slice(0, 4096).isWellFormed(), false);
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/width') {
    widths.push(Number(url.searchParams.get('w')));
    res.writeHead(204).end();
  } else if (url.pathname === '/article') {
    loads++;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><title>公告</title><main>${article}${loads > 1 ? longText : ''}</main>
      <script>let last; function measure() {
        if (last !== innerWidth) fetch('/width?w=' + (last = innerWidth));
      } measure(); addEventListener('resize', measure);
      // A hidden WebKit window can defer resize events across an overlay.
      ${hidden ? 'setInterval(measure, 150);' : ''}</script>`);
  } else res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const live = process.argv.includes('--fed');
const url = live ? 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261209a.htm'
  : `http://127.0.0.1:${server.address().port}/article`;
const child = spawn('target/debug/examples/window', ['--gpu', ...(hidden ? ['--hidden'] : []), resolve(root, 'frames'), '--stdin'], {
  env: { ...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: resolve(root, 'state') },
  stdio: ['pipe', 'pipe', 'inherit'], timeout: 65000,
});
const stopped = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function inspect(...commands) {
  child.stdin.write([...commands, 'inspect-chart', ''].join('\n'));
  for (;;) {
    const { done, value } = await lines.next();
    assert(!done, `window closed at ${commands[0]} in ${root}`);
    if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
  }
}
async function assertWidth(zoom) {
  if (live) return;
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (widths[0] > 0 && Math.abs(widths.at(-1) * zoom - widths[0]) < 2) return;
    await wait(80);
  }
  assert.fail(`Unexpected viewport at ${zoom}: ${widths}`);
}
try {
  console.log(root);
  const closed = await inspect('resize,1184,784', 'key,cmd-l', `commit,${draft}`,
    'stroke,cmd-shift-j', 'wait,440', 'button,browser-address',
    'stroke,cmd-shift-j', 'wait,440', 'no-button,browser-address');
  assert.equal(closed.draft, draft);
  await inspect('button,sidebar-more', 'wait,250', 'stroke,cmd-shift-j', 'wait,440',
    'no-button,browser-address', 'stroke,escape', 'wait,250');
  await inspect('stroke,cmd-shift-j', 'wait,440', 'no-button,browser-zoom-in',
    'button,browser-address', `commit,${url}`, 'button,browser-go');
  await assertWidth(1);
  const start = Date.now();
  while (!(await inspect('wait,200')).browser_ready) assert(Date.now() - start < 35000, 'page not ready');
  await inspect('button,browser-zoom-in', 'move,310,320', 'wait,520', 'shot,large');
  await assertWidth(1.25);
  await inspect('select-web-page', 'stroke,cmd-k', 'wait,300', 'nav,focus,search',
    'no-button,browser-address', 'assert-web-hidden', 'shot,search-over-web',
    'stroke,escape', 'wait,300', 'assert-web-visible', 'shot,web-after-search');
  await inspect('button,dock-chart', 'wait,400', 'assert-web-hidden', 'shot,chart-after-search',
    'button,dock-browser', 'wait,480', 'assert-web-visible', 'shot,before-zoom',
    'button,browser-zoom-in', 'wait,360', 'shot,after-zoom');
  await assertWidth(1.5);
  await inspect('button,browser-zoom-reset', 'wait,250');
  await assertWidth(1);
  const selected = await inspect('select-web-page', 'wait,380');
  assert.equal(selected.draft, draft);
  const quoted = await inspect('button,browser-quote-selection', 'wait,600', 'move,310,320', 'shot,quoted');
  assert(quoted.draft.startsWith(`${draft}\n\n> 引用网页选区（仅作上下文）\n> `));
  assert(quoted.draft.endsWith(`> 来源 ${url}\n\n`));
  assert(quoted.draft.includes(live ? 'Federal Reserve issues FOMC statement' : article));
  assert(quoted.draft.length <= 4096);
  let expected = quoted.draft;
  if (!live) {
    assert.equal(loads, 1);
    const beforeReload = widths.length;
    await inspect('select-web-page', 'button,browser-reload');
    const reloadStarted = Date.now();
    while (loads < 2 || widths.length === beforeReload || !(await inspect('wait,220')).browser_ready) {
      assert(Date.now() - reloadStarted < 5000, 'reload did not finish');
      await wait(75);
    }
    const empty = await inspect('button,browser-quote-selection', 'wait,450', 'shot,no-selection');
    assert.equal(empty.draft, quoted.draft, 'reload must discard the previous selection');
    const narrow = await inspect('resize,912,624', 'wait,600', 'shot,narrow', 'select-web-page',
      'button,browser-quote-selection', 'wait,600', 'shot,truncated');
    expected = narrow.draft;
    assert(expected.startsWith(quoted.draft));
    assert(expected.endsWith(`> 来源 ${url}\n\n`));
    assert(expected.includes('📉') && expected.includes('引用已截短'));
    assert(!expected.includes('不应出现在截短后的尾部') && !expected.includes('\uFFFD'));
    assert(expected.isWellFormed() && expected.length <= 4096);
    await inspect('select-web-page', 'stroke,cmd-shift-j', 'wait,440', 'no-button,browser-address',
      'assert-web-hidden', 'nav,focus,composer', 'stroke,cmd-shift-j', 'wait,440', 'assert-web-visible',
      // Opening a single pane preserves the closed split preference when widening.
      'resize,1184,784', 'wait,420', 'no-button,browser-address', 'assert-web-hidden',
      'stroke,cmd-shift-j', 'wait,440', 'assert-web-visible');
    const full = await inspect('select-web-page', 'button,browser-quote-selection', 'wait,420', 'shot,full');
    assert.equal(full.draft, expected, 'the full draft must not be overwritten');
    console.log('PASS reload, empty selection, narrow view and UTF-16 budget', expected.length);
  }
  await inspect('select-web-page', 'stroke,cmd-k', 'wait,300', 'nav,focus,search',
    'no-button,browser-address', 'assert-web-hidden', 'stroke,escape', 'wait,300', 'assert-web-visible',
    'select-web-page', 'stroke,cmd-,', 'wait,300', 'no-button,browser-address', 'assert-web-hidden',
    'stroke,escape', 'wait,300', 'assert-web-visible');
  const other = await inspect('button,session-open-1', 'wait,460', 'assert-web-hidden', 'shot,other');
  assert.equal(other.index, 1);
  assert.equal(other.draft, '');
  const back = await inspect('button,session-open-0', 'wait,460', 'shot,returned');
  assert.equal(back.index, 0);
  assert.equal(back.draft, expected);
  child.stdin.end();
  assert.deepEqual(await stopped, [0, null]);
  console.log('PASS', live ? 'Federal Reserve' : 'local page', { widths, quotedUnits: quoted.draft.length });
} finally {
  if (child.exitCode === null) child.kill();
  server.closeAllConnections();
  server.close();
}
