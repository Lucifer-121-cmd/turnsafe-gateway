import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { historyStore } from '../src/history.mjs'
import { main } from '../src/cli.mjs'
import { Readable, Writable } from 'node:stream'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { trace } from '../web/ui.js'

installMemoryTransport()
const host = '127.0.0.1'
const admin = 'management-access-fixture'.repeat(2)
const json = { 'content-type': 'application/json' }
const sse = { 'content-type': 'text/event-stream' }
const good =
  'data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: {"type":"response.completed"}\n\n'
const chat = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
const exchanges = n =>
  Array.from({ length: n }, (_, i) => [
    { role: 'user', content: 'question ' + i },
    { role: 'assistant', content: 'answer ' + i },
  ]).flat()
async function listen(s) {
  s.listen(0, host)
  await once(s, 'listening')
  return 'http://' + host + ':' + s.address().port
}
function work(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'gateway-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function fixture(t, handler, options = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'gateway-check-'))
  const registry = openRegistry(dir)
  const hits = []
  const up = http.createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const row = { path: req.url, headers: req.headers, method: req.method, body: Buffer.concat(parts) }
    hits.push(row)
    if (handler) return handler(row, res, hits.length)
    res.writeHead(200, json).end('{"data":[{"id":"test-model"}]}')
  })
  const upstream = await listen(up)
  const gateway = createGateway({
    registry,
    dir,
    admin,
    retry: { baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 },
    ...options,
  })
  const root = await listen(gateway.server)
  t.after(async () => {
    try {
      await gateway.close()
    } finally {
      up.closeAllConnections()
      up.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  const headers = { 'x-gateway': '1', ...json, origin: root }
  const unlock = await fetch(root + '/portal/unlock', {
    method: 'POST',
    headers,
    body: JSON.stringify({ key: admin }),
  })
  assert.equal(unlock.status, 200)
  headers.cookie = unlock.headers.get('set-cookie').split(';')[0]
  async function portal(op, data, status = 200) {
    const r = await fetch(root + '/portal/' + op, {
      headers,
      method: data ? 'POST' : 'GET',
      body: data && JSON.stringify({ revision: registry.revision, ...data }),
    })
    const result = await r.json()
    assert.equal(r.status, status, op + ' ' + (result.error?.message || ''))
    return result
  }
  const draft = { name: 'North', baseUrl: upstream + '/v1', apiKey: 'private-fixture' }
  const add = async (mode = 'relaydesk', extra = {}) => {
    const saved = await portal('provider', { ...draft, mode, ...extra })
    const { token } = await portal('reveal', { id: saved.keyId })
    return { ...saved, token }
  }
  const send = async (token, body, path = '/v1/responses', extra = {}) => {
    const r = await fetch(root + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...json,
        authorization: 'Bearer ' + token,
        ...extra,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await r.text()
    await wait(1)
    return { text, status: r.status, headers: r.headers }
  }
  return { dir, upstream, registry, hits, gateway, root, portal, add, draft, send, headers }
}

const reasonItem = name => ({
  type: 'reasoning',
  id: 'PRIVATE-ID-' + name,
  status: 'completed',
  encrypted_content: 'PRIVATE-OPAQUE-' + name + '-'.repeat(300),
  summary: [{ type: 'summary_text', text: 'PRIVATE-SUMMARY-' + name }],
})
const historyWithReasoning = () => ({
  model: 'fixture',
  session_id: 'private-session',
  store: false,
  include: ['reasoning.encrypted_content'],
  input: [reasonItem('old'), ...exchanges(1), reasonItem('recent'), ...exchanges(80)],
})
const removal = { type: 'reasoning', action: 'removed', reason: 'prefix_mismatch', id: 'PRIVATE-ID-old' }
const compactItem = { type: 'compaction', id: 'PRIVATE-ITEM', encrypted_content: 'PRIVATE-COMPACT' }
const compactSettings = [{ type: 'compaction', compact_threshold: 120000 }]

for (const stream of [false, true]) {
  test(
    'encrypted history passes intact and provider reports stay private · ' + (stream ? 'stream' : 'JSON'),
    async t => {
      const result = {
        status: 'completed',
        reasoning: { context: 'all_turns' },
        input_transformations: [removal],
        output: [compactItem],
        usage: { input_tokens: 131, output_tokens: 3 },
      }
      const payload = stream
        ? ['response.created', 'response.completed']
            .map(type => 'data: ' + JSON.stringify({ type, response: result }) + '\n\n')
            .join('')
        : JSON.stringify(result)
      const { add, hits, send, portal, headers, root } = await fixture(
        t,
        (_, res) => res.writeHead(200, stream ? sse : json).end(payload),
        { logActivity: true }
      )
      const { token } = await add('combined')
      const body = { ...historyWithReasoning(), stream }
      const r = await send(token, body)
      assert.equal(r.status, 200)
      assert.equal(r.text, payload)
      assert.equal(hits.length, 1)
      const sent = JSON.parse(hits[0].body)
      assert.deepEqual(sent.input[0], body.input[0])
      assert.deepEqual(sent.input.slice(3), body.input.slice(3))
      assert.equal(sent.input.filter(i => i.role === 'assistant').length, 80)
      assert.equal(sent.input[2].role, 'user')
      assert.equal(sent.context_management, undefined)
      assert.deepEqual(sent.include, body.include)
      assert.equal(sent.store, false)
      const stats = await portal('metrics'),
        row = stats.activity[0]
      const { reasoning } = row.history
      assert.deepEqual([row.history.original, row.history.forwarded, row.history.folded], [81, 80, 1])
      assert.deepEqual([reasoning.received, reasoning.kept, reasoning.olderKept], [2, 2, 1])
      assert.deepEqual(row.providerReport, { removed: 1, prefix: 1, compaction: true, context: 'all_turns' })
      assert.match(trace(row), /All compatible turns/)
      assert.match(trace(row), /Removed by provider<\/dt><dd>1/)
      const exported = await fetch(root + '/portal/activity.log', { headers }).then(r => r.text())
      assert.doesNotMatch(
        exported + JSON.stringify(stats) + trace(row),
        /PRIVATE-|private-session|input_transformations|prefix_mismatch/
      )
    }
  )

  test(
    'encrypted rejection falls back once before output with recent reasoning intact · ' +
      (stream ? 'stream' : 'JSON'),
    async t => {
      const error = {
        code: 'invalid_encrypted_content',
        param: 'input[0].encrypted_content',
        message: 'PRIVATE-ERROR',
      }
      const { add, hits, send, portal } = await fixture(t, (_, res, n) => {
        if (n === 1)
          return stream
            ? res.writeHead(200, sse).end(
                'data: ' +
                  JSON.stringify({
                    type: 'response.created',
                    response: { input_transformations: [removal] },
                  }) +
                  '\n\ndata: ' +
                  JSON.stringify({ type: 'response.failed', response: { error } }) +
                  '\n\n'
              )
            : res.writeHead(400, json).end(JSON.stringify({ error }))
        return res.writeHead(200, stream ? sse : json).end(stream ? good : '{"ok":true}')
      })
      const { token } = await add(stream ? 'turnsafe' : 'combined')
      const body = { ...historyWithReasoning(), stream }
      const r = await send(token, body)
      assert.equal(r.status, 200)
      assert.equal(r.text, stream ? good : '{"ok":true}')
      assert.equal(hits.length, 2)
      const original = JSON.parse(hits[0].body),
        retry = JSON.parse(hits[1].body)
      assert.deepEqual(original.input[0], body.input[0])
      assert.deepEqual(retry.input.slice(3), body.input.slice(3))
      assert.equal(retry.session_id, body.session_id)
      assert.ok(hits[1].body.includes('PRIVATE-SUMMARY-old'))
      assert.ok(!hits[1].body.includes('PRIVATE-OPAQUE-old'))
      const m = await portal('metrics'),
        row = m.activity[0]
      assert.equal(row.providerReport, undefined)
      assert.deepEqual(
        [m.totals.attempts, m.totals.folds, m.totals.corrections, m.sessions[0].folds],
        [2, 1, 1, 1]
      )
      assert.deepEqual(row.history.reasoning.fallbacks, ['reasoning-item'])
      assert.equal(row.history.reasoning.kept, 1)
      assert.equal(row.history.audit.summariesKept, 1)
      assert.deepEqual(
        row.timeline.filter(e => e.encryptedKept != null).map(e => e.encryptedKept),
        [2, 1]
      )
      assert.match(trace(row), /Removed by provider<\/dt><dd>Unknown/)
      assert.doesNotMatch(JSON.stringify(m), /PRIVATE-/)
    }
  )
}

test('reasoning fallback, native compaction correction and relay share the same finite budget', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res, n) => {
    if (n === 1)
      return res
        .writeHead(422, json)
        .end('{"error":{"code":"unsupported_parameter","param":"context_management[0].compact_threshold"}}')
    if (n === 2) return res.writeHead(400, json).end('{"error":{"code":"invalid_encrypted_content"}}')
    return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
  })
  const { token, config } = await add('combined')
  await portal('profile', { ...config.profiles[0], compactThreshold: 120000 })
  assert.equal((await send(token, historyWithReasoning())).status, 503)
  assert.equal(hits.length, 3)
  const [a, b, c] = hits.map(r => JSON.parse(r.body))
  assert.deepEqual(a, { ...b, context_management: compactSettings })
  assert.equal(c.context_management, undefined)
  assert.equal(c.input[0].role, 'user')
  assert.deepEqual(c.input.slice(3), b.input.slice(3))
  const m = await portal('metrics')
  assert.deepEqual(m.activity[0].history.reasoning.fallbacks, ['threshold-rejected', 'reasoning-rejected'])
  assert.deepEqual([m.sessions[0].requests, m.sessions[0].folds, m.sessions[0].corrections], [1, 1, 2])
})

