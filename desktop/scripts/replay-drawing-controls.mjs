// Run in desktop/ after building cargo build --locked --features replay-gpu --example window.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve} from 'node:path';

const output = await mkdtemp(resolve('target/drawing-controls-'));
const session = randomUUID();
const hour = 3_600_000;
const cutoff = 499_000 * hour;
const token = randomUUID();
const received = [];
let unexpectedWrites = 0;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (status, data) => {
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(data));
  };
  if (req.headers.authorization !== `Bearer ${token}`) return send(403, {});
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    assert.equal(url.searchParams.get('scope'), `session:${session}`);
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const message = JSON.parse(bytes);
    const event_ref = randomUUID();
    const positions = message.discussion.annotations.filter(mark => mark.direction);
    const text = positions.length ? positions.map(mark =>
      `${mark.direction === 'long' ? '多头' : '空头'}入场 ${mark.entry}、止损 ${mark.stop_loss}、目标 ${mark.take_profit}`).join('；')
      : '已收到标注';
    received.push({message, event_ref, seq: received.length + 1, request_id: req.headers['idempotency-key'],
      result: {state: 'reply', text}});
    return send(201, {schema_version: 1, kind: 'accepted', event_ref, seq: received.length, scope_ref: `session:${session}`});
  }
  if (req.method !== 'GET') {
    ++unexpectedWrites;
    return send(405, {});
  }
  if (url.pathname === `/v1/sessions/${session}/messages`) {
    return send(200, {schema_version: 1, session_ref: session, name: '绘图编辑回放', next_before: null,
      messages: received.map(({message, ...row}) => ({...message, ...row, session_ref: session,
        received_at_ms: cutoff + row.seq * 1000}))});
  }
  if (url.pathname.startsWith('/v1/results/')) {
    const row = received.find(row => url.pathname.endsWith(`/${row.request_id}`));
    return row ? send(200, {schema_version: 1, kind: 'result', event_ref: row.event_ref, ...row.result}) : send(404, {});
  }
  if (url.pathname !== '/v1/market/candles') return send(503, {});
  const interval = url.searchParams.get('interval');
  const instrument = url.searchParams.get('instrument');
  assert(['BTC', 'SOL'].includes(instrument));
  const count = Number(url.searchParams.get('limit'));
  const as_of_ms = Number(url.searchParams.get('as_of_ms') ?? cutoff);
  const close = Math.floor(as_of_ms / hour) * hour;
  const candles = Array.from({length: count}, (_, i) => {
    const open_time_ms = close - (count - i) * hour;
    const turn = Math.floor(open_time_ms / hour) % 18;
    const price = 51_000 + Math.min(turn, 18 - turn) * 44;
    const prices = instrument === 'SOL'
      ? { open: '8.1234', high: '8.129', low: '8.119', close: '8.124' }
      : { open: String(price - 35), high: String(price + 160), low: String(price - 150), close: String(price) };
    return {open_time_ms, close_time_ms: open_time_ms + hour, ...prices, volume: '12'};
  });
  send(200, {kind: 'candles', venue: 'hyperliquid', network: 'MAINNET', instrument,
    instrument_type: 'perpetual', basis: 'perpetual_trade_ohlcv', interval, as_of_ms,
    observed_at_ms: cutoff + 1000, requested_count: count, status: close === as_of_ms ? 'current' : 'stale',
    source_time_ms: close, forming_excluded: false, missing_count: 0, candles});
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const saved = async () => JSON.parse(await readFile(resolve(output, `127.0.0.1-${port}`, `${session}.json`), 'utf8'));

async function replay(name, ...commands) {
  const child = spawn('target/debug/examples/window', ['--watch', '--gpu', resolve(output, name), 'wait,1200', ...commands], {
    stdio: ['ignore', 'pipe', 'inherit'], timeout: name === 'positions' ? 120_000 : 40_000,
    env: {...process.env, API_AUTH_TOKEN: token, API_PORT: String(port), HRAFN_DESKTOP_SESSIONS: session,
      HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: output},
  });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [code, signal] = await once(child, 'exit');
  console.log(name, stdout.trim());
  assert.equal(code, 0, signal);
  return stdout.split('\n').filter(line => line.startsWith('CHART ')).map(line => JSON.parse(line.slice(6)).chart);
}

