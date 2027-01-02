#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

let step = 'startup', fixture_command, fixture_step;
const price = item => item?.value?.annotation?.price;
const with_price = (value, price) => ({ ...value, annotation: { ...value.annotation, price } });
const edit = (annotation_ref, expected_revision, value) => ({ op_id: randomUUID(), annotation_ref, expected_revision,
  ...(value ? { kind: 'put', value } : { kind: 'delete' }) });
const session = c => `/v1/sessions/${c.session_ref}`;

function request_core(c, path, { operation, discard, status } = {}) {
  assert(Number.isInteger(c.port) && c.port > 0 && c.port <= 65535, 'loopback port');
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: c.port, path, agent: false, signal: AbortSignal.timeout(15_000),
      method: operation ? 'POST' : 'GET', headers: { authorization: `Bearer ${c.token}`,
        ...(operation && { 'content-type': 'application/json' }) } }, async res => {
      try {
        const code = res.statusCode;
        if (discard) { res.destroy(); return resolve(); }
        assert(status ? [status].flat().includes(code) : code >= 200 && code < 300, `Core HTTP ${code}`);
        if ([401, 403, 404].includes(code)) { res.destroy(); return resolve(code); }
        resolve(JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString('utf8')));
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on('error', reject);
    req.end(operation && JSON.stringify(operation));
  });
}

