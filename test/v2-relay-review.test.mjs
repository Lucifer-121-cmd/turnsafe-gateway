import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { openRegistry } from '../src/registry.mjs'
import { relay } from '../src/relay.mjs'
import { createGateway } from '../src/server.mjs'
import { extractInputTokens, extractUsage } from '../src/usage.mjs'
import { estimateInputTokens } from '../src/input-budget.cjs'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { installMemoryTransport } from './memory.mjs'

delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()
const json = { 'content-type': 'application/json' }
const responses = '/v1/responses'
const compact = responses + '/compact'
const overflow = { error: { code: 'context_length_exceeded' } }
const checkpoint = {
  object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'fixture-checkpoint' }],
  usage: { input_tokens: 123, output_tokens: 12 },
}
const completed = { status: 'completed', output: [], usage: { input_tokens: 45, output_tokens: 6 } }
const history = {
  model: 'alias', session_id: 'fixture-session',
  input: [
    ...Array.from({ length: 7 }, (_, i) => [
      { role: 'user', content: 'Question ' + i },
      { role: 'assistant', content: 'Answer '.repeat(200) },
    ]).flat(),
    { role: 'user', content: 'Final question' },
  ],
}
const reply = (res, data, status = 200) => res.writeHead(status, json).end(JSON.stringify(data))
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, settings, handle) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-relay-review-'))
  const hits = []
  const upstream = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const hit = { path: req.url, body: JSON.parse(Buffer.concat(chunks)) }
    hits.push(hit)
    handle(hit, res, hits.length)
  })
  let gateway
  t.after(async () => {
    try {
      await gateway?.close()
    } finally {
      upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  const baseUrl = await listen(upstream) + '/v1'
  const registry = openRegistry(dir)
  const edit = (op, fields) => registry.edit(op, { revision: registry.revision, ...fields })
  const added = edit('provider', {
    name: 'Review', baseUrl, apiKey: 'test-provider-only',
    rates: [{ model: 'real', inputRate: 1, outputRate: 1 }], ...settings,
  })
  const { token } = edit('reveal', { id: added.keyId })
  gateway = createGateway({
    registry, dir, admin: 'synthetic-local-admin-for-tests',
    retry: { baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 },
  })
  const root = await listen(gateway.server)
  async function send(path, body) {
    const res = await fetch(root + path, {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + token }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    const text = await res.text()
    await nextTurn()
    return { status: res.status, text, ...gateway.snapshot() }
  }
  return { hits, send, edit, added, gateway }
}

const compactSettings = {
  mode: 'combined', nativeCompact: true, autoCompact: true, foldCache: true,
  modelMap: { alias: 'real' }, reasoningEffort: 'high', dailyUsd: 1,
}

test('standalone compaction uses the same mapped model on the wire and on the rate card', async t => {
  const { hits, send } = await fixture(t, compactSettings, (_, res) => reply(res, checkpoint))
  const result = await send(compact, history)
  assert.equal(result.status, 200)
  assert.deepEqual(hits.map(hit => hit.path), [compact])
  assert.equal(hits[0].body.model, 'real')
  assert.deepEqual(hits[0].body.input, history.input)
  assert.equal(result.activity[0].model, 'real')
  assert.equal(result.usage[0].estimatedUsd, 0.000135)
  assert.equal(result.usage[0].reservedUsd, 0)
})

test('automatic compaction preserves the mapped model, reasoning effort and accounting across retries', async t => {
  const { hits, send } = await fixture(t, compactSettings, ({ path, body }, res) => {
    if (path === compact) return reply(res, checkpoint)
    if (body.input.some(item => item.type === 'compaction')) return reply(res, completed)
    reply(res, overflow, 400)
  })
  const result = await send(responses, history)
  assert.equal(result.status, 200)
  assert.deepEqual(hits.map(hit => hit.path), [responses, compact, responses])
  assert.deepEqual(hits.map(hit => hit.body.model), ['real', 'real', 'real'])
  for (const hit of [hits[0], hits[2]]) assert.equal(hit.body.reasoning.effort, 'high')
  assert.deepEqual(hits[2].body.input.at(-1), history.input.at(-1))
  assert.equal(result.totals.attempts, 3)
  assert.equal(result.totals.spentUsd, 0.000186)
  assert.equal(result.usage[0].reservedUsd, 0)
  assert.doesNotMatch(JSON.stringify(result.activity), /fixture-checkpoint|fixture-session/)
})

test('a saved checkpoint cannot be reused after remapping the same public alias', async t => {
  const { hits, send, edit, added } = await fixture(t, { ...compactSettings, dailyUsd: 0 }, ({ path, body }, res) => {
    if (path === compact) return reply(res, checkpoint)
    if (body.input.some(item => item.type === 'compaction')) return reply(res, completed)
    reply(res, overflow, 400)
  })
  assert.equal((await send(responses, history)).status, 200)
  edit('provider', { ...added.config.providers[0], modelMap: { alias: 'replacement' } })
  const result = await send(responses, history)
  assert.equal(result.status, 200)
  assert.deepEqual(hits.filter(hit => hit.path === compact).map(hit => hit.body.model), ['real', 'replacement'])
  assert.equal(result.activity[0].checkpointReused, false)
})

for (const [protocol, path, body, replyBody] of [
  ['anthropic', '/v1/messages', { model: 'real', max_tokens: 3, messages: [{ role: 'user', content: 'hi' }] },
    { type: 'message', stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }],
  ['google', '/v1beta/models/real:generateContent', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    { promptFeedback: { blockReason: 'SAFETY' } }],
  ['google', '/v1beta/models/real:generateContent', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    { candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'MAX_TOKENS' }] }],
]) {
  const reason = replyBody.stop_reason ?? replyBody.promptFeedback?.blockReason ?? replyBody.candidates[0].finishReason
  test(protocol + ' JSON ' + reason + ' stays incomplete in both native and translated delivery', async t => {
    const { hits, send } = await fixture(t, { protocol }, (_, res) => reply(res, replyBody))
    const native = await send(path, body)
    assert.equal(native.status, 200)
    assert.deepEqual(JSON.parse(native.text), replyBody)
    assert.equal(native.totals.incomplete, 1)
    const translated = await send(responses, { model: 'real', input: 'hi', max_output_tokens: 3 })
    assert.equal(translated.status, 200)
    assert.equal(JSON.parse(translated.text).status, 'incomplete')
    assert.equal(translated.totals.incomplete, 2)
    assert.equal(translated.totals.delivered, 0)
    assert.deepEqual(translated.routingStats.providers, [])
    assert.deepEqual(Object.keys(translated.lastDeliveries), [])
    assert.equal(hits.length, 2)
  })
}

test('translated error events count provider-reported usage exactly once', async t => {
  const frame = {
    type: 'response.failed', response: {
      error: { code: 'invalid_request_error', message: 'synthetic rejection' },
      usage: { input_tokens: 25, output_tokens: 2 },
    },
  }
  const { hits, send } = await fixture(t, { protocol: 'responses' }, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
      .end('event: response.failed\ndata: ' + JSON.stringify(frame) + '\n\n')
  })
  const native = await send(responses, { model: 'real', input: 'hi', stream: true })
  assert.equal(native.totals.inputTokens, 25)
  const translated = await send('/v1/chat/completions', {
    model: 'real', stream: true, messages: [{ role: 'user', content: 'hi' }],
  })
  assert.match(translated.text, /invalid_request_error/)
  assert.equal(hits.length, 2)
  assert.equal(translated.activity[0].usage?.source, 'provider')
  assert.equal(translated.totals.inputTokens, 50)
  assert.equal(translated.totals.outputTokens, 4)
  assert.equal(translated.totals.spentUsd, 0.000054)
  assert.doesNotMatch(JSON.stringify(translated.activity), /synthetic rejection/)
})