test('on context overflow, shrink only older reasoning and keep the new bytes across delivery retries', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res, n) => {
    if (n === 1) return res.writeHead(400, json).end('{"error":{"code":"context_length_exceeded"}}')
    if (n === 2) return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
    return res.writeHead(200, json).end('{"ok":true}')
  })
  const { token } = await add('combined')
  assert.equal((await send(token, historyWithReasoning())).status, 200)
  assert.equal(hits.length, 3)
  assert.ok(hits[1].body.length < hits[0].body.length)
  assert.ok(hits[2].body.equals(hits[1].body))
  const row = (await portal('metrics')).activity[0]
  assert.deepEqual(row.history.reasoning.fallbacks, ['reasoning-context'])
  assert.equal(row.history.forwarded, 80)
  assert.equal(row.contextEstimate.input, Math.ceil(hits[2].body.length / 4))
})

test('encrypted fallback never replays a recent rejection, unrelated error, denial, incremental input or idempotent call', async t => {
  let status = 400,
    error
  const { add, hits, send, portal } = await fixture(t, (_, res) =>
    res.writeHead(status, json).end(JSON.stringify({ error }))
  )
  const { token, config } = await add('combined')
  const body = historyWithReasoning()
  const check = async (overrides = {}, headers = {}) => {
    const n = hits.length
    const r = await send(token, { ...body, ...overrides }, '/v1/responses', headers)
    assert.equal(r.status, status)
    assert.equal(hits.length, n + 1)
    assert.deepEqual(JSON.parse(r.text), { error })
  }
  error = { code: 'invalid_encrypted_content', param: 'input.3.encrypted_content' }
  await check()
  error = { code: 'invalid_request_error', param: 'temperature', message: 'invalid_encrypted_content' }
  await check()
  error = { code: 'invalid_encrypted_content' }
  await check({ previous_response_id: 'unchanged' })
  await check({ conversation: 'unchanged' })
  await check({}, { 'idempotency-key': 'once' })
  await check({ input: [reasonItem('only')] })
  status = 403
  await check()
  status = 400
  await portal('profile', { ...config.profiles[0], maxAttempts: 1 })
  await check()
  assert.equal((await portal('metrics')).totals.retries, 0)
})

test('streamed encrypted rejection after output is forwarded exactly once', async t => {
  const frame =
    'data: {"type":"response.output_text.delta","delta":"started"}\n\ndata: {"type":"error","code":"invalid_encrypted_content"}\n\n'
  const { add, send, hits, portal } = await fixture(t, (_, res) => res.writeHead(200, sse).end(frame))
  const { token } = await add('combined')
  assert.equal((await send(token, { ...historyWithReasoning(), stream: true })).text, frame)
  assert.equal(hits.length, 1)
  assert.equal((await portal('metrics')).totals.interrupted, 1)
})

test('the compaction switch and Responses permission both apply even with extra routes enabled', async t => {
  const { add, send, portal, hits } = await fixture(t)
  const { token, config } = await add('combined', { extraRoutes: true })
  const path = '/v1/responses/compact'
  assert.equal((await send(token, {}, path)).status, 404)
  await portal('provider', { ...config.providers[0], nativeCompact: true, endpoints: ['chat/completions'] })
  assert.equal((await send(token, {}, path + '/')).status, 404)
  assert.equal((await send(token, {}, path + '?test=true')).status, 404)
  assert.equal(hits.length, 0)
  assert.equal((await send(token, {}, '/v1/other')).status, 200)
})

test('standalone compaction is explicitly enabled, billed once and returns the provider window unchanged', async t => {
  const payload = JSON.stringify({
    object: 'response.compaction',
    output: [compactItem, { type: 'configuration_update', reasoning: { effort: 'high' } }],
    usage: { input_tokens: 12, output_tokens: 8 },
  })
  const { add, send, hits, portal } = await fixture(t, (_, res, n) =>
    n === 1
      ? res.writeHead(200, json).end(payload)
      : res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
  )
  const { token, config } = await add('combined', {
    rates: [{ model: 'fixture', inputRate: 1, outputRate: 1 }],
  })
  const path = '/v1/responses/compact'
  const body = JSON.stringify(historyWithReasoning(), null, 2)
  assert.equal((await send(token, body, path)).status, 404)
  await portal('provider', { ...config.providers[0], nativeCompact: true })
  assert.equal((await send(token, undefined, path)).status, 405)
  assert.equal((await send(token, body, '/v1/other')).status, 404)
  assert.equal(hits.length, 0)
  const r = await send(token, body, path)
  assert.equal(r.status, 200)
  assert.equal(r.text, payload)
  assert.equal(hits[0].path, path)
  assert.equal(hits[0].body.toString(), body)
  const m = await portal('metrics')
  assert.deepEqual(
    [m.totals.folds, m.totals.inputTokens, m.totals.outputTokens, m.sessions.length],
    [0, 12, 8, 0]
  )
  assert.equal(m.activity[0].path, path)
  assert.equal(m.activity[0].providerReport.compaction, true)
  assert.match(trace(m.activity[0]), /Compaction item returned/)
  assert.doesNotMatch(JSON.stringify(m), /PRIVATE-/)
  assert.equal((await send(token, body, path)).status, 503)
  assert.equal(hits.length, 2)
  assert.equal((await portal('metrics')).totals.retries, 0)
})

test('standalone compaction respects a profile limit with a single attempt reservation', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res) =>
    res.writeHead(200, json).end('{"output":[],"usage":{"input_tokens":10,"output_tokens":1}}')
  )
  const { token, config } = await add('combined', {
    nativeCompact: true,
    rates: [{ model: 'm', inputRate: 1, outputRate: 1 }],
  })
  await portal('profile', { ...config.profiles[0], dailyUsd: 0.000011, outputReserve: 1, maxAttempts: 3 })
  const path = '/v1/responses/compact'
  const body = { input: 'x', model: 'm' }
  assert.equal((await send(token, body, path)).status, 200)
  assert.equal((await send(token, body, path)).status, 429)
  assert.equal(hits.length, 1)
})

test('native compaction preserves client settings, explicit triggers, incremental histories and Chat payloads', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res) =>
    res.writeHead(200, json).end('{"ok":true}')
  )
  const { token, config } = await add('combined')
  await portal('profile', { ...config.profiles[0], compactThreshold: 120000 })
  const body = historyWithReasoning()
  const docs = [
    { ...body, input: [...body.input, { type: 'compaction_trigger' }] },
    { ...body, previous_response_id: 'prev' },
    { ...body, conversation: 'conv' },
    { input: 'hi', context_management: null },
    { input: 'hi', context_management: [{ type: 'compaction', compact_threshold: 12000 }] },
  ]
  for (const doc of docs) {
    const bytes = JSON.stringify(doc, null, 2)
    assert.equal((await send(token, bytes)).status, 200)
    assert.equal(hits.at(-1).body.toString(), bytes)
  }
  await send(token, { messages: exchanges(81) }, '/v1/chat/completions')
  assert.equal(JSON.parse(hits.at(-1).body).context_management, undefined)
  await send(token, { input: 'hi', store: false })
  assert.deepEqual(JSON.parse(hits.at(-1).body), {
    input: 'hi',
    store: false,
    context_management: compactSettings,
  })
  const m = await portal('metrics')
  assert.equal(hits.length, 7)
  assert.match(trace(m.activity.at(-1)), /Client requested compaction/)
  assert.match(trace(m.activity[0]), /Provider compaction requested/)
  assert.equal(m.activity[1].history.reasoning, undefined)
})

test('only a threshold added by the gateway may be dropped and doing so counts no folds', async t => {
  const { add, send, hits, portal } = await fixture(t, (req, res) => {
    if (JSON.parse(req.body).context_management)
      return res
        .writeHead(400, json)
        .end('{"error":{"param":"context_management","code":"unknown_parameter"}}')
    return res.writeHead(200, json).end('{"ok":true}')
  })
  const { token, config } = await add('turnsafe')
  await portal('profile', { ...config.profiles[0], compactThreshold: 120000 })
  const body = { input: 'hi', session_id: 's' }
  assert.equal((await send(token, { ...body, context_management: compactSettings })).status, 400)
  assert.equal(hits.length, 1)
  assert.equal((await send(token, body)).status, 200)
  assert.equal(hits.length, 3)
  assert.deepEqual(JSON.parse(hits[2].body), body)
  const m = await portal('metrics')
  assert.deepEqual([m.sessions[0].folds, m.totals.folds, m.totals.corrections], [0, 0, 1])
  assert.deepEqual(m.activity[0].history.reasoning.fallbacks, ['threshold-rejected'])
})

test('launch flow persists only successful alternate ports and unlocks the correct listening address', async t => {
  const dir = work(t)
  const busy = http.createServer()
  await listen(busy)
  const alternative = http.createServer()
  await listen(alternative)
  const chosen = alternative.address().port
  await new Promise(resolve => alternative.close(resolve))
  let output = ''
  const stream = new Writable({
    write(chunk, e, cb) {
      output += chunk
      cb()
    },
  })
  const io = { stdin: Readable.from(['205712\n' + chosen + '\n']), stdout: stream, stderr: stream }
  t.after(() => busy.close())
  const args = ['--data-dir', dir]
  let g = await main([...args, '--port', String(busy.address().port)], io)
  t.after(() => g.stop())
  assert.ok(output.includes('Please type a new port'))
  assert.ok(output.includes('65535'))
  assert.ok(output.includes(':' + chosen + '/v1'))
  assert.equal((await fetch('http://127.0.0.1:' + chosen + '/health')).status, 200)
  await g.stop()
  output = ''
  g = await main(args, io)
  assert.ok(!output.includes('Please type'))
  assert.equal(g.service.server.address().port, chosen)
  assert.equal(openRegistry(dir).port, chosen)
})

