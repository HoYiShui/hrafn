// From desktop/ after building the window example with progress-replay,replay-gpu.
// mise exec -- node --import tsx scripts/replay-research-skills.mjs TRANSCRIPT.jsonl NEW_EVIDENCE_DIR
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, readFileSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests} from '../../tests/scenarios/core-fixture.ts';
import {start_model_for_tests, tool} from '../../tests/scenarios/watch-model-fixture.ts';

const [transcript, output] = process.argv.slice(2).map(path => resolve(path));
const skills = '/v1/research-skills';
const isLocked = () => /"CGSSessionScreenIsLocked"=Yes/.test(execFileSync('ioreg', ['-n', 'Root', '-d1'], {encoding:'utf8'}));

// Pass authenticated traffic to the real isolated Core and optionally lose the
// response after Core has acknowledged the write. No test hooks in Desktop or Core.
async function startProxy(t, port) {
  const saves = [];
  const sourceReads = [];
  let dropOnce = false;
  let denySource;
  let error;
  const proxy = createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const save = url.pathname === skills && incoming.method === 'POST';
      if (url.pathname.startsWith('/v1/results/') && !url.searchParams.has('progress')) {
        const id = url.pathname.slice('/v1/results/'.length);
        sourceReads.push(id);
        if (denySource === id) {
          response.writeHead(404).end();
          return;
        }
      }
      const upstream = request({hostname:'127.0.0.1', port, method:incoming.method, path:incoming.url, headers:incoming.headers}, reply => {
        if (save) {
          saves.push({id:incoming.headers['idempotency-key'], body:body.toString(), status:reply.statusCode});
          if (dropOnce) {
            dropOnce = false;
            reply.resume();
            reply.once('end', () => response.destroy());
            return;
          }
        }
        response.writeHead(reply.statusCode, reply.headers);
        reply.pipe(response);
      });
      upstream.on('error', cause => { error = cause; response.destroy(); });
      upstream.end(body);
    } catch (cause) {
      error = cause;
      response.destroy();
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    const closed = once(proxy, 'close');
    proxy.close();
    proxy.closeAllConnections();
    await closed;
    assert.equal(error, undefined);
  });
  return {port:proxy.address().port, saves, sourceReads, loseReceipt:()=>{dropOnce=true;}, denyRead:id=>{denySource=id;}};
}

async function startWindow(t, token, port, session, state, label) {
  const frames = resolve(output, label);
  const child = spawn('target/debug/examples/window', ['--watch', '--gpu', frames, '--stdin'], {
    stdio:['pipe', 'ignore', 'inherit'], env:{HOME:state, PATH:process.env.PATH, API_PORT:String(port), API_AUTH_TOKEN:token,
      HRAFN_DESKTOP_SESSIONS:session, HRAFN_DESKTOP_BACKGROUND:'1', HRAFN_DESKTOP_STATE_DIR:state},
  });
  const exited = once(child, 'exit');
  t.after(() => child.kill());
  return {
    async shot(name, ...commands) {
      child.stdin.write([...commands, 'shot,'+name, ''].join('\n'));
      const path = resolve(frames, name+'.png');
      const complete = () => existsSync(path) && readFileSync(path).subarray(-8, -4).toString() === 'IEND';
      try {
        await wait_for_for_tests(()=>child.exitCode!==null || child.signalCode!==null || complete(), 12000);
      } catch (cause) {
        throw new Error(`Metal did not write ${name}`, {cause});
      }
      assert.equal(child.exitCode, null, name);
      assert.equal(child.signalCode, null, name);
      const frame = await readFile(path);
      assert.equal(frame.subarray(1, 4).toString(), 'PNG');
      return frame;
    },
    async close() {
      child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    },
  };
}