test('missing or malformed usage never turns into a reported zero', () => {
  for (const invalid of [null, undefined, false, '', [], -1, 0.5]) {
    const data = { usage: { input_tokens: 25, outputTokens: invalid } }
    assert.equal(extractInputTokens(data), 25)
    assert.equal(extractUsage(data), null)
    assert.equal(extractUsage({ usage: { inputTokens: invalid, output_tokens: 2 } }), null)
    assert.equal(extractUsage({ usageMetadata: { promptTokenCount: 25, candidatesTokenCount: invalid } }), null)
  }
  assert.deepEqual(extractUsage({ usage: { input_tokens: 25, output_tokens: 0 } }), {
    source: 'provider', input: 25, output: 0,
  })
})

test('an already expired shared deadline cannot start another provider attempt', async t => {
  let hits = 0, attempts = 0, operation
  const upstream = http.createServer((_, res) => {
    hits++
    reply(res, completed)
  })
  const baseUrl = await listen(upstream) + '/v1'
  const gateway = http.createServer((req, res) => {
    const parsed = { model: 'real', input: 'hello' }
    operation = relay(req, res, {
      provider: { baseUrl, apiKey: 'test-provider-only' },
      profile: { mode: 'relaydesk', timeoutSec: 60, maxAttempts: 3, outputReserve: 10 },
      stopAt: -1, remaining: 2, allowFailover: true, parsed, wire: Buffer.from(JSON.stringify(parsed)),
      call: {
        model() {}, reserve() { return true }, attempt() { attempts++ },
        received() {}, finish() {}, retry() {},
      },
    })
  })
  t.after(() => {
    gateway.close()
    upstream.close()
  })
  const res = await fetch(await listen(gateway) + responses, { method: 'POST', signal: AbortSignal.timeout(5000) })
  await res.text()
  const result = await operation
  assert.equal(hits, 0)
  assert.equal(attempts, 0)
  assert.equal(result.attempts, 0)
  assert.equal(result.failover, false)
  assert.equal(res.status, 504)
})

