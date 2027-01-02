// The C.1 fault controls are available on stdin only. Core retains all authentication checks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

process.umask(0o077);
const child = spawn(process.execPath, ['--import', 'tsx', 'ops/client-sync.ts', 'serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
const finished = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const stdin = createInterface({ input: process.stdin });
const emit = data => console.log(JSON.stringify({ at: Date.now(), ...data }));
const stop = () => { stdin.close(); if (!child.stdin.writableEnded) child.stdin.end('quit\n'); };
child.once('exit', () => stdin.close());
child.stdin.on('error', () => stdin.close());
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const host = '127.0.0.1';
let config_path, db, server;
try {
  const first = await lines.next();
  if (first.done) throw new Error('No ready event');
  const ready = JSON.parse(first.value);
  if (!ready.ready) throw new Error('Core unavailable');
  const read_config = () => JSON.parse(readFileSync(ready.config, 'utf8'));
  const original = read_config();
  const path = `/v1/sessions/${original.session_ref}/workspace`;
  config_path = join(dirname(ready.config), 'joint.json');
  db = new DatabaseSync(original.db, { readOnly: true, timeout: 1000 });
  function get_facts() {
    const row = db.prepare(`SELECT count(*) AS commits, max(revision) AS revision FROM workspace_operations
      WHERE session_id=? AND annotation_ref=?`).get(original.session_ref, original.annotation_ref);
    const item = db.prepare(`SELECT op_id,cursor,value_json->>'$.annotation.price' AS price FROM workspace_operations
      WHERE session_id=? AND annotation_ref=? ORDER BY revision DESC LIMIT 1`).get(original.session_ref, original.annotation_ref);
    const watch = db.prepare(`SELECT id,revision,status,trigger_generation,intent_json->>'$.trigger.price' AS price,
      intent_json->>'$.trigger.line.event_ref' AS event_ref,intent_json->>'$.trigger.line.annotation_index' AS annotation_index
      FROM watches WHERE id=?`).get(original.watch_ref);
    const counts = db.prepare(`SELECT (SELECT count(*) FROM workspace_operations) AS operations,
      (SELECT count(*) FROM inbox_events WHERE kind='user_message') AS messages,
      (SELECT count(*) FROM outbox_messages WHERE dedupe_key LIKE 'http:reply:%') AS replies,
      (SELECT count(*) FROM proposals) AS proposals, (SELECT count(*) FROM order_attempts) AS attempts,
      (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM jobs WHERE kind='submit_order') AS submissions`).get();
    return { ...row, ...item, watch, counts };
  }
  let offline = false, armed;
  server = createServer((req, res) => {
    const client = ['desktop-16', 'ios-17'].includes(req.headers['x-client-id']) ? req.headers['x-client-id'] : 'unknown';
    if (offline && client === 'ios-17') { emit({ client, offline, method: req.method }); res.destroy(); return; }
    const operation = req.method === 'POST' && req.url === `${path}/operations`;
    const headers = { ...req.headers, host: `${host}:${original.port}` };
    if (req.headersDistinct.authorization?.length !== 1) delete headers.authorization;
    const upstream = request({ hostname: host, port: original.port, path: req.url, method: req.method, headers }, response => {
      const status = response.statusCode;
      if (!operation || status !== 200) {
        if (req.url.startsWith(path)) {
          const suffix = req.url.slice(path.length);
          const after = /^\/changes\?after=(\d{1,16})$/.exec(suffix)?.[1];
          const op_id = /^\/operations\/([0-9a-f-]{36})$/i.exec(suffix)?.[1];
          const resource = /^\/(changes|operations|watches)(?:[/?]|$)/.exec(suffix)?.[1] ?? (suffix ? 'unknown' : 'snapshot');
          emit({ client, method: req.method, status, resource, after, op_id });
        }
        res.writeHead(status, response.headers);
        response.pipe(res);
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        const { item } = JSON.parse(body.toString());
        const drop = client === 'ios-17' && armed === item.op_id && item.annotation_ref === original.annotation_ref
          && item.revision === 8 && item.value?.annotation.price === '3450.5';
        if (drop) armed = undefined;
        emit({ client, method: req.method, status, op_id: item.op_id, revision: item.revision, dropped: drop, facts: get_facts() });
        if (drop) res.destroy();
        else { res.writeHead(status, response.headers); res.end(body); }
      });
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
  });
  server.listen(0, host);
  await once(server, 'listening');
  function publish_config() {
    writeFileSync(`${config_path}.new`, JSON.stringify({ ...read_config(), port: server.address().port }), { flag: 'wx', mode: 0o600 });
    renameSync(`${config_path}.new`, config_path);
  }
  publish_config();
  emit({ ready: true, config: config_path, facts: get_facts() });
  for await (const line of stdin) {
    const [command, id] = line.trim().split(/\s+/);
    if (command === 'quit') break;
    if (command === 'offline') offline = true;
    else if (command === 'online') offline = false;
    else if (command === 'drop' && /^[a-f0-9-]{36}$/.test(id)) armed = id;
    else if (['cross', 'restart', 'revoke'].includes(command)) {
      child.stdin.write(`${command}\n`);
      const next = await lines.next();
      if (next.done) break;
      const result = JSON.parse(next.value);
      if (result.ok && command === 'revoke') publish_config();
      emit({ ...result, facts: get_facts() });
      continue;
    } else if (command !== 'facts') continue;
    emit({ command, offline, armed, facts: get_facts() });
  }
} finally {
  server?.close();
  server?.closeAllConnections();
  stop();
  await finished;
  db?.close();
  if (config_path) rmSync(config_path, { force: true });
}
