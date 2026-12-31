import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRouter, supportsPath } from '../src/routing.mjs'

function makeRoute(id, provider = {}) {
  return {
    provider: {
      id,
      account: 'account-' + id,
      enabled: true,
      endpoints: ['responses', 'chat/completions'],
      nativeCompact: true,
      ...provider,
    },
    profile: { id: 'profile-' + id, providerId: id },
  }
}

function fixture(mode = 'failover', weights = [1, 1, 1], options = {}) {
  const routes = weights.map((_, index) => makeRoute(String.fromCharCode(97 + index)))
  const route = { ...routes[0], keyId: 'local-key-id', revision: 42, pinned: false }
  const routing = {
    mode,
    sticky: true,
    stickyTtlSec: 30,
    members: routes.map(({ profile }, i) => ({ profileId: profile.id, weight: weights[i] })),
  }
  let time = 1000
  const router = createRouter({ now: () => time, ...options })
  const plan = overrides => router.plan({ route, routes, routing, path: '/v1/responses', ...overrides })
  const ids = overrides => plan(overrides).map(candidate => candidate.provider.id)
  return { routes, route, routing, router, plan, ids, advance: ms => { time += ms } }
}

test('only explicitly unpinned keys with an automatic mode can use the configured pool', () => {
  const { route, routes, ids, routing } = fixture()
  const available = () => assert.fail('manual and pinned keys are admitted separately')
  for (const pinned of [true, undefined, null, 0]) {
    assert.deepEqual(ids({ route: { ...route, ...routes[2], pinned }, available }), ['c'])
  }
  for (const mode of ['manual', undefined, 'unknown'])
    assert.deepEqual(ids({ routing: { ...routing, mode }, available }), ['a'])
  route.provider.enabled = false
  assert.deepEqual(ids({ route: { ...route, pinned: true } }), [])
  assert.deepEqual(ids(), ['b', 'c'])
  assert.deepEqual(ids({ routing: { ...routing, members: [] } }), [])
})

test('automatic routing respects member order, the profile owner, key identity and endpoint availability', () => {
  const { routes, route, routing, plan, ids } = fixture()
  routing.members.reverse()
  const [candidate] = plan()
  assert.equal(candidate.provider, routes[2].provider)
  assert.equal(candidate.profile, routes[2].profile)
  assert.equal(candidate.keyId, route.keyId)
  assert.equal(candidate.revision, route.revision)
  assert.equal(candidate.pinned, false)
  assert.equal(route.profile, routes[0].profile)
  assert.deepEqual(ids(), ['c', 'b', 'a'])
  routes[2].provider.endpoints = ['chat/completions']
  const available = (provider, profile) => {
    assert.equal(provider.id, profile.providerId)
    return profile.id !== 'profile-a'
  }
  assert.deepEqual(ids({ available }), ['b'])
  routes[1].profile.providerId = 'moved'
  assert.deepEqual(ids({ available }), [])
  assert.deepEqual(ids({ available, path: '/v1/chat/completions' }), ['c'])
  assert.deepEqual(ids({ routes: [] }), [])
})

test('a provider account cannot receive the same request twice through duplicate profiles', () => {
  const { routes, routing, ids } = fixture()
  const alias = { provider: routes[0].provider, profile: { id: 'alias', providerId: 'a' } }
  routes.push(alias)
  routing.members.splice(1, 0, { profileId: alias.profile.id, weight: 1 })
  routes[2].provider.account = routes[1].provider.account
  assert.deepEqual(ids(), ['a', 'b'])
})

