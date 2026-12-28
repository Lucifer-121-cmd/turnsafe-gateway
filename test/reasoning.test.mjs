import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { foldExcessModelTurns, providerTurnCount } from '../src/session-adapter.cjs'
import { compatibilityError, providerReport } from '../src/reasoning.mjs'
import { historyStore } from '../src/history.mjs'
import { estimateInputTokens } from '../src/input-budget.cjs'
import { trace } from '../web/ui.js'

const reason = n => ({
  type: 'reasoning',
  id: 'r' + n,
  encrypted_content: 'secret-' + n + '-'.repeat(300),
  summary: [{ type: 'summary_text', text: 'summary-' + n }],
})
const chat = n =>
  Array.from({ length: n }, (_, i) => [
    { role: 'user', content: 'u' + i },
    reason(i),
    { role: 'assistant', content: 'a' + i },
  ]).flat()
const fold = (input, policy = 'auto', keep = 80, style = 'lossless') =>
  foldExcessModelTurns({ input }, keep, 70, style, policy)
const original = list => list.filter(x => x.type === 'reasoning')

function sample(t, profile = {}, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-reasoning-'))
  const store = historyStore(dir),
    records = []
  const args = {
    provider: { account: 'a', id: 'p' },
    profile: { id: 'r', keepTurns: 80, foldStyle: 'lossless', ...profile },
    keyId: 'k',
    headers: {},
    call: { history: h => records.push(h) },
    ...extra,
  }
  t.after(() => {
    store.flush()
    rmSync(dir, { recursive: true, force: true })
  })
  return { records, dir, store, begin: body => store.begin({ ...args, body }) }
}

test('default preserves all opaque items at their exact positions, including native fields and summary arrays', () => {
  const input = chat(189)
  input[1].summary = []
  input[1].future_field = { test: 'opaque-provider-field' }
  const snapshot = structuredClone(input)
  const r = fold(input)
  assert.equal(r.providerTurns, 80)
  assert.equal(r.folded, 109)
  assert.equal(r.preservedIndices.size, 109)
  assert.equal(r.olderSummaries, 108)
  assert.deepEqual(input, snapshot)
  for (let i = 0; i < input.length; i++)
    if (input[i].role !== 'assistant' || i >= 109 * 3) assert.equal(r.body.input[i], input[i])
  assert.deepEqual(original(r.body.input), original(input))
  assert.doesNotMatch(JSON.stringify(r.body.input.filter(x => x.role === 'user')), /secret-|summary-/)
  assert.equal(r.audit.encryptedOmitted, 0)
  assert.equal(r.audit.textParts, 109)
  assert.equal(r.audit.textKept, 109)
})

test('stable mode keeps the prefix identical between boundaries and resumes deterministically', () => {
  let previous,
    changes = 0
  for (let n = 80; n <= 160; n++) {
    const input = chat(n),
      r = fold(input, 'stable')
    assert.equal(r.providerTurns, n - Math.ceil((n - 80) / 8) * 8)
    assert.ok(r.providerTurns >= 73 && r.providerTurns <= 80)
    assert.equal(original(r.body.input).length, n)
    if (previous) {
      const changed = (n - 81) % 8 === 0
      if (changed) {
        changes++
        assert.notDeepEqual(r.body.input.slice(0, previous.length), previous)
      } else assert.deepEqual(r.body.input.slice(0, previous.length), previous)
    }
    previous = r.body.input
  }
  assert.equal(changes, 10)
  assert.equal(fold(chat(189), 'stable').providerTurns, 77)
  for (const cap of [4, 5, 6, 9, 10, 11, 12, 65, 80])
    for (let n = cap + 1; n <= cap + 10; n++) {
      const r = fold(chat(n), 'stable', cap)
      assert.equal(r.providerTurns, providerTurnCount(r.body.input))
      assert.ok(r.providerTurns >= 4 && r.providerTurns <= cap)
    }
})

test('native state stays structured and ordered through both local fold styles', () => {
  const states = [
    'compaction',
    'configuration_update',
    'additional_tools',
    'item_reference',
    'compaction_trigger',
    'provider_future_state',
  ].map(type => ({
    type,
    id: 'native-' + type,
    ...(['compaction', 'provider_future_state'].includes(type)
      ? { encrypted_content: 'checkpoint-secret' }
      : {}),
  }))
  const input = [...states.flatMap(s => [...chat(1), s]), ...chat(20)]
  for (const mode of ['auto', 'stable', 'summaries'])
    for (const style of ['lossless', 'compact']) {
      const r = fold(input, mode, 8, style)
      assert.deepEqual(
        r.body.input.filter(item => states.includes(item)),
        states
      )
      assert.doesNotMatch(
        JSON.stringify(r.body.input.filter(i => i.role === 'user')),
        /checkpoint-secret|native-/
      )
      assert.ok(r.providerTurns <= 8)
    }
})

