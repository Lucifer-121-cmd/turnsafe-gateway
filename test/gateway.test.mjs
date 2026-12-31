import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { historyStore } from '../src/history.mjs'
import { main } from '../src/cli.mjs'
import { Readable, Writable } from 'node:stream'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { estimateInputTokens } from '../src/input-budget.cjs'
import { activityRows, trace } from '../web/ui.js'
import { activityReport } from '../web/activity-log.js'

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
  const draft = { name: 'North', model: 'fixture', baseUrl: upstream + '/v1', apiKey: 'private-fixture' }
  const add = async (mode = 'relaydesk', extra = {}) => {
    // These V1 regression cases exercise Auto and an enabled budget. The V2
    // onboarding defaults are covered separately by v2-windowed-gateway.
    const saved = await portal('provider', { ...draft, mode, reasoningPolicy: 'auto', inputLimitEnabled: true, ...extra })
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

const largeResult = 'PRIVATE-RESULT-'.repeat(1000)
function budgetHistory(field = 'input') {
  const responses = field === 'input'
  const fn = { name: 'lookup', arguments: '{"key":"PRIVATE-ARG"}' }
  const schema = { name: fn.name, parameters: { type: 'object', properties: { key: { type: 'string' } } } }
  const pair = responses
    ? [
        { type: 'function_call', call_id: 'call_1', ...fn },
        { type: 'function_call_output', call_id: 'call_1', output: largeResult },
      ]
    : [
        { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: fn }] },
        { role: 'tool', tool_call_id: 'call_1', content: largeResult },
      ]
  return {
    model: 'fixture',
    prompt_cache_key: 'PRIVATE-CACHE',
    ...(responses && { instructions: 'PRIVATE-INSTRUCTIONS' }),
    tools: [{ type: 'function', ...(responses ? schema : { function: schema }) }],
    [field]: [
      { role: 'system', content: 'PRIVATE-SYSTEM' },
      ...pair,
      { role: 'developer', content: 'PRIVATE-DEVELOPER' },
      { role: 'assistant', content: 'PRIVATE-NEWER' },
      ...exchanges(4),
      { role: 'user', content: 'PRIVATE-LATEST' },
    ],
  }
}

for (const mode of ['turnsafe', 'combined']) {
  const stream = mode === 'turnsafe'
  const field = stream ? 'input' : 'messages'
  const path = stream ? '/v1/responses' : '/v1/chat/completions'
  test(mode + ' input budget archives only the oldest linked pair and observes input-only usage', async t => {
    const payload = stream
      ? 'data: {"type":"response.completed","response":{"usage":{"input_tokens":317}}}\n\n'
      : '{"choices":[],"usage":{"prompt_tokens":283}}'
    const { add, send, portal, hits, dir, root, headers } = await fixture(
      t,
      (_, res, n) => {
        if (mode === 'combined' && n === 1)
          return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
        res.writeHead(200, stream ? sse : json).end(payload)
      },
      { logActivity: true, maxInputTokens: '' }
    )
    const { token, config } = await add(mode)
    assert.equal(config.tokenBudgetSupported, true)
    assert.equal(config.defaultMaxInputTokens, 230000)
    assert.equal(config.profiles[0].maxInputTokens, null)
    await portal('profile', { ...config.profiles[0], keepTurns: 4, maxInputTokens: 2000 })
    const body = { ...budgetHistory(field), stream }
    const result = await send(token, body, path)
    assert.equal(result.status, 200)
    assert.equal(result.text, payload)
    assert.equal(hits.length, mode === 'combined' ? 2 : 1)
    for (const hit of hits) assert.deepEqual(hit.body, hits[0].body)
    const sent = JSON.parse(hits[0].body)
    const folded = foldExcessModelTurns(body, 4).body
    const marker = sent[field][1]
    assert.equal(marker.role, 'user')
    assert.match(JSON.stringify(marker.content), /archived 2\b/i)
    assert.deepEqual(sent, { ...body, [field]: [body[field][0], marker, ...folded[field].slice(3)] })
    assert.doesNotMatch(hits[0].body.toString(), /PRIVATE-ARG|PRIVATE-RESULT/)
    assert.match(hits[0].body.toString(), /PRIVATE-NEWER/)

    const archive = join(dir, 'fold-archive')
    const owners = fs.readdirSync(archive)
    assert.equal(owners.length, 1)
    assert.match(owners[0], /^[a-f0-9]{64}$/)
    const chunks = join(archive, owners[0], 'chunks')
    const records = fs.readdirSync(chunks).flatMap(file => JSON.parse(fs.readFileSync(join(chunks, file))))
    assert.deepEqual(
      records,
      [1, 2].map(index => ({ index, item: folded[field][index] }))
    )
    assert.match(JSON.stringify(records[0]), /PRIVATE-ARG/)
    assert.ok(JSON.stringify(records[1]).includes(largeResult))

    const stats = JSON.parse((await send(token, undefined, '/stats')).text)
    assert.equal(stats.config.maxInputTokens, 2000)
    const metrics = await portal('metrics')
    const row = metrics.activity[0]
    const budget = row.history.budget
    assert.equal(budget.originalInputTokens, estimateInputTokens(folded))
    assert.equal(budget.estimatedInputTokens, estimateInputTokens(sent))
    assert.ok(budget.estimatedInputTokens <= budget.maxInputTokens)
    assert.equal(budget.maxInputTokens, 2000)
    assert.equal(budget.evictedItems, 2)
    assert.equal(budget.blocked, false)
    assert.equal(budget.archiveSaved, true)
    assert.equal(budget.archiveFailed, false)
    assert.equal(row.reportedInputTokens, stream ? 317 : 283)
    assert.notEqual(row.usage.source, 'provider', 'partial counts cannot confirm billed usage')
    const log = await fetch(root + '/portal/activity.log', { headers }).then(r => r.text())
    const diagnostics = JSON.stringify({ metrics, stats }) + log
    assert.doesNotMatch(diagnostics, /PRIVATE-|private-fixture|fold-archive/)
    assert.ok(!diagnostics.includes(token))
  })

  test(mode + ' input budget refuses oversized protected data and failed archives locally', async t => {
    const { add, send, portal, hits, dir } = await fixture(t, null, { maxInputTokens: 2000 })
    const { token, config } = await add(mode)
    await portal('profile', { ...config.profiles[0], keepTurns: 4 })
    for (const target of ['native', 'latest', 'schema']) {
      const body = budgetHistory(field)
      if (target === 'schema') {
        const tool = body.tools[0]
        const schema = tool.function ?? tool
        schema.parameters.properties.key.description = largeResult
      } else body[field].at(target === 'native' ? -2 : -1).content = largeResult
      const result = await send(token, body, path)
      assert.equal(result.status, 413, target)
      assert.equal(JSON.parse(result.text).error.code, 'input_token_limit_exceeded')
      assert.doesNotMatch(result.text, /PRIVATE-/)
      const row = (await portal('metrics')).activity[0]
      assert.equal(row.history.budget.blocked, true)
      assert.ok(row.history.budget.estimatedInputTokens > 2000)
      assert.equal(row.tries, 0)
    }
    fs.writeFileSync(join(dir, 'fold-archive'), 'not a directory')
    const failure = await send(token, budgetHistory(field), path)
    assert.equal(failure.status, 507)
    assert.equal(JSON.parse(failure.text).error.code, 'fold_archive_unavailable')
    assert.doesNotMatch(failure.text, /PRIVATE-|gateway-check-/)
    assert.equal(hits.length, 0)
    const metrics = await portal('metrics')
    assert.equal(metrics.totals.attempts, 0)
    assert.equal(metrics.totals.retries, 0)
    assert.equal(metrics.activity[0].history.budget.archiveSaved, false)
    assert.equal(metrics.activity[0].history.budget.archiveFailed, true)
    assert.doesNotMatch(JSON.stringify(metrics), /PRIVATE-|gateway-check-/)
  })
}

