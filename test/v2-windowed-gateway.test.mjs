import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { estimateInputTokens } from '../src/input-budget.cjs'

installMemoryTransport()
const json = { 'content-type': 'application/json' }
const admin = 'test-only-local-management-key'.repeat(2)
const media = 'data:application/pdf;base64,' + Buffer.from('PRIVATE-ATTACHMENT').toString('base64')
const attachment = { type: 'input_file', filename: 'PRIVATE-NOTES.pdf', file_data: media }
const user = content => ({ role: 'user', content })
const reply = content => ({ role: 'assistant', content })
const reasoning = index => ({
  type: 'reasoning',
  id: 'PRIVATE-REASON-' + index,
  encrypted_content: 'PRIVATE-OPAQUE-' + index,
  summary: [{ type: 'summary_text', text: 'PRIVATE-SUMMARY-' + index }],
})
const pair = (id, output = 'PRIVATE-RESULT-' + id) => [
  { type: 'function_call', name: 'read', call_id: id, arguments: '{"value":"PRIVATE-ARG"}' },
  { type: 'function_call_output', call_id: id, output },
]
const request = input => ({
  model: 'test-model', session_id: 'PRIVATE-SESSION', store: false,
  include: ['reasoning.encrypted_content'], input,
})
const privateCheck = (value, token) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.doesNotMatch(text, /PRIVATE-|fold-archive|base64,/)
  assert.ok(!text.includes(media.split(',')[1]))
  assert.ok(!text.includes(token))
}
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

