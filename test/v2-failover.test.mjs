import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'

// All providers and portal calls use the in-process adapter, including when
// another suite has enabled real loopback smoke tests in the environment.
delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()
const json = { 'content-type': 'application/json' }
const sse = { 'content-type': 'text/event-stream' }
const admin = 'local-management-fixture-only'
const request = { model: 'mock', input: 'fixture question' }
const busy = res => res.writeHead(503, { ...json, 'x-first-response': 'discard' })
  .end('{"error":{"code":"server_error","message":"private temporary failure"}}')
const ok = (res, name) => res.writeHead(200, json).end(JSON.stringify({ id: name, output: [] }))

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, respond = ({ name }, res) => ok(res, name), options = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-routing-fixture-'))
  const registry = openRegistry(dir)
  const hits = []
  const upstream = http.createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    const hit = {
      name: req.url.split('/')[1],
      path: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(parts)),
    }
    hits.push(hit)
    await respond(hit, res, hits.length)
  })
  const base = await listen(upstream)
  const gateway = createGateway({
    registry, dir, admin,
    retry: { baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 },
    ...options,
  })
  t.after(async () => {
    try {
      await gateway.close()
    } finally {
      upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  const root = await listen(gateway.server)
  const headers = { 'x-gateway': '1', ...json, origin: root }
  const unlock = await fetch(root + '/portal/unlock', {
    method: 'POST', headers, body: JSON.stringify({ key: admin }),
  })
  assert.equal(unlock.status, 200)
  headers.cookie = unlock.headers.get('set-cookie').split(';')[0]
  await unlock.text()
  async function portal(action, data, expected = 200) {
    const res = await fetch(root + '/portal/' + action, {
      method: data ? 'POST' : 'GET', headers,
      body: data && JSON.stringify({ revision: registry.revision, ...data }),
    })
    const result = await res.json()
    assert.equal(res.status, expected, action + ' ' + (result.error?.message || ''))
    return result
  }
  async function add(name, settings = {}) {
    const { providerId, profileId, keyId } = await portal('provider', {
      name, model: 'mock', baseUrl: base + '/' + name + '/v1', apiKey: 'mock-upstream-' + name, ...settings,
    })
    const { token } = await portal('reveal', { id: keyId })
    return { name, providerId, profileId, keyId, token }
  }
  const route = (members, mode = 'failover', sticky = true) => portal('routing', {
    mode, members: members.map(({ profileId }) => ({ profileId, weight: 1 })), sticky, stickyTtlSec: 1800,
  })
  async function send({ token }, body = request, extra = {}) {
    const res = await fetch(root + '/v1/responses', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + token, ...extra },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    const text = await res.text()
    await nextTurn()
    return { status: res.status, headers: res.headers, text }
  }
  return { hits, names: () => hits.map(hit => hit.name), portal, add, send, route, registry }
}

test('manual selection and pinned keys stay independent of automatic rotation', async t => {
  const { portal, names, add, send, route } = await fixture(t)
  const a = await add('A'), b = await add('B'), c = await add('C')
  await portal('activate', { id: c.profileId })
  assert.equal((await send(a)).status, 200)
  assert.equal((await send(b)).status, 200)
  assert.deepEqual(names(), ['C', 'B'])
  await route([a, b], 'round-robin')
  for (const key of [a, c, a, b, a]) assert.equal((await send(key)).status, 200)
  assert.deepEqual(names(), ['C', 'B', 'A', 'C', 'B', 'B', 'A'])
  await route([], 'manual')
  assert.equal((await send(a)).status, 200)
  assert.equal(names().at(-1), 'C')
})

test('a 503 before output fails over with the selected profile, credentials and per-destination accounting', async t => {
  const { hits, portal, names, add, send, route, registry } = await fixture(t, ({ name }, res) =>
    name === 'A' ? busy(res) : ok(res, name))
  const a = await add('A'), b = await add('B', { mode: 'combined' })
  await route([a, b])
  const response = await send(a, request, {
    'x-turnsafe-key': a.token, 'x-api-key': a.token, 'x-gateway-revision': String(registry.revision),
    'x-gateway-admin': 'local-only', cookie: 'local-only',
  })
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.text), { id: 'B', output: [] })
  assert.equal(response.headers.get('x-first-response'), null)
  assert.deepEqual(names(), ['A', 'B'])
  for (const { headers, name, path, body } of hits) {
    assert.equal(path, '/' + name + '/v1/responses')
    assert.equal(headers.authorization, 'Bearer mock-upstream-' + name)
    for (const key of ['x-turnsafe-key', 'x-api-key', 'x-gateway-revision', 'x-gateway-admin', 'cookie'])
      assert.equal(headers[key], undefined)
    assert.deepEqual(body, request)
  }
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.failovers, 1)
  assert.equal(metrics.totals.attempts, 2)
  assert.equal(metrics.totals.delivered, 1)
  assert.equal(metrics.inflight, 0)
  assert.equal(metrics.activity.length, 2)
  for (const target of [a, b]) {
    const row = metrics.activity.find(entry => entry.providerId === target.providerId)
    assert.equal(row.profileId, target.profileId)
    assert.equal(row.keyId, a.keyId)
    assert.equal(row.tries, 1)
    assert.equal(row.mode, target === a ? 'relaydesk' : 'combined')
    assert.equal(row.outcome, target === a ? 'failed' : 'delivered')
  }
  const serialized = JSON.stringify(metrics)
  for (const value of [a.token, b.token, 'mock-upstream-', request.input, 'private temporary failure', 'local-only'])
    assert.ok(!serialized.includes(value))
})