async function run_device({ file, action, config: c, ref, operation, after, page, winner }) {
  using db = new DatabaseSync(file);
  db.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS items(ref TEXT PRIMARY KEY, rev INTEGER, item TEXT);
    CREATE TABLE IF NOT EXISTS pending(ref TEXT PRIMARY KEY, op TEXT, remote TEXT); CREATE TABLE IF NOT EXISTS position(cursor INTEGER);
    INSERT INTO position SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM position);`);
  const read = () => JSON.parse(db.prepare(`SELECT json_object('item',json(item),'pending',json(op),'conflict',json(remote),
    'cursor',cursor,'pending_count',(SELECT count(*) FROM pending)) state FROM position
    LEFT JOIN items ON items.ref=? LEFT JOIN pending ON pending.ref=?`).get(ref, ref).state);
  const remember = item => db.prepare(`INSERT INTO items VALUES (?,?,?) ON CONFLICT(ref) DO UPDATE SET rev=excluded.rev,item=excluded.item
    WHERE excluded.rev>items.rev`).run(item.annotation_ref, item.revision, JSON.stringify(item));
  const atomic = work => {
    db.exec('BEGIN IMMEDIATE');
    try { work(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const install = (items, cursor) => atomic(() => {
    items.forEach(remember);
    db.prepare('UPDATE position SET cursor=max(cursor,?)').run(cursor);
  });
  const api = (path = '', options) => request_core(c, `${session(c)}/workspace${path}`, options);
  let posts = 0;
  const submit = (op, options) => { posts++; return api('/operations', { operation: op, ...options }); };
  if (action === 'snapshot') { const { items, cursor } = await api(); install(items, cursor); }
  if (action === 'replay') install(page.changes, page.cursor);
  for (let from = after ?? read().cursor; action === 'pull'; from = page.cursor) {
    page = await api(`/changes?after=${from}`);
    assert(page.cursor >= from && (!page.has_more || page.cursor > from), 'incremental cursor progress');
    install(page.changes, page.cursor);
    if (!page.has_more) break;
  }
  if (['rollback', 'offline', 'save'].includes(action)) {
    const before = read();
    let preview = operation.value, previews = 0, save_intents = 0;
    for (; action !== 'save' && previews < 30; previews++) {
      preview = with_price(operation.value, `${3470n - BigInt(previews) * 20n / 29n}.5`);
    }
    assert.deepEqual(read(), before, 'preview leaves SQLite untouched');
    assert.deepEqual(preview, operation.value, 'release uses final preview');
    const save = () => atomic(() => {
      save_intents++;
      const result = db.prepare('UPDATE items SET item=? WHERE ref=? AND rev=?').run(
        JSON.stringify({ ...before.item, value: preview }), ref, operation.expected_revision);
      assert(result.changes === 1, 'local base revision');
      db.prepare('INSERT INTO pending VALUES (?,?,NULL)').run(ref, JSON.stringify(operation));
    });
    if (action === 'rollback') {
      db.exec(`CREATE TEMP TRIGGER fail_outbox BEFORE INSERT ON pending BEGIN SELECT RAISE(ABORT,'outbox'); END;`);
      assert.throws(save, /^Error: outbox$/, 'second write failed');
      return { previews, save_intents, posts, ...read() };
    }
    save();
    if (action === 'offline') process.kill(process.pid, 'SIGKILL'); // SQLite committed before the save callback.
  }
  if (['discard', 'confirm', 'submit', 'conflict'].includes(action)) {
    const { pending: op } = read();
    assert(op, 'restored pending operation');
    const lookup = status => api(`/operations/${op.op_id}`, { status });
    if (action === 'discard' || action === 'conflict') assert.equal(await lookup(404), 404, 'operation absent before submission');
    if (action === 'discard') {
      const base = (await api()).items.find(item => item.annotation_ref === ref);
      assert(base?.revision === op.expected_revision && price(base) === '3470.5', 'reconnected at revision 7');
      await submit(op, { discard: true });
      return { ...read(), posts };
    }
    if (action === 'conflict') {
      const { error, current } = await submit(op, { status: 409 });
      assert(error?.code === 'REVISION_CONFLICT' && winner.op_id !== op.op_id, 'competing edit conflicts');
      assert.deepEqual(current, winner, 'server returned the competing edit');
      assert.equal(await lookup(404), 404, 'conflicting edit remains uncommitted');
      db.prepare('UPDATE pending SET remote=? WHERE ref=?').run(JSON.stringify(current), ref);
    } else {
      const { item } = await (action === 'confirm' ? lookup() : submit(op));
      assert(item.op_id === op.op_id && item.annotation_ref === ref, 'confirmation operation identity');
      atomic(() => { remember(item); db.prepare('DELETE FROM pending WHERE ref=?').run(ref); });
    }
  }
  return read();
}

async function verify() {
  const repo = realpathSync(resolve(import.meta.dirname, '..')), local = join(repo, '.local'), root = join(local, 'client-sync');
  process.umask(0o077);
  for (const dir of [local, root]) {
    mkdirSync(dir, { recursive: true });
    assert(realpathSync(dir) === dir, 'artifacts inside current worktree');
  }
  const run = mkdtempSync(join(root, 'verify-'));
  const env = { PATH: process.env.PATH, HOME: run, TMPDIR: run, XDG_CACHE_HOME: run, TSX_DISABLE_CACHE: '1' };
  const service = spawn(process.execPath, ['--import', 'tsx', 'ops/client-sync.ts', 'serve'],
    { cwd: repo, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  service.on('error', () => {});
  service.stdin.on('error', () => {});
  const closed = new Promise(resolve => service.once('close', () => resolve(true)));
  const lines = createInterface({ input: service.stdout })[Symbol.asyncIterator]();
  const receive = async () => {
    const line = await Promise.race([lines.next(), delay(60_000, { done: true }, { ref: false })]);
    assert(!line.done, 'fixture output closed or timed out');
    return JSON.parse(line.value);
  };
  const command = async name => {
    fixture_command = name;
    service.stdin.write(`${name}\n`);
    const { command, ok, error } = await receive();
    assert(command === name, 'unexpected fixture command reply');
    // The launcher emits only its sanitized FixtureError step in this field.
    if (ok !== true && typeof error === 'string') fixture_step = error;
    assert(ok === true, 'fixture command failed');
    fixture_command = undefined;
  };
  const quit = () => { if (!service.stdin.writableEnded) service.stdin.end('quit\n'); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, quit);
  try {
    step = 'fixture ready';
    const check_path = path => assert(isAbsolute(path) && realpathSync(path).startsWith(root + sep), 'fixture artifact in .local/client-sync');
    const ready = await receive();
    assert(ready?.ready === true, 'expected fixture ready reply');
    check_path(ready.config);
    assert((statSync(ready.config).mode & 0o777) === 0o600, 'fixture config mode 0600');
    const c = JSON.parse(readFileSync(ready.config, 'utf8'));
    const { annotation_ref: ref, event_ref, watch_ref, as_of_ms } = c;
    const api = (path, opts) => request_core(c, `${session(c)}/workspace${path}`, opts);
    const post = (operation, status) => api('/operations', { operation, status });
    const device = (name, action, data) => {
      assert(!service.stdin.writableEnded, 'fixture interrupted');
      const child = spawnSync(process.execPath, [import.meta.filename, '--device'], { cwd: repo, env, encoding: 'utf8',
        input: JSON.stringify({ file: join(run, `${name}.sqlite`), ref, action, ...data,
          ...(!['offline', 'rollback', 'read', 'save', 'replay'].includes(action) && { config: c }) }), timeout: 90_000, killSignal: 'SIGKILL' });
      if (action === 'offline') return assert(!child.error && child.signal === 'SIGKILL' && !child.stdout, 'post-commit process exit');
      assert(child.status === 0, `${name} ${action} process failed`);
      return JSON.parse(child.stdout);
    };
    const a = (action, data) => device('phone', action, data), b = (action, data) => device('desktop', action, data);
    const discussion = async () => (await request_core(c, `${session(c)}/messages?limit=50`)).messages.find(m => m.event_ref === event_ref)?.discussion;
    const watches = async index => (await api(`/watches?event_ref=${event_ref}&annotation_index=${index}`)).watches;
    check_path(c.db);
    using db = new DatabaseSync(c.db, { readOnly: true, timeout: 1000 });
    const counts = () => db.prepare(`SELECT (SELECT count(*) FROM inbox_events WHERE kind='user_message') user_message,
      (SELECT count(*) FROM proposals) proposals, (SELECT count(*) FROM order_attempts) order_attempts,
      (SELECT count(*) FROM orders) orders, (SELECT count(*) FROM jobs WHERE kind='submit_order') submit_order`).get();
    const watch_row = () => db.prepare('SELECT trigger_generation,intent_json FROM watches WHERE id=?').get(watch_ref);
    step = 'original discussion and Watch';
    const baseline = counts(), original = await discussion(), first = await watches(0), watch = first[0], watch_before = watch_row();
    assert.partialDeepStrictEqual(original, { instrument: 'ETH', interval: '1h', as_of_ms }, 'original chart context');
    assert([0, 1].every(i => original.annotations[i]?.kind === 'horizontal_line' && original.annotations[i].price === '3470.5'), 'two same-price submitted lines');
    assert(watch?.watch_ref === watch_ref && watch.status === 'active' && watch.price === '3470.5' && watch.direction === 'down', 'active downward Watch');
    const trigger = JSON.parse(watch_before.intent_json).trigger;
    assert.partialDeepStrictEqual(trigger, { instrument: 'ETH', kind: 'price_cross', price: '3470.5', direction: 'down', line: { event_ref, annotation_index: 0 } }, 'Watch source line');
    assert.deepEqual(await watches(1), [], 'same-price index 1 has no Watch');
    step = 'offline rollback and cold start';
    const phone = a('snapshot'), desktop = b('snapshot'), base = phone.item;
    assert.partialDeepStrictEqual(base, { revision: 7, value: { as_of_ms, submitted: trigger.line, annotation: original.annotations[0] } }, 'workspace base revision 7');
    assert.deepEqual(desktop.item, base, 'both devices start at revision 7');
    const operation = edit(ref, 7, with_price(base.value, '3450.5')), rolled_back = a('rollback', { operation });
    assert.deepEqual(a('read'), phone, 'cold start after rollback');
    a('offline', { operation });
    const restored = a('read');
    assert.partialDeepStrictEqual(restored, { pending_count: 1, pending: operation, item: { value: operation.value } }, 'cold start recovered the durable edit and operation');
    step = 'lost receipt and desktop delta';
    const sent = a('discard'), desktop8 = b('pull'), item8 = desktop8.item;
    assert(sent.posts === 1 && sent.pending_count === 1, 'phone still pending after its only POST');
    assert.partialDeepStrictEqual(item8, { op_id: operation.op_id, revision: 8, value: operation.value }, 'desktop received revision 8 and source');
    assert(desktop8.cursor > desktop.cursor && item8.cursor > desktop.cursor, 'desktop resumed from saved cursor');
    step = 'Core restart and duplicate delivery';
    await command('restart');
    const confirmed = a('confirm'), phone8 = a('pull');
    assert.partialDeepStrictEqual(confirmed, { item: item8, pending_count: 0 }, 'operation recovered by ID after Core restart');
    assert.deepEqual(a('pull', { after: restored.cursor }), phone8, 'duplicate delta leaves phone unchanged');
    assert.deepEqual((await post(operation)).item, item8, 'same-body retry returns original item');
    assert.equal((await post({ ...operation, value: base.value }, 409)).error?.code, 'OP_ID_CONFLICT', 'changed body cannot reuse operation ID');
    const delta = await api(`/changes?after=${desktop.cursor}`);
    assert.deepEqual(delta.changes.filter(item => item.annotation_ref === ref), [item8], 'exactly one revision in server history');
    step = 'competing revision 8, tombstone and compensation';
    const other = randomUUID(), data = { ref: other }, { submitted, source, ...value } = base.value;
    for (const [rev, p] of ['3470.5', '3471.5', '3472.5', '3473.5', '3474.5', '3475.5', '3470.5'].entries()) {
      await post(edit(other, rev, with_price(value, p)));
    }
    a('pull', data); b('pull', data);
    const local_edit = edit(other, 7, with_price(value, '3450.5')), remote_edit = edit(other, 7, with_price(value, '3460'));
    a('save', { ...data, operation: local_edit }); b('save', { ...data, operation: remote_edit });
    const remote = b('submit', data).item;
    assert(remote.op_id === remote_edit.op_id && remote.revision === 8 && price(remote) === '3460', 'competing revision 8 committed');
    a('conflict', { ...data, winner: remote });
    assert.partialDeepStrictEqual(a('read', data), { pending: local_edit, conflict: remote, item: { value: local_edit.value } }, 'conflict retains both edits after reopen');
    const stale = await api(`/changes?after=${desktop8.cursor}`);
    assert(stale.changes.some(item => item.op_id === remote.op_id), 'captured pre-delete delta');
    const deletion = edit(other, 8), { item: tombstone } = await post(deletion);
    assert(tombstone.deleted && tombstone.revision === 9 && tombstone.op_id === deletion.op_id, 'revision 9 tombstone');
    assert.deepEqual(b('pull', data).item, tombstone, 'desktop applied tombstone');
    assert.deepEqual(b('replay', { ...data, page: stale }).item, tombstone, 'stale delta cannot resurrect tombstone');
    const undo = edit(other, 9, remote.value), { item: compensation } = await post(undo);
    assert(compensation.op_id === undo.op_id && compensation.revision === 10 && !compensation.deleted, 'undo is a new revision');
    assert.deepEqual(b('pull', data).item, { ...compensation, value: remote.value }, 'desktop received the pre-delete value');
    step = 'history, crossing and revocation';
    assert.deepEqual(await discussion(), original, 'discussion unchanged after edits');
    assert.deepEqual(await watches(0), first, 'Watch unchanged before crossing');
    assert.deepEqual(counts(), baseline, 'no chat or trading writes before crossing');
    await command('cross');
    const { follow_up } = await request_core(c, `${session(c)}?limit=100`);
    const row = follow_up.find(row => row.event?.kind === 'market_observation' && row.event.checks?.some(check => check.watch_ref === watch_ref && check.disposition === 'triggered'));
    const check = row?.event.checks.find(check => check.watch_ref === watch_ref && check.disposition === 'triggered');
    assert(row?.message_ref, 'published Watch follow-up');
    assert.partialDeepStrictEqual(check, { trigger, previous: { price: '3480' }, sample: { kind: 'best_bid', instrument: 'ETH', price: '3460' } }, 'published bid crossing at original trigger');
    const receipt = db.prepare("SELECT id FROM context_records WHERE id=? AND session_id=? AND kind='receipt' AND source='core:market-watch'").get(check.record_ref, c.session_ref);
    assert(receipt && watch_row().trigger_generation === watch_before.trigger_generation + 1, 'persisted Watch firing');
    assert.deepEqual(await discussion(), original, 'old client can still read the original discussion');
    await command('revoke');
    const denied = { status: [401, 403] };
    const revoked = [await api('', denied), await request_core(c, `${session(c)}/messages?limit=50`, denied)];
    const final_counts = counts();
    assert.deepEqual(final_counts, baseline, 'no chat or trading writes');
    return { ok: true, client_script: { previews: rolled_back.previews, save_intents: rolled_back.save_intents,
      preview_posts: rolled_back.posts, rollback_pending: rolled_back.pending_count, cold_start_op_id: restored.pending.op_id,
      posts_before_confirmation: sent.posts, desktop_cursor: [desktop.cursor, desktop8.cursor], conflict: [local_edit.op_id, remote.op_id] },
    core: { revision: item8.revision, price: price(item8), tombstone: tombstone.revision, compensation: compensation.revision,
      watch: { watch_ref, revision: watch.revision, threshold: watch.price, line_index: check.trigger.line.annotation_index,
        bids: [check.previous.price, check.sample.price], trigger_revision: check.watch_revision, message_ref: row.message_ref, receipt_ref: receipt.id },
      sqlite_delta: Object.fromEntries(Object.keys(baseline).map(key => [key, final_counts[key] - baseline[key]])), revoked },
    device_screens: 'not_observed' };
  } finally {
    quit();
    if (!await Promise.race([closed, delay(8_000, null, { ref: false })])) {
      try { process.kill(-service.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await closed;
    }
  }
}

try {
  const worker = process.argv[2] === '--device';
  console.log(JSON.stringify(worker ? await run_device(JSON.parse(readFileSync(0, 'utf8'))) : await verify()));
} catch (error) {
  const check = error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : undefined;
  console.log(JSON.stringify({ ok: false, step, command: fixture_command, fixture_step, check }));
  process.exitCode = 1;
}