test('input budget inherits the gateway limit, flags a close fit and leaves RelayDesk byte-exact', async t => {
  const body = { model: 'fixture', input: 'PRIVATE-QUESTION' }
  const limit = estimateInputTokens(body)
  const { add, send, portal, hits } = await fixture(t, null, { maxInputTokens: limit })
  const { token, config } = await add('combined')
  const profile = config.profiles[0]
  const stats = async () => JSON.parse((await send(token, undefined, '/stats')).text)
  assert.equal(config.defaultMaxInputTokens, limit)
  assert.equal((await stats()).config.maxInputTokens, limit)
  assert.equal((await send(token, body)).status, 200)
  const row = (await portal('metrics')).activity[0]
  assert.equal(row.history.budget.nearLimit, true)
  assert.equal(row.history.budget.estimatedInputTokens, limit)
  assert.ok(
    row.timeline.some(entry => entry.maxInputTokens === limit && entry.estimatedInputTokens === limit)
  )
  assert.equal(row.reportedInputTokens, undefined)
  const padded = JSON.stringify(body) + ' '.repeat(5000)
  assert.equal((await send(token, padded)).status, 413, 'preserved formatting counts toward the limit')
  await portal('profile', { ...profile, maxInputTokens: limit - 1 })
  assert.equal((await stats()).config.maxInputTokens, limit - 1)
  assert.equal((await send(token, body)).status, 413)
  await portal('profile', { ...profile, maxInputTokens: null })
  assert.equal((await stats()).config.maxInputTokens, limit)
  assert.equal((await send(token, body)).status, 200)
  await portal('profile', { ...profile, mode: 'relaydesk', maxInputTokens: 1 })
  const raw = JSON.stringify(budgetHistory(), null, 2)
  assert.equal((await send(token, raw)).status, 200)
  assert.equal(hits.length, 3)
  assert.equal(hits.at(-1).body.toString(), raw)
  assert.equal((await portal('metrics')).activity[0].history, undefined)
})

// Synthetic counts and estimate from a pre-fold 413. No real prompts or opaque
// values are needed to exercise this path. Keep outputs tiny so dropping the
// oldest text alone cannot make the first one-turn adjustment fit.
function preFoldOverflow() {
  const body = { model: 'fixture', instructions: '', input: [{ role: 'user', content: 'PRIVATE-LATEST' }] }
  for (let i = 0; i < 66; i++) {
    if (i % 3 === 0 || i === 65)
      body.input.push({ ...reasonItem(i), encrypted_content: 'PRIVATE-BLOB-' + i + '-'.repeat(7800) })
    if (i % 7 === 0) body.input.push({ role: 'assistant', content: 'reply ' + i })
    body.input.push(
      { type: 'function_call', name: 'test', call_id: 'c' + i, arguments: '{}' },
      { type: 'function_call_output', call_id: 'c' + i, output: 'passed ' + i }
    )
  }
  body.instructions = '-'.repeat(232995 - estimateInputTokens(body))
  return body
}

test('input budget recovers a 232,995-token estimate at turn 76 before the first 80-turn fold', async t => {
  const { add, send, portal, hits, dir } = await fixture(t, (_, res) =>
    res.writeHead(200, json).end('{"status":"completed","usage":{"input_tokens":41000,"output_tokens":9}}')
  )
  const { token, config } = await add('combined')
  const body = preFoldOverflow()
  assert.equal(estimateInputTokens(body), 232995)
  assert.equal(foldExcessModelTurns(body, 80).folded, 0)
  assert.equal(config.inputLimitToggleSupported, true)
  for (const standaloneFolding of [false, true]) {
    await portal('profile', { ...config.profiles[0], standaloneFolding })
    const response = await send(token, body)
    assert.equal(response.status, 200)
    const sent = JSON.parse(hits.at(-1).body)
    const metrics = await portal('metrics')
    const row = metrics.activity[0]
    const h = row.history
    assert.equal(h.original, 76)
    assert.equal(h.keepTurns, 80)
    assert.ok(h.forwarded >= 4 && h.forwarded < 76)
    assert.ok(h.effectiveKeepTurns < 80)
    assert.equal(h.standaloneFolding, standaloneFolding)
    assert.equal(h.reasoning.received, 23)
    assert.ok(h.reasoning.kept > 0 && h.reasoning.kept < 23)
    assert.equal(h.reasoning.fallbacks.includes('reasoning-budget'), !standaloneFolding)
    assert.equal(h.budget.initialInputTokens, 232995)
    assert.ok(h.budget.encryptedInputTokens > 100000)
    assert.equal(h.budget.estimatedInputTokens, estimateInputTokens(sent))
    assert.ok(h.budget.estimatedInputTokens <= 230000)
    assert.equal(h.budget.blocked, false)
    assert.equal(h.budget.evictedItems, 0)
    assert.equal(row.tries, 1)
    assert.equal(row.reportedInputTokens, 41000)
    assert.equal(h.audit.textParts, h.audit.textKept)
    assert.deepEqual(sent.input.slice(-12), body.input.slice(-12))
    assert.deepEqual(sent.input[0], body.input[0])
    assert.equal(sent.instructions, body.instructions)
    const report = activityReport([row], { snapshotAt: metrics.now, exportedAt: Date.now() })
    assert.deepEqual(report.requests[0].history.budget, h.budget)
    assert.ok(report.requests[0].timeline.some(e => e.initialInputTokens === 232995))
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE-|fixture/)
    assert.match(trace(row), /Before adjusting history.*Included for encrypted reasoning.*Window reduced/s)
    t.diagnostic(`Standalone ${standaloneFolding} · 76 → ${h.forwarded} turns · 232995 → ${h.budget.estimatedInputTokens} estimated tokens`)
  }
  assert.equal(hits.length, 2)
  assert.equal(fs.existsSync(join(dir, 'fold-archive')), false)
})