test('longer fallback IDs re-fit complete older tool pairs under the same cap and session', async t => {
  const input = [
    { type: 'function_call', name: 'read', call_id: 'abc', arguments: '{}' },
    { type: 'function_call_output', call_id: 'abc', output: 'OLD-DATA-'.repeat(150) },
    ...Array.from({ length: 4 }, (_, i) => ({ role: 'assistant', content: 'recent-' + i })),
    { role: 'user', content: 'active' },
  ]
  const first = { model: 'a', session_id: 'same-session', input }
  const backup = 'long-model-name-'.repeat(8)
  const limit = estimateInputTokens(foldExcessModelTurns(first, 4, 70, 'lossless', 'stable').body)
  const { hits, send } = await fixture(t, {
    mode: 'combined', fallbackModels: [backup], inputLimitEnabled: true, keepTurns: 4, maxInputTokens: limit,
  }, (_, res, n) => n === 1 ? reply(res, { error: { code: 'model_not_found' } }, 404) : reply(res, completed))
  const result = await send(responses, first)
  assert.equal(result.status, 200)
  assert.equal(hits.length, 2)
  assert.equal(estimateInputTokens(hits[0].body), limit)
  assert.ok(estimateInputTokens(hits[1].body) <= limit)
  assert.equal(hits[1].body.model, backup)
  assert.match(JSON.stringify(hits[1].body), /archived 2 older folded items/)
  assert.doesNotMatch(JSON.stringify(hits[1].body), /OLD-DATA-/)
  assert.deepEqual(hits[1].body.input.slice(-5), input.slice(-5))
  assert.equal(result.activity[0].history.budget.archiveSaved, true)
  assert.deepEqual([result.sessions[0].requests, result.sessions[0].folds], [1, 1])
  assert.equal(result.capacity.buffered, 0)
})

test('a fallback whose protected request exceeds the limit is never sent', async t => {
  const first = { model: 'a', input: 'This is a protected prompt.' }
  const { hits, send } = await fixture(t, {
    mode: 'combined', fallbackModels: ['long-model-name-'.repeat(8)], inputLimitEnabled: true,
    maxInputTokens: estimateInputTokens(first),
  }, (_, res) => reply(res, { error: { code: 'model_not_found' } }, 404))
  const result = await send(responses, first)
  assert.equal(result.status, 413)
  assert.equal(hits.length, 1)
  assert.equal(result.activity[0].history.budget.blocked, true)
  assert.equal(result.totals.attempts, 1)
  assert.equal(result.usage[0].reservedUsd, 0)
})

test('model fallback settles each reported attempt against its own price and releases the reservation', async t => {
  const { hits, send } = await fixture(t, {
    mode: 'combined', dailyUsd: 5, fallbackModels: ['backup'],
    rates: [
      { model: 'real', inputRate: 1, outputRate: 1 },
      { model: 'backup', inputRate: 2, outputRate: 2 },
    ],
  }, (_, res, count) => {
    if (count === 1) return reply(res, {
      error: { code: 'model_not_found' }, usage: { input_tokens: 50, output_tokens: 1 },
    }, 404)
    reply(res, completed)
  })
  const result = await send(responses, { model: 'real', input: 'hello' })
  assert.deepEqual(hits.map(hit => hit.body.model), ['real', 'backup'])
  assert.equal(result.status, 200)
  assert.equal(result.totals.inputTokens, 95)
  assert.equal(result.totals.outputTokens, 7)
  assert.equal(result.totals.spentUsd, 0.000153)
  assert.equal(result.usage[0].reservedUsd, 0)
  assert.equal(result.routingStats.modelFallbacks, 1)
})