test('client endpoint permissions apply before any protocol translation', () => {
  const provider = makeRoute('a', { endpoints: ['responses'], extraRoutes: true }).provider
  for (const protocol of ['native', 'chat', 'responses', 'anthropic', 'google']) {
    provider.protocol = protocol
    assert.equal(supportsPath(provider, '/v1/models'), true)
    assert.equal(supportsPath(provider, '/v1/responses/?trace=1'), true)
    assert.equal(supportsPath(provider, '/v1/chat/completions'), false)
    assert.equal(supportsPath(provider, '/v1/responses/compact'), ['native', 'responses'].includes(protocol))
    for (const path of [
      '/v1/messages',
      '/v1/models/m-1.5:generateContent',
      '/v1beta/models/g-2:streamGenerateContent?alt=sse',
    ]) assert.equal(supportsPath(provider, path), protocol !== 'native', protocol + ' ' + path)
  }
  provider.protocol = 'responses'
  provider.nativeCompact = false
  provider.extraRoutes = false
  assert.equal(supportsPath(provider, '/v1/responses/compact'), false)
  for (const path of [
    '/v1/models/a/b:generateContent',
    '/v1beta/models/:generateContent',
    '/v1beta/models/model:countTokens',
    '/other',
    '/v1/files',
  ]) assert.equal(supportsPath(provider, path), false)
})

test('model discovery and other API operations never rotate the inference schedule or fail over', () => {
  const { routes, ids } = fixture('round-robin')
  for (const route of routes) route.provider.extraRoutes = true
  assert.deepEqual(ids({ path: '/v1/models' }), ['a'])
  assert.deepEqual(ids({ path: '/v1/files' }), ['a'])
  assert.deepEqual(ids({ path: '/v1/files', available: provider => provider.id !== 'a' }), [])
  assert.deepEqual(ids(), ['a', 'b', 'c'])
})

test('round robin tracks each endpoint independently and skips unavailable providers', () => {
  const { ids, routes } = fixture('round-robin')
  const chat = { path: '/v1/chat/completions' }
  assert.equal(ids()[0], 'a')
  assert.equal(ids(chat)[0], 'a')
  assert.equal(ids({ path: '/v1/responses/?trace=1' })[0], 'b')
  assert.equal(ids(chat)[0], 'b')
  routes[2].provider.enabled = false
  for (let i = 0; i < 8; i++) {
    const order = ids()
    assert.equal(order[0], i % 2 ? 'b' : 'a')
    assert.ok(!order.includes('c'))
  }
  routes[2].provider.enabled = true
  assert.equal(ids()[0], 'c')
})

test('weighted scheduling converges to exact configured shares and ignores unavailable members', () => {
  const { ids, routes } = fixture('weighted', [5, 2, 1])
  function distribution(count) {
    const totals = { a: 0, b: 0, c: 0 }
    for (let i = 0; i < count; i++) totals[ids()[0]]++
    return totals
  }
  assert.deepEqual(distribution(80), { a: 50, b: 20, c: 10 })
  routes[0].provider.enabled = false
  assert.deepEqual(distribution(30), { a: 0, b: 20, c: 10 })
  routes[0].provider.enabled = true
  assert.deepEqual(distribution(8), { a: 5, b: 2, c: 1 })
})

test('least latency samples cold providers, smooths successful deliveries, and expires stale samples', () => {
  const { router, advance, routes, plan, ids } = fixture('least-latency', [1, 1], { latencyTtlMs: 100 })
  const [first] = plan()
  assert.equal(first.provider.id, 'a')
  router.success(first, 100)
  advance(20)
  const [second] = plan()
  assert.equal(second.provider.id, 'b')
  router.success(second, 90)
  assert.equal(ids()[0], 'b')
  router.success(plan()[0], 170)
  assert.equal(ids()[0], 'a')
  router.success(plan()[0], NaN)
  router.success(plan()[0], -1)
  assert.deepEqual(router.snapshot(routes).providers, [
    { providerId: 'a', latencyMs: 100, samples: 1 },
    { providerId: 'b', latencyMs: 110, samples: 2 },
  ])
  assert.deepEqual(router.snapshot([routes[0]]).providers, [{ providerId: 'a', latencyMs: 100, samples: 1 }])
  advance(80)
  assert.deepEqual(router.snapshot(routes).providers, [{ providerId: 'b', latencyMs: 110, samples: 2 }])
  assert.equal(ids()[0], 'a')
  advance(20)
  assert.deepEqual(router.snapshot(routes).providers, [])
})