test('input budget handles a growing 120-turn tool session before and after the 80-turn boundary', async t => {
  const { add, send, portal, hits } = await fixture(t, (hit, res) => {
    const body = JSON.parse(hit.body)
    const count = body.input.filter(item => item.type === 'function_call' || item.role === 'assistant').length
    if (count >= 105 || estimateInputTokens(body) > 230000)
      return res.writeHead(400, json).end('{"error":{"code":"context_length_exceeded"}}')
    res.writeHead(200, sse).end(good)
  })
  const { token, config } = await add('combined')
  await portal('profile', { ...config.profiles[0], standaloneFolding: true, maxInputTokens: 230000 })
  const body = { model: 'fixture', session_id: 'growing', stream: true, input: ['keep starting instructions'] }
  for (let i = 1; i <= 120; i++) {
    if (i % 3 === 1) body.input.push({ ...reasonItem(i), encrypted_content: '-'.repeat(8600) })
    body.input.push(
      { type: 'function_call', name: 'test', call_id: 'c' + i, arguments: '{}' },
      { type: 'function_call_output', call_id: 'c' + i, output: 'passed ' + i }
    )
    const result = await send(token, body)
    assert.equal(result.status, 200, 'turn ' + i)
    assert.equal(result.text, good)
    const sent = JSON.parse(hits.at(-1).body)
    assert.equal(sent.session_id, body.session_id)
    assert.equal(sent.input[0], body.input[0])
    assert.deepEqual(sent.input.slice(-2), body.input.slice(-2))
    const ids = type => sent.input.filter(item => item.type === type).map(item => item.call_id)
    assert.deepEqual(ids('function_call'), ids('function_call_output'))
  }
  const { activity, sessions, totals } = await portal('metrics')
  assert.equal(totals.delivered, 120)
  assert.equal(hits.length, 120)
  assert.equal(sessions[0].errors, 0)
  assert.equal(sessions[0].peak, 120)
  const firstFold = activity.findLast(row => row.history.folded).history
  assert.ok(firstFold.original < 80 && firstFold.budget.initialInputTokens > 230000)
  assert.ok(activity.every(row => row.history.budget.estimatedInputTokens <= 230000))
  assert.ok(activity.every(row => row.history.forwarded <= 80 && row.tries === 1))
  assert.equal(activity[0].history.original, 120)
  assert.equal(activity[0].history.sessionFolds, totals.folds)
  assert.equal(activity[0].history.effectiveKeepTurns, 80)
  t.diagnostic('First fold at ' + firstFold.original + ' turns. Final native turns ' + activity[0].history.forwarded)
})

test('input budget stays independent on three routes, including folded calls and compaction', async t => {
  const { add, send, portal, hits, dir } = await fixture(t, null, { maxInputTokens: 230000 })
  const a = await add('combined')
  const b = await add('combined', { name: 'Second', inputLimitEnabled: false, nativeCompact: true })
  const c = await add('turnsafe', { name: 'Third', inputLimitEnabled: false })
  const stats = async token => JSON.parse((await send(token, undefined, '/stats')).text)
  const body = { model: 'fixture', input: [{ role: 'user', content: 'PRIVATE-'.repeat(42000) }] }
  const raw = JSON.stringify(body, null, 2)
  assert.equal((await send(a.token, raw)).status, 413)
  assert.equal((await stats(a.token)).config.maxInputTokens, 230000)
  assert.equal(hits.length, 0)
  for (const route of [b, c]) {
    const { token } = route
    assert.equal((await send(token, raw)).status, 200)
    assert.equal(hits.at(-1).body.toString(), raw)
    const info = await stats(token)
    assert.equal(info.config.inputLimitEnabled, false)
    assert.equal(info.config.maxInputTokens, null)
    const row = info.activity[0]
    const { budget } = row.history
    assert.equal(budget.maxInputTokens, null)
    assert.ok(budget.estimatedInputTokens > 230000)
    assert.equal(budget.nearLimit, false)
    assert.equal(budget.blocked, false)
    assert.ok(trace(row).includes('Maximum input tokens</dt><dd>Off'))
    assert.doesNotMatch(trace(row), /Near the input limit|HTTP 413/)
    const current = route.config.profiles.find(p => p.id === route.profileId)
    await portal('profile', { ...current, standaloneFolding: true, maxInputTokens: 1 })
    const long = { ...body, input: [...exchanges(112), ...body.input] }
    assert.equal((await send(token, long)).status, 200)
    assert.deepEqual(JSON.parse(hits.at(-1).body), foldExcessModelTurns(long, 80, 70, 'standalone').body)
    const h = (await stats(token)).activity[0].history
    assert.equal(h.forwarded, 80)
    assert.equal(h.budget.evictedItems, 0)
    assert.equal(h.budget.initialInputTokens, undefined)
  }
  for (const [path, input] of [
    ['/v1/responses/compact', body],
    ['/v1/responses', { ...body, previous_response_id: 'resp_keep' }],
    ['/v1/chat/completions', { messages: body.input }],
  ]) {
    const original = JSON.stringify(input, null, 2)
    assert.equal((await send(b.token, original, path)).status, 200)
    assert.equal(hits.at(-1).body.toString(), original)
  }
  assert.equal(hits.length, 7)
  assert.equal((await send(a.token, raw)).status, 413)
  assert.equal(hits.length, 7)
  assert.equal(fs.existsSync(join(dir, 'fold-archive')), false)
})

