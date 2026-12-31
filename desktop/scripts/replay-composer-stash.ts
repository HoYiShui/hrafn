import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const window = resolve(process.env.HRAFN_REPLAY_WINDOW ?? join(desktop, 'target/debug/examples/window'));
const output = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'hrafn-composer-'));
mkdirSync(output, { recursive: true });
console.log('Composer frames', output);

function replay(name: string, state: string, ...commands: string[]) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: join(output, state),
  };
  delete env.API_AUTH_TOKEN;
  delete env.HRAFN_DESKTOP_SESSIONS;
  const run = spawnSync(window, ['--gpu', join(output, name), ...commands], {
    cwd: desktop, env, stdio: 'inherit', timeout: 45_000,
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, `${name} ended with ${run.signal ?? run.status}`);
}

replay('history', 'history-state',
  'key,cmd-l', 'commit,第一轮', 'key,enter', 'commit,第二轮', 'key,enter',
  'key,up', 'assert,draft,0,committed,第二轮', 'key,up', 'assert,draft,0,committed,第一轮',
  'key,down', 'assert,draft,0,committed,第二轮', 'commit,改', 'key,down', 'assert,draft,0,committed,第二轮改');
replay('history-reopen', 'history-state',
  'key,cmd-l', 'assert,draft,0,committed,第二轮改', 'key,cmd-a', 'stroke,backspace',
  'key,up', 'assert,draft,0,committed,第二轮', 'key,down', 'assert,draft,0,committed,',
  'button,session-open-1', 'key,cmd-l', 'key,up', 'assert,draft,1,committed,');

const first = '  第一份草稿\n保留空格  ';
replay('stash', 'stash-state',
  'key,从对话开始', 'assert,draft,0,committed,从对话开始', 'nav,focus,composer',
  'key,cmd-a', `commit,${first}`, 'stroke,cmd-s', 'assert,draft,0,committed,',
  'no-button,composer-stash', 'no-button,stash-toggle', 'stroke,cmd-s', `assert,draft,0,committed,${first}`,
  'stroke,cmd-enter', 'assert,counts,0,0,0,0,0', 'stroke,cmd-s',
  'commit,第二份草稿', 'stroke,cmd-s', 'assert,draft,0,committed,',
  'mark,zhisun', 'stroke,cmd-s', 'assert,draft,0,marked,zhisun', 'no-button,stash-restore-0',
  'commit,输入法保留', 'assert,draft,0,committed,输入法保留',
  'stroke,cmd-s', 'assert,draft,0,committed,', 'stroke,cmd-s', 'shot,stash-open',
  'key,down', 'key,enter', 'assert,draft,0,committed,第二份草稿', 'assert,counts,0,0,0,0,0');
replay('stash-reopen', 'stash-state',
  'assert,hidden-draft,0,committed,第二份草稿', 'key,cmd-l',
  'assert,draft,0,committed,第二份草稿', 'button,session-open-1', 'key,cmd-l',
  'no-button,stash-toggle', 'stroke,cmd-s', 'key,escape', 'no-button,stash-restore-1',
  'stroke,cmd-s', 'commit,另一会话现有草稿', 'button,stash-restore-1',
  `assert,draft,1,committed,另一会话现有草稿\n\n${first}`, 'assert,counts,1,0,0,0,0', 'shot,stash-restored');

replay('stash-attachment', 'attachment-state',
  'key,cmd-l', 'commit,附件保留', `file-enter,405,680,${join(desktop, 'README.md')}`,
  'drag,410,698', 'file-drop,410,698', 'wait,650', 'assert,preview,0,README.md',
  'stroke,cmd-s', 'assert,draft,0,committed,', 'assert,preview,0,README.md',
  'stroke,cmd-s', 'assert,draft,0,committed,附件保留', 'assert,preview,0,README.md', 'assert,counts,0,0,0,0,0');
