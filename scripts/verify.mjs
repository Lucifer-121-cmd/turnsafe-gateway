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
import pkg from '../package.json' with { type: 'json' }

const memory = process.argv.includes('--memory')
// Verify that the launch environment, profile override and restart agree.
process.env.TURNSAFE_MAX_INPUT_TOKENS = '220000'
delete process.env.TURNSAFE_MAX_BODY_BYTES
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
  assert.ok(printed.includes('Version   ' + pkg.version))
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
  assert.equal(health.version, pkg.version)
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
    name: 'Fixture', model: 'fixture',
    baseUrl: url(providerPort) + '/v1',
    apiKey: 'mock-upstream',
    mode: 'combined',
    revision: active.service.settings().revision,
  })
  const { token } = await post('reveal', { id: keyId, revision: config.revision })
  assert.equal(config.gatewayVersion, pkg.version)
  assert.equal(config.defaultMaxInputTokens, 220000)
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
  await post('profile', {
    ...config.profiles[0],
    revision: config.revision,
    standaloneFolding: true,
    inputLimitEnabled: true,
    maxInputTokens: 230000,
  })
  await active.stop()
  const restarted = await launch()
  assert.equal(restarted, root)
  assert.equal(active.service.snapshot().sessions[0].requests, 2)
  assert.ok(active.service.snapshot().usage[0].inputTokens > 0)
  const next = await local('/v1/responses', request)
  assert.match(await next.text(), /response.completed/)
  assert.equal(seen.at(-1).body, request.body)
  // Resuming through either path must apply the saved policy on the very
  // first long request, without relying on previous gateway session state.
  const input = Array.from({ length: 120 }, (_, i) => [
    { type: 'reasoning', encrypted_content: 'fixture-' + i, summary: [] },
    { role: 'assistant', content: 'reply-' + i },
  ]).flat()
  const resumed = JSON.stringify({ session_id: 'resumed', input, model: 'fixture', stream: true })
  const initial = await local('/v1/responses', { ...request, body: resumed })
  assert.match(await initial.text(), /response.completed/)
  const forwarded = await fetch(url(forwarder) + '/v1/responses', {
    method: 'POST',
    headers: json,
    body: resumed,
  })
  assert.match(await forwarded.text(), /response.completed/)
  assert.equal(seen.length, 6)
  assert.equal(seen[4].body, seen[5].body)
  const prepared = JSON.parse(seen[4].body)
  assert.equal(prepared.session_id, 'resumed')
  assert.deepEqual(prepared.input.slice(-80), input.slice(-80))
  assert.ok(prepared.input.slice(0, -80).every(item => item.role === 'user'))
  const final = await (await local('/stats', { headers: request.headers })).json()
  assert.equal(final.config.foldStyle, 'standalone')
  assert.equal(final.config.maxInputTokens, 230000)
  assert.equal(final.totals.folds, 2)
  assert.equal(final.activity[0].history.forwarded, 40)
  // Force real archive I/O at the default ceiling, including a first call
  // through the intermediary. Verify the exact retained and saved messages.
  const prefix = Array.from({ length: 100 }, (_, i) => [
    { type: 'function_call', name: 'lookup', call_id: 'call-' + i, arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-' + i, output: i + ' ' + '1 2 3 4 5 '.repeat(320) },
  ]).flat()
  const large = {
    model: 'fixture',
    session_id: 'oversize',
    input: [...prefix, ...input.slice(-80)],
    stream: true,
  }
  const largeRequest = JSON.stringify(large)
  const forwardedLarge = await fetch(url(forwarder) + '/v1/responses', {
    method: 'POST',
    headers: json,
    body: largeRequest,
  })
  assert.match(await forwardedLarge.text(), /response.completed/)
  const directLarge = await local('/v1/responses', { ...request, body: largeRequest })
  assert.match(await directLarge.text(), /response.completed/)
  assert.equal(seen.length, 8)
  assert.equal(seen[6].body, seen[7].body)
  const { budget } = active.service.snapshot().activity[0].history
  assert.ok(budget.originalInputTokens > 250000 && budget.estimatedInputTokens <= 230000)
  assert.ok(budget.archiveSaved && budget.evictedItems > 0 && budget.evictedItems % 2 === 0)
  const archive = join(dir, 'fold-archive')
  const owners = fs.readdirSync(archive)
  assert.equal(owners.length, 1)
  const owner = join(archive, owners[0])
  const manifests = fs.readdirSync(owner).filter(name => name.endsWith('.json'))
  assert.equal(manifests.length, 1)
  const manifest = JSON.parse(fs.readFileSync(join(owner, manifests[0])))
  const records = manifest.chunks.flatMap(hash =>
    JSON.parse(fs.readFileSync(join(owner, 'chunks', hash + '.json')))
  )
  assert.equal(records.length, budget.evictedItems)
  const { foldExcessModelTurns } = await import('../src/session-adapter.cjs')
  const assembled = foldExcessModelTurns(large, 80, 70, 'standalone').body.input
  assert.deepEqual(
    records,
    assembled.slice(0, records.length).map((item, index) => ({ index, item }))
  )
  const sent = JSON.parse(seen[7].body)
  assert.match(
    sent.input[0].content[0].text,
    new RegExp('archived ' + records.length + ' older folded items')
  )
  assert.deepEqual(sent.input.slice(1), assembled.slice(records.length))
  console.log(
    'Oversized input verified on both routes',
    budget.originalInputTokens,
    '→',
    budget.estimatedInputTokens,
    'tokens,',
    records.length,
    'saved items and one deduplicated manifest.'
  )
  console.log(
    (memory ? 'Memory transport' : 'Loopback TCP') +
      ' verified busy port, saved restart, onboarding, bounded retry and identical standalone folding directly and through a simulated intermediary.'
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
