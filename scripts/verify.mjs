// Real loopback smoke test. Exercises launch with an occupied port and a
// second client that forwards through a local intermediary. No live keys.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { main } from '../src/cli.mjs'

const memory = process.argv.includes('--memory')
if (memory) {
  delete process.env.GATEWAY_TEST_TCP
  const { installMemoryTransport } = await import('../test/memory.mjs')
  installMemoryTransport()
}
const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-smoke-'))
const servers = []
const host = '127.0.0.1'
async function listen(handler) {
  const s = http.createServer(handler)
  s.listen(0, host)
  await once(s, 'listening')
  servers.push(s)
  return s.address().port
}
const json = { 'content-type': 'application/json' }
const seen = []
const url = port => 'http://' + host + ':' + port
let active
async function launch(busy, answer) {
  let printed = ''
  const output = new Writable({
    write(chunk, e, cb) {
      printed += chunk
      cb()
    },
  })
  active = await main(['--data-dir', dir, ...(busy ? ['--port', String(busy)] : [])], {
    stdin: Readable.from([answer || '']),
    stderr: output,
    stdout: output,
  })
  assert.match(printed, /TurnSafe Gateway · listening on /)
  assert.equal(printed.includes('Please type a new port'), Boolean(busy))
  return url(active.service.server.address().port)
}
async function run() {
  const busy = await listen((req, res) => res.writeHead(404).end())
  const providerPort = await listen(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    seen.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
    if (seen.length === 1) return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n'
      )
  })
  const free = await listen()
  await new Promise(resolve => servers.pop().close(resolve))
  const root = await launch(busy, '205712\n' + free + '\n')
  assert.equal(root, url(free))
  // The post-restart client must open a fresh connection. A pooled socket
  // from the old process may still be waiting for its close notification.
  const local = (path, init = {}) =>
    fetch(root + path, {
      ...init,
      headers: { ...init.headers, connection: 'close' },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    })
  assert.equal(active.service.server.address().address, host)
  const health = await (await local('/healthz')).json()
  assert.equal(health.name, 'TurnSafe Gateway')
  assert.equal(health.ok, true)
  const headers = { ...json, 'x-gateway': '1', origin: root }
  const post = async (path, payload) => {
    const res = await local('/portal/' + path, { method: 'POST', headers, body: JSON.stringify(payload) })
    assert.equal(res.status, 200)
    if (res.headers.has('set-cookie')) headers.cookie = res.headers.get('set-cookie').split(';')[0]
    return res.json()
  }
  await post('unlock', { key: fs.readFileSync(join(dir, 'portal.key'), 'utf8').trim() })
  const { keyId, config } = await post('provider', {
    name: 'Fixture',
    baseUrl: url(providerPort) + '/v1',
    apiKey: 'mock-upstream',
    mode: 'combined',
    revision: active.service.settings().revision,
  })
  const { token } = await post('reveal', { id: keyId, revision: config.revision })
  const request = {
    method: 'POST',
    headers: { ...json, authorization: 'Bearer ' + token },
    body: JSON.stringify({ input: 'hello', model: 'fixture', stream: true }),
  }
  const direct = await local('/v1/responses', request)
  assert.match(await direct.text(), /response.completed/)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].body, seen[1].body)
  // Simulate only the compatible HTTP side of CC Switch. No interaction
  // with an installed client, account or local provider list.
  const forwarder = await listen(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    const result = await local('/v1/responses', { ...request, body: Buffer.concat(parts) })
    res.writeHead(result.status, { 'content-type': 'text/event-stream' }).end(await result.text())
  })
  const via = await fetch(url(forwarder) + '/v1/responses', {
    method: 'POST',
    body: request.body,
    headers: json,
  })
  assert.match(await via.text(), /response.completed/)
  assert.equal(seen.length, 3)
  assert.ok(seen.every(r => r.path === '/v1/responses' && r.headers.authorization === 'Bearer mock-upstream'))
  const stats = await (await local('/stats', { headers: request.headers })).json()
  assert.equal(stats.totals.requests, 2)
  assert.equal(stats.totals.attempts, 3)
  await active.stop()
  const restarted = await launch()
  assert.equal(restarted, root)
  assert.equal(active.service.snapshot().sessions[0].requests, 2)
  assert.ok(active.service.snapshot().usage[0].inputTokens > 0)
  const next = await local('/v1/responses', request)
  assert.match(await next.text(), /response.completed/)
  console.log(
    (memory ? 'Memory transport' : 'Loopback TCP') +
      ' verified busy port, saved restart, onboarding, direct request, simulated intermediary and bounded retry.'
  )
}
try {
  await run()
  if (!memory) {
    await active.stop()
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('test.mjs', import.meta.url))], {
      env: { ...process.env, GATEWAY_TEST_TCP: '1' },
      stdio: 'inherit',
    })
    if (result.status !== 0) throw Error('TCP integration suite failed.')
  }
} catch (error) {
  if (['EPERM', 'EACCES'].includes(error.code)) {
    console.error('Loopback listening is unavailable here. Run npm test for in-memory checks.')
    process.exitCode = 1
  } else throw error
} finally {
  await active?.stop()
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
}
