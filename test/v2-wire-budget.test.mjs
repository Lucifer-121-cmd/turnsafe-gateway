import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { once } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateInputTokens as estimate, foldedGroup, markFolded, planInputBudget } from '../src/input-budget.cjs'
import { historyStore } from '../src/history.mjs'
import { canonicalizeClient, prepareProtocol } from '../src/protocol.mjs'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { installMemoryTransport } from './memory.mjs'

installMemoryTransport()
const model = 'fixture'
const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const tail = () => [...Array.from({ length: 4 }, (_, i) => assistant('recent ' + i)), user('PRIVATE-ACTIVE')]
const pair = (id, output) => [
  { type: 'function_call', call_id: id, name: 'lookup', arguments: '{}' },
  { type: 'function_call_output', call_id: id, output },
]
const urls = {
  google: '/v1/models/fixture:generateContent', anthropic: '/v1/messages',
  responses: '/v1/responses', chat: '/v1/chat/completions',
}
const encoder = (protocol, client = 'responses', source = 'responses') => body => prepareProtocol({
  url: urls[client], provider: { protocol }, body, source, model, stream: false,
}).body

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-wire-budget-'))
  const store = historyStore(dir)
  t.after(() => {
    store.flush()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const archive = join(dir, 'fold-archive')
  function archived() {
    const [owner] = fs.readdirSync(archive)
    const path = join(archive, owner)
    const manifest = fs.readdirSync(path).find(name => name.endsWith('.json'))
    const { chunks } = JSON.parse(fs.readFileSync(join(path, manifest)))
    return chunks.flatMap(name => JSON.parse(fs.readFileSync(join(path, 'chunks', name + '.json'))))
  }
  function begin(body, projectBody, limit, profile = {}, options = {}) {
    const reports = []
    const state = store.begin({
      body, projectBody, keyId: 'client', model, headers: { 'x-session-id': 'private-session' },
      profile: { id: 'test', foldStyle: 'lossless', keepTurns: 4, maxInputTokens: limit,
        inputLimitEnabled: true, reasoningPolicy: 'stable', ...profile },
      provider: { id: 'provider', account: 'account' }, call: { history: h => reports.push(h) }, ...options,
    })
    return { state, reports, budget: reports[0].budget }
  }
  return { archive, archived, begin }
}

test('Google contents carry the per-item overhead even when no canonical input array exists', () => {
  const contents = Array.from({ length: 9 }, () => ({ role: 'user', parts: [{ text: 'hello' }] }))
  // Matching property names with only a different initial case cost the same.
  const fake = { Contents: contents }
  const baseline = estimate({ contents: [] }) - estimate({ Contents: [] })
  assert.equal(estimate({ contents }) - estimate(fake) - baseline, 12 * contents.length)
})

test('cap off skips projection, unchanged formatting is charged, and translated formatting is discarded', t => {
  const { begin, archive } = setup(t)
  const body = { model, input: [user('test')] }
  const wire = Buffer.from(JSON.stringify(body) + ' '.repeat(5000))
  const disabled = begin(body, () => assert.fail('unexpected projection'), 1, { inputLimitEnabled: false }, { wire })
  assert.equal(disabled.state.prepared, body)
  assert.equal(disabled.budget.maxInputTokens, null)
  assert.equal(disabled.budget.blocked, false)
  const identity = begin(body, value => value, 500, {}, { wire })
  assert.equal(identity.budget.blocked, true)
  assert.equal(identity.budget.estimatedInputTokens, estimate(body, wire))
  const project = encoder('google')
  const translated = begin(body, project, 500, {}, { wire })
  assert.equal(translated.budget.blocked, false)
  assert.equal(translated.budget.estimatedInputTokens, estimate(project(body)))
  assert.equal(fs.existsSync(archive), false)
})

test('hidden reasoning omitted by translation cannot force local archive eviction or a false rejection', t => {
  const { begin, archive } = setup(t)
  const body = { model, input: [
    { type: 'reasoning', encrypted_content: 'PRIVATE-OPAQUE'.repeat(1500), summary: [] },
    assistant('prior'), ...tail(),
  ] }
  for (const target of ['chat', 'anthropic', 'google']) {
    const project = encoder(target)
    const untrimmed = foldExcessModelTurns(body, 4).body
    const limit = estimate(project(untrimmed))
    assert.ok(estimate(untrimmed) > limit)
    const { state, budget } = begin(body, project, limit, {}, { maxBodyBytes: 2000 })
    assert.equal(state.blocked, false)
    assert.equal(state.prepared.input[0], body.input[0])
    assert.equal(budget.estimatedInputTokens, limit)
    assert.equal(budget.originalInputTokens, limit)
    assert.equal(budget.encryptedInputTokens, 0)
    assert.equal(budget.evictedItems, 0)
    assert.equal(budget.nearLimit, true)
  }
  assert.equal(fs.existsSync(archive), false)
})

for (const target of ['google', 'anthropic']) {
  test(target + ' native-only instructions and signed blocks count toward the cap, retaining original rows', async t => {
    const { begin, archived, archive } = setup(t)
    const google = target === 'google'
    const system = 'PRIVATE-NATIVE-SYSTEM '.repeat(200)
    const row = (role, text) => google
      ? { role: role === 'assistant' ? 'model' : role, parts: [{ text }] }
      : { role, content: [{ type: 'text', text }] }
    const protectedRow = google
      ? { role: 'model', parts: [{ thought: true, thoughtSignature: 'PRIVATE-SIGNATURE' }] }
      : { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'PRIVATE-SIGNATURE' }] }
    const field = google ? 'contents' : 'messages'
    const rows = [row('user', 'initial'), row('assistant', 'PRIVATE-OLD '.repeat(200)), protectedRow,
      ...tail().map(item => row(item.role, item.content))]
    const original = google ? { systemInstruction: { parts: [{ text: system }] }, contents: rows }
      : { model, system, max_tokens: 512, messages: rows }
    const body = canonicalizeClient({ body: original, url: urls[target], native: true, model, stream: false })
    const encode = encoder(target, target)
    const project = value => value === body ? original : encode(value)
    const full = foldExcessModelTurns(body, 4).body
    const originalCost = estimate(project(full))
    const limit = originalCost - 1
    assert.ok(estimate(full) < limit)
    const { state, budget } = begin(body, project, limit)
    const actual = project(state.prepared)
    assert.equal(state.blocked, false)
    assert.equal(budget.originalInputTokens, originalCost)
    assert.equal(budget.estimatedInputTokens, estimate(actual))
    assert.ok(budget.estimatedInputTokens <= limit)
    assert.equal(budget.evictedItems, 1)
    assert.equal(actual[field][2], protectedRow)
    assert.deepEqual(actual[field].slice(-5), rows.slice(-5))
    assert.match(JSON.stringify(actual[field][1]), /archived 1 older folded item/)
    assert.ok(JSON.stringify(actual).includes(system))
    assert.equal(fs.existsSync(archive), false)
    await state.saveArchive()
    const records = archived()
    assert.deepEqual(records, [{ index: 1, item: full.input[1] }])
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE-NATIVE-SYSTEM|PRIVATE-SIGNATURE|PRIVATE-ACTIVE/)
    const tooSmall = begin(body, project, 200)
    assert.equal(tooSmall.state.blocked, true)
    assert.equal(tooSmall.budget.evictedItems, 0)
    assert.equal(tooSmall.budget.estimatedInputTokens, originalCost)
    assert.doesNotMatch(JSON.stringify(tooSmall.reports), /PRIVATE-/)
  })
}