test('request size warning starts at 85% even with token limiting off and accepts the exact byte ceiling', async t => {
  const { add, send, portal, hits } = await fixture(t, null, { retry: { maxBodyBytes: 100 } })
  const { token } = await add('turnsafe', { inputLimitEnabled: false })
  for (const length of [84, 85, 100, 101]) {
    const raw = JSON.stringify({ input: 'a'.repeat(length - 12) })
    assert.equal(raw.length, length)
    const result = await send(token, raw)
    assert.equal(result.status, length > 100 ? 413 : 200)
    const [row] = (await portal('metrics')).activity
    const [report] = activityReport([row], { snapshotAt: 1, exportedAt: 1 }).requests
    const warn = length >= 85 && length <= 100
    assert.equal(Boolean(report.nearBodyLimit), warn)
    assert.equal(report.timeline.filter(note => note.event.includes('85% of request size')).length, Number(warn))
    assert.equal(activityRows([row]).includes('Near size limit'), warn)
    assert.equal(trace(row).includes('Near the local request size limit'), warn)
    if (length > 100) assert.match(activityRows([row]), /413 · Upload size/)
    else assert.equal(hits.at(-1).body.toString(), raw)
  }
  assert.equal(hits.length, 3)
})

test('413 diagnostics distinguish upload, prepared size, token budget and provider refusal', async t => {
  const { add, send, hits, portal, gateway, dir } = await fixture(t, (_, res) => {
    res.writeHead(413, json).end(' {"error":{"message":"PRIVATE-REASON"}} ')
  }, { retry: { maxBodyBytes: 100 }, logActivity: true })
  const a = await add('combined', { inputLimitEnabled: false, maxInputTokens: 1, modelMap: { short: 'm'.repeat(110) } })
  const b = await add('turnsafe', { name: 'Capped', inputLimitEnabled: true, maxInputTokens: 1 })
  const stats = JSON.parse((await send(a.token, undefined, '/stats')).text)
  assert.equal(stats.config.maxBodyBytes, 100)
  assert.equal(stats.config.maxInputTokens, null)
  const cases = [
    [a.token, { input: 'ü'.repeat(50) }, 'upload', 'gateway_upload_too_large', /upload before folding/],
    [a.token, { model: 'short', input: 'hi' }, 'prepared', 'gateway_prepared_too_large', /prepared request was/],
    [b.token, { input: 'hi' }, 'tokens', 'input_token_limit_exceeded', /local limit of 1/],
    [a.token, { input: 'hi' }, 'provider', undefined, /provider rejected the request as too large/],
  ]
  for (const [token, data, source, code, message] of cases) {
    const result = await send(token, data)
    assert.equal(result.status, 413)
    assert.equal(JSON.parse(result.text).error.code, code)
    if (source === 'provider') assert.equal(result.text, ' {"error":{"message":"PRIVATE-REASON"}} ')
    const [row] = (await portal('metrics')).activity
    const [safe] = activityReport([row], { snapshotAt: 1, exportedAt: 1 }).requests
    for (const request of [row, safe]) {
      assert.equal(request.limitSource, source)
      assert.equal(request.requestBytes, Buffer.byteLength(JSON.stringify(data)))
      assert.equal(request.maxBodyBytes, 100)
      assert.equal(request.tries, source === 'provider' ? 1 : 0)
      if (source === 'prepared') assert.ok(request.preparedBytes > 100)
      if (source === 'upload') assert.equal(request.history, undefined)
      if (source === 'provider') assert.equal(request.providerStatus, 413)
    }
    assert.match(trace(row), message)
    assert.doesNotMatch(JSON.stringify([row, safe]), /PRIVATE-REASON/)
    assert.equal(gateway.snapshot().capacity.buffered, 0)
  }
  assert.equal(hits.length, 1)
  await gateway.close()
  const logs = fs.readFileSync(join(dir, 'activity.jsonl'), 'utf8')
  assert.doesNotMatch(logs, /PRIVATE-REASON/)
  assert.deepEqual(logs.trim().split('\n').map(line => JSON.parse(line).limitSource), cases.map(c => c[2]))
})

test('chunked uploads reserve actual bytes on manual and pooled routes, then release on success and 413', async t => {
  const { root, add, portal, gateway, hits } = await fixture(t, null, { retry: { maxBodyBytes: 256 }, maxBuffered: 128 })
  const a = await add('turnsafe', { inputLimitEnabled: false })
  const b = await add('combined', { name: 'Also uncapped', inputLimitEnabled: false })
  async function chunked(n) {
    const request = http.request(root + '/v1/responses', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + a.token },
    })
    request.write('{"input":"')
    request.end('x'.repeat(n) + '"}')
    const [response] = await once(request, 'response')
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    await wait(1)
    assert.equal(gateway.snapshot().capacity.buffered, 0)
    return [response.statusCode, JSON.parse(Buffer.concat(chunks)).error?.code]
  }
  for (const pooled of [false, true]) {
    if (pooled) await portal('routing', { mode: 'round-robin', members: [a, b].map(({ profileId }) => ({ profileId, weight: 1 })) })
    assert.deepEqual(await chunked(264), [413, 'gateway_upload_too_large'])
    const [row] = (await portal('metrics')).activity
    assert.equal(row.tries, 0)
    assert.equal(row.partialUpload, true)
    assert.equal(row.limitSource, 'upload')
    assert.ok(row.requestBytes > 256)
    assert.equal((await chunked(130))[0], 503)
    assert.equal((await chunked(40))[0], 200)
  }
  assert.equal(hits.length, 2)
})