test('parallel calls, responses and returned provider state remain paired across a stable cut', () => {
  const group = [
    { type: 'function_call', call_id: 'A', arguments: 'A' },
    reason(100),
    { type: 'function_call', call_id: 'B', arguments: 'B' },
    { type: 'function_call_output', call_id: 'A', output: 'A' },
    { type: 'function_call_output', call_id: 'B', output: 'B' },
  ]
  const input = [...chat(7), ...group, ...chat(72)]
  const r = fold(input, 'stable')
  assert.equal(r.providerTurns, 72)
  assert.equal(r.body.input[22], group[1])
  assert.equal(r.audit.toolCalls, 2)
  assert.equal(r.audit.toolResults, 2)
  const next = fold([...input, ...chat(1)], 'stable')
  assert.deepEqual(next.body.input.slice(0, r.body.input.length), r.body.input)
})

test('an older linked group containing native state uses part of the same budget', () => {
  const group = [
    { type: 'function_call', name: 'check', call_id: 'linked', arguments: '{}' },
    { type: 'compaction', encrypted_content: 'checkpoint-secret' },
    { type: 'function_call_output', call_id: 'linked', output: 'ok' },
  ]
  const input = [...group, ...chat(92)]
  for (const [policy, style] of [
    ['auto', 'lossless'],
    ['stable', 'lossless'],
    ['summaries', 'lossless'],
    ['auto', 'compact'],
  ]) {
    const result = fold(input, policy, 80, style)
    assert.deepEqual(result.body.input.slice(0, group.length), group)
    assert.equal(result.providerTurns, result.target)
    assert.equal(providerTurnCount(result.body.input), result.target)
    assert.ok(result.providerTurns <= 80)
  }
})

test('stable compatibility fallback preserves the original boundary, without changing the recent tail', t => {
  const { begin, records, dir, store } = sample(t, { reasoningPolicy: 'stable' })
  const input = chat(81),
    plan = begin({ input, session_id: 'private-thread' })
  const raw = Buffer.from(JSON.stringify(plan.prepared))
  assert.equal(records[0].effectiveKeepTurns, 73)
  assert.equal(records[0].reasoning.olderSummaries, 8)
  assert.equal(plan.correct(raw, 'reasoning', 25), undefined)
  assert.equal(
    plan.correct(raw, 'reasoning', 1, () => false),
    undefined
  )
  const next = plan.correct(raw, 'reasoning', 1)
  assert.ok(next)
  assert.deepEqual(JSON.parse(next).input.slice(24), input.slice(24))
  assert.deepEqual(records[0].reasoning.fallbacks, [])
  assert.equal(records[1].forwarded, 73)
  assert.equal(records[1].reasoning.kept, 80)
  assert.equal(records[1].reasoning.olderKept, 7)
  assert.equal(records[1].audit.summariesKept, 1)
  assert.deepEqual(records[1].reasoning.fallbacks, ['reasoning-item'])
  assert.deepEqual(original(JSON.parse(next).input), original(input).slice(1))
  assert.equal(plan.correct(next, 'reasoning'), undefined)
  assert.equal(plan.correct(next, 'context'), undefined)
  assert.equal(records.length, 2)
  plan.finish(true)
  store.flush()
  assert.doesNotMatch(
    JSON.stringify(records) + readFileSync(join(dir, 'sessions.json'), 'utf8'),
    /private-thread|secret-|summary-/
  )
})

test('body limit can use summaries locally while preserving exact recent history', t => {
  const body = { input: chat(81) }
  const limit = Buffer.byteLength(JSON.stringify(body))
  const { begin, records } = sample(t, { compactThreshold: 100000 }, { maxBodyBytes: limit })
  const plan = begin(body)
  assert.ok(Buffer.byteLength(JSON.stringify(plan.prepared)) <= limit)
  assert.deepEqual(plan.prepared.input.slice(3), body.input.slice(3))
  assert.equal(records[0].reasoning.kept, 80)
  assert.deepEqual(records[0].reasoning.fallbacks, ['threshold-size', 'reasoning-size'])
  assert.equal(records[0].sessionFolds, 1)
  assert.equal(records[0].sessionRequests, 1)
  plan.finish(true)
})