test('translation rechecks the final marker and finds the oldest complete prefix in logarithmically many projections', () => {
  const project = encoder('google')
  const system = { role: 'system', content: 'PRIVATE-SYSTEM' }
  const current = user('PRIVATE-CURRENT')
  const input = [system]
  const count = 512
  for (let i = 0; i < count; i++) {
    const group = {}
    input.push(markFolded(user('call ' + i), group))
    if (i % 8 === 0) input.push(user('unmarked ' + i))
    input.push(markFolded(user('result ' + i + ' '.repeat(20)), group))
  }
  input.push(current)
  const body = { model, input }
  const original = structuredClone(body)
  const originalCost = estimate(project(body))
  let calls = 0
  const limited = planInputBudget(body, Math.floor(originalCost * 0.55), undefined, true, value => {
    calls++
    return project(value)
  })
  assert.ok(calls <= 2 + Math.ceil(Math.log2(count)))
  assert.equal(limited.budget.blocked, false)
  assert.equal(limited.budget.originalInputTokens, originalCost)
  assert.equal(limited.budget.estimatedInputTokens, estimate(project(limited.body)))
  assert.equal(limited.records.length % 2, 0)
  assert.ok(limited.records.length > 2 && limited.records.length < count * 2)
  assert.equal(limited.body.input[0], system)
  assert.equal(limited.body.input.at(-1), current)
  assert.deepEqual(limited.body.input.filter(item => item.content?.startsWith?.('unmarked')),
    input.filter(item => item.content?.startsWith?.('unmarked')))
  for (let i = 0; i < limited.records.length; i += 2) {
    const first = limited.records[i], second = limited.records[i + 1]
    assert.equal(first.item, input[first.index])
    assert.equal(second.item, input[second.index])
    assert.equal(foldedGroup(first.item), foldedGroup(second.item))
  }
  // Retaining the last pair that was archived must fail the same check.
  const fewer = limited.records.length - 2
  const notice = structuredClone(limited.body.input[1])
  notice.content[0].text = notice.content[0].text.replace(String(limited.records.length), String(fewer))
  const dropped = new Set(limited.records.slice(0, fewer).map(record => record.index))
  const retained = input.filter((_, index) => !dropped.has(index))
  retained.splice(1, 0, notice)
  assert.ok(estimate(project({ ...body, input: retained })) > limited.budget.maxInputTokens)
  assert.deepEqual(body, original)
})