for (const limit of [1, 2, 3]) {
  test('all destinations share the first profile’s ' + limit + '-attempt ceiling', async t => {
    const { names, portal, add, send, route } = await fixture(t, (_, res) => busy(res))
    // The third case deliberately uses the default. A fallback's larger
    // allowance must never start a new attempt budget for this request.
    const a = await add('A', limit === 3 ? {} : { maxAttempts: limit })
    const members = [a]
    for (const name of ['B', 'C', 'D']) members.push(await add(name, { maxAttempts: 8 }))
    await route(members)
    const result = await send(a)
    assert.equal(result.status, 503)
    assert.deepEqual(names(), ['A', 'B', 'C'].slice(0, limit))
    const metrics = await portal('metrics')
    assert.equal(metrics.totals.attempts, limit)
    assert.equal(metrics.routingStats.failovers, limit - 1)
    assert.equal(metrics.totals.delivered, 0)
  })
}

test('an idempotency key never crosses provider boundaries on transient errors', async t => {
  const { hits, portal, add, send, route } = await fixture(t, ({ name }, res) =>
    name === 'A' ? busy(res) : ok(res, name))
  const a = await add('A'), b = await add('B')
  await route([a, b])
  const result = await send(a, request, { 'idempotency-key': 'fixture-operation' })
  assert.equal(result.status, 503)
  assert.ok(hits.length >= 1 && hits.length <= 3)
  for (const hit of hits) {
    assert.equal(hit.name, 'A')
    assert.equal(hit.headers['idempotency-key'], 'fixture-operation')
    assert.deepEqual(hit.body, request)
  }
  assert.equal((await portal('metrics')).routingStats.failovers, 0)
})

test('hard provider limits, credential refusals and nested denials are returned once and unchanged', async t => {
  let reply
  const { names, portal, add, send, route } = await fixture(t, (_, res) =>
    res.writeHead(reply.status, reply.headers).end(reply.body))
  const a = await add('A', { mode: 'combined' }), b = await add('B')
  await route([a, b])
  const cases = [
    [429, { error: { code: 'session_turn_limit_exceeded' } }],
    [429, { error: { code: 'insufficient_quota' } }],
    [403, { error: { code: 'client_not_allowed' } }],
    [500, { error: { code: 'invalid_api_key' } }],
    [503, { error: { code: 'server_error' }, response: { error: { code: 'session_request_limit_exceeded' } } }],
  ]
  for (const [status, body] of cases) {
    reply = { headers: json, status, body: JSON.stringify(body) }
    const result = await send(a)
    assert.equal(result.status, status)
    assert.equal(result.text, reply.body)
  }
  reply = {
    headers: sse, status: 200,
    body: 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"session_turn_limit_exceeded"}}}\n\n',
  }
  const stream = await send(a, { ...request, stream: true })
  assert.equal(stream.text, reply.body)
  assert.deepEqual(names(), Array(cases.length + 1).fill('A'))
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.failovers, 0)
  assert.equal(metrics.totals.retries, 0)
  assert.equal(metrics.providerHealth[0].recentFailures, 0)
})

test('an interrupted stream after the first text delta cannot restart on another provider', async t => {
  const delta = 'data: {"type":"response.output_text.delta","delta":"already delivered"}\n\n'
  const { names, portal, add, send, route } = await fixture(t, ({ name }, res) => {
    if (name === 'A') return res.writeHead(200, sse).end(delta)
    res.writeHead(200, sse).end('data: {"type":"response.completed"}\n\n')
  })
  const a = await add('A'), b = await add('B')
  await route([a, b])
  const result = await send(a, { ...request, stream: true })
  assert.equal(result.status, 200)
  assert.ok(result.text.startsWith(delta))
  assert.match(result.text, /event: error/)
  assert.doesNotMatch(result.text, /response\.completed/)
  assert.deepEqual(names(), ['A'])
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.failovers, 0)
  assert.equal(metrics.totals.interrupted, 1)
})