test('large resumed history crosses 32 MiB before folding with the input budget off', async t => {
  const { add, send, portal, dir, hits, gateway } = await fixture(t, null, { maxInputTokens: 1 })
  const route = await add('combined', { inputLimitEnabled: false, reasoningPolicy: 'stable' })
  const opaque = 'Q'.repeat(285000)
  const input = exchanges(148).flatMap((item, i) => item.role === 'user' ? [item] : [
    { type: 'reasoning', encrypted_content: opaque + i, summary: [] }, item,
  ])
  input.push({ role: 'user', content: 'continue' })
  const raw = JSON.stringify({ model: 'fixture', input, tools: [], store: false })
  assert.ok(raw.length > 40 * 1024 * 1024)
  const result = await send(route.token, raw)
  assert.equal(result.status, 200, result.text.slice(0, 200))
  assert.equal(hits.length, 1)
  const sent = JSON.parse(hits[0].body)
  assert.equal(sent.input.at(-1).content, 'continue')
  assert.ok(sent.input.some(item => Array.isArray(item.content) && item.content.some(part => part.text?.endsWith('answer 0'))))
  const retained = sent.input.filter(item => item.type === 'reasoning')
  assert.equal(retained.length, 148)
  assert.ok(retained.every((item, i) => item.encrypted_content === opaque + (2 * i + 1)))
  const metrics = await portal('metrics')
  const row = metrics.activity[0]
  assert.equal(row.history.reasoning.kept, 148)
  assert.deepEqual([row.history.original, row.history.forwarded], [148, 76])
  assert.ok(row.history.budget.estimatedInputTokens > 230000)
  assert.equal(row.history.budget.maxInputTokens, null)
  assert.equal(row.history.budget.evictedItems, 0)
  assert.equal(row.requestBytes, raw.length)
  assert.equal(row.preparedBytes, hits[0].body.length)
  assert.equal(gateway.snapshot().capacity.buffered, 0)
  assert.equal(fs.existsSync(join(dir, 'fold-archive')), false)
  t.diagnostic('Accepted ' + row.requestBytes + ' bytes, prepared ' + row.preparedBytes + ' bytes.')
})

test('input budget folds the oldest pair early in either API, with one archive and exact retry bytes', async t => {
  const { add, send, portal, hits, dir } = await fixture(t, (_, res, n) =>
    n % 2 ? res.writeHead(503, json).end('{}') : res.writeHead(200, json).end('{"status":"completed"}')
  )
  const { token, config } = await add('combined')
  await portal('profile', { ...config.profiles[0], keepTurns: 80, maxInputTokens: 2000 })
  for (const [path, field] of [['/v1/responses', 'input'], ['/v1/chat/completions', 'messages']]) {
    const body = budgetHistory(field)
    const res = await send(token, body, path)
    assert.equal(res.status, 200)
    assert.deepEqual(hits.at(-1).body, hits.at(-2).body)
    const sent = JSON.parse(hits.at(-1).body)
    assert.equal(estimateInputTokens(sent) <= 2000, true)
    assert.deepEqual(sent[field][0], body[field][0])
    assert.deepEqual(sent[field].slice(2), body[field].slice(3))
    assert.deepEqual(sent.tools, body.tools)
    assert.match(JSON.stringify(sent[field][1]), /archived 2 older folded items/)
    const row = (await portal('metrics')).activity[0]
    assert.equal(row.tries, 2)
    assert.equal(row.history.budget.archiveSaved, true)
    assert.equal(row.history.budget.evictedItems, 2)
    assert.equal(row.history.forwarded, 5)
    assert.equal(row.timeline.filter(e => e.event === 'Older folded items archived locally').length, 1)
    assert.equal(row.timeline.filter(e => e.event === 'Adjusted history to fit input limit').length, 1)
    assert.equal(fs.existsSync(join(dir, 'fold-archive')), true)
  }
  assert.equal(hits.length, 4)
})

test('input budget keeps each reported count with its attempt, including error streams', async t => {
  const error =
    'data: {"error":{"code":"session_turn_limit_exceeded"}}\n\ndata: {"usage":{"prompt_tokens":55}}\n\n'
  const { add, send, portal, hits } = await fixture(t, (_, res, n) => {
    if (n === 1) return res.writeHead(503, json).end('{"usage":{"input_tokens":21}}')
    if (n === 2) return res.writeHead(200, json).end('{"status":"completed"}')
    return res.writeHead(429, sse).end(error)
  })
  const { token } = await add('combined')
  const body = { model: 'fixture', input: 'usage check' }
  assert.equal((await send(token, body)).status, 200)
  const row = (await portal('metrics')).activity[0]
  assert.equal(row.reportedInputTokens, undefined)
  const attempts = row.timeline.filter(event => event.event.startsWith('Attempt '))
  assert.deepEqual(
    attempts.map(event => event.reportedInputTokens),
    [21, undefined]
  )
  assert.ok(attempts.every(event => event.estimatedInputTokens === estimateInputTokens(body)))
  const timeline = trace(row)
  const tokens = estimateInputTokens(body).toLocaleString()
  assert.ok(timeline.includes('Attempt 1 · ' + tokens + ' estimated input tokens · 21 reported'))
  assert.ok(timeline.includes('Attempt 2 · ' + tokens + ' estimated input tokens</p>'))
  const response = await send(token, body)
  assert.equal(response.status, 429)
  assert.equal(response.text, error)
  assert.equal(hits.length, 3)
  const metrics = await portal('metrics')
  assert.equal(metrics.activity[0].reportedInputTokens, 55)
  const report = activityReport(metrics.activity, {
    snapshotAt: metrics.now,
    exportedAt: Date.now(),
    frozen: false,
    gatewayVersion: 'test',
  })
  const [refusal, retried] = report.requests
  assert.equal(refusal.providerCode, 'session_turn_limit_exceeded')
  assert.equal(refusal.timeline.find(note => note.event === 'Attempt 1').reportedInputTokens, 55)
  const sent = retried.timeline.filter(note => note.event.startsWith('Attempt '))
  assert.deepEqual(
    sent.map(note => note.providerStatus),
    [503, 200]
  )
  assert.deepEqual(
    sent.map(note => note.reportedInputTokens),
    [21, undefined]
  )
  assert.equal(retried.timeline.find(note => note.event === 'Retry').cause, 'upstream_5xx')
  assert.doesNotMatch(JSON.stringify(report), /usage check|fixture|North|text\/event-stream/)
})

