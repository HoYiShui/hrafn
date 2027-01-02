import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [backend, run, driver] = process.argv.slice(2)
assert(backend && run, 'Supply a Core worktree, a fresh evidence directory and optionally a capture driver')
const bootstrap = name => import(pathToFileURL(resolve(backend, 'src/bootstrap', `${name}.ts`)))
const { parse_role_config } = await bootstrap('config')
const { start_core } = await bootstrap('core')
const revision = execFileSync('git', ['-C', backend, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const modified = execFileSync('git', ['-C', backend, 'status', '--porcelain', '--', 'src'], { encoding: 'utf8' }).trim().length > 0
const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const { port } = reservation.address()
await new Promise(resolve => reservation.close(resolve))
const api = { API_PORT: String(port), API_AUTH_TOKEN: randomUUID() }
const navigation = '/v1/sessions?navigation=1'

async function request_core(path, body) {
  const headers = { Authorization: `Bearer ${api.API_AUTH_TOKEN}` }
  const options = { headers, signal: AbortSignal.timeout(5000) }
  if (body) {
    assert.equal(path, '/v1/sessions')
    headers['Content-Type'] = 'application/json'
    headers['Idempotency-Key'] = randomUUID()
    options.method = 'POST'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...options, redirect: 'error' })
  assert.equal(response.status, 200, `${path.split('?')[0]} returned ${response.status}`)
  return response.json()
}

await mkdir(run, { mode: 0o700 })
const root = await mkdtemp(join(run, 'state-'))
let core, child, stopped = false
function stop_preview() {
  stopped = true
  child?.kill()
}
process.on('SIGINT', stop_preview)
process.on('SIGTERM', stop_preview)
try {
  const config = parse_role_config('core', { ...api, CONFIG_AUTH_TOKEN: randomUUID(),
    HRAFN_DB_PATH: resolve(root, 'core.sqlite'), HRAFN_CONFIG_DIR: resolve(root, 'config') })
  assert.equal(config.kind, 'ok')
  let startup_error
  core = start_core(config.value, { accounts: [] })
  core.catch(error => { startup_error = error })
  for (let i = 0; i < 100; i++) {
    if (startup_error) throw startup_error
    if (await request_core('/v1/health').catch(() => null)) break
    await delay(100)
  }
  const before = await request_core(navigation)
  assert(before.personal?.session_ref && before.sessions.length === 0)
  const receipt = await request_core('/v1/sessions', { name: '隔离复盘' })
  assert.equal(receipt.state, 'created')
  const after = await request_core(navigation)
  assert.deepEqual(after.sessions.map(row => row.session_ref), [receipt.session_ref])
  assert.equal(after.personal.session_ref, before.personal.session_ref)
  for (const path of ['/v1/personal/messages', `/v1/sessions/${receipt.session_ref}/messages`]) {
    assert.deepEqual((await request_core(`${path}?limit=10`)).messages, [])
  }
  const facts = { revision, modified, port, launcher: process.pid, navigation: 200, personal: true, sessions: 1, messages: 0 }
  await writeFile(join(run, 'core.json'), JSON.stringify(facts, null, 2))
  console.log(facts)
  if (driver && !stopped) {
    const verify = fileURLToPath(new URL('./verify', import.meta.url))
    execFileSync(verify, ['package'])
    const app = fileURLToPath(new URL('../../../.local/tooltip-parity/Hrafn Preview.app/Contents/MacOS/Hrafn', import.meta.url))
    await writeFile(join(root, 'appearance.json'), '"dark"')
    child = spawn(app, [], { env: { ...api, HOME: resolve(root), PATH: process.env.PATH,
      HRAFN_DESKTOP_BACKGROUND: '1', HRAFN_DESKTOP_STATE_DIR: resolve(root) }, stdio: 'ignore' })
    await once(child, 'spawn')
    await writeFile(join(run, 'launch.json'), JSON.stringify({ ...facts, pid: child.pid }, null, 2))
    for (let i = 0; i < 30 && !stopped; i++) {
      assert.equal(child.exitCode, null)
      try {
        execFileSync(driver, ['fit-isolated', String(child.pid)], { stdio: 'pipe' })
        console.log('Preview ready', child.pid)
        break
      } catch (error) {
        if (i === 29) throw error
        await delay(250)
      }
    }
    const exited = child.exitCode === null && !child.signalCode
      ? once(child, 'exit') : [child.exitCode, child.signalCode]
    const [code, signal] = await Promise.race([
      exited,
      core.then(() => { throw new Error('Core stopped before Preview') }),
    ])
    if (!stopped && (signal || code !== 0)) throw new Error(`Preview exited with ${signal ?? code}`)
  }
} finally {
  try {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.kill()
      await once(child, 'exit')
    }
    if (core) {
      process.emit('disconnect')
      await core
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