test('successful fallback establishes scoped affinity and reset clears only the selected provider', async t => {
  const { names, portal, add, send, route, registry } = await fixture(t, ({ name }, res, count) =>
    count === 1 ? busy(res) : ok(res, name))
  const a = await add('A'), b = await add('B')
  await route([a, b])
  const body = { ...request, session_id: 'mock-explicit-conversation' }
  const other = await portal('key', { name: 'Another follower', profileId: null })
  const key = await portal('reveal', { id: other.keyId })
  assert.equal((await send(a, body)).status, 200)
  assert.equal((await send(a, body)).status, 200)
  assert.equal((await send(key, body)).status, 200)
  assert.deepEqual(names(), ['A', 'B', 'B', 'A'])
  await portal('reset-health', { providerId: b.providerId, revision: registry.revision - 1 }, 409)
  assert.equal((await send(a, body)).status, 200)
  assert.equal(names().at(-1), 'B')
  await portal('reset-health', { providerId: b.providerId })
  assert.equal((await send(a, body)).status, 200)
  assert.equal(names().at(-1), 'A')
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.failovers, 1)
  assert.ok(!JSON.stringify(metrics).includes(body.session_id))
})

test('a tripped primary is skipped until reset and pinned keys cannot escape its circuit', async t => {
  const { names, portal, add, send, route } = await fixture(t, ({ name }, res, count) =>
    count === 1 ? busy(res) : ok(res, name))
  const a = await add('A'), b = await add('B', { breakerThreshold: 1, breakerCooldownSec: 60 })
  await route([b, a])
  assert.equal((await send(a)).status, 200)
  const state = async () => (await portal('metrics')).providerHealth.find(p => p.providerId === b.providerId)
  assert.equal((await state()).state, 'open')
  assert.equal((await send(b)).status, 503)
  assert.equal((await send(a)).status, 200)
  assert.deepEqual(names(), ['B', 'A', 'A'])
  await portal('reset-health', { providerId: b.providerId })
  assert.equal((await state()).state, 'closed')
  assert.equal((await send(a)).status, 200)
  assert.deepEqual(names(), ['B', 'A', 'A', 'B'])
})

test('fallback uses the destination model, rate card and spending reservation', async t => {
  const { hits, portal, add, send, route } = await fixture(t, ({ name }, res) => {
    if (name === 'A') return busy(res)
    res.writeHead(200, json).end('{"output":[],"usage":{"input_tokens":10,"output_tokens":5}}')
  })
  const a = await add('A', {
    dailyUsd: 1, outputReserve: 10, modelMap: { mock: 'first-model' },
    rates: [{ model: 'first-model', inputRate: 1, outputRate: 2 }],
  })
  const b = await add('B', {
    dailyUsd: 2, outputReserve: 10, modelMap: { mock: 'second-model' },
    rates: [{ model: 'second-model', inputRate: 4, outputRate: 8 }],
  })
  await route([a, b])
  assert.equal((await send(a)).status, 200)
  assert.deepEqual(hits.map(hit => hit.body.model), ['first-model', 'second-model'])
  const metrics = await portal('metrics')
  const usage = target => metrics.usage.find(row => row.profileId === target.profileId)
  assert.equal(usage(a).reservedUsd, 0)
  assert.equal(usage(b).reservedUsd, 0)
  assert.equal(usage(b).providerId, b.providerId)
  assert.equal(usage(b).inputTokens, 10)
  assert.equal(usage(b).outputTokens, 5)
  assert.equal(usage(b).estimatedUsd, 0.00008)
  assert.equal(usage(b).remainingUsd, 1.99992)
})

test('the fallback profile applies its own input budget before any upstream attempt', async t => {
  const { names, portal, add, send, route } = await fixture(t, ({ name }, res) =>
    name === 'A' ? busy(res) : ok(res, name))
  const a = await add('A')
  const b = await add('B', { mode: 'combined', inputLimitEnabled: true, maxInputTokens: 1 })
  await route([a, b])
  const result = await send(a, { ...request, input: 'synthetic protected input '.repeat(50) })
  assert.equal(result.status, 413)
  assert.equal(JSON.parse(result.text).error.code, 'input_token_limit_exceeded')
  assert.deepEqual(names(), ['A'])
  const metrics = await portal('metrics')
  const blocked = metrics.activity.find(row => row.profileId === b.profileId)
  assert.equal(blocked.tries, 0)
  assert.equal(blocked.history.budget.blocked, true)
  assert.equal(metrics.inflight, 0)
})

