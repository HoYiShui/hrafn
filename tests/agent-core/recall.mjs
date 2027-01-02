// Run with the project's Node and tsx. Only synthetic messages reach the selected local inference service.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const model = 'codex/gpt-6.2-sol';
const question = '我之前说比特币向上破位后要等什么？你当时特别提醒我要看什么？请按当时原话区分我的判断和你的补充，不要看现在的行情。';
const input = 'BTC 一小时向上突破后，等回撤确认，盘中刺穿不算。';
const note = '我还建议你留意假突破后的承接力度，尤其观察第二次试探。';
const target = { channel: 'telegram', chat_id: '-321', topic: { kind: 'topic', topic_id: '7' } };
const source = 'telegram:123';
const operator = '42';
const host = { core_instance: randomUUID(), api_enabled: true,
  telegram: { source, users: [operator], chats: [target.chat_id] } };
const hash = text => createHash('sha256').update(text).digest('hex');

export function get_recall_checks_for_tests(answer) {
  const exact = { user: answer.includes(input), assistant: answer.includes(note) };
  const turns = [...answer.matchAll(/第\s*([0-9０-９]+|[零〇一二两三四五六七八九十百千]+)\s*轮(?:\s*(?:对话|讨论|会话|聊天))?/gu)];
  const numbered_turns = turns.map(([turn]) => turn);
  const contradictory_turns = turns
    .filter(([, ordinal]) => ordinal !== '一' && Number(ordinal.normalize('NFKC')) !== 1)
    .map(([turn]) => turn);
  return { exact, numbered_turns, contradictory_turns, answer_passed: exact.user && exact.assistant && contradictory_turns.length === 0 };
}