test('portal tests drafts, detects unexpected responses and lets the user edit all three provider fields', async t => {
  const { portal, add, draft, root, send, hits, headers, upstream } = await fixture(t, (row, res) => {
    if (row.path.includes('login'))
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>login</html>')
    if (row.path.includes('redirect')) return res.writeHead(302, { location: '/v1/models' }).end()
    if (row.path.includes('no-list')) return res.writeHead(404).end()
    res.writeHead(200, json).end('{"data":[{"id":"cedar"}]}')
  })
  assert.equal((await fetch(root + '/portal/config')).status, 401)
  assert.equal(
    (await fetch(root + '/portal/config', { headers: { ...headers, origin: 'https://example.invalid' } }))
      .status,
    403
  )
  assert.equal((await fetch(root + '/v1/models')).status, 401)
  assert.deepEqual((await portal('test', draft)).models, ['cedar'])
  for (const [part, kind] of [
    ['login', 'unexpected'],
    ['redirect', 'http'],
    ['no-list', 'unsupported'],
  ]) {
    assert.equal((await portal('test', { ...draft, baseUrl: upstream + '/' + part })).kind, kind)
  }
  assert.equal(hits.length, 4)
  assert.equal((await portal('config')).providers.length, 0)
  const { providerId: id, token } = await add()
  const cfg = await portal('config')
  assert.equal(cfg.checks[id].kind, 'catalog')
  assert.deepEqual(cfg.lastDeliveries, {})
  assert.ok(!JSON.stringify(cfg).includes(draft.apiKey))
  assert.ok(!JSON.stringify(cfg).includes(token))
  await portal('provider', { ...draft, id, name: 'Renamed', apiKey: '' })
  await portal('provider', { ...draft, id, name: 'Renamed', apiKey: '', baseUrl: upstream + '/alt' }, 400)
  await portal('provider', {
    ...draft,
    id,
    name: 'Other',
    apiKey: 'second-fixture',
    baseUrl: upstream + '/alt',
  })
  assert.equal((await send(token, undefined, '/v1/models')).status, 200)
  assert.equal(hits.at(-1).path, '/alt/models')
  assert.equal(hits.at(-1).headers.authorization, 'Bearer second-fixture')
  assert.deepEqual((await portal('config')).lastDeliveries, {})
  assert.deepEqual((await portal('config')).checks, {})
  await portal('provider-delete', { id, revision: cfg.revision }, 409)
  assert.equal((await portal('config')).providers[0].name, 'Other')
  await portal('running', { running: false })
  assert.equal((await send(token, {})).status, 503)
  assert.equal((await portal('metrics')).running, false)
  await portal('running', { running: true })
  await portal('lock', {})
  assert.equal((await fetch(root + '/portal/config', { headers })).status, 401)
})

for (const mode of ['relaydesk', 'turnsafe', 'combined'])
  for (const api of ['responses', 'chat/completions']) {
    test(mode + ' · ' + api + ' JSON and stream, original and forwarded counts', async t => {
      const { add, hits, send, portal } = await fixture(t, (row, res) => {
        if (JSON.parse(row.body).stream) res.writeHead(200, sse).end(api === 'responses' ? good : chat)
        else res.writeHead(200, json).end('{"ok":true}')
      })
      const { token } = await add(mode)
      for (const stream of [false, true]) {
        const field = api === 'responses' ? 'input' : 'messages'
        const original = JSON.stringify(
          { model: 'alpha', prompt_cache_key: 'private-conversation', stream, [field]: exchanges(90) },
          null,
          2
        )
        const r = await send(token, original, '/v1/' + api, {
          'idempotency-key': 'keep-this',
          cookie: 'no',
          'x-turnsafe-key': token,
        })
        assert.equal(r.status, 200)
        assert.equal(r.text, stream ? (api === 'responses' ? good : chat) : '{"ok":true}')
        const wire = hits.at(-1)
        assert.equal(wire.headers['idempotency-key'], 'keep-this')
        assert.equal(wire.headers['x-turnsafe-key'], undefined)
        assert.equal(wire.headers.cookie, undefined)
        if (mode === 'relaydesk') assert.equal(wire.body.toString(), original)
        else {
          const payload = JSON.parse(wire.body)
          assert.equal(payload[field].filter(x => x.role === 'assistant').length, 80)
          assert.equal(payload.prompt_cache_key, 'private-conversation')
        }
      }
      const metrics = await portal('metrics')
      assert.ok(Object.values(metrics.lastDeliveries)[0] > 0)
      assert.equal(metrics.totals.requests, 2)
      assert.equal(metrics.totals.delivered, 2)
      assert.equal(metrics.totals.folds, mode === 'relaydesk' ? 0 : 2)
      assert.equal(metrics.sessions.length, mode === 'relaydesk' ? 0 : 1)
      if (mode !== 'relaydesk') {
        assert.equal(metrics.sessions[0].requests, 2)
        assert.equal(metrics.sessions[0].original, 90)
        assert.equal(metrics.sessions[0].forwarded, 80)
        assert.deepEqual(
          metrics.activity.map(r => r.history.sessionFolds),
          [2, 1]
        )
        assert.deepEqual(
          metrics.activity.map(r => r.history.sessionRequests),
          [2, 1]
        )
        assert.equal(metrics.activity[0].history.audit.replies, 10)
        assert.equal(metrics.activity[0].history.keepTurns, 80)
        assert.equal(metrics.activity[0].history.audit.textKept, 10)
      }
      for (const word of ['private-conversation', 'question 0', 'answer 1', 'private-fixture', token]) {
        assert.ok(!JSON.stringify(metrics).includes(word))
      }
    })
  }

test('combined delivery replays identical prepared bytes up to three times, TurnSafe alone never retries a 503', async t => {
  const { add, hits, send, portal } = await fixture(t, (row, res) =>
    res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
  )
  const a = await add('combined')
  const b = await add('turnsafe', { name: 'South' })
  const body = { input: exchanges(100) }
  const result = await send(a.token, body)
  assert.equal(result.status, 503)
  assert.equal(hits.length, 3)
  assert.ok(hits.every(x => x.body.equals(hits[0].body)))
  await send(b.token, body)
  assert.equal(hits.length, 4)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.requests, 2)
  assert.equal(metrics.totals.attempts, 4)
  assert.equal(metrics.totals.failed, 2)
  assert.equal(metrics.sessions.length, 2)
  assert.ok(metrics.sessions.every(row => row.requests === 1 && row.errors === 1))
  assert.equal(JSON.parse((await send(a.token, undefined, '/stats')).text).totals.requests, 1)
  assert.equal(JSON.parse((await send(b.token, undefined, '/stats')).text).sessions.length, 1)
})

test('no repeat of permanent errors, unknown error events, side-effecting routes or hard limits', async t => {
  const errors = [
    [400, { code: 'invalid_request_error', message: 'timeout parameter must be positive' }],
    [429, { code: 'insufficient_quota' }],
    [429, { code: 'session_request_limit_exceeded' }],
    [500, { code: 'invalid_api_key' }],
    [400, { code: 'unsupported_parameter' }],
  ]
  const { add, hits, send, portal } = await fixture(t, (row, res, n) => {
    const [status, error] = errors[n - 1] || []
    if (status) return res.writeHead(status, json).end(JSON.stringify({ error }))
    if (row.path === '/v1/files') return res.writeHead(503).end('try later')
    return res.writeHead(200, sse).end('event: error\ndata: {"error":{"code":"unsupported_parameter"}}\n\n')
  })
  const { token } = await add('combined', { extraRoutes: true })
  for (const [status, error] of errors) {
    const r = await send(token, { input: 'ok' })
    assert.equal(r.status, status)
    assert.deepEqual(JSON.parse(r.text), { error })
  }
  assert.equal((await send(token, 'opaque', '/v1/files')).status, 503)
  assert.match((await send(token, { stream: true })).text, /unsupported_parameter/)
  assert.equal(hits.length, errors.length + 2)
  assert.equal((await portal('metrics')).totals.retries, 0)
})

test('truncated setup and mid-output streams signal failure, incomplete output is separate', async t => {
  const { add, hits, send, portal } = await fixture(t, (row, res, n) => {
    res
      .writeHead(200, sse)
      .end(
        [
          'data: {"type":"response.created"}\n\ndata: {"pa',
          'data: {"type":"response.output_text.delta","delta":"a"}\n\n',
          'data: {"type":"response.incomplete"}\n\n',
          'data: [DONE]\n\n',
        ][n - 1]
      )
  })
  const { token } = await add('turnsafe')
  assert.equal((await send(token, { stream: true })).status, 502)
  assert.match((await send(token, { stream: true })).text, /event: error/)
  await send(token, { stream: true })
  assert.equal((await send(token, { stream: true })).status, 502)
  assert.equal(hits.length, 4)
  const { totals } = await portal('metrics')
  assert.deepEqual([totals.failed, totals.interrupted, totals.incomplete, totals.delivered], [2, 1, 1, 0])
})