// The provider stays in memory across restarts. The registry, meter and
// history store are recreated from the private test directory each time.
async function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-windowed-'))
  let gateway, registry, root, headers, profile, token, received
  let calls = 0
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls++
    received = { path: req.url, body: JSON.parse(Buffer.concat(chunks)) }
    res.writeHead(200, json).end('{"status":"completed","usage":{"input_tokens":101,"output_tokens":1}}')
  })
  const baseUrl = (await listen(provider)) + '/v1'
  t.after(async () => {
    try {
      await gateway?.close()
    } finally {
      provider.closeAllConnections()
      provider.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  async function restart() {
    await gateway?.close()
    registry = openRegistry(dir)
    gateway = createGateway({ registry, dir, admin, logActivity: true, maxInputTokens: '', retry: { heartbeatMs: 0 } })
    root = await listen(gateway.server)
    headers = { ...json, 'x-gateway': '1', origin: root }
    const response = await fetch(root + '/portal/unlock', {
      headers, method: 'POST', body: JSON.stringify({ key: admin }),
    })
    assert.equal(response.status, 200)
    await response.text()
    headers.cookie = response.headers.get('set-cookie').split(';')[0]
  }
  async function portal(op, data, expected = 200) {
    const response = await fetch(root + '/portal/' + op, {
      headers,
      method: data ? 'POST' : 'GET',
      body: data && JSON.stringify({ revision: registry.revision, ...data }),
    })
    const value = await response.json()
    assert.equal(response.status, expected, op + ' ' + (value.error?.message || ''))
    return value
  }
  await restart()
  const saved = await portal('provider', { name: 'Test provider', model: 'fixture', mode: 'combined', apiKey: 'PRIVATE-FIXTURE', baseUrl })
  profile = saved.config.profiles[0]
  token = (await portal('reveal', { id: saved.keyId })).token
  async function configure(settings) {
    profile = (await portal('profile', { ...profile, ...settings })).config.profiles[0]
    return profile
  }
  async function send(body, expected = 200) {
    const priorCalls = calls
    const response = await fetch(root + '/v1/responses', {
      headers: { ...json, authorization: 'Bearer ' + token }, method: 'POST', body: JSON.stringify(body),
    })
    const data = await response.json()
    assert.equal(response.status, expected, data.error?.message)
    await nextTick()
    if (expected !== 200) {
      assert.equal(calls, priorCalls)
      return data
    }
    assert.equal(data.status, 'completed')
    assert.equal(calls, priorCalls + 1)
    assert.equal(received.path, '/v1/responses')
    return received.body
  }
  async function diagnostics() {
    const stats = await fetch(root + '/stats', { headers: { authorization: 'Bearer ' + token } })
    assert.equal(stats.status, 200)
    const metrics = await portal('metrics')
    const log = await fetch(root + '/portal/activity.log', { headers })
    assert.equal(log.status, 200)
    privateCheck([metrics, await stats.json(), await log.text()], token)
    return metrics
  }
  function diskLogs() {
    for (const file of ['activity.jsonl', 'sessions.json']) privateCheck(fs.readFileSync(join(dir, file), 'utf8'), token)
  }
  return { dir, profile, configure, send, restart, portal, diagnostics, diskLogs }
}

test('new combined profile defaults retain encrypted reasoning and use Classic without a fold cache', async t => {
  const { dir, profile, send, diagnostics } = await fixture(t)
  assert.deepEqual(
    [profile.foldStrategy, profile.keepTurns, profile.retainTurns, profile.foldCache, profile.autoCompact],
    ['classic', 80, 56, false, false]
  )
  assert.deepEqual([profile.foldStyle, profile.reasoningPolicy, profile.inputLimitEnabled], ['lossless', 'stable', false])
  const input = [user('PRIVATE-START'), reasoning(0)]
  for (let i = 0; i < 81; i++) input.push(reply('PRIVATE-TEXT-' + i))
  input.push(reasoning(1), user('PRIVATE-NOW'))
  const original = request(input)
  const sent = await send(original)
  assert.deepEqual(sent.input.filter(item => item.type === 'reasoning'), [reasoning(0), reasoning(1)])
  assert.deepEqual(sent.input.slice(-75), input.slice(-75))
  assert.equal(sent.input.filter(item => item.role === 'assistant').length, 73)
  const { activity } = await diagnostics()
  const h = activity[0].history
  assert.deepEqual([h.original, h.forwarded, h.folded], [81, 73, 8])
  assert.deepEqual([h.foldStrategy, h.foldCache, h.cacheHit, h.cachedItems], ['classic', false, false, 0])
  assert.deepEqual([h.reasoning.received, h.reasoning.kept, h.reasoning.olderKept], [2, 2, 1])
  assert.equal(h.budget.maxInputTokens, null)
  assert.equal(fs.existsSync(join(dir, 'fold-cache')), false)
})

test('120 growing requests preserve all encrypted reasoning, reuse a stable prefix and resume after restart', async t => {
  const { configure, send, restart, portal, diagnostics, diskLogs } = await fixture(t)
  await configure({ foldStrategy: 'windowed', foldCache: true, inputLimitEnabled: true })
  const input = [{ role: 'system', content: 'PRIVATE-SYSTEM' }, user('PRIVATE-USER')]
  let priorPrefix, final
  for (let n = 1; n <= 120; n++) {
    input.push(reasoning(n), ...pair('c' + n))
    const sent = await send(request(input))
    const folded = n <= 80 ? 0 : n <= 105 ? 25 : 50
    const cut = 2 + folded * 3
    assert.equal(sent.session_id, 'PRIVATE-SESSION')
    assert.equal(sent.store, false)
    assert.deepEqual(sent.include, ['reasoning.encrypted_content'])
    assert.deepEqual(sent.input.slice(0, 2), input.slice(0, 2))
    assert.deepEqual(sent.input.slice(cut), input.slice(cut))
    assert.deepEqual(sent.input.filter(item => item.type === 'reasoning'), input.filter(item => item.type === 'reasoning'))
    assert.equal(sent.input.filter(item => item.type === 'function_call').length, n - folded)
    assert.equal(sent.input.filter(item => item.type === 'function_call_output').length, n - folded)
    if (folded) {
      if (priorPrefix) assert.deepEqual(sent.input.slice(0, priorPrefix.length), priorPrefix)
      priorPrefix = sent.input.slice(0, cut)
    }
    final = sent
  }
  const { activity, sessions, totals } = await diagnostics()
  assert.equal(activity.length, 120)
  assert.deepEqual([totals.delivered, totals.attempts, totals.folds], [120, 120, 40])
  assert.deepEqual([sessions[0].requests, sessions[0].peak, sessions[0].errors], [120, 120, 0])
  for (const { history: h, tries } of activity) {
    const n = h.original
    const turns = n <= 80 ? 0 : n <= 105 ? 25 : 50
    const reused = n <= 81 ? 0 : n <= 106 ? 50 : 100
    assert.equal(tries, 1)
    assert.deepEqual([h.foldStrategy, h.foldCache, h.retainTurns], ['windowed', true, 56])
    assert.deepEqual([h.folded, h.forwarded, h.cachedItems, h.cacheHit], [2 * turns, n - turns, reused, !!reused])
    assert.deepEqual([h.reasoning.received, h.reasoning.kept, h.reasoning.olderKept], [n, n, turns])
    assert.equal(h.budget.blocked, false)
    assert.equal(h.budget.evictedItems, 0)
    assert.equal(h.budget.maxInputTokens, 230000)
  }
  await restart()
  diskLogs()
  const config = await portal('config')
  assert.equal(config.profiles[0].foldStrategy, 'windowed')
  assert.equal(config.profiles[0].foldCache, true)
  assert.deepEqual(await send(request(input)), final)
  const restarted = await diagnostics()
  const resumed = restarted.activity[0].history
  assert.deepEqual([resumed.cacheHit, resumed.cachedItems, resumed.sessionRequests, resumed.sessionFolds], [true, 100, 121, 41])
  assert.equal(restarted.sessions[0].requests, 121)
  const freshSession = { ...request(input), session_id: 'PRIVATE-DIFFERENT-SESSION' }
  assert.deepEqual((await send(freshSession)).input, final.input)
  const cold = (await portal('metrics')).activity[0].history
  assert.deepEqual([cold.cacheHit, cold.cachedItems, cold.sessionRequests], [false, 0, 1])
  const edited = structuredClone(freshSession)
  edited.input[4].output = 'PRIVATE-EDIT'
  const updated = await send(edited)
  assert.match(JSON.stringify(updated.input[4]), /PRIVATE-EDIT/)
  assert.equal((await diagnostics()).activity[0].history.cacheHit, false)
})

test('maximal protects the active user, opaque state and latest parallel transaction below the trigger', async t => {
  const { configure, send, diagnostics } = await fixture(t)
  await configure({ foldStrategy: 'maximal', foldCache: true, reasoningPolicy: 'auto' })
  const [first, firstResult] = pair('a')
  const [second, secondResult] = pair('b')
  const input = [
    { role: 'developer', content: 'PRIVATE-RULE' }, reasoning(1), reply('PRIVATE-OLD'),
    { type: 'compaction', encrypted_content: 'PRIVATE-CHECKPOINT' },
    ...pair('old', [attachment]),
    user('PRIVATE-CURRENT'), reasoning(2), first, second, secondResult, firstResult,
  ]
  const sent = await send(request(input))
  assert.deepEqual(sent.input.slice(0, 2), input.slice(0, 2))
  assert.deepEqual(sent.input[3], input[3])
  assert.equal(sent.input[2].role, 'user')
  assert.equal(sent.input[4].role, 'user')
  assert.deepEqual(sent.input[5].content.at(-1), attachment)
  assert.deepEqual(sent.input.slice(6), input.slice(6))
  assert.deepEqual(await send(request(input)), sent)
  const { activity } = await diagnostics()
  const h = activity[0].history
  assert.deepEqual([h.foldStrategy, h.original, h.forwarded, h.folded], ['maximal', 4, 2, 3])
  assert.deepEqual([h.cacheHit, h.cachedItems, h.protectedGroups], [true, 3, 4])
  assert.deepEqual([h.reasoning.policy, h.reasoning.kept, h.reasoning.checkpoints], ['auto', 2, 1])
  assert.equal(h.audit.mediaKept, 1)
  assert.equal(activity[1].history.cacheHit, false)
})

test('cached media and tool results remain one evictable group under the input cap across a restart', async t => {
  const { dir, configure, send, restart, diagnostics, diskLogs } = await fixture(t)
  const settings = {
    foldStrategy: 'windowed', keepTurns: 6, retainTurns: 4,
    foldCache: true, inputLimitEnabled: true, maxInputTokens: 2000,
  }
  await configure(settings)
  const input = [
    { role: 'system', content: 'PRIVATE-RULE' },
    ...pair('old', [attachment, { type: 'output_text', text: 'PRIVATE-LARGE-RESULT '.repeat(500) }]),
    reasoning(1), reply('PRIVATE-KEEP'), reply('PRIVATE-NEXT'),
    ...Array.from({ length: 4 }, (_, i) => reply('PRIVATE-RECENT-' + i)), user('PRIVATE-NOW'),
  ]
  const body = request(input)
  const initial = await send(body)
  assert.deepEqual(initial.input[0], input[0])
  assert.match(JSON.stringify(initial.input[1]), /archived 2 older folded items/)
  assert.deepEqual(initial.input[2], input[3])
  assert.match(JSON.stringify(initial.input[3]), /PRIVATE-KEEP/)
  assert.deepEqual(initial.input.slice(-5), input.slice(-5))
  assert.doesNotMatch(JSON.stringify(initial), /PRIVATE-LARGE-RESULT|PRIVATE-ARG|PRIVATE-NOTES|base64,/)
  assert.deepEqual(await send(body), initial)
  const verify = (row, hit) => {
    const { budget, cachedItems, cacheHit, audit, reasoning: report } = row.history
    assert.equal(cacheHit, hit)
    assert.equal(cachedItems, hit ? 4 : 0)
    assert.equal(report.kept, 1)
    assert.equal(audit.mediaKept, 1)
    assert.equal(budget.evictedItems, 2)
    assert.equal(budget.archiveSaved, true)
    assert.equal(budget.blocked, false)
    assert.ok(budget.originalInputTokens > settings.maxInputTokens)
    assert.equal(budget.estimatedInputTokens, estimateInputTokens(initial))
    assert.ok(budget.estimatedInputTokens <= settings.maxInputTokens)
  }
  const before = await diagnostics()
  verify(before.activity[1], false)
  verify(before.activity[0], true)
  await restart()
  diskLogs()
  assert.deepEqual(await send(body), initial)
  verify((await diagnostics()).activity[0], true)
  const archive = join(dir, 'fold-archive')
  const owners = fs.readdirSync(archive)
  assert.equal(owners.length, 1)
  const chunks = join(archive, owners[0], 'chunks')
  const records = fs.readdirSync(chunks).flatMap(file => JSON.parse(fs.readFileSync(join(chunks, file))))
  assert.deepEqual(records.map(row => row.index), [1, 2])
  assert.deepEqual(records[1].item.content[1], attachment)
  const blocked = request([...input.slice(0, -1), user('PRIVATE-TOO-LONG '.repeat(500))])
  assert.equal((await send(blocked, 413)).error.code, 'input_token_limit_exceeded')
  const rejected = (await diagnostics()).activity[0]
  assert.equal(rejected.history.budget.blocked, true)
  assert.equal(rejected.tries, 0)
  await configure({ inputLimitEnabled: false })
  const uncapped = await send(body)
  assert.deepEqual(uncapped.input[2].content[1], attachment)
  const changedPolicy = (await diagnostics()).activity[0].history
  assert.equal(changedPolicy.cacheHit, false)
  assert.equal(changedPolicy.budget.evictedItems, 0)
  assert.equal(changedPolicy.budget.maxInputTokens, null)
})

test('portal cache counters and revision-checked clear preserve session history and saved archives', async t => {
  const { dir, configure, send, portal, diagnostics } = await fixture(t)
  await configure({
    foldStrategy: 'maximal', foldCache: true, inputLimitEnabled: true, maxInputTokens: 1500,
  })
  const input = [...pair('old', 'PRIVATE-RESULT '.repeat(1000)), reply('PRIVATE-RECENT'), user('PRIVATE-CURRENT')]
  const body = request(input)
  const expected = await send(body)
  assert.deepEqual(await send(body), expected)
  const first = await diagnostics()
  const stats = first.foldCacheStats
  assert.ok(stats, 'Portal metrics must expose foldCacheStats')
  assert.equal(stats.entries, 1)
  assert.ok(stats.maxEntries > 0 && stats.ttlMs > 0)
  assert.ok(stats.bytes > 0 && stats.bytes <= stats.maxBytes)
  assert.equal(first.activity[0].history.cacheHit, true)
  const archive = join(dir, 'fold-archive')
  const files = fs.readdirSync(archive, { recursive: true }).sort()
  assert.ok(files.some(name => name.endsWith('.json')))
  await portal('clear-fold-cache', { revision: first.revision - 1 }, 409)
  assert.deepEqual((await portal('metrics')).foldCacheStats, stats)
  await portal('clear-fold-cache', {})
  const after = await diagnostics()
  assert.equal(after.foldCacheStats.entries, 0)
  assert.equal(after.foldCacheStats.bytes, 0)
  assert.deepEqual(after.sessions, first.sessions)
  assert.deepEqual(fs.readdirSync(archive, { recursive: true }).sort(), files)
  assert.deepEqual(await send(body), expected)
  const rebuilt = await diagnostics()
  assert.equal(rebuilt.activity[0].history.cacheHit, false)
  assert.equal(rebuilt.foldCacheStats.entries, 1)
})

test('a larger current request can evict cached media without losing it on a later smaller request', async t => {
  const { configure, send, diagnostics } = await fixture(t)
  await configure({ foldStrategy: 'windowed', keepTurns: 6, retainTurns: 4 })
  const input = [
    ...pair('old', [attachment, { type: 'output_text', text: 'PRIVATE-RESULT '.repeat(300) }]),
    reasoning(0), ...Array.from({ length: 6 }, (_, i) => reply('PRIVATE-REPLY-' + i)),
    user('PRIVATE-SHORT'),
  ]
  const small = request(input)
  const expected = await send(small)
  const limit = estimateInputTokens(expected) + 10
  await configure({ foldCache: true, inputLimitEnabled: true, maxInputTokens: limit })
  assert.deepEqual(await send(small), expected)
  const large = request([...input.slice(0, -1), user('PRIVATE-LONG '.repeat(90))])
  const trimmed = await send(large)
  assert.match(JSON.stringify(trimmed.input[0]), /archived 2 older folded items/)
  assert.deepEqual(trimmed.input[1], reasoning(0))
  assert.deepEqual(trimmed.input.at(-1), large.input.at(-1))
  assert.doesNotMatch(JSON.stringify(trimmed), /base64,|PRIVATE-RESULT|PRIVATE-ARG/)
  assert.deepEqual(await send(small), expected)
  const { activity } = await diagnostics()
  const recent = activity.slice(0, 3).reverse().map(({ history: h }) => [h.cacheHit, h.budget.evictedItems])
  assert.deepEqual(recent, [[false, 0], [true, 2], [true, 0]])
  assert.equal(activity[0].history.audit.mediaKept, 1)
  assert.equal(activity[1].history.budget.archiveSaved, true)
  assert.ok(activity[1].history.budget.estimatedInputTokens <= limit)
})