test('affinity uses explicit keys scoped to the local key and commits only the chosen delivery', () => {
  const { router, route, plan, ids, routes, advance } = fixture()
  const request = { body: { session_id: 'example-conversation', input: 'example prompt' } }
  const candidates = plan(request)
  assert.equal(router.snapshot(routes).stickySessions, 0)
  router.success(candidates[1], 70)
  assert.equal(ids(request)[0], 'b')
  assert.equal(ids({ headers: { 'x-session-id': 'example-conversation' } })[0], 'b')
  assert.equal(ids({ ...request, route: { ...route, keyId: 'another-local-key' } })[0], 'a')
  assert.equal(ids({ body: { input: request.body.input } })[0], 'a')
  assert.equal(ids({ body: { session_id: 'other-conversation' } })[0], 'a')
  assert.equal(ids({ ...request, available: provider => provider.id !== 'b' })[0], 'a')
  assert.equal(ids(request)[0], 'b')
  assert.deepEqual(router.snapshot(routes), {
    stickySessions: 1,
    providers: [{ providerId: 'b', latencyMs: 70, samples: 1 }],
  })
  assert.deepEqual(router.snapshot([routes[0]]), { stickySessions: 0, providers: [] })
  advance(29999)
  assert.equal(ids(request)[0], 'b')
  advance(1)
  assert.equal(ids(request)[0], 'a')
  assert.equal(router.snapshot(routes).stickySessions, 0)
})

test('affinity respects the size limit, ignores invalid identifiers and prevents stale completion races', () => {
  const { router, plan, ids } = fixture('failover', [1, 1], { maxSticky: 2 })
  const request = session_id => ({ body: { session_id } })
  for (const invalid of ['constructor', '__proto__', 'prototype', '', 's'.repeat(4097), null]) {
    router.success(plan(request(invalid))[1], 1)
    assert.equal(router.snapshot().stickySessions, 0)
  }
  const older = plan(request('one'))
  const newer = plan(request('one'))
  router.success(newer[1], 12)
  router.success(older[0], 17)
  assert.equal(ids(request('one'))[0], 'b')
  for (const session of ['two', 'three']) router.success(plan(request(session))[1], 1)
  assert.equal(router.snapshot().stickySessions, 2)
  assert.equal(ids(request('one'))[0], 'a')
  assert.equal(ids(request('two'))[0], 'b')
  assert.equal(ids(request('three'))[0], 'b')
})

test('a provider reset isolates unrelated accounts and cannot be undone by late successful deliveries', () => {
  const { router, routes, plan, ids } = fixture()
  const request = { body: { prompt_cache_key: 'sample-conversation' } }
  const late = plan(request)[1]
  router.success(plan(request)[1], 20)
  router.success(plan()[0], 30)
  assert.equal(ids(request)[0], 'b')
  router.reset(routes[1].provider)
  router.success(late, 10)
  assert.deepEqual(router.snapshot(), {
    stickySessions: 0,
    providers: [{ providerId: 'a', latencyMs: 30, samples: 1 }],
  })
  assert.equal(ids(request)[0], 'a')
})

test('policy changes discard old bindings and rotation credits, even after restoring an earlier policy', () => {
  const { routing, router, plan, ids } = fixture('round-robin')
  const request = { body: { conversation_id: 'conversation' } }
  const late = plan(request)[1]
  router.success(plan(request).find(r => r.provider.id === 'c'), 6)
  assert.equal(ids(request)[0], 'c')
  routing.mode = 'manual'
  assert.deepEqual(ids(request), ['a'])
  assert.equal(router.snapshot().stickySessions, 0)
  routing.mode = 'round-robin'
  router.success(late, 4)
  assert.equal(ids(request)[0], 'a')
  router.success(plan(request)[0], 12)
  assert.equal(ids(request)[0], 'b')
  routing.members.reverse()
  assert.equal(ids(request)[0], 'c')
  router.success(plan(request)[0], 8)
  routing.sticky = false
  assert.equal(ids(request)[0], 'c')
  routing.sticky = true
  assert.equal(ids(request)[0], 'c')
  assert.equal(router.snapshot().stickySessions, 0)
})