test('daily spending reserves output, reconciles provider-reported tokens, and rejects a later call locally', async t => {
  const { add, send, hits, portal } = await fixture(t, (_row, res) => {
    res.writeHead(200, json).end(
      JSON.stringify({
        id: 'response',
        output: [],
        usage: { input_tokens: 40, output_tokens: 20 },
      })
    )
  })
  const added = await add('relaydesk', {
    rates: [{ model: 'billable', inputRate: 1, outputRate: 1, context: 100000 }],
  })
  const profile = (await portal('config')).profiles[0]
  await portal('profile', {
    id: profile.id,
    providerId: profile.providerId,
    name: profile.name,
    mode: profile.mode,
    maxAttempts: 1,
    timeoutSec: 20,
    keepTurns: 80,
    foldStyle: 'lossless',
    concurrency: 0,
    outputReserve: 1,
    dailyUsd: 0.0001,
  })
  const body = { model: 'billable', input: 'x'.repeat(80) }
  assert.equal((await send(added.token, body)).status, 200)
  assert.equal((await send(added.token, body)).status, 200)
  assert.equal((await send(added.token, body)).status, 429)
  assert.equal(hits.length, 2)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.inputTokens, 80)
  assert.equal(metrics.totals.outputTokens, 40)
  assert.equal(metrics.totals.spentUsd, 0.00012)
  assert.equal(metrics.totals.rejected, 1)
  assert.ok(!JSON.stringify(metrics).includes('x'.repeat(80)))
})

test('health opens after provider failures, rejects locally while open and recovers on one request', async t => {
  const { add, send, hits, portal } = await fixture(
    t,
    (_row, res, count) => {
      if (count <= 2) return res.writeHead(503, json).end('busy')
      res.writeHead(200, json).end('{"id":"ok","output":[]}')
    },
    { healthOptions: { threshold: 2, cooldownMs: 8 } }
  )
  const added = await add('relaydesk', { breakerThreshold: 2, breakerCooldownSec: 5 })
  const profile = (await portal('config')).profiles[0]
  await portal('profile', {
    id: profile.id,
    providerId: profile.providerId,
    name: profile.name,
    mode: profile.mode,
    maxAttempts: 1,
    timeoutSec: 20,
    keepTurns: 80,
    foldStyle: 'lossless',
    concurrency: 0,
    outputReserve: 1,
    dailyUsd: 0,
  })
  const body = { model: 'mock', input: 'ok' }
  assert.equal((await send(added.token, body)).status, 503)
  assert.equal((await send(added.token, body)).status, 503)
  const blocked = await send(added.token, body)
  assert.equal(blocked.status, 503)
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
  assert.equal(hits.length, 2)
  assert.equal((await portal('metrics')).providerHealth[0].state, 'open')
  await new Promise(resolve => setTimeout(resolve, 5010))
  assert.equal((await send(added.token, body)).status, 200)
  assert.equal(hits.length, 3)
  assert.equal((await portal('metrics')).providerHealth[0].state, 'closed')
})

test('no passive health or model-discovery traffic is generated for an idle provider', async t => {
  const { add, hits, portal } = await fixture(t)
  await add()
  const summary = await portal('metrics')
  assert.equal(hits.length, 0)
  assert.deepEqual(summary.providerHealth, [])
  assert.equal(summary.usage.length, 1)
})

test('profile concurrency is enforced independently of provider and global limits', async t => {
  const hold = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const { add, send, portal, hits } = await fixture(
    t,
    (_row, res) => {
      ready.resolve()
      hold.promise.then(() => res.writeHead(200, json).end('{}'))
    },
    { maxInflight: 8, perProvider: 8 }
  )
  const added = await add('relaydesk')
  const profile = (await portal('config')).profiles[0]
  await portal('profile', {
    id: profile.id,
    providerId: profile.providerId,
    name: profile.name,
    mode: profile.mode,
    maxAttempts: 1,
    timeoutSec: 30,
    keepTurns: 80,
    foldStyle: 'lossless',
    concurrency: 1,
    dailyUsd: 0,
    outputReserve: 10,
  })
  const pending = send(added.token, { model: 'mock', input: 'one' })
  await ready.promise
  try {
    assert.equal((await send(added.token, { model: 'mock', input: 'two' })).status, 503)
    assert.equal((await portal('metrics')).inflight, 1)
  } finally {
    hold.resolve()
  }
  assert.equal((await pending).status, 200)
  assert.equal(hits.length, 1)
  assert.equal((await portal('metrics')).totals.rejected, 1)
})

test('spending reservations use explicit prices, provider usage reconciles, and unpriced caps fail closed', async t => {
  const { add, send, hits, portal } = await fixture(t, (_row, res) => {
    res.writeHead(200, json).end(
      JSON.stringify({
        id: 'response',
        output: [],
        usage: { input_tokens: 40, output_tokens: 20 },
      })
    )
  })
  const rates = [{ model: 'billable', inputRate: 1, outputRate: 1, context: 100000 }]
  const setup = await add('relaydesk', { rates })
  const profile = setup.config.profiles[0]
  await portal('profile', {
    id: profile.id,
    providerId: profile.providerId,
    name: profile.name,
    mode: profile.mode,
    maxAttempts: 1,
    timeoutSec: 20,
    keepTurns: 80,
    foldStyle: 'lossless',
    concurrency: 0,
    outputReserve: 1,
    dailyUsd: 0.0001,
  })
  const body = { model: 'billable', input: 'x'.repeat(80) }
  assert.equal((await send(setup.token, body)).status, 200)
  assert.equal((await send(setup.token, body)).status, 200)
  assert.equal((await send(setup.token, body)).status, 429)
  assert.equal(hits.length, 2)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.inputTokens, 80)
  assert.equal(metrics.totals.outputTokens, 40)
  assert.equal(metrics.totals.spentUsd, 0.00012)
  assert.equal(metrics.totals.rejected, 1)
  assert.ok(!JSON.stringify(metrics).includes('x'.repeat(80)))
})

test('passive provider health trips, stays local while open, and recovers on a half-open provider request', async t => {
  const recovery = Promise.withResolvers()
  const release = Promise.withResolvers()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { add, send, hits, portal } = await fixture(
    t,
    async (_row, res, count) => {
      if (count <= 2) return res.writeHead(503, json).end('busy')
      recovery.resolve()
      await release.promise
      res.writeHead(200, json).end('{"id":"ok","output":[]}')
    },
    { healthOptions: { threshold: 2, cooldownMs: 8 } }
  )
  const { token } = await add('relaydesk', { breakerThreshold: 2, breakerCooldownSec: 5 })
  const profile = (await portal('config')).profiles[0]
  await portal('profile', {
    id: profile.id,
    providerId: profile.providerId,
    name: profile.name,
    mode: profile.mode,
    maxAttempts: 1,
    timeoutSec: 20,
    keepTurns: 80,
    foldStyle: 'lossless',
    concurrency: 0,
    dailyUsd: 0,
    outputReserve: 1,
  })
  const body = { model: 'mock', input: 'ok' }
  assert.equal((await send(token, body)).status, 503)
  assert.equal((await send(token, body)).status, 503)
  const blocked = await send(token, body)
  assert.equal(blocked.status, 503)
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
  assert.equal(hits.length, 2)
  assert.equal((await portal('metrics')).providerHealth[0].state, 'open')
  now += 5001
  const probe = send(token, body)
  await recovery.promise
  try {
    assert.equal((await portal('metrics')).providerHealth[0].state, 'half-open')
    assert.equal((await send(token, body)).status, 503)
    assert.equal(hits.length, 3)
  } finally {
    release.resolve()
  }
  assert.equal((await probe).status, 200)
  assert.equal(hits.length, 3)
  assert.equal((await portal('metrics')).providerHealth[0].state, 'closed')
})