test('translated Chat tool pairs are archived as canonical Chat rows and preserve their cache grouping', async t => {
  const { begin, archived } = setup(t)
  const body = { model, messages: [
    { role: 'developer', content: 'instructions' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{}' } },
      { id: 'b', type: 'function', function: { name: 'lookup', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'b', content: 'PRIVATE-RESULT '.repeat(200) },
    { role: 'tool', tool_call_id: 'a', content: 'result a' },
    assistant('keep this quote'), ...tail(),
  ] }
  const project = encoder('anthropic', 'chat', 'chat')
  const full = foldExcessModelTurns(body, 4).body
  const limit = estimate(project(full)) - 1
  const options = { foldCache: true }
  const initial = begin(body, project, limit, options)
  const { state, reports, budget } = begin(body, project, limit, options)
  assert.equal(state.blocked, false)
  assert.equal(reports[0].cacheHit, true)
  assert.deepEqual(state.prepared, initial.state.prepared)
  assert.equal(budget.evictedItems, 3)
  assert.equal(budget.originalInputTokens, limit + 1)
  assert.equal(budget.estimatedInputTokens, estimate(project(state.prepared)))
  assert.equal(state.prepared.messages[0], body.messages[0])
  assert.equal(state.prepared.messages.at(-1), body.messages.at(-1))
  assert.match(JSON.stringify(project(state.prepared)), /keep this quote/)
  assert.doesNotMatch(JSON.stringify(project(state.prepared)), /PRIVATE-RESULT/)
  await state.saveArchive()
  assert.deepEqual(archived(), [1, 2, 3].map(index => ({ index, item: full.messages[index] })))
})

test('projected cost can trigger earlier folding while every recent turn and the active prompt stay protected', t => {
  const { begin } = setup(t)
  const input = [...pair('first', 'large output '.repeat(500)), ...tail()]
  const body = { model, input }
  const encode = encoder('anthropic')
  const project = value => ({ ...encode(value), system: 'extra '.repeat(500) })
  const limit = estimate(project(body)) - 1
  assert.ok(estimate(body) < limit)
  const { state, budget, reports } = begin(body, project, limit, { keepTurns: 80 })
  assert.equal(state.blocked, false)
  assert.equal(budget.initialInputTokens, estimate(project(body)))
  assert.equal(reports[0].effectiveKeepTurns, 4)
  assert.equal(budget.evictedItems, 2)
  assert.equal(budget.estimatedInputTokens, estimate(project(state.prepared)))
  assert.deepEqual(state.prepared.input.slice(-5), input.slice(-5))
  for (let i = 1; i <= 5; i++) assert.equal(state.prepared.input.at(-i), input.at(-i))
})

test('projected budget is checked again for an indexed compatibility correction', t => {
  const { begin } = setup(t)
  const reason = { type: 'reasoning', encrypted_content: 'unreadable', summary: [{ text: 'summary' }] }
  const body = { model, input: [reason, assistant('prior'), ...tail()] }
  const original = foldExcessModelTurns(body, 4).body
  const project = value => ({ ...value, instructions: value.input[0] === reason ? 'short' : 'extra '.repeat(500) })
  const limit = estimate(project(original)) + 100
  const blocked = begin(body, project, limit)
  const bytes = Buffer.from(JSON.stringify(project(blocked.state.prepared)))
  assert.equal(blocked.state.correct(bytes, 'reasoning', 0), undefined)
  assert.equal(blocked.reports.length, 1)
  assert.equal(blocked.state.prepared.input[0], reason)
  const allowed = begin(body, project, 20000)
  let reserved
  const replacement = allowed.state.correct(bytes, 'reasoning', 0, length => {
    reserved = length
    return true
  })
  assert.deepEqual(JSON.parse(replacement), project(allowed.state.prepared))
  assert.equal(reserved, replacement.length)
  assert.equal(allowed.reports.at(-1).budget.estimatedInputTokens, estimate(project(allowed.state.prepared)))
  assert.equal(allowed.reports.at(-1).budget.encryptedInputTokens, 0)
})

test('projection failure cannot silently fall back to canonical estimates or leave an archive', t => {
  const { begin, archive } = setup(t)
  const body = { model, input: [assistant('old '.repeat(1000)), ...tail()] }
  let attempts = 0
  assert.throws(() => begin(body, value => {
    if (++attempts > 1) throw new Error('unsupported projection')
    return value
  }, 1000), /unsupported projection/)
  assert.equal(fs.existsSync(archive), false)
})

test('gateway budgets native and translated Messages requests against the actual provider bytes', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-wire-gateway-'))
  const hits = []
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    hits.push(Buffer.concat(chunks))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    }))
  })
  let gateway
  t.after(async () => {
    await gateway?.close()
    provider.closeAllConnections()
    provider.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const listen = async server => {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  const registry = openRegistry(dir)
  const edit = (op, fields) => registry.edit(op, { revision: registry.revision, ...fields })
  const limit = 3000
  const { keyId } = edit('provider', {
    name: 'Test', baseUrl: await listen(provider) + '/v1', apiKey: 'fixture-provider',
    mode: 'combined', protocol: 'anthropic', keepTurns: 4, inputLimitEnabled: true, maxInputTokens: limit,
  })
  const { token } = edit('reveal', { id: keyId })
  gateway = createGateway({ registry, dir, admin: 'synthetic-management-key-for-tests' })
  const root = await listen(gateway.server)
  async function send(path, body, status = 200) {
    const response = await fetch(root + path, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    const text = await response.text()
    assert.equal(response.status, status, text.slice(0, 120))
    await nextTurn()
    const [row] = gateway.snapshot().activity
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE-/)
    return row.history.budget
  }
  const native = { model, max_tokens: 80, system: '-'.repeat(1700),
    messages: [assistant('PRIVATE-OLD' + '-'.repeat(1300)), ...tail()] }
  const nativeBudget = await send(urls.anthropic, native)
  assert.equal(hits.length, 1)
  assert.equal(nativeBudget.archiveSaved, true)
  assert.equal(nativeBudget.evictedItems, 1)
  assert.ok(nativeBudget.originalInputTokens > limit)
  assert.equal(nativeBudget.estimatedInputTokens, estimate(JSON.parse(hits[0]), hits[0]))
  assert.ok(nativeBudget.estimatedInputTokens <= limit)
  assert.doesNotMatch(hits[0].toString(), /PRIVATE-OLD/)
  assert.match(hits[0].toString(), /PRIVATE-ACTIVE/)
  assert.equal(JSON.parse(hits[0]).system, native.system)
  const translated = { model, input: [
    { type: 'reasoning', encrypted_content: 'PRIVATE-OPAQUE' + '-'.repeat(5000) }, assistant('old reply'), ...tail(),
  ] }
  const translatedBudget = await send(urls.responses, translated)
  assert.equal(hits.length, 2)
  assert.equal(translatedBudget.evictedItems, 0)
  assert.equal(translatedBudget.originalInputTokens, estimate(JSON.parse(hits[1]), hits[1]))
  assert.equal(translatedBudget.estimatedInputTokens, translatedBudget.originalInputTokens)
  assert.doesNotMatch(hits[1].toString(), /PRIVATE-OPAQUE/)
  assert.match(hits[1].toString(), /old reply/)
  const blocked = await send(urls.anthropic, { ...native, system: '-'.repeat(5000) }, 413)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.evictedItems, 0)
  assert.equal(hits.length, 2)
})