test('input budget drops only gateway-added compaction when it prevents a fit', t => {
  const body = { model: 'fixture', input: 'ordinary text' }
  const maxInputTokens = estimateInputTokens(body)
  const { begin, records } = sample(t, { maxInputTokens, compactThreshold: 10000 })
  const session = begin(body)
  assert.equal(session.prepared, body)
  assert.equal(session.blocked, false)
  assert.deepEqual(records[0].reasoning.fallbacks, ['threshold-size'])
  const explicit = { ...body, context_management: [{ type: 'compaction', compact_threshold: 10000 }] }
  const second = begin(explicit)
  assert.equal(second.blocked, true)
  assert.equal(second.prepared, explicit)
  assert.deepEqual(records[1].reasoning.fallbacks, [])
})

test('input budget fits the folded quotes before the byte limit can discard older reasoning', t => {
  const body = { input: chat(6) }
  body.input[2].content = 'old result '.repeat(2000)
  const maxBodyBytes = Buffer.byteLength(JSON.stringify(body))
  const { begin, records } = sample(t, { keepTurns: 4, maxInputTokens: 4500 }, { maxBodyBytes })
  const session = begin(body)
  assert.equal(session.blocked, false)
  assert.ok(Buffer.byteLength(JSON.stringify(session.prepared)) <= maxBodyBytes)
  assert.equal(records[0].budget.evictedItems, 1)
  assert.deepEqual(original(session.prepared.input), original(body.input))
  assert.deepEqual(records[0].reasoning.fallbacks, [])
})

test('input budget declines a context retry that is smaller in bytes but larger in tokens', t => {
  const reply = content => ({ role: 'assistant', content })
  const body = {
    input: [
      reply('🌍'.repeat(800)),
      // Numeric runs make this synthetic opaque payload cheaper per byte
      // than the emoji quote the summary would bring back into the body.
      { ...reason(1), encrypted_content: 'gAAA0123456789123'.repeat(200) },
      reply('b'.repeat(600)),
      ...Array.from({ length: 4 }, () => reply('recent')),
      { role: 'user', content: 'latest' },
    ],
  }
  const maxInputTokens = estimateInputTokens(fold(body.input, 'auto', 4).body) - 1
  const { begin, records } = sample(t, { keepTurns: 4, maxInputTokens })
  const session = begin(body)
  const bytes = Buffer.from(JSON.stringify(session.prepared))
  const retry = fold(body.input, 'summaries', 4).body
  assert.ok(Buffer.byteLength(JSON.stringify(retry)) < bytes.length)
  assert.ok(estimateInputTokens(retry) > records[0].budget.estimatedInputTokens)
  assert.equal(session.correct(bytes, 'context'), undefined)
  assert.equal(records.length, 1)
})

test('input budget keeps the newest possible encrypted prefix and preserves the decision on correction', t => {
  const input = chat(12)
  for (const item of original(input)) item.encrypted_content += '-'.repeat(8000)
  const body = { input }
  for (const reasoningPolicy of ['auto', 'stable']) {
    const plan = fold(input, reasoningPolicy, 6)
    const maxInputTokens = estimateInputTokens(plan.body) - 4000
    const { begin, records } = sample(t, { reasoningPolicy, keepTurns: 6, maxInputTokens })
    const request = begin(body)
    const h = records[0]
    assert.equal(request.blocked, false)
    assert.equal(h.effectiveKeepTurns, plan.target)
    assert.equal(h.budget.evictedItems, 0)
    assert.equal(h.reasoning.kept, 11)
    assert.deepEqual(h.reasoning.fallbacks, ['reasoning-budget'])
    assert.deepEqual(original(request.prepared.input), original(input).slice(1))
    assert.match(JSON.stringify(request.prepared.input[1]), /summary-0/)
    const bytes = Buffer.from(JSON.stringify(request.prepared))
    assert.equal(request.correct(bytes, 'reasoning', 34), undefined, 'recent reasoning stays native')
    const corrected = request.correct(bytes, 'reasoning', 7)
    assert.ok(corrected)
    const sent = JSON.parse(corrected)
    assert.deepEqual(original(sent.input), original(input).filter((_, i) => i !== 0 && i !== 2))
    assert.ok(estimateInputTokens(sent) <= maxInputTokens)
    assert.deepEqual(records[1].reasoning.fallbacks, ['reasoning-budget', 'reasoning-item'])
    assert.equal(request.correct(corrected, 'reasoning'), undefined)
  }
})

test('input budget never changes a client-managed window or the last four native turns to recover space', t => {
  const { begin, records } = sample(t, { keepTurns: 80, maxInputTokens: 2000 })
  const input = chat(20)
  input.at(-2).encrypted_content = '-'.repeat(5000)
  for (const body of [
    { input },
    { input, previous_response_id: 'response' },
    { input, conversation: 'provider-history' },
    { input: [...input, { type: 'compaction_trigger' }] },
  ]) {
    const request = begin(body)
    assert.equal(request.blocked, true)
    assert.equal(request.prepared, body)
    assert.equal(records.at(-1).budget.evictedItems, 0)
    assert.equal(records.at(-1).budget.initialInputTokens, undefined)
    assert.equal(records.at(-1).sessionFolds, records.at(-1).session ? 0 : null)
  }
})