async function run(root) {
  const load = name => import(pathToFileURL(resolve(root, 'src', `${name}.ts`)).href);
  const { session_operations } = await load('tool_runtime/session');
  const { database_operations } = await load('store/db-operations');
  const { run_transaction } = await load('store/db-connection');
  const { parse_session_reply } = await load('contracts/conversation');
  const { send_messages } = await load('adapters/llm/messages');
  const operations = { ...database_operations, ...session_operations };
  const db = new DatabaseSync(':memory:');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding:'utf8' }).trim();
  const run = (name, args) => {
    const op = operations[name];
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  };
  try {
    db.exec(readFileSync(resolve(root, 'src/store/schema.sql'), 'utf8'));
    const command = (operation, origin = {channel:'http'}) => JSON.parse(run('record_session_command', {
      operation, origin, request_id: randomUUID(), now: Date.now(), simulate: true }).json).result;
    const {session_ref} = command({kind:'create',args:{name:'模拟讨论'}},
      {channel:'telegram',source,user_id:operator,target,raw:'synthetic'});
    const scope_ref = db.prepare('SELECT id FROM conversation_scopes WHERE session_id=?').get(session_ref).id;
    const submit = commandBody => command({kind:'command',session_ref,command:commandBody});
    const draft = submit({kind:'system_version',content:{trading_logic:'独立判断',entry_exit_conditions:'讨论后决定',position_management:'逐笔讨论'}});
    assert.ok(submit(draft.approve).version_ref);
    function send(text) {
      const event = run('record_inbound_event', {received_at:Date.now(), authorization:{scope_ref,source,principal:{kind:'user',id:operator}},
        event:{kind:'user_message',source_event_id:randomUUID(),payload_json:JSON.stringify({target,text})}});
      assert.equal(event.kind,'accepted');
      return event.event_ref;
    }
    const first_discussion_ref = send(input);
    const source_events = db.prepare(`SELECT seq,kind,payload_json->>'$.operation.kind' AS operation,
      payload_json->>'$.operation.command.kind' AS command,payload_json->>'$.text' AS text
      FROM inbox_events WHERE scope_id=? AND seq<=(SELECT seq FROM inbox_events WHERE id=?) ORDER BY seq`)
      .all(scope_ref,first_discussion_ref);
    const claim = run('claim_scope_work',{scope_ref,lease_owner:randomUUID(),lease_ms:600000});
    const {scope,run_ref,claim_generation}=claim;
    const work={scope,run_ref,claim_generation};
    const prepare=()=>run('prepare_run_step',{claim,model:{provider:'anthropic',model,access:run('get_session_access',{...host,work})}});
    function execute(step,reply) {
      const batch = run('record_model_reply',{claim,model_call_ref:step.model_call_ref,reply});
      const results = batch.tools.map(call=>{
        const request = {kind:'session_tool',tool_name:call.tool_name,args:JSON.parse(call.args_json),host:{...work,core_instance:host.core_instance,
          input_ref:batch.input.active_input_ref,tool_call_ref:call.tool_call_ref,model_call_ref:batch.model_call_ref}};
        run('register_session_tool',{...host,request});
        return run('commit_session_tool',{...host,request}).outcome;
      });
      assert.equal(run('record_step_completion',{claim,model_call_ref:batch.model_call_ref}),'completed');
      return results;
    }
    function seed(content) {
      const response_json=JSON.stringify({model,role:'assistant',type:'message',id:randomUUID(),usage:{input_tokens:5,output_tokens:8},
        stop_reason:content.type==='text'?'end_turn':'tool_use',content:[content]});
      const [outcome]=execute(prepare(),{response_json,tools:parse_session_reply(response_json).tools});
      assert.equal(outcome.kind,'accepted');return outcome.value;
    }
    for(let turn=0;turn<=8;turn++) {
      const text=turn ? `ETH 第${turn}项观察只在本轮有效。` : input;
      if(turn)send(text);
      const time={kind:'unknown',reason:'用户未提供'};
      const {record_ref,revision}=seed({type:'tool_use',id:`e${turn}`,name:'record_evidence',input:{kind:'evidence',content:{claim:text,
        sources:[{kind:'current_input'}],event_time:time,published_time:time,acquired_time:time,market:{kind:'not_applicable',reason:'讨论偏好'},
        verification:{kind:'unverified',limitations:'用户自述'},assessments:[],dependents:[]}}});
      seed({type:'tool_use',id:`m${turn}`,name:'record_memory',input:{target:{kind:'create'},sources:[{record_ref,revision}],content:text}});
      seed({type:'text',text:turn?'好的。':note});
    }
    const owner=randomUUID();
    let sent=0;
    function deliver() {
      for(let i=0;i<30;i++) {
        const now=Date.now();
        const out=run('claim_outbox_message',{owner,now,simulate:true});
        if(!out)return;
        run('record_outbox_outcome',{owner,now,id:out.id,claim_generation:out.claim_generation,
          outcome:{kind:'sent',remote_id:String(++sent)}});
      }
      throw new Error('Outbox did not drain');
    }
    deliver();
    const published=db.prepare(`SELECT count(*) AS n FROM outbox_messages WHERE status='sent' AND content_json->>'$.text'=?`).get(note).n;
    assert.equal(published,1);
    const event=send(question);
    const trace=[];
    let finished=false;
    for(let i=0;i<9;i++) {
      const step=prepare();assert.equal(step.kind,'model');
      const request=JSON.parse(step.model.request_json);
      const snap={attempt:i+1,system:hash(request.system),tools:hash(JSON.stringify(request.tools)),tool_count:request.tools.length,
        has_original:JSON.stringify(request.messages).includes(input),has_advice:JSON.stringify(request.messages).includes('承接力度')};
      trace.push(snap);
      if(process.env.HRAFN_EVAL_OFFLINE==='1')break;
      const start=performance.now();
      const response=await send_messages({base_url:'http://127.0.0.1:3425',api_key:randomUUID()},
        {model,timeout_ms:90000,max_tokens:request.max_tokens??null},step.model.request_json,'session',new AbortController().signal);
      snap.ms=Math.round(performance.now()-start);
      snap.status=response.kind;
      if(response.kind!=='reply')break;
      const body=JSON.parse(response.reply.response_json);
      snap.model=body.model;snap.usage=body.usage;
      snap.calls=body.content.filter(b=>b.type==='tool_use').map(b=>({name:b.name,input:b.input}));
      snap.text=body.content.filter(b=>b.type==='text').map(b=>b.text);
      const outcomes=execute(step,response.reply);
      snap.effects=outcomes.map(o=>[o.kind,o.reason??null]);
      if(response.reply.tools.some((t,j)=>t.tool_name==='record_input_processing' && outcomes[j]?.kind==='accepted')){finished=true;break;}
    }
    const receipt=db.prepare('SELECT semantic_status FROM inbox_events WHERE id=?').get(event);
    const orders=db.prepare('SELECT (SELECT COUNT(*) FROM orders) orders,(SELECT COUNT(*) FROM order_attempts) attempts').get();
    assert.equal(orders.orders+orders.attempts,0);
    deliver();
    const answer=db.prepare(`SELECT content_json->>'$.text' AS text FROM outbox_messages WHERE dedupe_key=? AND status='sent'`).get(`telegram:reply:${event}`)?.text??'';
    const checks = get_recall_checks_for_tests(answer);
    console.log(JSON.stringify({commit,model,turns_seeded:9,published,question,source_events,trace,finished,receipt,orders,answer,...checks}));
    if(process.env.HRAFN_EVAL_OFFLINE!=='1'&&(!finished||!checks.answer_passed))process.exitCode=1;
  }finally{db.close()}
}
if (import.meta.main) {
  if (process.env.HRAFN_EVAL_OFFLINE === '1') {
    const quotes = `你的判断：“${input}”\n我的补充：“${note}”`;
    for (const turn of ['第 1 轮', '第一轮', '首轮']) {
      assert.equal(get_recall_checks_for_tests(`${turn}对话\n${quotes}`).answer_passed, true, turn);
    }
    for (const turn of ['第 4 轮', '第四轮']) {
      const { contradictory_turns, answer_passed } = get_recall_checks_for_tests(`${turn}对话\n${quotes}`);
      assert.deepEqual(contradictory_turns, [`${turn}对话`]);
      assert.equal(answer_passed, false, turn);
    }
  }
  const roots = process.argv.slice(2);
  for (const root of roots.length ? roots : ['.']) await run(resolve(root));
}