test('input budget gates dedicated compaction without rewriting the provider window', async t => {
  const path = '/v1/responses/compact'
  const { add, send, portal, hits, dir } = await fixture(t, null, { maxInputTokens: 2000 })
  const { token, config } = await add('combined', { nativeCompact: true })
  await portal('profile', { ...config.profiles[0], keepTurns: 4, compactThreshold: 10000 })
  const result = await send(token, budgetHistory(), path)
  assert.equal(result.status, 413)
  assert.equal(JSON.parse(result.text).error.code, 'input_token_limit_exceeded')
  assert.equal(hits.length, 0)
  const raw = JSON.stringify({ model: 'fixture', input: exchanges(6) }, null, 2)
  assert.equal((await send(token, raw, path)).status, 200)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].body.toString(), raw)
  assert.equal(fs.existsSync(join(dir, 'fold-archive')), false)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.folds, 0)
  assert.equal(metrics.sessions.length, 0)
})

test('input budget remaps encrypted rejection indices and checks the corrected request', async t => {
  const { add, send, hits, portal } = await fixture(t, (_, res, n) => {
    if (n === 1)
      return res
        .writeHead(400, json)
        .end('{"error":{"code":"invalid_encrypted_content","param":"input[4].encrypted_content"}}')
    if (n === 2) return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
    res.writeHead(200, json).end('{"status":"completed"}')
  })
  const { token, config } = await add('combined')
  await portal('profile', { ...config.profiles[0], keepTurns: 4, maxInputTokens: 3000 })
  const body = budgetHistory()
  // Replacing the pair with one marker moves original index 5 to provider index 4.
  body.input.splice(4, 0, reasonItem('keep'), reasonItem('reject'))
  assert.equal((await send(token, body)).status, 200)
  assert.equal(hits.length, 3)
  const [first, corrected] = hits.map(hit => JSON.parse(hit.body))
  assert.deepEqual(first.input.slice(3, 5), body.input.slice(4, 6))
  assert.deepEqual(corrected.input[3], body.input[4])
  assert.match(JSON.stringify(corrected.input[4]), /PRIVATE-SUMMARY-reject/)
  assert.doesNotMatch(JSON.stringify(corrected), /PRIVATE-OPAQUE-reject|PRIVATE-RESULT/)
  assert.deepEqual(corrected.input.slice(5), first.input.slice(5))
  assert.deepEqual(hits[1].body, hits[2].body)
  for (const attempt of [first, corrected]) assert.ok(estimateInputTokens(attempt) <= 3000)
  const { history } = (await portal('metrics')).activity[0]
  assert.deepEqual(history.reasoning.fallbacks, ['reasoning-item'])
  assert.equal(history.budget.estimatedInputTokens, estimateInputTokens(corrected))
  assert.equal(history.budget.evictedItems, 2)
  assert.equal(history.budget.archiveSaved, true)
})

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

