// Build the replay-gpu window first. HRAFN_RECOVERY_BACKEND supplies the
// controlled client-sync fixture. Only the disposable Core receives writes.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {copyFile, mkdir, mkdtemp, readFile, symlink, unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';

const desktop = resolve(import.meta.dirname, '..');
const backend = resolve(process.env.HRAFN_RECOVERY_BACKEND ?? resolve(desktop, '..'));
const fallback = 'workspace-撤销工作区修改';

async function start_core_for_tests(t, root, unlinkedId = randomUUID()) {
  // The launcher places its private state relative to its module. Keep the
  // launcher unchanged, with the real role entrypoint in its original tree.
  const ops = resolve(root, 'ops');
  await mkdir(ops);
  const entry = resolve(ops, 'client-sync.ts');
  const role = resolve(ops, 'client-sync-runtime.ts');
  await copyFile(resolve(backend, 'ops/client-sync.ts'), entry);
  await symlink(resolve(backend, 'ops/client-sync-runtime.ts'), role);
  const child = spawn(process.execPath, ['--import', 'tsx', entry, 'serve'], {
    cwd:root, stdio:['pipe','pipe','inherit'], timeout:180000,
  });
  const exit = once(child, 'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.stdin.end('quit\n');
    const result = await exit;
    await unlink(role);
    await unlink(entry);
    assert.deepEqual(result, [0, null]);
  });
  const ready = JSON.parse((await lines.next()).value);
  assert.equal(ready.ready, true);
  const cfg = JSON.parse(await readFile(ready.config, 'utf8'));
  const db = new DatabaseSync(cfg.db, {readOnly:true});
  t.after(() => db.close());
  const read = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${cfg.port}/v1/sessions/${cfg.session_ref}${path}`, {
      headers:{authorization:`Bearer ${cfg.token}`, 'content-type':'application/json', 'idempotency-key':randomUUID()},
      method:body ? 'POST' : 'GET', body:JSON.stringify(body), redirect:'error', signal:AbortSignal.timeout(6000),
    });
    assert.ok(response.ok, `${path} ${response.status}`);
    return response.json();
  };
  const history = async () => (await read('/messages?limit=50')).messages.find(m => m.event_ref === cfg.event_ref).discussion;
  const discussion = await history();
  assert.deepEqual(discussion.annotations.map(a => a.price), ['3470.5','3470.5']);
  const first = (await read('/workspace')).items.find(i => i.annotation_ref === cfg.annotation_ref);
  assert.equal(first.revision, 7);
  const second = (await read('/workspace/operations', {
    op_id:randomUUID(), annotation_ref:unlinkedId, expected_revision:0, kind:'put',
    value:{...first.value, annotation:discussion.annotations[1], submitted:{event_ref:cfg.event_ref, annotation_index:1}},
  })).item;
  const ids = [first.annotation_ref, second.annotation_ref];
  const watch = async i => (await read(`/workspace/watches?event_ref=${cfg.event_ref}&annotation_index=${i}`)).watches;
  const original = await watch(0);
  assert.equal(original.length, 1);
  assert.equal(original[0].watch_ref, cfg.watch_ref);
  assert.equal(original[0].status, 'active');
  assert.equal(original[0].price, '3470.5');
  assert.equal(original[0].revision, 2);
  const counts = () => db.prepare(`SELECT
    (SELECT count(*) FROM inbox_events WHERE kind='user_message') messages,
    (SELECT count(*) FROM proposals) proposals, (SELECT count(*) FROM order_attempts) attempts,
    (SELECT count(*) FROM orders) orders, (SELECT count(*) FROM jobs WHERE kind='submit_order') submissions`).get();
  const baseline = counts();
  assert.equal(baseline.orders+baseline.attempts+baseline.submissions, 0);
  console.log({ids, event:cfg.event_ref, original, baseline});
  async function verify_original() {
    assert.deepEqual(await history(), discussion);
    assert.deepEqual(await watch(0), original);
    assert.deepEqual(await watch(1), []);
    assert.deepEqual(counts(), baseline);
  }
  async function cross() {
    child.stdin.write('cross\n');
    const result = JSON.parse((await lines.next()).value);
    assert.equal(result.ok, true);
    assert.equal(result.watch_ref, cfg.watch_ref);
    assert.deepEqual(result.trigger, {previous_price:'3480',price:'3460',direction:'down'});
    const triggered = await watch(0);
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0].watch_ref, cfg.watch_ref);
    assert.equal(triggered[0].status, 'completed');
    assert.equal(triggered[0].price, '3470.5');
    assert.equal(db.prepare('SELECT trigger_generation FROM watches WHERE id=?').get(cfg.watch_ref).trigger_generation, 1);
    console.log({triggered, crossing:result.trigger});
  }
  return {cfg, ids, read, db, discussion, verify_original, cross};
}

function launch_for_tests(t, cfg, root, stage) {
  const child = spawn('target/debug/examples/window', ['--watch','--gpu',resolve(root,stage),'--stdin'], {
    cwd:desktop, stdio:['pipe','pipe','inherit'], timeout:60000,
    env:{HOME:process.env.HOME, PATH:process.env.PATH, TMPDIR:process.env.TMPDIR,
      API_PORT:String(cfg.port), API_AUTH_TOKEN:cfg.token, HRAFN_DESKTOP_SESSIONS:cfg.session_ref,
      HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:root},
  });
  const exit = once(child,'exit');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const inspect = async (...commands) => {
    child.stdin.write([...commands,'inspect-chart',''].join('\n'));
    for (;;) {
      const {value,done} = await lines.next();
      assert.ok(!done, `window closed during ${stage}`);
      if (value.startsWith('CHART ')) return JSON.parse(value.slice(6));
    }
  };
  const ready = async full => {
    let state = await inspect('wait,1200');
    if (!state.chart) state = await inspect('button,ETH','wait,400');
    else if (state.chart.instrument !== 'ETH') state = await inspect('button,chart-instrument','button,ETH');
    for (let i=0; i<60 && state.chart?.user_marks !== 2; ++i) state = await inspect('wait,150');
    assert.equal(state.chart?.instrument, 'ETH');
    assert.equal(state.chart.user_marks, 2);
    if (full && !state.workspace.chart_focused) state = await inspect('button,focus-chart','wait,400');
    assert.equal(state.workspace.chart_focused, full);
    return state.chart;
  };
  return {inspect, ready, close:async () => { child.stdin.end(); assert.deepEqual(await exit,[0,null]); }};
}

function read_depth(root) {
  const db = new DatabaseSync(resolve(root,'workspace.sqlite'), {readOnly:true});
  try {
    const rows = db.prepare(`SELECT json_array_length(state,'$.history') depth,
      json_extract(state,'$.cursor') cursor, (SELECT count(*) FROM workspace_pending) pending FROM workspace_state`).all();
    assert.equal(rows.length, 1);
    return rows[0];
  } finally { db.close(); }
}

async function exercise_layout(t, core, root, full) {
  const {ids, cfg, db, read, discussion, verify_original} = core;
  const name = full ? 'full' : 'split';
  const initial = await read('/workspace');
  const values = items => ids.map(id => items.find(i => i.annotation_ref === id).value);
  const original = values(initial.items);
  const revisions = ids.map(id => initial.items.find(i => i.annotation_ref === id).revision);
  const ui = launch_for_tests(t, cfg, root, name);
  let chart = await ui.ready(full);
  const axis = Math.round(chart.axes.x[1]+24);
  if (chart.axes.price[0] >= 3450.5) {
    chart = (await ui.inspect(`down,${axis},300`,`drag,${axis},354`,`up,${axis},354`,'wait,200')).chart;
  }
  console.log(name, chart.axes, chart.presentations.map(p => p[0]));
  assert.ok(chart.axes.price[0] < 3450.5);
  const order = chart.presentations.map(p => ids.indexOf(p[0]));
  assert.deepEqual([...order].sort(), [0,1]);
  const expected = ['3470.5','3470.5'];
  const operations = () => db.prepare(`SELECT cursor, op_id, annotation_ref, revision, value_json FROM workspace_operations
    WHERE session_id=? AND cursor>? ORDER BY cursor`).all(cfg.session_ref,initial.cursor);
  async function check(window, stage, n, depth, ...commands) {
    const state = await window.inspect(...commands,'wait,600',`shot,${stage}`,'has-button,撤销');
    const c = state.chart;
    const local = read_depth(root);
    const rows = operations();
    console.log(name, stage, {local, can_undo:c.can_undo, can_redo:c.can_redo, ops:rows.length, prices:c.annotations.map(a=>a.price)});
    assert.equal(c.can_undo, depth > 0);
    assert.equal(local.depth, depth);
    assert.equal(local.pending, 0);
    assert.equal(rows.length,n);
    assert.equal(local.cursor,initial.cursor+n);
    const selected = c.user_selection == null ? null : ids.indexOf(c.presentations[c.user_selection][0]);
    const linked = !full && (selected === 0 || selected === null);
    await window.inspect(`no-button,${fallback}`, `${linked?'has':'no'}-button,workspace-暂停观察-${cfg.watch_ref}`);
    assert.equal(c.annotations.length, 2);
    for (const [j,a] of c.annotations.entries()) {
      const i = ids.indexOf(c.presentations[j][0]);
      assert.deepEqual(a,{...discussion.annotations[i],price:expected[i]});
    }
    await verify_original();
    return c;
  }
  chart = await check(ui,'start',0,0);
  const sequence = [order[1],order[0],order[0],order[1]];
  for (const [j,i] of sequence.entries()) {
    const undo = j>=2;
    expected[i] = undo ? '3470.5' : i===0 ? '3450.5' : '3487.5';
    let commands;
    if (undo) {
      commands = [(j===2)===full ? 'button,撤销' : 'stroke,cmd-z'];
    } else {
      const {price,x,y} = chart.axes;
      const px = Math.round((x[0]+x[1])/2);
      const at = value => (y[0]+(value-price[0])*(y[1]-y[0])/(price[1]-price[0])).toFixed(4);
      const to = at(i===0 ? 3450.5 : 3487.5);
      commands = [`down,${px},${at(3470.5)}`,`drag,${px},${to}`,`up,${px},${to}`];
    }
    chart = await check(ui,`${j+1}-${undo?'undo':'move'}-${i}`,j+1,[1,2,1,0][j],...commands);
    const row = operations()[j];
    const value = JSON.parse(row.value_json);
    assert.equal(row.annotation_ref,ids[i]);
    assert.equal(row.revision,++revisions[i]);
    assert.deepEqual(value.submitted,{event_ref:cfg.event_ref,annotation_index:i});
    assert.equal(value.as_of_ms,discussion.as_of_ms);
    assert.deepEqual(value.annotation,{...discussion.annotations[i],price:expected[i]});
    const receipt = (await read(`/workspace/operations/${row.op_id}`)).item;
    assert.deepEqual(receipt.value,value);
    assert.equal(receipt.cursor,row.cursor);
  }
  const committed = operations();
  assert.equal(new Set(committed.map(r => r.op_id)).size,4);
  console.log(name, committed.map(r => [r.cursor,r.op_id,ids.indexOf(r.annotation_ref),r.revision]));
  await ui.close();
  const reopened = launch_for_tests(t,cfg,root,`${name}-reopened`);
  await reopened.ready(full);
  const restored = await check(reopened,'restored',4,0);
  // Focus the actual drawing before the extra shortcut. An unfocused chart
  // ignores shortcuts, which would make this check pass even with a stale stack.
  const {price,x,y} = restored.axes;
  const where = `${Math.round((x[0]+x[1])/2)},${(y[0]+(3470.5-price[0])*(y[1]-y[0])/(price[1]-price[0])).toFixed(4)}`;
  const selected = await reopened.inspect(`down,${where}`,`up,${where}`,'wait,150');
  assert.ok(Number.isInteger(selected.chart.user_selection));
  await check(reopened,'extra-key',4,0,'stroke,cmd-z');
  await check(reopened,'extra-button',4,0,'button,撤销');
  await reopened.close();
  assert.deepEqual(operations(),committed);
  assert.deepEqual(values((await read('/workspace')).items),original);
}

test('two equal ETH lines, one confirmed Watch, four operations per layout and none on reopen', async t => {
  const root = await mkdtemp(resolve(desktop,'target/workspace-undo-'));
  console.log(root);
  const core = await start_core_for_tests(t,root);
  for (const full of [false,true]) {
    const state = await mkdtemp(resolve(root,full?'full-':'split-'));
    await exercise_layout(t,core,state,full);
  }
  await core.cross();
});

test('original Watch crosses while the linked line stays at 3450.5 in two Desktop processes', async t => {
  const root = await mkdtemp(resolve(desktop,'target/workspace-watch-'));
  console.log(root);
  // Put the linked line on top so a single drag can reach it at the shared price.
  const core = await start_core_for_tests(t, root, '00000000-0000-4000-8000-000000000001');
  const {cfg,ids,read} = core;
  const initial = await read('/workspace');
  const writer = await mkdtemp(resolve(root,'writer-'));
  const reader = await mkdtemp(resolve(root,'reader-'));
  const a = launch_for_tests(t,cfg,writer,'before-cross');
  const b = launch_for_tests(t,cfg,reader,'before-cross');
  const [chart,peer] = await Promise.all([a.ready(false), b.ready(false)]);
  assert.equal(chart.presentations.at(-1)[0],ids[0]);
  assert.deepEqual(peer.annotations.map(mark=>mark.price), ['3470.5','3470.5']);
  const {price,x,y} = chart.axes;
  const at = n => `${Math.round((x[0]+x[1])/2)},${(y[0]+(n-price[0])*(y[1]-y[0])/(price[1]-price[0])).toFixed(4)}`;
  await a.inspect(`down,${at(3470.5)}`,`drag,${at(3450.5)}`,`up,${at(3450.5)}`);
  for (let i=0; i<80; ++i) {
    const next = await b.inspect('wait,200');
    if (next.chart.annotations.some(mark=>mark.price==='3450.5')) break;
  }
  for (const [ui,dir,depth] of [[a,writer,1],[b,reader,0]]) {
    const {chart:c} = await ui.inspect('wait,300', 'shot,linked', `has-button,workspace-暂停观察-${cfg.watch_ref}`);
    const local = read_depth(dir);
    console.log({depth,local,prices:c.annotations.map(mark=>mark.price)});
    assert.equal(local.cursor,initial.cursor+1);
    assert.equal(local.pending,0);
    assert.equal(local.depth,depth);
    assert.deepEqual(ids.map(id=>c.annotations[c.presentations.findIndex(p=>p[0]===id)].price),['3450.5','3470.5']);
  }
  const snapshot = await read('/workspace');
  assert.equal(snapshot.cursor,initial.cursor+1);
  await core.verify_original();
  await core.cross();
  assert.deepEqual(await read('/workspace'),snapshot);
  await Promise.all([a.close(),b.close()]);
});
