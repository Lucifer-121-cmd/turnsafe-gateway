import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { installMemoryTransport } from './memory.mjs'

// This suite always simulates HTTP, including the portal and provider.
delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()
const json = { 'content-type': 'application/json' }
const responses = '/v1/responses'
const compact = responses + '/compact'
const overflow = { error: { code: 'context_length_exceeded', message: 'Context is full.' } }
const checkpoint = { type: 'compaction', encrypted_content: 'PRIVATE-OPAQUE' }
const window = { object: 'response.compaction', output: [checkpoint], usage: { input_tokens: 200, output_tokens: 5 } }
const success = { id: 'ok', status: 'completed', output: [], usage: { input_tokens: 42, output_tokens: 3 } }
const answer = (res, status, data) => res.writeHead(status, json).end(JSON.stringify(data))
const recovered = hit => hit.body.input?.some(item => item.type === 'compaction')
const defaultHandler = (hit, res) => {
  if (hit.path === compact) return answer(res, 200, window)
  return recovered(hit) ? answer(res, 200, success) : answer(res, 400, overflow)
}

function history(current = 'PRIVATE-LATEST') {
  const earlier = Array.from({ length: 16 }, (_, n) => [
    { role: 'user', content: 'PRIVATE-QUESTION-' + n },
    { role: 'assistant', content: 'PRIVATE-ANSWER-' + n + ' context'.repeat(70) },
  ]).flat()
  return {
    model: 'fixture', session_id: 'PRIVATE-SESSION', stream: false, store: false,
    instructions: 'PRIVATE-INSTRUCTIONS', metadata: { source: 'PRIVATE-METADATA' },
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    input: [
      { role: 'developer', content: 'PRIVATE-DEVELOPER' },
      ...earlier,
      { role: 'user', content: current },
      { type: 'function_call', call_id: 'a', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'a', output: 'PRIVATE-TOOL' },
    ],
  }
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, settings = {}, handler = defaultHandler) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-compact-'))
  const hits = []
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const wire = Buffer.concat(chunks)
    const hit = { method: req.method, path: req.url, headers: req.headers, wire, body: JSON.parse(wire) }
    hits.push(hit)
    handler(hit, res, hits.length)
  })
  const baseUrl = (await listen(provider)) + '/v1'
  const registry = openRegistry(dir)
  const admin = 'compaction-fixture-management'.repeat(2)
  const gateway = createGateway({
    registry, dir, admin, logActivity: true,
    retry: { baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 },
  })
  t.after(async () => {
    try {
      await gateway.close()
    } finally {
      provider.closeAllConnections()
      provider.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  const root = await listen(gateway.server)
  const headers = { ...json, origin: root, 'x-gateway': '1' }
  const unlock = await fetch(root + '/portal/unlock', { method: 'POST', headers, body: JSON.stringify({ key: admin }) })
  assert.equal(unlock.status, 200)
  headers.cookie = unlock.headers.get('set-cookie').split(';')[0]
  async function portal(action, data, expected = 200) {
    const response = await fetch(root + '/portal/' + action, {
      method: data ? 'POST' : 'GET', headers,
      body: data && JSON.stringify({ revision: registry.revision, ...data }),
    })
    const payload = await response.json()
    assert.equal(response.status, expected, action + ' ' + (payload.error?.message ?? ''))
    return payload
  }
  const saved = await portal('provider', {
    name: 'Fixture', model: 'fixture', baseUrl, apiKey: 'PRIVATE-PROVIDER', mode: 'combined', maxAttempts: 3,
    autoCompact: true, nativeCompact: true, foldCache: true,
    rates: [{ model: 'fixture', inputRate: 1, outputRate: 1 }], ...settings,
  })
  const { token } = await portal('reveal', { id: saved.keyId })
  const auth = { ...json, authorization: 'Bearer ' + token }
  const stats = async () => (await fetch(root + '/stats', { headers: auth })).json()
  async function send(body = history(), extra = {}, path = responses) {
    const response = await fetch(root + path, {
      method: 'POST', headers: { ...auth, ...extra }, body: JSON.stringify(body),
    })
    const text = await response.text()
    await wait(1)
    return { status: response.status, text }
  }
  async function assertPrivate() {
    const log = await fetch(root + '/portal/activity.log', { headers }).then(r => r.text())
    const snapshot = JSON.stringify([await stats(), await portal('metrics')]) + log
    assert.doesNotMatch(snapshot, /PRIVATE-/)
    assert.ok(!snapshot.includes(token))
  }
  return { hits, send, stats, portal, assertPrivate, paths: () => hits.map(hit => hit.path) }
}

test('one context overflow, one compact operation and one successful retry share three attempts', async t => {
  const { hits, send, stats, portal, assertPrivate, paths } = await fixture(t)
  const body = history()
  const response = await send(body)
  assert.deepEqual(paths(), [responses, compact, responses])
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.text), success)
  assert.deepEqual(hits[0].body, body)
  assert.deepEqual(hits[1].body, { model: body.model, instructions: body.instructions, input: body.input.slice(1, -3) })
  assert.deepEqual(hits[2].body, { ...body, input: [body.input[0], checkpoint, ...body.input.slice(-3)] })
  assert.ok(hits[2].wire.length < hits[0].wire.length)
  for (const hit of hits) {
    assert.equal(hit.method, 'POST')
    assert.equal(hit.headers.authorization, 'Bearer PRIVATE-PROVIDER')
    assert.equal(Number(hit.headers['content-length']), hit.wire.length)
  }
  for (const snapshot of [await stats(), await portal('metrics')]) {
    const { totals, activity } = snapshot
    assert.deepEqual([totals.requests, totals.attempts, totals.delivered], [1, 3, 1])
    assert.deepEqual([totals.inputTokens, totals.outputTokens], [242, 8])
    assert.equal(activity.length, 1)
    assert.equal(activity[0].tries, 3)
    assert.equal(activity[0].compacted, true)
  }
  await assertPrivate()
})