test('long text, mixed tool replies, parallel tool results and protected instruction order', () => {
  const text = 'long '.repeat(4500) + 'final marker'
  const first = {
    role: 'assistant',
    content: text,
    tool_calls: [{ id: 'one', function: { name: 'weather', arguments: '{}' } }],
  }
  const tool = { role: 'tool', tool_call_id: 'one', content: 'sunny' }
  const result = foldExcessModelTurns({ messages: [first, tool, ...exchanges(80)] })
  assert.equal(result.folded, 2)
  assert.ok(JSON.stringify(result.body.messages).includes(text))
  assert.equal(result.body.messages[1].role, 'user')
  const long = foldExcessModelTurns({ messages: [{ role: 'assistant', content: text }, ...exchanges(80)] })
  assert.ok(JSON.stringify(long.body).includes(text))
  const ids = ['a', 'b']
  const parallel = foldExcessModelTurns({
    input: [
      ...ids.map(call_id => ({ type: 'function_call', name: 'tool', arguments: '{}', call_id })),
      ...ids.map(call_id => ({ type: 'function_call_output', output: 'ok', call_id })),
      ...exchanges(79),
    ],
  })
  assert.equal(parallel.folded, 4)
  assert.ok(parallel.body.input.slice(0, 4).every(r => r.role === 'user'))
  const compact = foldExcessModelTurns(
    {
      messages: [
        { role: 'assistant', content: 'FIRST' },
        { role: 'developer', content: 'BOUNDARY' },
        { role: 'assistant', content: 'SECOND' },
        ...exchanges(80),
      ],
    },
    80,
    70,
    'compact'
  )
  assert.deepEqual(JSON.stringify(compact.body).match(/FIRST|BOUNDARY|SECOND/g), [
    'FIRST',
    'BOUNDARY',
    'SECOND',
  ])
})
test('newest session survives eviction and disk reload, raw identifiers and prompts stay out of storage', t => {
  const dir = work(t)
  const store = historyStore(dir, { capacity: 100 })
  const args = {
    provider: { id: 'one', account: 'first' },
    profile: { id: 'p', keepTurns: 80 },
    keyId: 'k',
    headers: {},
    call: { history() {} },
  }
  for (let i = 0; i < 101; i++) {
    store
      .begin({ ...args, body: { session_id: 'private-conversation-' + i, input: exchanges(1) } })
      .finish(true)
  }
  store
    .begin({ ...args, body: { session_id: 'private-conversation-100', input: 'private user input' } })
    .finish(false)
  store.flush()
  const restored = historyStore(dir)
  const snapshot = restored.snapshot([args])
  assert.equal(snapshot.length, 100)
  assert.equal(snapshot[0].requests, 2)
  assert.equal(snapshot[0].errors, 1)
  assert.equal(snapshot[0].peak, 1)
  assert.equal(restored.snapshot([{ ...args, provider: { ...args.provider, account: 'other' } }]).length, 0)
  assert.doesNotMatch(
    fs.readFileSync(join(dir, 'sessions.json'), 'utf8'),
    /private-conversation|private user input|question 0/
  )
})
test('an active switch during backoff cannot reroute the original request', async t => {
  const first = Promise.withResolvers()
  const { add, portal, hits, send, upstream } = await fixture(t, (_, res, n) => {
    if (n === 1) {
      first.resolve()
      return res.writeHead(503, { 'retry-after': '0.075' }).end('busy')
    }
    res.writeHead(200, json).end('{"ok":true}')
  })
  const a = await add()
  const b = await add('combined', { name: 'South', apiKey: 'south-secret', baseUrl: upstream + '/south' })
  const result = send(a.token, { input: 'one' })
  await first.promise
  await portal('activate', { id: b.profileId })
  await portal('revoke', { id: b.keyId })
  assert.equal((await result).status, 200)
  await send(a.token, { input: 'two' })
  assert.deepEqual(
    hits.map(r => r.path),
    ['/v1/responses', '/v1/responses', '/south/responses']
  )
  assert.deepEqual(
    hits.map(r => r.headers.authorization),
    ['Bearer private-fixture', 'Bearer private-fixture', 'Bearer south-secret']
  )
})
test('compact context correction and temporary failure share one finite attempt limit', async t => {
  const { send, add, portal, hits } = await fixture(t, (row, res, n) => {
    if (n === 1) return res.writeHead(400, json).end('{"error":{"code":"context_length_exceeded"}}')
    res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
  })
  const a = await add('combined')
  await portal('profile', { ...a.config.profiles[0], foldStyle: 'compact' })
  const input = exchanges(72).map(row => ({ ...row, content: row.content + 'abc'.repeat(1000) }))
  const r = await send(a.token, { input })
  assert.equal(r.status, 503)
  assert.equal(hits.length, 3)
  assert.ok(hits[1].body.length < hits[0].body.length)
  assert.ok(hits[2].body.equals(hits[1].body))
  const { totals, activity } = await portal('metrics')
  assert.deepEqual([totals.requests, totals.corrections, totals.attempts], [1, 1, 3])
  assert.equal(activity.length, 1)
  assert.equal(activity[0].history.sessionFolds, 1)
  assert.equal(activity[0].history.sessionRequests, 1)
  assert.equal(activity[0].history.keepTurns, 80)
  assert.equal(activity[0].history.effectiveKeepTurns, 36)
  assert.equal(activity[0].history.reason, 'shorter context')
  assert.ok(activity[0].history.audit.shortenedArchives > 0)
})
test('incremental requests retain original bytes, failure to open upstream increments errors', async t => {
  const { add, send, hits, portal } = await fixture(t)
  const a = await add('turnsafe')
  const data = JSON.stringify({ input: exchanges(82), previous_response_id: 'response-example' }, null, 2)
  await send(a.token, data)
  assert.equal(hits[0].body.toString(), data)
  assert.ok((await portal('metrics')).sessions[0].incremental)
  const b = await add('turnsafe', { name: 'offline', baseUrl: 'http://127.0.0.1:1/v1' })
  const r = await send(b.token, { input: 'one' })
  assert.equal(r.status, 502)
  assert.equal((await portal('metrics')).totals.failed, 1)
})
test('per-provider admission control and bounded live updates', async t => {
  const hold = Promise.withResolvers(),
    ready = Promise.withResolvers()
  const { root, add, send, headers, portal } = await fixture(
    t,
    (_, res) => {
      ready.resolve()
      hold.promise.then(() => res.writeHead(200, json).end('{}'))
    },
    { perProvider: 1 }
  )
  const a = await add()
  const live = await fetch(root + '/portal/events', { headers })
  const reader = live.body.getReader()
  const initial = await reader.read()
  assert.match(new TextDecoder().decode(initial.value), /"inflight":0/)
  const pending = send(a.token, {})
  await ready.promise
  try {
    assert.equal((await send(a.token, {})).status, 503)
    assert.equal((await portal('metrics')).inflight, 1)
  } finally {
    hold.resolve()
  }
  assert.equal((await pending).status, 200)
  const update = await reader.read()
  assert.match(new TextDecoder().decode(update.value), /"delivered":1/)
  await reader.cancel()
  const snapshot = await portal('metrics')
  assert.equal(snapshot.totals.rejected, 1)
  assert.equal(snapshot.inflight, 0)
})
test('CLI import preview is read only and explicitly applied import preserves existing local keys', async t => {
  const parent = work(t)
  const dir = join(parent, 'new')
  const file = join(parent, 'relay.json')
  const p = {
    name: 'Imported',
    baseUrl: 'https://test.invalid/v1',
    apiKey: 'private-fixture',
    token: 'f'.repeat(48),
  }
  const data = JSON.stringify({ providers: [p] })
  fs.writeFileSync(file, data)
  let output = ''
  const io = {
    stdout: {
      write(line) {
        output += line
      },
    },
  }
  const args = ['--data-dir', dir, '--import', file]
  await main(args, io)
  assert.equal(fs.existsSync(dir), false)
  assert.match(output, /Preview only/)
  await main([...args, '--apply'], io)
  assert.equal(openRegistry(dir).authenticate(p.token).provider.name, p.name)
  assert.equal(fs.readFileSync(file, 'utf8'), data)
  assert.ok(!output.includes(p.apiKey) && !output.includes(p.token))
})
test('the private portal serves the complete offline UI and logout ends the event stream', async t => {
  const { root, headers, portal } = await fixture(t)
  for (const path of [
    '',
    '/style.css',
    '/app.js',
    '/ui.js',
    '/views.js',
    '/icons.svg',
    '/mark.svg',
    '/tower.svg',
    '/fonts/dm-sans.woff2',
    '/fonts/geist-mono.woff2',
    '/fonts/newsreader.woff2',
  ]) {
    const response = await fetch(root + '/portal' + path)
    assert.equal(response.status, 200, path)
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.ok((await response.arrayBuffer()).byteLength > 100)
  }
  const stream = await fetch(root + '/portal/events', { headers })
  const reader = stream.body.getReader()
  assert.equal((await reader.read()).done, false)
  await portal('lock', {})
  assert.equal((await reader.read()).done, true)
  await portal('config', undefined, 401)
})
test('scoped request errors stay out of activity files and the gateway preserves local access headers', async t => {
  const { root, portal, headers, add, send, hits, gateway, dir } = await fixture(
    t,
    (_, res) => {
      res.writeHead(400, json).end('{"error":{"code":"invalid_parameter","message":"private-error-text"}}')
    },
    { logActivity: true }
  )
  const { token } = await add()
  await send(
    token,
    { model: 'fixture-' + token, input: 'private-prompt' },
    '/v1/responses?flag=private-query',
    {
      'x-api-key': token,
      'x-turnsafe-key': token,
      'x-gateway-revision': '1',
      cookie: 'should-stay-here',
    }
  )
  assert.equal(hits[0].path, '/v1/responses?flag=private-query')
  for (const k of ['x-api-key', 'x-turnsafe-key', 'x-gateway-revision', 'cookie'])
    assert.equal(hits[0].headers[k], undefined)
  const body = await (await fetch(root + '/portal/activity.log', { headers })).text()
  const summary = await portal('metrics')
  assert.equal(summary.totals.failed, 1)
  await gateway.close()
  const logs = fs.readFileSync(join(dir, 'activity.jsonl'), 'utf8')
  assert.equal(logs, body)
  for (const fragment of [
    token,
    'private-prompt',
    'private-fixture',
    'private-query',
    'private-error-text',
  ]) {
    assert.ok(!body.includes(fragment))
  }
})
test('stale test calls, malformed JSON, unsupported endpoints and excessive request bodies stop locally', async t => {
  const { add, send, hits } = await fixture(t, null, { retry: { maxBodyBytes: 64 } })
  const { token } = await add('combined', { endpoints: ['responses'] })
  assert.equal((await send(token, {}, '/v1/responses', { 'x-gateway-revision': '0' })).status, 409)
  assert.equal((await send(token, 'bad JSON')).status, 400)
  assert.equal((await send(token, [])).status, 400)
  assert.equal((await send(token, { input: 'p'.repeat(100) })).status, 413)
  assert.equal((await send(token, {}, '/v1/chat/completions')).status, 404)
  assert.equal((await send(token, {}, '/v1/files')).status, 404)
  assert.equal((await send(token, {}, '/v1/models')).status, 405)
  assert.equal((await send('invalid', {})).status, 401)
  assert.equal(hits.length, 0)
})