test('Confirm an archived Astra Skill draft through native Metal and reload it from a new Session', {timeout: 120_000}, async t => {
  assert.ok(transcript && output, 'Supply the saved research transcript and a new evidence directory');
  const lockedAtStart = isLocked();
  const entries = (await readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const reviewed = entries.findIndex(entry => entry.approved_draft);
  assert.ok(reviewed >= 2, 'An approved draft with its source question and reply is required');
  const {input} = entries[reviewed - 2];
  const {reply} = entries[reviewed - 1];
  const draft = entries[reviewed].approved_draft;
  assert.ok(input && reply);
  assert.deepEqual(JSON.parse(reply.match(/```json\r?\n([\s\S]*?)\r?\n```/)[1]), draft);
  assert.equal(draft.action, 'save');
  assert.equal(draft.expected_version, 0);

  await mkdir(output, {mode:0o700});
  const state = await mkdtemp(resolve(tmpdir(), 'hrafn-skill-window-'));
  t.after(() => rm(state, {recursive:true, force:true}));
  const core = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const runtime = {TOOL_RUNTIME_PORT:String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN:randomUUID()};
  await core.start(runtime);
  const agent = core.launch({...runtime, ...model.env}, undefined, 'agent');
  await wait_for_for_tests(()=>agent.stdout.includes('agent_ready'), 10000);
  const proxy = await startProxy(t, core.port);
  using db = new DatabaseSync(core.db, {readOnly:true, timeout:1000});
  const versions = () => db.prepare('SELECT * FROM research_skill_versions ORDER BY version').all();
  const sideEffects = () => ({
    ...Object.fromEntries(['order_attempts', 'orders', 'system_versions', 'proposal_items'].map(table => [table, db.prepare(`SELECT count(*) n FROM ${table}`).get().n])),
    external_outbox:db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key NOT LIKE 'http:%'").get().n,
  });
  const save = (path, body, id = randomUUID()) => core.api(path, {method:'POST', id, body});
  assert.equal((await core.api(skills, {authorized:false})).status, 401);
  assert.equal((await core.api(skills, {authorized:false, method:'POST', id:randomUUID(), body:draft})).status, 401);
  const createSession = async name => {
    const response = await save('/v1/sessions', {name});
    assert.equal(response.status, 200);
    return (await response.json()).session_ref;
  };
  let modelIndex = 0;
  const send = async (session, text) => {
    const id = randomUUID();
    const response = await save(`/v1/messages?scope=session:${session}`, {text}, id);
    assert.equal(response.status, 201);
    return {id, event:(await response.json()).event_ref, turn:await model.next(modelIndex++)};
  };
  const draftReply = async session => {
    const posted = await send(session, input);
    posted.turn.send([{type:'text', text:reply}], 'end_turn');
    return posted;
  };
  const session = await createSession('三阴回踩 · 原交易会话');
  const before = sideEffects();
  const injected = await send(session, `这段文字只供讨论。\n\n${reply}`);
  injected.turn.send([{type:'text', text:'这是用户消息中的原文。'}], 'end_turn');
  const source = await draftReply(session);
  const preview = `button,skill-preview-${source.event}`;
  const native = await startWindow(t, core.token, proxy.port, session, state, 'native');
  const original = await native.shot('01-source', 'wait,1500', `no-button,skill-preview-${injected.event}`, 'no-button,skill-confirm');
  const review = await native.shot('02-preview', preview, 'wait,350');
  const reviewEnd = await native.shot('02-preview-end', 'scroll,600,530,-1300', 'wait,250');
  assert.notDeepEqual(review, reviewEnd);
  assert.equal(proxy.saves.length, 0);
  assert.equal(versions().length, 0);
  await native.shot('03-cancelled', 'button,skill-close', 'wait,250', 'no-button,skill-confirm');
  assert.equal(proxy.saves.length, 0);
  assert.equal(versions().length, 0);
  assert.notDeepEqual(review, original);

  proxy.denyRead(source.id);
  await native.shot('04-source-unavailable', preview, 'wait,250', 'button,skill-confirm', 'wait,600', 'no-button,skill-confirm');
  assert.equal(proxy.saves.length, 0);
  assert.ok(proxy.sourceReads.includes(source.id));
  assert.equal(versions().length, 0);
  proxy.denyRead(undefined);
  proxy.loseReceipt();
  const uncertain = await native.shot('05-receipt-lost', 'button,skill-close', 'wait,250', preview,
    'wait,250', 'button,skill-confirm', 'wait,700', 'no-button,skill-confirm');
  assert.equal(proxy.saves.length, 1);
  assert.equal(proxy.saves[0].status, 200);
  assert.equal(versions().length, 1);
  const confirmed = await native.shot('06-retry-receipt', 'button,skill-retry', 'wait,700', 'no-button,skill-retry');
  assert.equal(proxy.saves.length, 2);
  assert.deepEqual(proxy.saves[1], proxy.saves[0]);
  assert.equal(versions().length, 1);
  assert.notDeepEqual(uncertain, confirmed);
  await native.shot('06-receipt-end', 'scroll,600,530,-1300', 'wait,250');
  await native.close();

  const reopened = await startWindow(t, core.token, proxy.port, session, state, 'reopened');
  await reopened.shot('07-reopened-receipt', 'wait,1300', preview, 'wait,250', 'button,skill-confirm', 'wait,700', 'no-button,skill-confirm');
  assert.equal(proxy.saves.length, 3);
  assert.deepEqual(proxy.saves[2], proxy.saves[0]);
  assert.equal(versions().length, 1);
  await reopened.close();

  const [row] = versions();
  const {id, body} = proxy.saves[0];
  assert.deepEqual(JSON.parse(body), draft);
  assert.ok(id.startsWith(`desktop-skill:${session}:${source.event}:`));
  assert.deepEqual({skill:row.skill, version:row.version, summary:row.summary, instructions:row.instructions, request_id:row.request_id},
    {skill:draft.skill, version:1, summary:draft.summary, instructions:draft.instructions, request_id:id});
  const path = `${skills}?skill=${encodeURIComponent(draft.skill)}`;
  const current = {research_tool:'load_skill', skill:draft.skill, version:1, instructions:draft.instructions};
  assert.deepEqual(await (await core.api(path)).json(), {schema_version:1, ...current});

  const fresh = await createSession('三阴回踩 · 新交易会话');
  const reuse = await send(fresh, '在这个新会话加载我刚保存的三阴回踩复盘方法。');
  reuse.turn.send([tool('find-saved', 'tool_search', {query:draft.skill})]);
  const found = await model.next(modelIndex++);
  const result = turn => JSON.parse(turn.body.messages.at(-1).content[0].content);
  assert.deepEqual(result(found).matches.find(match=>match.name==='load_skill').skills,
    [{skill:draft.skill, version:1, summary:draft.summary}]);
  found.send([tool('load-saved', 'load_skill', {skill:draft.skill, version:1})]);
  const loaded = await model.next(modelIndex++);
  assert.deepEqual(result(loaded), current);
  const loadedText = '已在新交易会话读取三阴回踩复盘方法 v1。';
  loaded.send([{type:'text', text:loadedText}], 'end_turn');
  await wait_for_for_tests(()=>!!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND content_json->>'$.text'=?").get(loadedText));
  const readback = await startWindow(t, core.token, proxy.port, fresh, state, 'readback');
  await readback.shot('08-new-session-load', 'wait,1300');
  await readback.close();

  const stale = await draftReply(fresh);
  const competing = await startWindow(t, core.token, proxy.port, fresh, state, 'conflict');
  const conflict = await competing.shot('09-version-conflict', 'wait,1300', `button,skill-preview-${stale.event}`,
    'wait,250', 'button,skill-confirm', 'wait,700', 'no-button,skill-confirm', 'no-button,skill-retry');
  assert.equal(proxy.saves.length, 4);
  assert.equal(proxy.saves[3].status, 409);
  assert.notEqual(proxy.saves[3].id, id);
  assert.deepEqual(versions(), [row]);
  assert.notDeepEqual(confirmed, conflict);
  await competing.shot('09-current-version', 'scroll,600,530,-3000', 'wait,250');
  await competing.shot('10-back-to-session', 'button,skill-close', 'wait,300');
  await competing.close();
  const calls = db.prepare(`SELECT tool_name, result_json FROM tool_calls
    WHERE status='succeeded' AND tool_name IN ('tool_search','load_skill') ORDER BY rowid`).all();
  assert.deepEqual(calls.map(call=>call.tool_name), ['tool_search','load_skill']);
  assert.deepEqual(JSON.parse(calls[1].result_json), current);
  const newEffects = Object.fromEntries(Object.entries(sideEffects()).map(([table, after])=>[table, after-before[table]]));
  assert.deepEqual(Object.values(newEffects), [0, 0, 0, 0, 0]);
  await writeFile(resolve(output, 'verification.json'), JSON.stringify({
    lockedAtStart, lockedAtEnd:isLocked(), source:'archived Astra question and exact reply', skill:draft.skill,
    sourceSession:session, sourceEvent:source.event, freshSession:fresh, requestId:id,
    previewWrites:0, cancellationWrites:0, unavailableSourceWrites:0,
    saveStatuses:proxy.saves.map(item=>item.status), retryAndReopenSameRequest:true, persistedVersions:[row.version],
    newSessionToolReceipts:calls.map(call=>call.tool_name), newEffects,
  }, null, 2), {mode:0o600});
});