console.log(output);
try {
  await replay_drawings();
} finally {
  server.close();
  server.closeAllConnections();
}

async function replay_drawings() {
  const [created, edited, styled, withText, layered] = await replay('wide',
    'button,focus-chart', 'button,水平线 · 单击标出支撑或阻力', 'click,700,380',
    'assert,counts,0,1,1,0,0', 'inspect-chart', 'shot,01-selected',
    'double,700,380', 'shot,02-coordinates',
    'stroke,cmd-a', `commit,${cutoff - 12 * hour + 123}`, 'stroke,tab',
    'stroke,cmd-a', 'commit,51231', 'stroke,enter', 'inspect-chart',
    'button,drawing-control-颜色', 'shot,03-color', 'button,drawing-control-青',
    'button,drawing-control-线宽', 'button,drawing-control-3 px',
    'button,drawing-control-线型', 'button,drawing-control-虚线',
    'button,drawing-control-透明度', 'button,drawing-control-50%', 'stroke,escape',
    'button,drawing-control-文字', 'commit,支撑', 'stroke,cmd-z', 'stroke,cmd-shift-z', 'stroke,enter',
    'inspect-chart', 'shot,04-styled', 'move,700,485', 'shot,04-crosshair',
    'stroke,t', 'click,670,525', 'commit,盘中备忘', 'stroke,enter', 'inspect-chart',
    'right,700,518', 'shot,05-context-menu', 'stroke,escape',
    'stroke,l', 'button,drawing-control-下移', 'inspect-chart', 'shot,06-layers');
  const annotations = [{kind: 'horizontal_line', start_ms: cutoff - 12 * hour + 123, price: '51231'}];
  assert.deepEqual(edited.annotations, annotations);
  assert.equal(edited.presentations[0][0], created.presentations[0][0]);
  assert.deepEqual(styled.presentations[0][1], {
    color: 0x087964, width: 3, pattern: 'dashed', opacity: 50, text: '支撑', text_only: false,
  });
  assert.equal(withText.presentations[1][1].text, '盘中备忘');
  assert.equal(withText.presentations[1][1].text_only, true);
  assert.deepEqual(layered.presentations, withText.presentations.toReversed());
  assert.deepEqual(layered.annotations.slice(1), annotations);
  assert.equal(layered.attachments, 1);
  assert.equal(received.length, 0);

  const [reopened, undone, redone] = await replay('narrow', 'resize,912,624', 'nav,chart-focus,on', 'nav,sidebar,hidden', 'inspect-chart',
    'click,570,360', 'stroke,cmd-z', 'inspect-chart', 'stroke,cmd-shift-z', 'inspect-chart',
    'stroke,l', 'shot,01-layers');
  assert.deepEqual(reopened.presentations, layered.presentations);
  assert.deepEqual(undone.presentations, withText.presentations);
  assert.deepEqual(redone.presentations, layered.presentations);
  assert.deepEqual((await saved()).draft.discussion.annotations, annotations);
  assert.equal(received.length, 0);

  await replay('send', 'button,discuss-drawings', 'commit,讨论这条支撑线', 'key,enter', 'wait,650', 'shot,01-sent');
  assert.equal(received.length, 1);
  assert.equal(received[0].message.text, '讨论这条支撑线');
  assert.deepEqual(received[0].message.discussion.annotations, annotations);
  const longTool = 'button,多头风险收益 · 从入场向上拖到目标';
  const shortTool = 'button,空头风险收益 · 从入场向下拖到目标';
  const editPrice = 'button,drawing-coordinates';
  const setField = value => ['stroke,cmd-a', `commit,${value}`];
  const [wrongSide, long, dragging, dragged, undoDrag, wrongStop, preview, editedLong, reversed, undoneDirection, short, undoneShort, redoneShort,
    blockedSwitch, revised, frozen, live, sol, restored] = await replay('positions',
    'button,focus-chart', longTool,
    'down,400,390', 'drag,595,460', 'up,595,460', 'inspect-chart', 'shot,01-wrong-side',
    'down,400,390', 'drag,595,310', 'up,595,310', 'inspect-chart',
    'shot,01-long', 'down,497,310', 'drag,497,260', 'inspect-chart', 'shot,01-dragging-target', 'up,497,260', 'inspect-chart',
    'button,撤销', 'inspect-chart', 'shot,01-undo-target',
    editPrice, ...setField('51200'), 'stroke,tab', ...setField('51200'),
    'stroke,enter', 'inspect-chart', 'shot,02-invalid-stop',
    ...setField('51100'), 'stroke,tab', ...setField('51401'), 'inspect-chart', 'shot,02-preview', 'stroke,enter',
    'inspect-chart', 'shot,03-edited-long',
    editPrice, 'button,position-short', 'stroke,enter', 'inspect-chart', 'shot,04-flipped',
    'button,撤销', 'inspect-chart',
    shortTool, 'down,650,385', 'drag,840,480', 'up,840,480', 'inspect-chart', 'shot,05-short',
    'button,撤销', 'inspect-chart', 'button,重做', 'inspect-chart',
    'button,chart-instrument', 'button,SOL', 'wait,350', 'inspect-chart',
    'button,discuss-drawings', 'commit,复核这两个假设头寸的风险和收益', 'key,enter',
    'wait,700', 'shot,06-discussion',
    // The target snaps to the candle. The handle is at (745, 473) after reopening.
    'button,focus-chart', 'down,745,473', 'drag,745,535', 'up,745,535', 'inspect-chart', 'shot,06-revised',
    'button,restore-layout', 'button,snapshot-9', 'move,600,36', 'wait,900', 'inspect-chart', 'shot,06-history',
    'button,restore', 'inspect-chart', 'button,撤销',
    'button,chart-instrument', 'button,SOL', 'wait,600', 'inspect-chart', 'shot,07-sol',
    'button,chart-instrument', 'button,BTC', 'wait,600', 'inspect-chart');
  assert.equal(wrongSide.user_marks, 2);
  assert.equal(wrongSide.attachments, 0);
  const draw = long.annotations.at(-1);
  assert.equal(draw.direction, 'long');
  const moved = dragged.annotations.at(-1);
  assert.notEqual(moved.take_profit, draw.take_profit);
  assert.deepEqual(moved, {...draw, take_profit: moved.take_profit});
  assert.deepEqual(dragged.discussion.annotations, [moved]);
  assert.deepEqual(undoDrag.annotations, long.annotations);
  assert.deepEqual(wrongStop.annotations, long.annotations);
  const position = { ...draw, entry: '51200', stop_loss: '51100', take_profit: '51401' };
  assert.deepEqual(dragging.position_preview, dragged.position_preview);
  assert.notEqual(dragging.position_preview[1], long.position_preview[1]);
  assert.deepEqual(dragging.discussion, long.discussion);
  assert.equal(wrongStop.position_preview, null);
  assert.deepEqual(preview.position_preview, [position, '2.01R']);
  assert.deepEqual(preview.discussion, long.discussion);
  assert.deepEqual(editedLong.annotations.at(-1), position);
  assert.equal(reversed.position_preview[1], '0.50R');
  assert.deepEqual(reversed.annotations.at(-1), { ...position, direction: 'short', stop_loss: '51401', take_profit: '51100' });
  assert.deepEqual(undoneDirection.annotations, editedLong.annotations);
  const down = short.annotations.at(-1);
  assert.equal(down.direction, 'short');
  assert(Number(down.take_profit) < Number(down.entry) && Number(down.entry) < Number(down.stop_loss));
  assert.deepEqual(undoneShort.annotations, editedLong.annotations);
  assert.deepEqual(redoneShort.annotations, short.annotations);
  assert.equal(blockedSwitch.instrument, 'BTC');
  assert.equal(blockedSwitch.attachments, 2);
  assert.notEqual(revised.annotations.at(-1).take_profit, down.take_profit);
  assert.deepEqual(frozen.history_mark, down);
  assert.deepEqual(frozen.position_preview, short.position_preview);
  assert.notEqual(frozen.position_preview[1], revised.position_preview[1]);
  assert.equal(frozen.as_of_ms, cutoff);
  assert.deepEqual(live.annotations, revised.annotations);
  assert.equal(received.length, 2);
  const sent = received[1].message;
  assert.equal(sent.text, '复核这两个假设头寸的风险和收益');
  assert.equal(sent.chart_context.instrument, 'BTC');
  assert.deepEqual(sent.discussion, {venue: 'hyperliquid', network: 'MAINNET', instrument_type: 'perpetual',
    instrument: 'BTC', interval: '1h', as_of_ms: cutoff, annotations: [position, down]});
  assert.equal(sol.instrument, 'SOL');
  assert.equal(sol.user_marks, 0);
  assert.equal(sol.attachments, 0);
  assert.equal(restored.instrument, 'BTC');
  assert.deepEqual(restored.annotations, short.annotations);
  assert.equal(restored.attachments, 0);
  assert.equal(unexpectedWrites, 0);
  console.log('PASS native position preview, invalid stop, undo/redo, exact discussion and frozen history',
    long.position_preview, dragging.position_preview, revised.position_preview, frozen.position_preview);
  if (process.argv.includes('--positions-only')) return;

  const fibTool = 'button,斐波那契回撤 · 点选两个锚点 · F';
  const levelTool = 'button,水平线 · 单击标出支撑或阻力';
  const first = 'click,400,470';
  const second = 'click,720,310';
  const [pendingAnchor, invalid, cancelled, createdFib, reversedFib, restoredDirection, undoneFib, redoneFib,
    halfOnBtc, switchedSol, returnedBtc] = await replay('fibonacci', 'button,focus-chart',
    fibTool, first, 'move,720,310', 'inspect-chart', 'shot,01-preview',
    first, 'inspect-chart', 'shot,02-invalid', 'button,撤销', 'inspect-chart',
    first, second, 'inspect-chart', 'shot,03-created',
    'button,fibonacci-reverse', 'inspect-chart', 'shot,04-reverse',
    'button,撤销', 'inspect-chart', 'button,撤销', 'inspect-chart', 'shot,05-undo',
    'button,重做', 'inspect-chart',
    'button,discuss-drawings', 'commit,复核回撤的方向和价位', 'key,enter', 'wait,900', 'shot,06-submitted',
    'button,focus-chart', fibTool, first, 'inspect-chart',
    'button,chart-instrument', 'button,SOL', 'wait,650', 'inspect-chart',
    'button,chart-instrument', 'button,BTC', 'wait,650', 'inspect-chart');
  assert(pendingAnchor.fibonacci_start);
  assert.equal(pendingAnchor.attachments, 0);
  assert.match(invalid.drawing_error, /时间和价格不同/);
  assert.equal(invalid.user_marks, pendingAnchor.user_marks);
  assert.equal(cancelled.fibonacci_start, false);
  assert.deepEqual(cancelled.annotations, pendingAnchor.annotations);
  const mark = createdFib.annotations.at(-1);
  assert.equal(mark.kind, 'fibonacci_retracement');
  assert(Number(mark.start_price) < Number(mark.end_price));
  assert.deepEqual(createdFib.annotations.slice(0, -1), pendingAnchor.annotations);
  assert.equal(createdFib.attachments, 1);
  assert.deepEqual(reversedFib.annotations.at(-1), { kind: mark.kind, start_ms: mark.end_ms, end_ms: mark.start_ms,
    start_price: mark.end_price, end_price: mark.start_price });
  assert.deepEqual(restoredDirection.annotations, createdFib.annotations);
  assert.deepEqual(undoneFib.annotations, pendingAnchor.annotations);
  assert.deepEqual(redoneFib.annotations, createdFib.annotations);
  assert.equal(received.length, 3);
  const fibMessage = received.at(-1).message;
  assert.deepEqual(fibMessage.discussion.annotations, [mark]);
  assert.equal(halfOnBtc.fibonacci_start, true);
  assert.equal(switchedSol.instrument, 'SOL');
  assert.equal(switchedSol.fibonacci_start, false);
  assert.equal(returnedBtc.fibonacci_start, false);
  assert.deepEqual(returnedBtc.annotations, createdFib.annotations);

  const [historical] = await replay('fibonacci-history',
    'button,restore-layout', 'button,snapshot-16', 'wait,900', 'inspect-chart', 'shot,07-history');
  assert.deepEqual(historical.history_mark, mark);
  assert.equal(historical.as_of_ms, fibMessage.discussion.as_of_ms);
  assert.deepEqual(historical.fibonacci_levels, createdFib.fibonacci_levels);
  assert.deepEqual(historical.fibonacci_levels[0].map(([ratio]) => ratio), ['0%', '23.6%', '38.2%', '50%', '61.8%', '78.6%', '100%']);

  const newLines = Array.from({length: 8}, (_, i) => [levelTool, `click,890,${240 + 23 * i}`]).flat();
  const [nine, blocked, eight, sentEight] = await replay('fibonacci-limit',
    'button,focus-chart', ...newLines, fibTool, 'click,690,490', 'click,420,255',
    'inspect-chart', 'shot,08-nine',
    'button,discuss-drawings', 'commit,限额边界', 'key,enter', 'wait,500', 'inspect-chart', 'shot,09-blocked',
    'button,detach-0', 'inspect-chart', 'button,discuss-drawings', 'key,enter', 'wait,900', 'inspect-chart', 'shot,10-eight-sent');
  assert.equal(nine.attachments, 9);
  assert.deepEqual(blocked.discussion, nine.discussion);
  assert.equal(eight.attachments, 8);
  assert.deepEqual(eight.annotations, nine.annotations);
  assert.equal(sentEight.attachments, 0);
  assert.deepEqual(sentEight.annotations, nine.annotations);
  assert.equal(received.length, 4);
  assert.equal(received.at(-1).message.text, '限额边界');
  assert.deepEqual(received.at(-1).message.discussion.annotations, nine.discussion.annotations.slice(1));
  assert.equal(unexpectedWrites, 0);
  await writeFile(resolve(output, 'fibonacci-evidence.json'), JSON.stringify({
    submitted: fibMessage.discussion, nativeLevels: createdFib.fibonacci_levels[0], historyLevels: historical.fibonacci_levels[0],
    attachmentCounts: [nine.attachments, blocked.attachments, eight.attachments, sentEight.attachments],
    historyMark: historical.history_mark, drawingsRetained: sentEight.user_marks, messageCount: received.length,
  }, null, 2));
  console.log('PASS native Fibonacci two clicks, invalid pair, direction, undo/redo, market isolation, exact history and 9/8 attachment boundary');

  const channelTool = 'button,平行通道 · 拖出基准边后单击另一侧 · P';
  const baseline = ['down,800,377', 'drag,430,473', 'up,430,473'];
  const [zeroTime, pendingRail, zeroWidth, cancelledRail, placed, zoomed, channelUndone, channelRedone,
    pendingSwitch, halfOnCurrentCoin, otherCoin, returned] = await replay('channel', 'button,focus-chart', 'button,磁吸对齐', channelTool,
    'down,700,380', 'drag,700,470', 'up,700,470', 'inspect-chart',
    ...baseline, 'inspect-chart', 'click,430,473', 'inspect-chart', 'shot,01-zero-width',
    'stroke,cmd-z', 'inspect-chart', ...baseline, 'move,620,355', 'shot,02-preview',
    'click,620,355', 'inspect-chart', 'shot,03-created',
    'wheel,630,410,4', 'inspect-chart', 'shot,04-zoomed',
    'button,撤销', 'inspect-chart', 'shot,05-undone', 'button,重做', 'inspect-chart',
    'button,chart-instrument', 'button,SOL', 'wait,350', 'inspect-chart',
    'button,discuss-drawings', 'commit,复核通道的上下沿与锚点时间', 'key,enter', 'wait,900', 'shot,06-submitted',
    'button,focus-chart', channelTool, ...baseline, 'inspect-chart',
    'button,chart-instrument', 'button,SOL', 'wait,600', 'inspect-chart',
    'button,chart-instrument', 'button,BTC', 'wait,600', 'inspect-chart');
  assert.match(zeroTime.drawing_error, /起止时间必须不同/);
  assert.equal(zeroTime.channel_baseline, false);
  assert.equal(pendingRail.channel_baseline, true);
  assert.equal(zeroWidth.channel_baseline, true);
  assert.match(zeroWidth.drawing_error, /宽度必须大于零/);
  assert.equal(cancelledRail.channel_baseline, false);
  for (const attempt of [zeroTime, pendingRail, zeroWidth, cancelledRail, channelUndone]) {
    assert.deepEqual(attempt.annotations, sentEight.annotations);
    assert.equal(attempt.attachments, 0);
  }
  const assertRails = mark => {
    assert.equal(mark.kind, 'parallel_channel');
    assert(mark.start_ms < mark.end_ms);
    const width = BigInt(mark.upper_start_price) - BigInt(mark.lower_start_price);
    assert(width > 0n);
    assert.equal(BigInt(mark.upper_end_price) - BigInt(mark.lower_end_price), width);
  };
  const channel = placed.annotations.at(-1);
  assertRails(channel);
  assert(BigInt(channel.lower_start_price) < BigInt(channel.lower_end_price));
  assert.equal(placed.attachments, 1);
  assert.deepEqual(placed.annotations.slice(0, -1), sentEight.annotations);
  assert.notDeepEqual(zoomed.visible, placed.visible);
  for (const state of [zoomed, channelRedone, pendingSwitch, returned]) assert.deepEqual(state.annotations, placed.annotations);
  assert.equal(pendingSwitch.instrument, 'BTC');
  assert.equal(pendingSwitch.attachments, 1);
  assert.equal(halfOnCurrentCoin.channel_baseline, true);
  assert.equal(otherCoin.instrument, 'SOL');
  assert.equal(otherCoin.user_marks, 0);
  assert.equal(otherCoin.channel_baseline, false);
  assert.equal(returned.channel_baseline, false);
  assert.equal(returned.attachments, 0);
  assert.equal(received.length, 5);
  const channelMessage = received.at(-1).message;
  assert.deepEqual(channelMessage.discussion.annotations, [channel]);
  const [channelHistory] = await replay('channel-history',
    'button,restore-layout', 'button,snapshot-32', 'wait,900', 'inspect-chart', 'shot,07-history');
  assert.deepEqual(channelHistory.history_mark, channel);
  assert.equal(channelHistory.as_of_ms, channelMessage.discussion.as_of_ms);
  assert.equal(channelHistory.can_undo, false);

  const [channelNine, channelBlocked, channelEight, channelSent] = await replay('channel-limit',
    'button,focus-chart', ...newLines, channelTool,
    'down,430,320', 'drag,800,400', 'up,800,400', 'click,620,435', 'inspect-chart',
    'button,discuss-drawings', 'commit,通道限额边界', 'key,enter', 'wait,500', 'inspect-chart', 'shot,08-limit',
    'button,detach-0', 'inspect-chart', 'button,discuss-drawings', 'key,enter', 'wait,900', 'inspect-chart', 'shot,09-eight-sent');
  const descending = channelNine.annotations.at(-1);
  assertRails(descending);
  assert(BigInt(descending.lower_start_price) > BigInt(descending.lower_end_price));
  assert.equal(channelNine.attachments, 9);
  assert.deepEqual(channelBlocked.discussion, channelNine.discussion);
  assert.equal(channelEight.attachments, 8);
  assert.equal(channelSent.attachments, 0);
  assert.deepEqual(channelSent.annotations, channelNine.annotations);
  assert.equal(received.length, 6);
  assert.deepEqual(received.at(-1).message.discussion.annotations, channelNine.discussion.annotations.slice(1));
  assert.equal(unexpectedWrites, 0);
  await writeFile(resolve(output, 'channel-evidence.json'), JSON.stringify({
    submitted: channelMessage.discussion, historyMark: channelHistory.history_mark, descending,
    visibleBeforeZoom: placed.visible, visibleAfterZoom: zoomed.visible,
    attachmentCounts: [channelNine.attachments, channelBlocked.attachments, channelEight.attachments, channelSent.attachments],
    drawingsRetained: channelSent.user_marks,
  }, null, 2));
  console.log('PASS native parallel channel, invalid anchors and width, zoom, direction, undo/redo, market isolation, exact history and attachment limit');
}