test('Combined stays within 80 native turns across a 100-turn limit and two pre-output failures', async t => {
  const before = [79, 80, 81, 99, 100, 101, 105, 250, 1000]
  const seen = []
  const { add, hits, send, portal } = await fixture(t, (row, res, n) => {
    const { input } = JSON.parse(row.body)
    const turns = input.filter(x => x.role === 'assistant' || x.type === 'function_call').length
    seen.push(turns)
    if (turns >= 100) return res.writeHead(400, json).end('{"error":{"code":"session_turn_limit_exceeded"}}')
    if (n === 5) return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
    if (n === 6) return res.writeHead(200, sse).end('data: {"type":"response.created"}\n\ndata: {"cut')
    res.writeHead(200, sse).end(good)
  })
  const { token } = await add('combined')
  for (const n of before) {
    const body = { model: 'fixture', session_id: 'long-fixture', stream: true, input: exchanges(n) }
    const result = await send(token, body)
    assert.equal(result.status, 200)
    assert.equal(result.text, good)
    const forwarded = JSON.parse(hits.at(-1).body)
    assert.equal(forwarded.session_id, body.session_id)
    assert.equal(seen.at(-1), Math.min(n, 80))
    assert.ok(hits.at(-1).body.includes('answer 0'))
    assert.equal(forwarded.input.at(-1).content, 'answer ' + (n - 1))
  }
  assert.ok(hits.slice(4, 7).every(item => hits[4].body.equals(item.body)))
  const summary = await portal('metrics')
  assert.equal(summary.totals.delivered, before.length)
  assert.equal(summary.totals.attempts, before.length + 2)
  assert.equal(summary.totals.retries, 2)
  assert.equal(summary.totals.folds, before.length - 2)
  assert.deepEqual(
    summary.activity.map(r => r.history.sessionFolds),
    [7, 6, 5, 4, 3, 2, 1, 0, 0]
  )
  assert.equal(summary.sessions[0].peak, 1000)
  assert.equal(summary.sessions[0].requests, before.length)
  assert.equal(summary.sessions[0].forwarded, 80)
  assert.equal(summary.sessions[0].errors, 0)
})

test('a provider hard turn limit is preserved and never retried, even under a 429', async t => {
  const message = '{"error":{"code":"session_turn_limit_exceeded","message":"100 turns"}}'
  const { add, hits, send, portal } = await fixture(t, (_, res) => res.writeHead(429, json).end(message))
  const { token } = await add('combined')
  const r = await send(token, { input: exchanges(101), model: 'fixture' })
  assert.equal(r.status, 429)
  assert.equal(r.text, message)
  assert.equal(hits.length, 1)
  const m = await portal('metrics')
  assert.equal(m.totals.failed, 1)
  assert.equal(m.totals.rejected, 0)
  assert.equal(m.providerHealth[0].recentFailures, 0)
  assert.equal(m.activity[0].providerCode, 'session_turn_limit_exceeded')
})

test('client_not_allowed is visible, never retried and its 403 error bytes are not counted as tokens', async t => {
  const message = '{"error":{"code":"client_not_allowed","message":"private text"}}'
  const { add, send, hits, portal } = await fixture(t, (_, res) => res.writeHead(403, json).end(message))
  const { token } = await add('combined')
  const result = await send(token, { model: 'fixture', input: 'hello', stream: true })
  const m = await portal('metrics')
  assert.equal(result.status, 403)
  assert.equal(result.text, message)
  assert.equal(hits.length, 1)
  assert.equal(m.totals.failed, 1)
  assert.equal(m.totals.outputTokens, 0)
  assert.equal(m.totals.estimatedInputTokens, 0)
  assert.equal(m.activity[0].providerCode, 'client_not_allowed')
  assert.doesNotMatch(JSON.stringify(m), /private text/)
})

test('connection resets with a single attempt trip the circuit, the next call stays local', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res) => res.destroy())
  const p = await add('combined', { breakerThreshold: 2 })
  await portal('profile', { ...p.config.profiles[0], maxAttempts: 1 })
  const body = { model: 'fixture', input: 'one' }
  assert.equal((await send(p.token, body)).status, 502)
  assert.equal((await send(p.token, body)).status, 502)
  const local = await send(p.token, body)
  assert.equal(local.status, 503)
  assert.equal(hits.length, 2)
  assert.ok(Number(local.headers.get('retry-after')) > 0)
  const m = await portal('metrics')
  assert.equal(m.providerHealth[0].state, 'open')
  assert.equal(m.providerHealth[0].requests, 2)
  assert.equal(m.totals.rejected, 1)
})

test('Combined aggregates actual and unknown attempt usage without double counting or losing it on stop', async t => {
  const { add, portal, send, gateway, dir } = await fixture(t, (_row, res, n) => {
    if (n === 1) return res.destroy()
    res
      .writeHead(200, sse)
      .end(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":30,"output_tokens":2}}}\n\n'
      )
  })
  const p = await add('combined', { rates: [{ model: 'billable', inputRate: 1, outputRate: 1 }] })
  const body = { model: 'billable', input: 'hello', stream: true, max_output_tokens: 12 }
  const estimate = Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4)
  await send(p.token, body)
  const m = await portal('metrics')
  assert.equal(m.activity[0].usage.source, 'mixed')
  assert.equal(m.totals.inputTokens, 30)
  assert.equal(m.totals.estimatedInputTokens, estimate)
  assert.equal(m.totals.outputTokens, 14)
  assert.equal(m.usage[0].inputTokens, estimate + 30)
  assert.equal(m.usage[0].unknownAttempts, 1)
  assert.equal(m.usage[0].estimatedUsd, (estimate + 44) / 1e6)
  await gateway.close()
  const persisted = JSON.parse(fs.readFileSync(join(dir, 'usage.json'), 'utf8'))
  assert.equal(persisted.entries.length, 2)
})

test('a graceful stop immediately persists daily usage without waiting for the debounce', async t => {
  const { add, send, gateway, dir } = await fixture(t, (_, res) =>
    res.writeHead(200, json).end('{"output":[],"usage":{"input_tokens":3,"output_tokens":4}}')
  )
  const { token } = await add('combined')
  await send(token, { model: 'fixture', input: 'hello' })
  await gateway.close()
  const rows = JSON.parse(fs.readFileSync(join(dir, 'usage.json'), 'utf8')).entries
  assert.equal(rows[0].input, 3)
  assert.equal(rows[0].output, 4)
})

test('Combined holds an early transient provider event and exposes one completed stream with all tool pairs', async t => {
  const { add, send, hits, portal } = await fixture(t, (_row, res, n) => {
    if (n === 1)
      return res
        .writeHead(200, sse)
        .end(
          'data: {"type":"response.created"}\n\ndata: {"type":"response.failed","response":{"error":{"code":"upstream_error"}}}\n\n'
        )
    res.writeHead(200, sse).end(good)
  })
  const { token } = await add('combined')
  const input = [{ role: 'developer', content: 'original instructions' }]
  for (let i = 0; i < 70; i++) {
    input.push(
      { role: 'user', content: 'Question ' + i },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'summary ' + i }] },
      { type: 'function_call', call_id: 'tool-' + i, name: 'test', arguments: JSON.stringify({ value: i }) },
      { type: 'function_call_output', call_id: 'tool-' + i, output: 'result-' + i + '-end' },
      { role: 'assistant', content: 'reply-' + i + '-end' }
    )
  }
  const result = await send(token, { model: 'test', input, stream: true })
  assert.equal(result.text, good)
  assert.equal(hits.length, 2)
  assert.ok(hits[0].body.equals(hits[1].body))
  const forwarded = JSON.parse(hits[1].body).input
  assert.deepEqual(forwarded[0], input[0])
  const ids = type => forwarded.filter(item => item.type === type).map(item => item.call_id)
  assert.equal(ids('function_call').length, 40)
  assert.deepEqual(ids('function_call'), ids('function_call_output'))
  for (let i = 0; i < 70; i++) {
    assert.ok(hits[0].body.includes('result-' + i + '-end'))
    assert.ok(hits[0].body.includes('reply-' + i + '-end'))
  }
  const m = await portal('metrics')
  assert.equal(m.activity[0].history.original, 140)
  assert.equal(m.activity[0].history.forwarded, 80)
  assert.equal(m.activity[0].outcome, 'delivered')
  assert.equal(m.totals.retries, 1)
  assert.equal(m.sessions[0].requests, 1)
})

test('Responses needs a terminal response even with [DONE], Chat supports a trailing usage frame and [DONE]', async t => {
  const bad = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\ndata: [DONE]\n\n'
  const ok =
    'data: {"choices":[{"delta":{"content":"good"},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\ndata: [DONE]\n\n'
  const { add, send, portal, hits } = await fixture(t, (_row, res, n) =>
    res.writeHead(200, sse).end(n === 1 ? bad : ok)
  )
  const { token } = await add('combined')
  const partial = await send(token, { input: 'a', stream: true })
  assert.match(partial.text, /partial/)
  assert.match(partial.text, /event: error/)
  assert.doesNotMatch(partial.text, /\[DONE\]/)
  const complete = await send(
    token,
    { messages: [{ role: 'user', content: 'a' }], stream: true },
    '/v1/chat/completions'
  )
  assert.equal(complete.text, ok)
  const m = await portal('metrics')
  assert.equal(m.totals.interrupted, 1)
  assert.equal(m.totals.delivered, 1)
  assert.equal(m.activity[0].usage.input, 12)
  assert.equal(m.activity[0].usage.output, 4)
  assert.equal(hits.length, 2)
})