test('model discovery needs no selection, filters unusable IDs and can reuse only a matching saved key', async t => {
  let response
  const { portal, draft, hits, upstream } = await fixture(t, (_, res) => {
    res.writeHead(200, json).end(JSON.stringify(response))
  })
  const input = { ...draft, model: '' }
  await portal('provider', input, 400)
  await portal('provider', { ...input, model: 'alias-' + draft.apiKey }, 400)
  assert.equal((await portal('config')).providers.length, 0)
  response = { data: [null, { id: 1 }, { id: '   ' }, { id: 'bad\nvalue' }, { id: 's'.repeat(161) },
    { id: 'secret-' + draft.apiKey }, { id: ' first ' }, { id: 'second' }, { id: 'first' }] }
  const catalog = await portal('test', input)
  assert.equal(catalog.kind, 'catalog')
  assert.deepEqual(catalog.models, ['first', 'second'])
  assert.ok(!JSON.stringify(catalog).includes(draft.apiKey))
  const { providerId: id } = await portal('provider', { ...input, model: 'second' })
  const saved = { ...input, id, apiKey: '' }
  assert.deepEqual((await portal('test', saved)).models, ['first', 'second'])
  assert.equal(hits.at(-1).headers.authorization, 'Bearer ' + draft.apiKey)
  await portal('test', { ...saved, baseUrl: upstream + '/other' }, 400)
  assert.equal(hits.length, 2)
  response = { models: [null, { name: 'models/gem' }, { name: 'gem' }, { name: 'models/other' }] }
  assert.deepEqual((await portal('test', { ...saved, protocol: 'google' })).models, ['gem', 'other'])
  assert.equal(hits.at(-1).headers['x-goog-api-key'], draft.apiKey)
  response = { data: [] }
  assert.equal((await portal('test', saved)).kind, 'unsupported')
  response = { data: [{ id: 4 }] }
  assert.equal((await portal('test', saved)).kind, 'unexpected')
  response = { data: [{ id: 'a'.repeat(1048576) }] }
  assert.equal((await portal('test', saved)).kind, 'large')
  assert.equal((await portal('config')).providers[0].model, 'second')
  assert.ok(hits.every(hit => hit.method === 'GET' && hit.path === '/v1/models'))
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

test('provider FIFO honors upstream Retry-After before admitting new work', async t => {
  const firstLimited = Promise.withResolvers()
  const { add, send, portal, hits } = await fixture(
    t,
    (_row, res, count) => {
      if (count === 1) {
        firstLimited.resolve()
        return res.writeHead(429, { ...json, 'retry-after': '0.08' })
          .end('{"error":{"code":"rate_limit_exceeded"}}')
      }
      res.writeHead(200, json).end('{}')
    },
    { perProvider: 2, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 } }
  )
  const { token } = await add('relaydesk', { maxAttempts: 2 })
  const first = send(token, { model: 'mock', input: 'first' })
  await firstLimited.promise
  for (let i = 0; i < 50; i++) {
    const metrics = await portal('metrics')
    if (metrics.capacity.queue.providers.some(row => row.pausedUntil)) break
    await wait(1)
  }
  const second = send(token, { model: 'mock', input: 'second' })
  await wait(20)
  assert.equal(hits.length, 1)
  assert.equal((await portal('metrics')).capacity.queue.queued, 1)
  assert.equal((await first).status, 200)
  assert.equal((await second).status, 200)
  assert.equal(hits.length, 3)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.retries, 1)
  assert.ok(metrics.activity.some(row => row.queueWaitMs > 0))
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
  const queued = send(added.token, { model: 'mock', input: 'two' })
  try {
    for (let i = 0; i < 50; i++) {
      if ((await portal('metrics')).capacity.queue.queued >= 1) break
      await wait(1)
    }
    const metrics = await portal('metrics')
    assert.equal(metrics.inflight, 2)
    assert.equal(metrics.capacity.queue.queued, 1)
  } finally {
    hold.resolve()
  }
  assert.equal((await pending).status, 200)
  assert.equal((await queued).status, 200)
  assert.equal(hits.length, 2)
  const metrics = await portal('metrics')
  assert.equal(metrics.totals.rejected, 0)
  assert.ok(metrics.activity.some(row => row.queueWaitMs >= 0))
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
  // The first request must fit the input limit, but its folded prefix must exceed 65,536 characters.
  const input = exchanges(72).map(row => ({ ...row, content: row.content + 'abc'.repeat(400) }))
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
  const queued = send(a.token, {})
  try {
    for (let i = 0; i < 50; i++) {
      if ((await portal('metrics')).capacity.queue.queued >= 1) break
      await wait(1)
    }
    const metrics = await portal('metrics')
    assert.equal(metrics.inflight, 2)
    assert.equal(metrics.capacity.queue.queued, 1)
  } finally {
    hold.resolve()
  }
  assert.equal((await pending).status, 200)
  assert.equal((await queued).status, 200)
  const update = await reader.read()
  assert.match(new TextDecoder().decode(update.value), /"delivered":2/)
  await reader.cancel()
  const snapshot = await portal('metrics')
  assert.equal(snapshot.totals.rejected, 0)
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
    '/overview.js',
    '/activity-log.js',
    '/breakdown.js',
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

const resumedHistory = () => ({
  model: 'fixture',
  session_id: 'private-session',
  prompt_cache_key: 'private-cache',
  include: ['reasoning.encrypted_content'],
  store: false,
  input: exchanges(120).flatMap((item, i) => (item.role === 'assistant' ? [reasonItem(i), item] : [item])),
})

for (const mode of ['turnsafe', 'combined']) {
  test(mode + ' prepares standalone history once and preserves client settings', async t => {
    const { add, send, portal, hits } = await fixture(t, (_, res, n) => {
      if (mode === 'combined' && n === 1)
        return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
      res.writeHead(200, json).end('{"status":"completed"}')
    })
    const { token, config } = await add(mode)
    assert.equal(config.standaloneFoldingSupported, true)
    assert.equal(config.profiles[0].standaloneFolding, false)
    await portal('profile', { ...config.profiles[0], standaloneFolding: true, reasoningPolicy: 'stable' })
    const body = resumedHistory()
    const r = await send(token, body, '/v1/responses', { 'x-session-id': 'same-session' })
    assert.equal(r.status, 200)
    assert.equal(hits.length, mode === 'combined' ? 2 : 1)
    for (const hit of hits) {
      assert.deepEqual(hit.body, hits[0].body)
      assert.equal(hit.headers['x-session-id'], 'same-session')
    }
    const prepared = JSON.parse(hits[0].body)
    assert.deepEqual({ ...prepared, input: body.input }, body)
    assert.deepEqual(prepared.input.slice(-120), body.input.slice(-120))
    const prefix = JSON.stringify(prepared.input.slice(0, -120))
    assert.match(prefix, /PRIVATE-SUMMARY-/)
    assert.doesNotMatch(prefix, /PRIVATE-OPAQUE-/)
    const stats = JSON.parse((await send(token, undefined, '/stats')).text)
    assert.equal(stats.config.foldStyle, 'standalone')
    assert.equal(stats.config.reasoningPolicy, 'summaries')
    assert.equal(stats.totals.folds, 1)
    const row = (await portal('metrics')).activity[0]
    const h = row.history
    assert.deepEqual([h.original, h.forwarded, h.folded], [120, 40, 160])
    assert.deepEqual(h.structured, { replies: 40, toolCalls: 0, toolResults: 0, reasoning: 40, toolLists: 0 })
    assert.equal(h.reason, 'standalone')
    assert.equal(h.standaloneFolding, true)
    assert.equal(h.reasoning.policy, 'summaries')
    assert.deepEqual([h.reasoning.received, h.reasoning.kept, h.reasoning.olderKept], [120, 40, 0])
    assert.match(trace(row), /Standalone TurnSafe/)
    assert.match(trace(row), /120 → 40 turns/)
    assert.match(trace(row), /80 of 80/)
    assert.doesNotMatch(trace(row) + JSON.stringify(stats), /PRIVATE-|private-session|private-cache/)
  })
}

test('standalone leaves incremental requests, compaction triggers and RelayDesk byte-exact', async t => {
  const { add, send, portal, hits } = await fixture(t)
  const { token, config } = await add('combined')
  const profile = { ...config.profiles[0], standaloneFolding: true, compactThreshold: 10000 }
  await portal('profile', profile)
  const body = resumedHistory()
  for (const extra of [
    { previous_response_id: 'previous' },
    { conversation: { id: 'conversation' } },
    { input: [...body.input, { type: 'compaction_trigger' }] },
  ]) {
    const raw = JSON.stringify({ ...body, ...extra }, null, 2)
    assert.equal((await send(token, raw)).status, 200)
    assert.equal(hits.at(-1).body.toString(), raw)
    const row = (await portal('metrics')).activity[0]
    assert.equal(row.history.standaloneFolding, false)
    assert.equal(row.history.reasoning.policy, 'unchanged')
    assert.doesNotMatch(trace(row), /Standalone TurnSafe|Recent window used/)
  }
  await portal('profile', { ...profile, mode: 'relaydesk' })
  const raw = JSON.stringify(body, null, 2)
  assert.equal((await send(token, raw)).status, 200)
  assert.equal(hits.at(-1).body.toString(), raw)
  assert.equal((await portal('metrics')).activity[0].history, undefined)
  assert.equal(JSON.parse((await send(token, undefined, '/stats')).text).config.foldStyle, 'unchanged')
  assert.equal(hits.length, 4)
})

for (const status of [400, 429, 200]) {
  const stream = status === 200
  test(
    'standalone shows the provider count separately and never retries a hard limit · ' + status,
    async t => {
      const error = {
        code: 'session_turn_limit_exceeded',
        message: stream
          ? '已回复 105 轮。PRIVATE-ERROR'
          : 'This session has reached 105 model turns. PRIVATE-ERROR',
      }
      const payload = stream
        ? 'data: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\n\n'
        : JSON.stringify({ error })
      const { add, send, portal, hits, root, headers } = await fixture(
        t,
        (_, res) => res.writeHead(status, stream ? sse : json).end(payload),
        { logActivity: true }
      )
      const { token, config } = await add('combined')
      await portal('profile', { ...config.profiles[0], standaloneFolding: true })
      const result = await send(token, { ...resumedHistory(), stream })
      assert.equal(result.status, status)
      assert.equal(result.text, payload)
      assert.equal(hits.length, 1)
      const metrics = await portal('metrics')
      const row = metrics.activity[0]
      assert.equal(metrics.totals[stream ? 'interrupted' : 'failed'], 1)
      assert.equal(metrics.totals.delivered, 0)
      assert.equal(metrics.totals.retries, 0)
      assert.equal(metrics.totals.corrections, 0)
      assert.equal(row.reportedTurns, 105)
      assert.equal(row.providerCode, error.code)
      assert.equal(row.history.forwarded, 40)
      assert.match(trace(row), /reported 105 turns/)
      assert.match(trace(row), /120 to 40 turns/)
      const exported = await fetch(root + '/portal/activity.log', { headers }).then(r => r.text())
      assert.doesNotMatch(
        exported + trace(row) + JSON.stringify(metrics),
        /PRIVATE-|private-cache|private-session/
      )
    }
  )
}

test('hard session codes take priority over transient and history errors in JSON and event envelopes', async t => {
  const code = 'session_turn_limit_exceeded'
  const message = '已回复 105 轮。 This conversation has reached 105 model turns. PRIVATE-ERROR'
  const error = { code, message }
  const mixed = { ...error, type: 'context_length_exceeded' }
  const event = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n'
  let reply
  const { add, send, portal, hits } = await fixture(t, (_, res) => reply(res))
  const { token } = await add('combined')
  const cases = [
    [200, json, JSON.stringify({ type: 'error', ...error })],
    [400, json, JSON.stringify({ error: mixed })],
    [429, json, JSON.stringify({ error: { code: 'upstream_error', type: code, message } })],
    [429, { ...json, 'content-encoding': 'identity' }, JSON.stringify({ error })],
    [200, sse, event(error)],
    [200, sse, event({ type: 'error', error: mixed })],
    [429, sse, ': pending\r\n\r\n' + event({ type: 'response.failed', response: { error } })],
    [200, sse, event({ type: 'response.output_text.delta', delta: 'ok' }) + event({ type: 'error', error })],
  ]
  for (const [status, headers, payload] of cases) {
    const count = hits.length
    reply = res => res.writeHead(status, headers).end(payload)
    const result = await send(token, { ...historyWithReasoning(), stream: headers === sse })
    assert.equal(result.status, status)
    assert.equal(result.text, payload)
    assert.equal(hits.length, count + 1)
    const row = (await portal('metrics')).activity[0]
    assert.equal(row.reportedTurns, 105)
    assert.equal(row.providerCode, code)
    assert.notEqual(row.outcome, 'delivered')
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE-/)
  }
})

test('compressed session errors keep their original status and wire bytes without a retry', async t => {
  const error = { code: 'session_turn_limit_exceeded', message: 'Session reached 105 model turns.' }
  const body = JSON.stringify({ error })
  let reply
  const { add, hits, portal, root } = await fixture(t, (_, res) => reply(res))
  const { token } = await add('combined')
  for (const [encoding, encode] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ]) {
    const bytes = encode(body)
    const count = hits.length
    reply = res => res.writeHead(429, { ...json, 'content-encoding': encoding }).end(bytes)
    // Use raw HTTP here so the client doesn't transparently decompress the response.
    const req = http.request(root + '/v1/responses', {
      method: 'POST',
      headers: { ...json, authorization: 'Bearer ' + token },
    })
    const waiting = once(req, 'response')
    req.end(JSON.stringify({ input: 'hello' }))
    const [res] = await waiting
    const chunks = []
    for await (const chunk of res) chunks.push(chunk)
    assert.equal(res.statusCode, 429)
    assert.equal(res.headers['content-encoding'], encoding)
    assert.deepEqual(Buffer.concat(chunks), bytes)
    assert.equal(hits.length, count + 1)
    const row = (await portal('metrics')).activity[0]
    assert.equal(row.reportedTurns, 105)
    assert.equal(row.providerCode, error.code)
  }
})