test('provider-managed history and compaction have exactly one eligible destination', () => {
  const { router, routes, routing, plan, ids, advance } = fixture('round-robin', [1, 1])
  const session = { session_id: 'dialogue' }
  const requests = [
    { body: { ...session, previous_response_id: 'response' } },
    { body: { ...session, conversation: { id: 'dialogue' } } },
    { path: '/v1/responses/compact', body: session },
    ...['compaction', 'context_compaction', 'compaction_trigger', 'item_reference'].map(type => ({
      body: { ...session, input: [{ type }] },
    })),
    { body: { ...session, input: [{ type: 'reasoning', encrypted_content: 'opaque' }] } },
  ]
  for (const request of requests) assert.deepEqual(ids(request), [])
  router.success(plan({ body: session })[1], 10)
  for (const request of requests) {
    assert.deepEqual(ids(request), ['b'])
    assert.deepEqual(ids({ ...request, available: p => p.id !== 'b' }), [])
  }
  routes[1].provider.nativeCompact = false
  assert.deepEqual(ids(requests[2]), [])
  advance(29999)
  router.success(plan(requests[0])[0], 10)
  advance(1)
  assert.deepEqual(ids(requests[0]), ['b'])
  advance(30000)
  assert.deepEqual(ids(requests[0]), [])
  routing.mode = 'failover'
  assert.deepEqual(ids(requests[0]), ['a'])
  assert.deepEqual(ids({ ...requests[0], available: p => p.id !== 'a' }), [])
  assert.deepEqual(ids({ ...requests[0], routes: [routes[1]] }), [])
  routing.mode = 'weighted'
  assert.deepEqual(ids({ ...requests[0], routes: [routes[1]] }), [])
  routing.members.shift()
  assert.deepEqual(ids(requests[0]), ['b'])
})

test('native providers are excluded from translated endpoints and Google request variants share rotation', () => {
  const { ids, routes } = fixture('round-robin')
  routes[1].provider.protocol = 'responses'
  routes[2].provider.protocol = 'anthropic'
  assert.deepEqual(ids({ path: '/v1/models/model-1:generateContent' }), ['b', 'c'])
  assert.deepEqual(ids({ path: '/v1beta/models/model-2:streamGenerateContent?alt=sse' }), ['c', 'b'])
  assert.deepEqual(ids({ path: '/v1/messages' }), ['b', 'c'])
  assert.deepEqual(ids({ path: '/v1/chat/completions' }), ['a', 'b', 'c'])
})

test('settings snapshots use policy values, and a policy edit can invalidate bindings before the next plan', () => {
  const { router, routing, plan, ids } = fixture()
  const request = { body: { session_id: 'temporary-binding' } }
  router.success(plan(request)[1], 100)
  const next = structuredClone(routing)
  router.configure(next)
  assert.equal(ids({ ...request, routing: next })[0], 'b')
  next.members.splice(1, 1)
  router.configure(next)
  assert.equal(router.snapshot().stickySessions, 0)
  assert.deepEqual(ids({ ...request, routing: next }), ['a', 'c'])
  assert.deepEqual(router.snapshot().providers, [{ providerId: 'b', samples: 1, latencyMs: 100 }])
})