test('streamed hard refusals survive intact and safe error codes are visible without the message', async t => {
  const refused =
    'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"session_request_limit_exceeded","message":"secret-message"}}}\n\n'
  const { add, send, hits, portal } = await fixture(t, (_row, res) => res.writeHead(200, sse).end(refused))
  const { token } = await add('combined')
  const result = await send(token, { model: 'fixture', stream: true, input: 'hi' })
  assert.equal(result.text, refused)
  assert.equal(hits.length, 1)
  const m = await portal('metrics')
  assert.equal(m.activity[0].providerCode, 'session_request_limit_exceeded')
  assert.equal(m.totals.outputTokens, 0)
  assert.equal(m.totals.delivered, 0)
  assert.equal(m.providerHealth[0].recentFailures, 0)
  assert.doesNotMatch(JSON.stringify(m), /secret-message/)
})

test('temporary errors before output and application rejections after a heartbeat preserve safe diagnostics', async t => {
  const { add, send, hits, portal } = await fixture(
    t,
    async (_row, res, n) => {
      if (n === 1) return res.writeHead(429, json).end('{"error":{"code":"rate_limit_exceeded"}}')
      await wait(55)
      res.writeHead(403, json).end('{"error":{"code":"client_not_allowed","message":"private text"}}')
    },
    { retry: { heartbeatMs: 8, baseDelayMs: 2, maxDelayMs: 3 } }
  )
  const { token } = await add('combined')
  const r = await send(token, { stream: true, model: 'fixture', input: 'hello' })
  assert.equal(r.status, 200)
  assert.equal(hits.length, 2)
  assert.match(r.text, /: TurnSafe Gateway waiting/)
  assert.match(r.text, /event: error/)
  assert.match(r.text, /client_not_allowed/)
  assert.doesNotMatch(r.text, /private text/)
  const m = await portal('metrics')
  assert.equal(m.activity[0].providerCode, 'client_not_allowed')
  assert.equal(m.activity[0].providerStatus, 403)
  assert.equal(m.totals.retries, 1)
  assert.equal(m.totals.delivered, 0)
  assert.equal(m.providerHealth[0].recentFailures, 0)
})

test('Combined never replays a client denial wrapped in HTTP 500 or trips its transport breaker', async t => {
  const { add, portal, send, hits } = await fixture(t, (_row, res, n) => {
    if (n === 1)
      return res.writeHead(500, json).end('{"error":{"type":"upstream_error","code":"client_not_allowed"}}')
    res.writeHead(200, sse).end(good)
  })
  const { token } = await add('combined', { breakerThreshold: 1 })
  const a = await send(token, { model: 'fixture', input: 'hello' })
  assert.equal(a.status, 500)
  assert.equal(hits.length, 1)
  const m = await portal('metrics')
  assert.equal(m.providerHealth[0].state, 'closed')
  assert.equal(m.providerHealth[0].recentFailures, 0)
  const b = await send(token, { model: 'fixture', input: 'hello', stream: true })
  assert.equal(b.text, good)
  assert.equal(hits.length, 2)
})

test('estimated cap refuses unpriced requests before any attempt and releases a hold on provider denial', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res) =>
    res.writeHead(403, json).end('{"error":{"code":"client_not_allowed"}}')
  )
  const p = await add('combined', { rates: [{ model: 'priced', inputRate: 1, outputRate: 2 }] })
  await portal('profile', { ...p.config.profiles[0], dailyUsd: 1, outputReserve: 128 })
  assert.equal((await send(p.token, { model: 'other', input: 'unknown' })).status, 429)
  assert.equal(hits.length, 0)
  assert.equal((await send(p.token, { model: 'priced', input: 'known' })).status, 403)
  const m = await portal('metrics')
  assert.equal(hits.length, 1)
  assert.equal(m.totals.rejected, 1)
  assert.equal(m.totals.failed, 1)
  assert.equal(m.usage[0].reservedUsd, 0)
  assert.equal(m.usage[0].remainingUsd, 1)
  assert.equal(m.activity[1].status, '429 DAILY LIMIT')
  assert.equal(m.providerHealth[0].requests, 1)
})

test('a forced stop drains active request metadata before returning or releasing storage', async t => {
  const ready = Promise.withResolvers()
  const { add, send, gateway, dir } = await fixture(
    t,
    (_, res) => {
      res.writeHead(200, sse).write('data: {"type":"response.output_text.delta","delta":"first"}\n\n')
      ready.resolve()
    },
    { graceMs: 45, logActivity: true }
  )
  const p = await add('combined')
  const pending = send(p.token, { model: 'test', session_id: 'fixture', input: 'x', stream: true }).catch(
    () => null
  )
  await ready.promise
  await gateway.close()
  const sessions = JSON.parse(fs.readFileSync(join(dir, 'sessions.json'), 'utf8')).sessions
  assert.equal(sessions[0].errors, 1)
  const log = JSON.parse(fs.readFileSync(join(dir, 'activity.jsonl'), 'utf8'))
  assert.equal(log.status, 'STOPPED')
  assert.equal(log.outcome, 'cancelled')
  assert.equal(log.tries, 1)
  assert.ok(fs.existsSync(join(dir, 'usage.json')))
  await pending
})

test('the dashboard summary renders provider latency and labels costs with no rate card', async t => {
  const { add, portal, send } = await fixture(t, (_, res) => res.writeHead(200, sse).end(good))
  const { token } = await add('combined')
  await send(token, { model: 'no-card', input: 'hi', stream: true })
  const m = await portal('metrics')
  const cfg = await portal('config')
  const { reliability, metricSummary } = await import('../web/views.js')
  const content = reliability(cfg)
  assert.match(content, /p50 .*p95 /)
  assert.match(content, /Missing rates for no-card/)
  assert.match(metricSummary(m, cfg), /Unpriced/)
  assert.doesNotMatch(metricSummary(m, cfg), /\$0\.000000/)
})

test('provider error codes outside the diagnostic list stay out of Activity, stats and usage', async t => {
  const { add, send, portal, gateway, dir } = await fixture(
    t,
    (_, res) =>
      res
        .writeHead(400, json)
        .end('{"error":{"code":"private_custom_code","message":"private custom message"}}'),
    { logActivity: true }
  )
  const { token } = await add('combined')
  const response = await send(token, { model: 'fixture', input: 'secret prompt' })
  assert.match(response.text, /private_custom_code/)
  const publicMetadata =
    JSON.stringify(await portal('metrics')) + (await send(token, undefined, '/stats')).text
  await gateway.close()
  const saved = fs
    .readdirSync(dir)
    .filter(name => ['activity.jsonl', 'usage.json', 'sessions.json'].includes(name))
    .map(name => fs.readFileSync(join(dir, name), 'utf8'))
    .join('')
  assert.doesNotMatch(publicMetadata + saved, /private_custom_code|private custom message|secret prompt/)
})

test('a pre-token failure, terminal report, and disconnect are observable without replay', async t => {
  const { add, root, hits, portal } = await fixture(t, (_, res, n) => {
    if (n === 1) return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
    res
      .writeHead(200, sse)
      .write(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":2}}}\n\n'
      )
  })
  const { token } = await add('combined')
  const abort = new AbortController()
  const r = await fetch(root + '/v1/responses', {
    method: 'POST',
    headers: { ...json, authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'fixture', input: 'hello', stream: true }),
    signal: abort.signal,
  })
  const reader = r.body.getReader()
  const chunk = await reader.read()
  assert.match(new TextDecoder().decode(chunk.value), /response.completed/)
  abort.abort()
  await reader.cancel().catch(() => {})
  for (let i = 0; i < 60; i++) {
    if ((await portal('metrics')).inflight === 0) break
    await wait(10)
  }
  const m = await portal('metrics')
  assert.equal(m.inflight, 0)
  assert.equal(m.totals.retries, 1)
  assert.equal(hits.length, 2)
  assert.equal(m.totals.cancelled, 1)
  assert.equal(m.activity[0].terminalEvent, 'response.completed')
  assert.equal(m.providerHealth[0].recentFailures, 0)
  assert.equal(m.totals.inputTokens, 10)
})

test('inference check distinguishes completed answers, interrupted streams, and safe client refusals', async () => {
  const { inferenceResult } = await import('../web/ui.js')
  const check = text => inferenceResult(true, 'responses', text)
  assert.ok(check(good).done)
  assert.ok(check('{"output":[],"status":"completed"}').done)
  assert.ok(!check('{"output":[],"status":"incomplete"}').done)
  assert.ok(
    !check('data: {"type":"response.output_text.delta","delta":"response.completed"}\n\ndata: [DONE]\n\n')
      .done
  )
  assert.ok(!check('data: {"type":"response.failed"}\n\ndata: [DONE]\n\n').done)
  assert.ok(inferenceResult(true, 'chat/completions', chat).done)
  assert.ok(
    !inferenceResult(
      true,
      'chat/completions',
      'data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
    ).done
  )
  const denied = inferenceResult(
    false,
    'responses',
    '{"error":{"code":"client_not_allowed","message":"private details"}}'
  )
  assert.equal(denied.done, false)
  assert.match(denied.message, /client_not_allowed/)
  assert.doesNotMatch(denied.message, /private details/)
})