test('oversized errors are forwarded once without guessing a count or retrying by HTTP status', async t => {
  const message = 'Session reached 105 model turns. ' + 'private'.repeat(160000)
  const payload = JSON.stringify({ error: { code: 'session_turn_limit_exceeded', message } })
  const { add, send, hits, portal } = await fixture(t, (_, res) => res.writeHead(429, json).end(payload))
  const { token } = await add('combined')
  const result = await send(token, { input: 'hello' })
  assert.equal(result.status, 429)
  assert.ok(result.text === payload)
  assert.equal(hits.length, 1)
  const row = (await portal('metrics')).activity[0]
  assert.equal(row.reportedTurns, undefined)
  assert.doesNotMatch(JSON.stringify(row), /private/)
})

test('ordinary response prose is never treated as a provider turn count', async t => {
  const payload = JSON.stringify({ status: 'completed', output_text: 'Session has reached 105 model turns.' })
  const { add, send, portal } = await fixture(t, (_, res) => res.writeHead(200, json).end(payload))
  const { token } = await add('combined')
  assert.equal((await send(token, { input: 'hello' })).text, payload)
  const row = (await portal('metrics')).activity[0]
  assert.equal(row.reportedTurns, undefined)
  assert.doesNotMatch(trace(row), /105 turns|turn limit/)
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
  assert.equal(m.activity[0].reportedTurns, undefined)
  assert.match(trace(m.activity[0]), /at its turn limit/)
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
  assert.match(trace(m.activity[0]), /at its request limit/)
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