test('saved prompts, cached content and signed history are kept with the original provider', () => {
  const { routes, ids } = fixture()
  for (const route of routes) route.provider.protocol = 'responses'
  const google = '/v1beta/models/model:generateContent'
  const messages = '/v1/messages'
  for (const [path, body] of [
    ['/v1/responses', { prompt: { id: 'saved-prompt' } }],
    [google, { cachedContent: 'cachedContents/example' }],
    [google, { contents: [{ parts: [{ thoughtSignature: 'opaque' }] }] }],
    [messages, { container: 'opaque' }],
    [messages, { messages: [{ content: [{ type: 'thinking', signature: 'opaque' }] }] }],
    [messages, { messages: [{ content: [{ type: 'redacted_thinking' }] }] }],
  ]) {
    assert.deepEqual(ids({ path, body }), ['a'])
    assert.deepEqual(ids({ path, body, available: provider => provider.id !== 'a' }), [])
  }
  assert.deepEqual(ids({ path: messages, body: { messages: [{ content: 'hello' }] } }), ['a', 'b', 'c'])
})

test('a shared prompt cache key cannot bind distinct session IDs to the same route', () => {
  const shared = { prompt_cache_key: 'common-prefix' }
  const bound = { input: [{ type: 'item_reference', id: 'provider-reference' }] }
  for (const identify of [
    id => ({ body: { ...shared, session_id: id } }),
    id => ({ body: { ...shared, conversation_id: id } }),
    id => ({ body: { ...shared, metadata: { user_id: 'fixture-sess-' + id } } }),
    id => ({ body: shared, headers: { 'x-session-id': id } }),
    id => ({ body: shared, headers: new Headers({ 'session-id': id }) }),
    id => ({ body: { ...shared, session_id: 'also-shared' }, headers: { session_id: id } }),
  ]) {
    const a = identify('0123456789abcdef')
    const b = identify('fedcba9876543210')
    const { plan, router, ids } = fixture('round-robin', [1, 1])
    router.success(plan(a)[0], 10)
    const continued = request => ids({ ...request, body: { ...request.body, ...bound } })
    assert.deepEqual(continued(b), [])
    assert.deepEqual(continued({ body: shared }), [])
    router.success(plan(b)[0], 20)
    assert.deepEqual(continued(a), ['a'])
    assert.deepEqual(continued(b), ['b'])
    assert.equal(router.snapshot().stickySessions, 2)
    assert.doesNotMatch(JSON.stringify(router.snapshot()), /common-prefix|0123456789abcdef/)
  }
})

test('a single identifier retains header compatibility while multiple hints keep their source', () => {
  const { plan, ids, router } = fixture('round-robin', [1, 1])
  const follow = request => ids({ ...request, body: { ...request.body, previous_response_id: 'opaque' } })
  router.success(plan({ body: { session_id: 'one' } })[0], 5)
  assert.deepEqual(follow({ headers: { 'x-session-id': 'one' } }), ['a'])
  assert.deepEqual(follow({ body: { session_id: 'one', prompt_cache_key: 'one' } }), ['a'])
  assert.deepEqual(follow({ headers: name => name === 'session-id' ? 'one' : null }), ['a'])
  assert.deepEqual(follow({ body: { session_id: 'one', prompt_cache_key: 'constructor' } }), [])
  router.success(plan({ body: { prompt_cache_key: 'shared', session_id: 'specific' } })[0], 5)
  assert.deepEqual(follow({ body: { session_id: 'shared', conversation_id: 'specific' } }), [])
})