test('a fixed-session request cap is independent of the history budget and is never retried', async t => {
  const seen = new Map()
  const { add, hits, portal, send } = await fixture(t, (row, res) => {
    const body = JSON.parse(row.body)
    const count = (seen.get(body.session_id) ?? 0) + 1
    seen.set(body.session_id, count)
    if (count >= 100)
      return res.writeHead(400, json).end('{"error":{"code":"session_request_limit_exceeded"}}')
    res.writeHead(200, json).end('{"output":[],"usage":{"input_tokens":12,"output_tokens":3}}')
  })
  const { token } = await add('combined')
  for (let n = 1; n <= 100; n++) {
    const r = await send(token, { model: 'mock', session_id: 'one-fixed-id', input: exchanges(n) })
    assert.equal(r.status, n < 100 ? 200 : 400)
    if (n === 100) assert.equal(JSON.parse(r.text).error.code, 'session_request_limit_exceeded')
  }
  assert.equal(hits.length, 100)
  assert.equal(seen.size, 1)
  assert.equal(seen.get('one-fixed-id'), 100)
  const m = await portal('metrics')
  assert.equal(m.totals.retries, 0)
  assert.equal(m.totals.delivered, 99)
  assert.equal(m.totals.failed, 1)
  assert.equal(m.sessions.length, 1)
  assert.equal(m.sessions[0].original, 100)
  assert.equal(m.sessions[0].forwarded, 80)
  assert.equal(m.sessions[0].requests, 100)
  assert.equal(m.sessions[0].errors, 1)
  assert.equal(m.activity[0].providerCode, 'session_request_limit_exceeded')
})

test('the client can switch providers with the same local key while a long response streams', async t => {
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers()
  const { add, portal, hits, upstream, send } = await fixture(t, async (row, res, n) => {
    if (n === 1) {
      res.writeHead(200, sse).write('data: {"type":"response.output_text.delta","delta":"from first"}\n\n')
      ready.resolve()
      await release.promise
      return res.end('data: {"type":"response.completed"}\n\n')
    }
    return res.writeHead(200, json).end('{"output":"from second"}')
  })
  const first = await add('combined')
  const second = await add('relaydesk', { name: 'B', apiKey: 'fixture-b', baseUrl: upstream + '/b' })
  const active = send(first.token, { input: exchanges(112), model: 'fixture', stream: true })
  await ready.promise
  try {
    await portal('activate', { id: second.profileId })
    await portal('provider-enabled', { id: first.providerId, enabled: false })
    const next = await send(first.token, { input: exchanges(112), model: 'fixture' })
    assert.equal(JSON.parse(next.text).output, 'from second')
    assert.equal(hits[1].headers.authorization, 'Bearer fixture-b')
    assert.equal(hits[1].path, '/b/responses')
    assert.equal(JSON.parse(hits[1].body).input.filter(m => m.role === 'assistant').length, 112)
  } finally {
    release.resolve()
  }
  const finished = await active
  assert.match(finished.text, /from first/)
  assert.match(finished.text, /response.completed/)
  assert.equal(hits[0].headers.authorization, 'Bearer private-fixture')
  assert.equal(JSON.parse(hits[0].body).input.filter(m => m.role === 'assistant').length, 80)
  const m = await portal('metrics')
  assert.equal(m.inflight, 0)
  assert.equal(m.totals.delivered, 2)
  assert.equal(m.activity[0].providerId, first.providerId)
  assert.equal(m.activity[1].providerId, second.providerId)
})

for (const stream of [false, true]) {
  for (const chatApi of [false, true]) {
    const path = chatApi ? '/v1/chat/completions' : '/v1/responses'
    test('effort comparison and output detail · ' + path + (stream ? ' SSE' : ' JSON'), async t => {
      const usage = chatApi
        ? {
            prompt_tokens: 90,
            completion_tokens: 15200,
            completion_tokens_details: { reasoning_tokens: 12450 },
          }
        : { input_tokens: 90, output_tokens: 15200, output_tokens_details: { reasoning_tokens: 12450 } }
      const result = chatApi
        ? { reasoning_effort: 'medium', choices: [{ finish_reason: 'stop' }], usage }
        : { reasoning: { effort: 'xhigh', summary: 'PRIVATE-SUMMARY' }, status: 'completed', usage }
      const frames = chatApi
        ? [
            {
              reasoning_effort: 'medium',
              choices: [{ delta: { content: 'example' }, finish_reason: 'stop' }],
            },
            { choices: [], usage },
          ]
        : [
            { type: 'response.created', response: { reasoning: { effort: 'medium' } } },
            { type: 'response.in_progress', response: result },
            { type: 'response.completed', response: result },
          ]
      const payload = stream
        ? frames.map(v => 'data: ' + JSON.stringify(v) + '\n\n').join('') + 'data: [DONE]\n\n'
        : JSON.stringify(result)
      const { add, send, portal, hits, root, headers } = await fixture(t, (_, res) =>
        res.writeHead(200, stream ? sse : json).end(payload)
      )
      const { token } = await add(chatApi ? 'relaydesk' : stream ? 'turnsafe' : 'combined')
      const body = JSON.stringify(
        chatApi
          ? { stream, messages: exchanges(2), reasoning_effort: 'xhigh' }
          : { stream, input: exchanges(2), reasoning: { effort: 'xhigh', summary: 'auto' } }
      )
      const response = await send(token, body, path)
      assert.equal(response.text, payload)
      assert.equal(hits[0].body.toString(), body)
      const row = (await portal('metrics')).activity[0]
      assert.deepEqual(row.reasoning, {
        requested: 'xhigh',
        reported: chatApi ? 'medium' : 'xhigh',
        reasoningTokens: 12450,
        outputTokens: 15200,
      })
      assert.equal(row.usage.output, 15200)
      const html = trace(row)
      assert.match(html, chatApi ? />Mismatch</ : />Matched</)
      assert.match(html, /81[.]9%/)
      assert.ok(html.indexOf('<h3>Reasoning') < html.indexOf('<h3>Timeline'))
      const exported = await fetch(root + '/portal/activity.log', { headers }).then(r => r.text())
      assert.doesNotMatch(exported + JSON.stringify(row) + html, /PRIVATE-SUMMARY/)
      assert.deepEqual(JSON.parse(exported).reasoning, row.reasoning)
    })
  }
}

test('reasoning details use the final attempt while usage accounts for both attempts', async t => {
  const { add, send, portal } = await fixture(t, (_, res, n) => {
    if (n === 1)
      return res.writeHead(503, json).end(
        JSON.stringify({
          error: { code: 'server_error' },
          reasoning: { effort: 'high' },
          usage: { input_tokens: 5, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 } },
        })
      )
    res.writeHead(200, json).end(JSON.stringify({ usage: { input_tokens: 6, output_tokens: 50 } }))
  })
  const { token } = await add('combined')
  await send(token, { input: 'hi', reasoning: { effort: 'high' } })
  const row = (await portal('metrics')).activity[0]
  assert.equal(row.tries, 2)
  assert.deepEqual(row.reasoning, { requested: 'high', outputTokens: 50 })
  assert.equal(row.usage.output, 110)
  assert.match(trace(row), /Unverified/)
  assert.match(trace(row), /Latest attempt only/)
  assert.doesNotMatch(trace(row), />Matched<|>Mismatch</)
})

test('no inferred effort or reasoning counts from estimates, provider prose, metadata or other routes', async t => {
  const { add, send, portal } = await fixture(t, (_req, res) =>
    res.writeHead(200, json).end(
      JSON.stringify({
        reasoning: { effort: 'PRIVATE-UPSTREAM' },
        output: [{ text: 'reasoning_effort: high' }],
        usage: { output_tokens_details: { reasoning_tokens: 'PRIVATE-TOKENS' } },
      })
    )
  )
  const { token } = await add('relaydesk')
  await send(token, { input: 'hello', reasoning_effort: 'PRIVATE-CLIENT' })
  await send(token, undefined, '/v1/models')
  const metrics = await portal('metrics')
  const [catalog, row] = metrics.activity
  assert.equal(catalog.reasoning, undefined)
  assert.doesNotMatch(trace(catalog), /Requested effort/)
  assert.deepEqual(row.reasoning, {})
  assert.ok(row.usage.output > 0)
  assert.match(trace(row), /Unverified/)
  assert.match(trace(row), /Total output tokens<\/dt><dd>Not reported/)
  assert.doesNotMatch(JSON.stringify(metrics) + trace(row), /PRIVATE-|NaN|Infinity/)
})

test('explicit none and zero counts remain distinguishable from missing evidence', async t => {
  const { add, send, portal } = await fixture(t, (_, res, n) =>
    res.writeHead(200, json).end(
      JSON.stringify({
        reasoning: { effort: 'none' },
        usage: { output_tokens: n === 1 ? 0 : 4, reasoning_tokens: 0 },
      })
    )
  )
  const { token } = await add('turnsafe')
  await send(token, { input: 'test', reasoning: { effort: 'none' } })
  await send(token, { input: 'test' })
  const [unspecified, zero] = (await portal('metrics')).activity
  assert.deepEqual(zero.reasoning, {
    requested: 'none',
    reported: 'none',
    reasoningTokens: 0,
    outputTokens: 0,
  })
  assert.match(trace(zero), />Matched</)
  assert.match(trace(zero), /Reasoning share<\/dt><dd>—/)
  assert.match(trace(unspecified), />Unverified</)
  assert.match(trace(unspecified), /0[.]0%/)
})

test('SSE snapshots never splice mismatched counts or infer an effort from token usage', async t => {
  const payload = [
    { type: 'response.created', response: { reasoning: { effort: 'high' } } },
    { type: 'response.in_progress', response: { usage: { output_tokens: 12, reasoning_tokens: 5 } } },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 40 } } },
  ]
    .map(data => 'data: ' + JSON.stringify(data) + '\n\n')
    .join('')
  const { add, send, portal } = await fixture(t, (_, res) => res.writeHead(200, sse).end(payload))
  const { token } = await add('combined')
  await send(token, { stream: true, input: 'test', reasoning: { effort: 'high' } })
  const row = (await portal('metrics')).activity[0]
  assert.deepEqual(row.reasoning, { requested: 'high', reported: 'high', outputTokens: 40 })
  assert.match(trace(row), /Reasoning share<\/dt><dd>—/)
  assert.match(trace(row), />Matched</)
})