for (const limit of ['profile', 'provider']) {
  test('a saturated ' + limit + ' cannot receive another delivery through routing', async t => {
    const held = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { names, portal, add, send, route } = await fixture(t, async ({ name, body }, res) => {
      if (body.input === 'hold a slot') {
        held.resolve()
        await release.promise
      }
      ok(res, name)
    }, { perProvider: limit === 'provider' ? 1 : 4 })
    const a = await add('A')
    const b = await add('B', { concurrency: limit === 'profile' ? 1 : 4 })
    const selected = limit === 'provider'
      ? await portal('profile', { providerId: b.providerId, name: 'Second profile', concurrency: 4 })
      : b
    await route([selected, a])
    const first = send(b, { ...request, input: 'hold a slot' })
    try {
      await Promise.race([held.promise, first.then(() => assert.fail('slot was never reserved'))])
      const second = await send(a)
      assert.equal(second.status, 200)
      assert.deepEqual(names(), ['B', 'A'])
    } finally {
      release.resolve()
      assert.equal((await first).status, 200)
    }
    assert.equal((await send(a)).status, 200)
    assert.deepEqual(names(), ['B', 'A', 'B'])
    assert.equal((await portal('metrics')).inflight, 0)
  })
}

test('a local daily spending refusal never sends the request to another profile', async t => {
  const { names, portal, add, send, route } = await fixture(t)
  const a = await add('A', {
    dailyUsd: 0.000001, outputReserve: 100,
    rates: [{ model: 'mock', inputRate: 1, outputRate: 1 }],
  })
  const b = await add('B')
  await route([a, b])
  const result = await send(a)
  assert.equal(result.status, 429)
  assert.equal(JSON.parse(result.text).error.code, 'daily_limit')
  assert.deepEqual(names(), [])
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.rejected, 1)
  assert.equal(metrics.totals.attempts, 0)
  assert.equal(metrics.inflight, 0)
  assert.ok(metrics.usage.every(row => row.reservedUsd === 0))
})

test('provider-owned history cannot switch model or fail over to a different account', async t => {
  let status
  const { add, hits, send, route, portal } = await fixture(t, ({ name }, res) => {
    if (name === 'B') return ok(res, name)
    if (status === 503) return busy(res)
    res.writeHead(404, json).end(JSON.stringify({ error: { code: 'model_not_found' } }))
  })
  const a = await add('A', { fallbackModels: ['backup'], maxAttempts: 2, breakerThreshold: 10 })
  const b = await add('B')
  await route([a, b])
  for (const record of [
    { type: 'agent_message', content: [{ type: 'output_text', text: 'agent' }] },
    { type: 'function_call_output', call_id: 'call', output: [{ encrypted_content: 'fixture-encrypted' }] },
    { role: 'user', content: [{ type: 'input_file', file_id: 'fixture-file' }] },
  ]) {
    const body = { model: 'mock', session_id: 'fixture-session', input: [record] }
    for (status of [404, 503]) {
      const start = hits.length
      const result = await send(a, body)
      assert.equal(result.status, status)
      const attempted = hits.slice(start)
      assert.equal(attempted.length, status === 404 ? 1 : 2)
      for (const hit of attempted) {
        assert.equal(hit.name, 'A')
        assert.deepEqual(hit.body, body)
      }
    }
  }
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.failovers, 0)
  assert.equal(metrics.routingStats.modelFallbacks, 0)
  assert.doesNotMatch(JSON.stringify(metrics), /fixture-(encrypted|file|session)/)
})

test('shared cache keys keep independent header sessions and never rewrite client IDs', async t => {
  const { add, hits, send, route, portal, names } = await fixture(t)
  const a = await add('A'), b = await add('B')
  await route([a, b], 'round-robin')
  const body = { ...request, prompt_cache_key: 'shared-cache-key' }
  const continued = { ...body, input: [{ type: 'agent_message', content: [{ type: 'output_text', text: 'agent' }] }] }
  const submit = (session, data) => send(a, data, { 'x-session-id': session })
  assert.equal((await submit('fixture-a', body)).status, 200)
  assert.equal((await submit('fixture-b', continued)).status, 503)
  assert.equal((await submit('fixture-b', body)).status, 200)
  assert.equal((await submit('fixture-b', continued)).status, 200)
  assert.equal((await submit('fixture-a', continued)).status, 200)
  assert.deepEqual(names(), ['A', 'B', 'B', 'A'])
  assert.deepEqual(hits.map(hit => hit.body), [body, body, continued, continued])
  assert.deepEqual(hits.map(hit => hit.headers['x-session-id']), ['fixture-a', 'fixture-b', 'fixture-b', 'fixture-a'])
  const metrics = await portal('metrics')
  assert.equal(metrics.routingStats.stickySessions, 2)
  assert.doesNotMatch(JSON.stringify(metrics), /shared-cache-key|fixture-[ab]/)
})