test('a remembered checkpoint is reused after overflow until cleared through the portal', async t => {
  const { send, hits, paths, stats, portal, assertPrivate } = await fixture(t)
  assert.equal((await send()).status, 200)
  assert.deepEqual(paths(), [responses, compact, responses])
  const settings = await portal('config')
  await portal('clear-fold-cache', { revision: settings.revision - 1 }, 409)
  const second = history('PRIVATE-NEXT')
  assert.equal((await send(second)).status, 200)
  assert.deepEqual(paths().slice(3), [responses, responses])
  assert.deepEqual(hits[3].body, second)
  assert.deepEqual(hits[4].body, { ...second, input: [second.input[0], checkpoint, ...second.input.slice(-3)] })
  const cached = await stats()
  assert.equal(cached.totals.attempts, 5)
  assert.deepEqual([cached.totals.inputTokens, cached.totals.outputTokens], [284, 11])
  assert.equal(cached.activity[0].tries, 2)
  await portal('clear-fold-cache', {})
  assert.equal((await send(second)).status, 200)
  assert.deepEqual(paths().slice(5), [responses, compact, responses])
  assert.equal((await stats()).totals.attempts, 8)
  await assertPrivate()
})

test('identical prefixes never share a checkpoint between independent sessions', async t => {
  const { send, paths, assertPrivate } = await fixture(t)
  for (const id of ['one', 'two', 'one']) {
    const body = { ...history(), session_id: 'PRIVATE-' + id }
    assert.equal((await send(body)).status, 200)
  }
  assert.deepEqual(paths(), [responses, compact, responses, responses, compact, responses, responses, responses])
  await assertPrivate()
})

for (const [name, settings] of [
  ['automatic compaction disabled', { autoCompact: false }],
  ['both opt-ins disabled', { autoCompact: false, nativeCompact: false }],
  ['only two attempts available', { maxAttempts: 2 }],
]) {
  test('context overflow remains a single delivery with ' + name, async t => {
    const { send, paths, stats, assertPrivate } = await fixture(t, settings)
    const response = await send()
    assert.equal(response.status, 400)
    assert.deepEqual(JSON.parse(response.text), overflow)
    assert.deepEqual(paths(), [responses])
    const snapshot = await stats()
    assert.equal(snapshot.totals.attempts, 1)
    assert.ok(!snapshot.activity[0].compacted)
    await assertPrivate()
  })
}