test('nested provider records cannot rotate or fail over, even inside a tool return', () => {
  const { ids, plan, router, routes } = fixture('round-robin', [1, 1])
  for (const route of routes) route.provider.protocol = 'responses'
  const managed = [
    ['/v1/responses', { input: [{ type: 'agent_message', content: [{ type: 'output_text', text: 'agent' }] }] }],
    ['/v1/responses', { input: [{ type: 'function_call_output', output: [{ type: 'agent_message' }] }] }],
    ['/v1/responses', { input: [{ role: 'user', content: [{ type: 'encrypted_content', encrypted_content: 'opaque' }] }] }],
    ['/v1/responses', { input: [{ type: 'function_call_output', output: { nested: [[{ encryptedContent: 'opaque' }]] } }] }],
    ['/v1/responses', { input: [{ type: 'message', metadata: { previous: { type: 'item_reference', id: 'item' } } }] }],
    ['/v1/responses', { input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'image' }] }] }],
    ['/v1/responses', { input: [{ type: 'function_call_output', output: [{ type: 'input_file', file_id: 'file' }] }] }],
    ['/v1/responses', { tools: [{ type: 'file_search', vector_store_ids: ['vs-id'] }] }],
    ['/v1/responses', { tools: [{ type: 'code_interpreter', container: { type: 'auto', file_ids: ['file'] } }] }],
    ['/v1/chat/completions', { messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'attachment' } }] }] }],
    ['/v1/messages', { messages: [{ content: [{ type: 'tool_result', content: [{ type: 'thinking', signature: 'signed' }] }] }] }],
    ['/v1/messages', { messages: [{ content: [{ type: 'tool_result', content: [{ type: 'redacted_thinking' }] }] }] }],
    ['/v1/messages', { messages: [{ content: [{ type: 'document', source: { type: 'file', file_id: 'file' } }] }] }],
    ['/v1beta/models/one:generateContent', { contents: [{ parts: [{ fileData: { fileUri: 'files/owned' } }] }] }],
    ['/v1beta/models/one:generateContent', { contents: [{ parts: [{ fileData: {
      fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/owned',
    } }] }] }],
    ['/v1beta/models/one:generateContent', { contents: [{ parts: [{ functionResponse: { response: { thoughtSignature: 'signed' } } }] }] }],
  ]
  const session = { session_id: 'synthetic-thread' }
  const requests = managed.map(([path, body]) => ({ path, body: { ...body, ...session } }))
  for (const request of requests) assert.deepEqual(ids(request), [])
  router.success(plan({ body: session })[1], 20)
  for (const request of requests) {
    const original = structuredClone(request)
    assert.deepEqual(ids(request), ['b'])
    assert.deepEqual(ids({ ...request, available: p => p.id !== 'b' }), [])
    assert.deepEqual(request, original)
  }
})

test('ordinary tool schemas, inline media, external URLs and quoted records remain portable', () => {
  const { ids } = fixture()
  const body = {
    input: [
      { role: 'user', content: 'An example {"type":"agent_message","file_id":"quoted"}' },
      { role: 'user', content: [
        { type: 'input_file', file_data: 'data:application/pdf;base64,AAAA' },
        { type: 'input_file', file_url: 'https://example.invalid/guide.pdf' },
      ] },
      { type: 'function_call', call_id: 'call', arguments: '{"signature":"example"}' },
      { type: 'function_call_output', call_id: 'call', output: { signature: 'ordinary data' } },
    ],
    tools: [{ type: 'function', parameters: { type: 'object', properties: {
      file_id: { type: 'string' }, encrypted_content: { type: 'string' }, type: { const: 'agent_message' },
    } } }],
  }
  assert.deepEqual(ids({ body }), ['a', 'b', 'c'])
  const publicFile = { fileData: { fileUri: 'https://media.example.invalid/files/free.jpg' } }
  assert.deepEqual(ids({ body: { contents: [{ parts: [publicFile] }] } }), ['a', 'b', 'c'])
  const ordinary = Array.from({ length: 10000 }, () => ({ role: 'user', content: 'text' }))
  assert.deepEqual(ids({ body: { input: ordinary } }), ['a', 'b', 'c'])
  ordinary.push({ type: 'agent_message' })
  assert.deepEqual(ids({ body: { input: ordinary } }), ['a'])
})

test('unusually deep tool outputs cannot exhaust the call stack or be sent to other providers', () => {
  const { ids } = fixture()
  let output = { type: 'agent_message' }
  for (let i = 0; i < 20000; i++) output = [output]
  const body = { input: [{ type: 'function_call_output', output }] }
  assert.deepEqual(ids({ body }), ['a'])
  assert.deepEqual(ids({ body, available: p => p.id !== 'a' }), [])
})
