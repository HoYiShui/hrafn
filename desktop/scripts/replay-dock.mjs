// Run from desktop/ after building the window example with replay-gpu.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(resolve('target/dock-'));
mkdirSync(root, { recursive: true });
const state = resolve(root, 'state');
const tabs = ['Chart', 'Research', 'Browser', 'Watch', 'Plans', 'Review', 'Accounts', 'Outputs', 'Agents', 'SideChat'];
const click = name => `button,${name === 'Watch' ? 'toggle-watch' : `dock-${name === 'SideChat' ? 'side-chat' : name.toLowerCase()}`}`;
function run(name, commands, expected) {
  const env = { ...process.env, HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: state };
  delete env.API_AUTH_TOKEN;
  delete env.HRAFN_DESKTOP_SESSIONS;
  const result = spawnSync('target/debug/examples/window', ['--gpu', resolve(root, name),
    'resize,1480,840', 'wait,300', ...commands], { env, encoding: 'utf8', timeout: 90000, maxBuffer: 4 << 20 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${name} ${result.signal ?? ''} ${result.stderr.slice(-1100)}`);
  const states = result.stdout.split('\n').filter(line => line.startsWith('CHART ')).map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(states.map(item => item.dock_tab), expected);
  console.log(name, expected.join(' → '));
  return states;
}
const frames = tabs.flatMap(tab => [click(tab), 'wait,160', 'inspect-chart', `shot,${tab}`]);
run('all', ['key,cmd-l', 'commit,切换标签保留草稿', ...frames,
  'button,dock-resources', 'shot,sources', click('Research'), 'button,dock-pin',
  'button,focus-chart', 'shot,filled', 'button,restore-layout', 'shot,restored',
  'button,session-open-1', 'inspect-chart', 'button,session-open-0', 'inspect-chart',
  'key,cmd-l', 'assert,draft,0,committed,切换标签保留草稿'], [...tabs, 'Chart', 'Research']);
const readPins = () => Object.values(JSON.parse(readFileSync(resolve(state, 'session-navigation.json'), 'utf8')).sessions)
  .map(meta => meta.pinned_dock).filter(Boolean);
assert.deepEqual(readPins(), ['dock-research']);
run('restart', ['inspect-chart', 'shot,restored-pin', 'button,dock-pin', click('Outputs'), 'inspect-chart'], ['Research', 'Outputs']);
assert.deepEqual(readPins(), []);
run('unpin', ['inspect-chart', 'shot,default'], ['Chart']);
console.log(`Dock replay passed at ${root}`);
