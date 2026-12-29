// After cargo build --locked --features progress-replay,replay-gpu --example window
// From desktop: mise exec -- node --import tsx scripts/replay-plans.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {create_core_fixture_for_tests, wait_for_for_tests} from '../../tests/scenarios/core-fixture.ts';

test('Metal plan editor and sealed decisions on isolated HTTP Core', {timeout:90000}, async t => {
  const core = await create_core_fixture_for_tests(t);
  await core.start();
  const root = await mkdtemp(resolve('target/plans-'));
  console.log(root);
  const api = async (path, body) => {
    const r = await core.api('/v1/sessions' + path, body && {method:'POST', id:randomUUID(), body});
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };
  const {session_ref} = await api('', {name:'回撤计划 · 隔离验证'});
  const base = '/' + session_ref;
  const first = {trading_logic:'趋势回撤', entry_exit_conditions:'收回前低入场，跌破退出', position_management:'分批建仓'};
  const stale = await api(base, {kind:'system_version', content:{...first,trading_logic:'备选逻辑'}});
  assert.deepEqual((await api(base+'/plans')).plans.map(p=>p.view_ref), [stale.approve.args.view_ref]);
  const frames = resolve(root,'frames');
  const child = spawn('target/debug/examples/window',['--watch','--gpu',frames,'--stdin'],{
    stdio:['pipe','inherit','inherit'], env:{HOME:root, PATH:process.env.PATH, API_PORT:String(core.port),API_AUTH_TOKEN:core.token,
      HRAFN_DESKTOP_SESSIONS:session_ref,HRAFN_DESKTOP_BACKGROUND:'1',HRAFN_DESKTOP_STATE_DIR:root},
  });
  const exit = once(child,'exit');
  t.after(()=>child.kill());
  const shot = async (name,...commands) => {
    child.stdin.write([...commands,'wait,450','shot,'+name,''].join('\n'));
    await wait_for_for_tests(()=>child.exitCode!==null || existsSync(resolve(frames,name+'.png')),12000);
    assert.equal(child.exitCode,null,name);
  };
  const edit = (i,text) => ['button,plan-field-'+i,'key,cmd-a','commit,'+text,'wait,100'];
  await shot('initial','wait,1200','button,workspace-more','wait,220','button,session-plans');
  await shot('editor','button,plan-edit',...Object.values(first).flatMap((text,i)=>edit(i,text)),'no-button,plan-approve');
  await shot('presented','button,plan-present');
  assert.equal((await api(base)).version_ref,null);
  assert.equal((await api(base+'/plans')).plans.length,2);
  await shot('confirmed','button,plan-approve');
  const v1 = (await api(base)).versions[0];
  assert.deepEqual(v1.content,first);
  await shot('stale','button,plan-view-1','wait,450','no-button,plan-approve');
  const refused = await api(base,stale.approve);
  assert.equal(refused.reason,'version_changed');
  const db = new DatabaseSync(core.db);
  t.after(()=>db.close());
  const episode = randomUUID();
  const record = db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at) VALUES (?,?,?,'{}','synthetic',1,'{}',1,?)`);
  record.run('opened','attribution',session_ref,Date.now());
  record.run('ended','receipt',session_ref,Date.now());
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,'ended','opened','ended',?,?
    FROM trading_sessions WHERE id=?`).run(episode,Date.now(),Date.now(),session_ref);
  await shot('revision','button,plan-back','wait,450','button,plan-edit',...edit(2,'分两批，失效退出'),'button,plan-basis-0');
  await shot('revision-review','button,plan-present');
  assert.equal((await api(base)).version_ref,v1.version_ref);
  await shot('diff','button,plan-approve','wait,500','button,plan-compare-1');
  const history = await api(base);
  assert.deepEqual(history.versions.map(v=>v.content),[first,{...first,position_management:'分两批，失效退出'}]);
  assert.equal(history.episodes[0].pinned_version_ref,v1.version_ref);
  assert.equal(history.version_ref,history.versions[1].version_ref);
  await shot('arrangement','button,plan-arrange',...edit(0,'等待回撤'),...edit(1,'保留资金'),...edit(2,'突破失效'),'button,plan-present');
  await shot('deferred','button,plan-defer');
  assert.equal((await api(base+'/plans')).plans[0].status,'deferred');
  await shot('rejected','button,plan-view-0','wait,500','button,plan-reject');
  const plans = (await api(base+'/plans')).plans;
  assert.equal(plans[0].status,'rejected');
  assert.equal((await api(base)).version_ref,history.version_ref);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_items WHERE kind NOT IN ('system_version','arrangement')").get().n,0);
  child.stdin.end();
  assert.equal((await exit)[0],0);
  const frame = name=>readFile(resolve(frames,name+'.png'));
  assert(!(await frame('confirmed')).equals(await frame('diff')));
  const receipts = db.prepare(`SELECT processing_json->'$.result' result FROM inbox_events WHERE processing_json->>'$.kind'='session_command' ORDER BY seq`).all().map(r=>JSON.parse(r.result));
  await writeFile(resolve(root,'receipts.json'),JSON.stringify({receipts,plans,versions:history.versions,episodes:history.episodes},null,2));
  console.log(receipts.map(r=>r.reason??r.state), 'pinned v1, current v2, no trading items');
});