test('input budget off preserves normal reasoning correction and never applies the saved cap', t => {
  const { begin, records } = sample(t, { keepTurns: 4, maxInputTokens: 1, inputLimitEnabled: false })
  const input = chat(9)
  const session = begin({ input })
  assert.equal(session.blocked, false)
  assert.deepEqual(session.prepared, fold(input, 'auto', 4).body)
  const corrected = session.correct(Buffer.from(JSON.stringify(session.prepared)), 'reasoning', 1)
  assert.ok(corrected)
  assert.deepEqual(original(JSON.parse(corrected).input), original(input).slice(1))
  for (const record of records) {
    assert.equal(record.budget.maxInputTokens, null)
    assert.equal(record.budget.evictedItems, 0)
    assert.equal(record.budget.blocked, false)
    assert.equal(record.budget.nearLimit, false)
  }
})

test('diagnostics count removals and explicit empty reports and ignore unrecognized records', () => {
  const removal = { action: 'removed', type: 'reasoning', reason: 'prefix_mismatch', id: 'r0' }
  assert.deepEqual(
    providerReport({ input_transformations: [removal, { ...removal, reason: 'turn_boundary', id: 'r2' }] }),
    { removed: 2, prefix: 1, turnBoundary: 1 }
  )
  assert.deepEqual(
    providerReport({
      reasoning: { context: 'all_turns' },
      input_transformations: ['end_user_mismatch', 'model_mismatch', 'organization_mismatch'].map(reason => ({
        ...removal,
        reason,
      })),
    }),
    { context: 'all_turns', removed: 3, prefix: 0, identityMismatch: 2, modelMismatch: 1 }
  )
  assert.equal(providerReport({ reasoning: { context: 'sensitive-provider-value' } }), undefined)
  assert.deepEqual(providerReport({ input_transformations: [] }), { removed: 0, prefix: 0 })
  for (const item of [
    null,
    'private',
    {},
    [{ ...removal, type: 'message' }],
    [{ action: 'retained', type: 'reasoning' }],
  ])
    assert.equal(providerReport({ input_transformations: item }), undefined)
  assert.equal(providerReport({ output: [reason(1)] }), undefined)
  assert.deepEqual(providerReport({ output: [{ type: 'compaction', encrypted_content: 'secret' }] }), {
    compaction: true,
  })
})

test('only structured, relevant compatibility errors are eligible for correction', () => {
  assert.deepEqual(compatibilityError({ code: 'invalid_encrypted_content', param: 'input[2]' }), {
    cause: 'reasoning',
    index: 2,
  })
  assert.deepEqual(
    compatibilityError({ type: 'invalid_request_error', param: 'input.15.encrypted_content' }),
    { cause: 'reasoning', index: 15 }
  )
  assert.deepEqual(compatibilityError({ code: 'unknown_parameter', param: 'context_management.0.type' }), {
    cause: 'compaction',
  })
  for (const error of [
    null,
    'invalid_encrypted_content',
    { code: 'invalid_request_error', param: 'input[2]' },
    { code: 'invalid_request_error', param: 'input[1].text', message: 'encrypted_content' },
    { code: 'client_not_allowed', param: 'input[1].encrypted_content' },
    { code: 'invalid_encrypted_content', param: 'input[3].summary' },
    { code: 'unsupported_parameter', param: 'context_management[1].type' },
  ])
    assert.equal(compatibilityError(error), undefined)
})

test('History separates local retention, summary counts and provider feedback', t => {
  const { begin, records } = sample(t)
  begin({ input: chat(81) }).finish(true)
  const row = { history: records[0], timeline: [], tries: 1, outcome: 'delivered', durationMs: 30 }
  assert.match(trace(row), /Kept intact by TurnSafe<\/dt><dd>81 of 81/)
  assert.match(trace(row), /Older items with a summary<\/dt><dd>1/)
  assert.match(trace(row), /Removed by provider<\/dt><dd>Unknown/)
  assert.match(trace({ ...row, providerReport: { removed: 0, prefix: 0 } }), /Removed by provider<\/dt><dd>0/)
  assert.match(
    trace({ ...row, providerReport: { removed: 3, prefix: 2 } }),
    /Because earlier history changed<\/dt><dd>2/
  )
  assert.doesNotMatch(trace(row), /secret-|summary-|prefix_mismatch/)
})