test('incremental, idempotent and client-managed requests retain their original bytes and error', async t => {
  const { send, hits, stats, assertPrivate } = await fixture(t)
  const explicit = [{ type: 'compaction', compact_threshold: 3000 }]
  for (const [fields, extra] of [
    [{ previous_response_id: 'PRIVATE-PREVIOUS' }], [{ conversation: { id: 'PRIVATE-CONVERSATION' } }],
    [{ context_management: explicit }], [{ context_management: null }], [{ background: true }],
    [{ input: [...history().input, { type: 'compaction_trigger' }] }],
    [{}, { 'idempotency-key': 'PRIVATE-ONCE' }],
  ]) {
    const before = hits.length
    const body = { ...history(), ...fields }
    const response = await send(body, extra)
    assert.equal(response.status, 400)
    assert.deepEqual(JSON.parse(response.text), overflow)
    assert.equal(hits.length, before + 1)
    assert.equal(hits.at(-1).path, responses)
    assert.equal(hits.at(-1).wire.toString(), JSON.stringify(body))
  }
  assert.equal((await stats()).totals.attempts, hits.length)
  await assertPrivate()
})

test('invalid compact windows and failed compact calls never yield a third delivery or leak a checkpoint', async t => {
  let reply
  const { send, hits, paths, stats, assertPrivate } = await fixture(t, { maxAttempts: 5 }, (hit, res) => {
    if (hit.path === compact) return answer(res, ...reply)
    answer(res, 400, overflow)
  })
  for (reply of [
    [200, { output: [] }],
    [200, { output: [{ type: 'compaction', encrypted_content: '' }] }],
    [200, { output: [{ role: 'system', content: 'PRIVATE-NEW-RULE' }, checkpoint] }],
    [200, { ...window, status: 'incomplete' }],
    [200, { output: [{ ...checkpoint, encrypted_content: 'PRIVATE-LARGE'.repeat(1500) }] }],
    [503, { error: { code: 'server_error', message: 'PRIVATE-FAILURE' } }],
  ]) {
    const before = hits.length
    const response = await send()
    assert.ok(response.status >= 400)
    assert.doesNotMatch(response.text, /PRIVATE-/)
    assert.deepEqual(paths().slice(before), [responses, compact])
    const snapshot = await stats()
    assert.equal(snapshot.activity[0].tries, 2)
    assert.ok(!snapshot.activity[0].compacted)
    assert.equal(snapshot.totals.delivered, 0)
  }
  await assertPrivate()
})

test('a rejected final retry cannot populate the checkpoint cache', async t => {
  let reject = true
  const { send, paths, assertPrivate } = await fixture(t, {}, (hit, res) => {
    if (recovered(hit) && reject) return answer(res, 400, overflow)
    defaultHandler(hit, res)
  })
  assert.equal((await send()).status, 400)
  assert.deepEqual(paths(), [responses, compact, responses])
  reject = false
  assert.equal((await send()).status, 200)
  assert.deepEqual(paths().slice(3), [responses, compact, responses])
  await assertPrivate()
})

test('visible streamed output closes the recovery window even when the provider then reports overflow', async t => {
  const delta = { type: 'response.output_text.delta', delta: 'visible' }
  const failed = { type: 'response.failed', response: overflow }
  const wire = [delta, failed].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
  const { send, paths, assertPrivate } = await fixture(t, {}, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire)
  })
  const response = await send({ ...history(), stream: true })
  assert.equal(response.status, 200)
  assert.match(response.text, /visible/)
  assert.match(response.text, /context_length_exceeded/)
  assert.deepEqual(paths(), [responses])
  await assertPrivate()
})

test('archived input stays absent from every request during automatic recovery', async t => {
  const { send, paths, hits, assertPrivate } = await fixture(t, {
    keepTurns: 4, inputLimitEnabled: true, maxInputTokens: 3000,
  })
  const body = history()
  body.input = [
    body.input[0],
    { role: 'user', content: 'past request' },
    { role: 'assistant', content: 'ARCHIVED-ONLY'.repeat(1000) },
    ...body.input.slice(-9),
  ]
  const response = await send(body)
  assert.match(hits[0].wire.toString(), /archived 1 older folded/)
  for (const hit of hits) assert.doesNotMatch(hit.wire.toString(), /ARCHIVED-ONLY/)
  assert.equal(response.status, 200)
  assert.deepEqual(paths(), [responses, compact, responses])
  assert.deepEqual(hits.at(-1).body.input.slice(-3), body.input.slice(-3))
  await assertPrivate()
})

test('a profile may opt into automatic compaction while keeping checkpoint reuse off', async t => {
  const { send, paths, assertPrivate } = await fixture(t, { foldCache: false })
  assert.equal((await send()).status, 200)
  assert.equal((await send()).status, 200)
  assert.deepEqual(paths(), [responses, compact, responses, responses, compact, responses])
  await assertPrivate()
})