// Different base paths let the same isolated server observe every destination.
async function pool(t, handle, settings = {}) {
  const primary = await fixture(t, {
    mode: 'combined', modelMap: { alias: 'real' }, fallbackModels: ['backup'],
    nativeCompact: true, autoCompact: true, ...settings,
  }, handle)
  const { edit, added } = primary
  const secondary = edit('provider', {
    name: 'Secondary', baseUrl: added.config.providers[0].baseUrl + '/secondary', apiKey: 'test-secondary-only',
  })
  edit('routing', {
    mode: 'failover', members: [added, secondary].map(({ profileId }) => ({ profileId, weight: 1 })),
  })
  return primary
}

function assertFinal(result, hits) {
  assert.deepEqual(hits.map(hit => [hit.path, hit.body.model]), [[responses, 'real']])
  assert.equal(result.totals.attempts, 1)
  assert.equal(result.totals.retries, 0)
  assert.equal(result.totals.delivered, 0)
  assert.equal(result.routingStats.modelFallbacks, 0)
  assert.equal(result.routingStats.failovers, 0)
  assert.equal(result.routingStats.compactions, 0)
  assert.equal(result.providerHealth[0].recentFailures, 0)
  assert.ok(result.usage.every(row => row.reservedUsd === 0))
  assert.equal(result.inflight, 0)
}

for (const [status, error] of [
  [403, { code: 'client_not_allowed' }],
  [401, { type: 'authentication_error' }],
  [429, { code: 'insufficient_quota' }],
  [500, { type: 'permission_error' }],
  [404, { code: 'model_not_found', type: 'permission_error' }],
  [400, { code: 'context_length_exceeded', type: 'insufficient_quota' }],
]) {
  test('a hard refusal is final even with fallback and compaction enabled (' + status + ' ' +
      (error.type ?? error.code) + ')', async t => {
    const { hits, send } = await pool(t, (_, res) => reply(res, { error }, status))
    const result = await send(responses, history)
    assertFinal(result, hits)
    assert.equal(result.status, status)
    assert.deepEqual(JSON.parse(result.text), { error })
  })
}

test('a translated permission error terminates before retry, model fallback or provider failover', async t => {
  const { hits, send } = await pool(t, (_, res) => {
    const frame = { type: 'response.failed', response: { error: { type: 'permission_error', message: 'synthetic refusal' } } }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(frame) + '\n\n')
  }, { protocol: 'responses' })
  const result = await send('/v1/chat/completions', {
    model: 'alias', stream: true, messages: [{ role: 'user', content: 'hello' }],
  })
  assertFinal(result, hits)
  assert.match(result.text, /permission_error/)
  assert.doesNotMatch(JSON.stringify(result.activity), /synthetic refusal/)
})

test('a rejected compact operation stops before resending or switching provider', async t => {
  const { hits, send } = await pool(t, ({ path }, res) => {
    if (path === compact) return reply(res, { error: { code: 'client_not_allowed', message: 'private error' } }, 403)
    reply(res, overflow, 400)
  })
  const result = await send(responses, history)
  assert.equal(result.status, 403)
  assert.equal(JSON.parse(result.text).error.code, 'client_not_allowed')
  assert.deepEqual(hits.map(hit => [hit.path, hit.body.model]), [[responses, 'real'], [compact, 'real']])
  assert.equal(result.totals.attempts, 2)
  assert.equal(result.routingStats.failovers, 0)
  assert.equal(result.routingStats.modelFallbacks, 0)
  assert.equal(result.routingStats.compactions, 0)
  assert.doesNotMatch(JSON.stringify(result.activity), /private error/)
})

for (const [label, error, nested] of [
  ['nested permission refusal', { code: 'server_error' }, { type: 'permission_error' }],
  ['outer permission refusal', { type: 'permission_error' }, { code: 'server_error' }],
]) {
  for (const stream of [false, true]) {
    test(label + ' is final in ' + (stream ? 'translated SSE' : 'JSON'), async t => {
      const data = { type: 'response.failed', error, response: { error: nested } }
      const { hits, send } = await pool(t, (_, res) => {
        if (!stream) return reply(res, data, 503)
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(data) + '\n\n')
      }, { protocol: 'responses' })
      const result = stream
        ? await send('/v1/chat/completions', { model: 'alias', stream, messages: [{ role: 'user', content: 'hi' }] })
        : await send(responses, history)
      assertFinal(result, hits)
      assert.match(result.text, /permission_error/)
    })
  }
}

test('shutdown during a pooled request releases reservations and cannot start a fallback', async t => {
  const started = Promise.withResolvers()
  const { hits, send, gateway } = await pool(t, () => started.resolve(), { dailyUsd: 1 })
  const pending = send(responses, history)
  const settled = Promise.allSettled([pending])
  await Promise.race([started.promise, settled.then(() => assert.fail('request never reached the primary'))])
  await gateway.close()
  await settled
  const result = gateway.snapshot()
  assert.deepEqual(hits.map(hit => [hit.path, hit.body.model]), [[responses, 'real']])
  assert.equal(result.totals.attempts, 1)
  assert.equal(result.totals.cancelled, 1)
  assert.equal(result.totals.retries, 0)
  assert.equal(result.routingStats.failovers, 0)
  assert.equal(result.inflight, 0)
  assert.equal(result.capacity.inflight, 0)
  assert.equal(result.capacity.buffered, 0)
  assert.ok(result.usage.every(row => row.reservedUsd === 0))
})

test('an oversized 5xx error is returned once without interpreting a partial refusal', async t => {
  const payload = JSON.stringify({
    error: { message: 'synthetic-error'.repeat(85000), code: 'session_turn_limit_exceeded' },
  })
  const { send, hits } = await pool(t, (_, res) => res.writeHead(503, json).end(payload))
  const result = await send(responses, { model: 'alias', input: 'hello' })
  assert.deepEqual(hits.map(hit => [hit.path, hit.body.model]), [[responses, 'real']])
  assert.equal(result.status, 503)
  assert.ok(result.text === payload, 'The complete error must be preserved byte for byte')
  assert.equal(result.totals.attempts, 1)
  assert.equal(result.totals.retries, 0)
  assert.equal(result.routingStats.failovers, 0)
  assert.equal(result.routingStats.modelFallbacks, 0)
  assert.doesNotMatch(JSON.stringify(result.activity), /synthetic-error/)
})

function addDestinations({ edit, added }, settings) {
  const extra = settings.map((options, index) => edit('provider', {
    name: 'Secondary ' + index, baseUrl: added.config.providers[0].baseUrl + '/secondary-' + index,
    apiKey: 'test-secondary-' + index, ...options,
  }))
  edit('routing', {
    mode: 'failover', members: [added, ...extra].map(({ profileId }) => ({ profileId, weight: 1 })),
  })
}

for (const [label, seconds, expiredAt] of [
  ['first', [5, 60, 60], 2],
  ['second', [60, 5, 60], 2],
  ['already expired second', [60, 5, 60], 1],
]) {
  test('the ' + label + ' profile deadline prevents a later failover from restarting the clock', async t => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const primary = await fixture(t, { timeoutSec: seconds[0] }, (_, res, index) => {
      if (index === expiredAt) now += 5001
      reply(res, { error: { code: 'server_error' } }, 503)
    })
    addDestinations(primary, seconds.slice(1).map(timeoutSec => ({ timeoutSec })))
    const result = await primary.send(responses, { model: 'real', input: 'hello' })
    assert.deepEqual(primary.hits.map(hit => hit.path), [responses, '/v1/secondary-0/responses'].slice(0, expiredAt))
    assert.equal(result.status, 504)
    assert.equal(result.totals.attempts, expiredAt)
    assert.equal(result.routingStats.failovers, expiredAt - 1)
    assert.equal(result.inflight, 0)
    assert.equal(result.capacity.buffered, 0)
  })
}

test('a tighter intermediate attempt limit persists when a later provider permits more attempts', async t => {
  const primary = await fixture(t, { maxAttempts: 5 }, (_, res) => reply(res, { error: { code: 'server_error' } }, 503))
  addDestinations(primary, [{ maxAttempts: 2 }, { maxAttempts: 5 }])
  const result = await primary.send(responses, { model: 'real', input: 'hello' })
  assert.deepEqual(primary.hits.map(hit => hit.path), [responses, '/v1/secondary-0/responses', '/v1/secondary-1/responses'])
  assert.equal(result.status, 503)
  assert.equal(result.totals.attempts, 3)
  assert.equal(result.routingStats.failovers, 2)
  assert.equal(result.totals.retries, 0)
})
