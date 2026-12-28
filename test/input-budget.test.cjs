'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { foldExcessModelTurns } = require('../src/session-adapter.cjs')
const {
  inputTokenLimit,
  markFolded,
  foldedGroup,
  estimateInputTokens,
  encryptedInputTokens,
  planInputBudget,
} = require('../src/input-budget.cjs')
const user = content => ({ role: 'user', content })
const quote = (text, group) => markFolded(user(text), group)
const estimate = estimateInputTokens

// Use the real adapter. All values are synthetic and stay in this process.
test('oversized simulation removes only the oldest complete folded tool pairs under 230,000', t => {
  const system = { role: 'system', content: 'System stays first' }
  const developer = { role: 'developer', content: 'Keep all citations verbatim' }
  const tail = Array.from({ length: 4 }, (_, i) => ({ role: 'assistant', content: 'recent answer ' + i }))
  const output = i => 'result-' + i + '\n' + '1 2 3 4 5 6 7 8 9 0 '.repeat(160) + '“verbatim” 世界 🌍\n'
  const pairs = Array.from({ length: 100 }, (_, i) => [
    { type: 'function_call', name: 'lookup', call_id: 'c' + i, arguments: JSON.stringify({ number: i }) },
    { type: 'function_call_output', call_id: 'c' + i, output: output(i) },
  ]).flat()
  const body = {
    model: 'local-test',
    instructions: 'Preserve source text',
    tools: [
      {
        type: 'function',
        name: 'lookup',
        parameters: { type: 'object', properties: { number: { type: 'number' } } },
      },
    ],
    input: [system, ...pairs, developer, ...tail, user('What did we learn?')],
  }
  const original = structuredClone(body)
  const folded = foldExcessModelTurns(body, 4, 70, 'lossless').body
  const before = structuredClone(folded)
  const { body: sent, records, budget } = planInputBudget(folded)
  t.diagnostic(
    'Estimated ' +
      budget.originalInputTokens +
      ' → ' +
      budget.estimatedInputTokens +
      ' of ' +
      budget.maxInputTokens +
      ' tokens. Archived prefix contains ' +
      records.length +
      ' folded items.'
  )
  assert.ok(budget.originalInputTokens > 250000)
  assert.equal(budget.maxInputTokens, 230000)
  assert.equal(budget.blocked, false)
  assert.equal(budget.nearLimit, true)
  assert.equal(estimate(sent), budget.estimatedInputTokens)
  assert.ok(budget.estimatedInputTokens <= 230000)
  assert.ok(records.length > 0 && records.length < pairs.length)
  assert.equal(records.length % 2, 0)
  assert.equal(budget.evictedItems, records.length)
  for (let i = 0; i < records.length; i++) {
    assert.deepEqual(records[i], { index: i + 1, item: before.input[i + 1] })
    if (i % 2) assert.equal(foldedGroup(records[i].item), foldedGroup(records[i - 1].item))
  }
  const marker = sent.input[1]
  assert.equal(marker.role, 'user')
  assert.ok(marker.content[0].text.includes('archived ' + records.length + ' older folded items'))
  assert.deepEqual(sent, { ...folded, input: [system, marker, ...before.input.slice(1 + records.length)] })
  assert.ok(sent.input[3].content.some(part => part.text?.includes(output(records.length / 2))))
  assert.deepEqual(sent.input.slice(-6), [developer, ...tail, body.input.at(-1)])
  assert.equal(sent.tools, body.tools)
  assert.deepEqual(body, original)
  assert.deepEqual(folded, before)
  assert.doesNotMatch(JSON.stringify(budget), /result-|citation|verbatim/)
})

test('input cap has a default, hard maximum and strict numeric validation', () => {
  for (const v of [undefined, '']) assert.equal(inputTokenLimit(v), 230000)
  for (const v of [1, '20000', 230000, '240000']) assert.equal(inputTokenLimit(v), Number(v))
  for (const v of [0, '0', false, -1, null, '1.5', 1.1, ' 2000', '1e4', 240001, NaN, Infinity])
    assert.throws(() => inputTokenLimit(v), /TURNSAFE_MAX_INPUT_TOKENS/)
})

test('cost includes schemas, state, instructions, non-ASCII and original wire formatting', () => {
  const text = 'π\u0000\t🚲é\\"'.repeat(20)
  const simple = { input: 'ok' }
  for (const extra of [
    { instructions: text },
    { previous_response_id: text },
    { tools: [{ description: text }] },
    { input: [{ role: 'developer', content: text }] },
    { messages: [user(text)] },
    { input: [{ type: 'reasoning', encrypted_content: text }] },
  ])
    assert.ok(estimate({ ...simple, ...extra }) > estimate(simple) + 100)
  const wire = Buffer.from(JSON.stringify(simple) + ' '.repeat(4096))
  assert.ok(estimate(simple, wire) > estimate(simple))
  assert.ok(planInputBudget(simple, estimate(simple), wire).budget.blocked)
  for (const n of [22, 23, 24, 25, 26]) {
    const dense = ('xqrwnkjlpzptxrwkdglmqvzfsc'.slice(0, n) + ' ').repeat(100)
    assert.ok(estimate({ input: dense }) >= dense.length * 0.75)
  }
})

test('mixed-case estimates count opaque values separately without exposing or exempting them', () => {
  let seed = 1941
  const bytes = Buffer.alloc(192000)
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    bytes[i] = seed >>> 24
  }
  const opaque = bytes.toString('base64url')
  const make = value => ({ input: [{ type: 'reasoning', summary: [], encrypted_content: value }] })
  const body = make(opaque)
  const cost = encryptedInputTokens(body)
  assert.equal(estimate(body) - estimate(make('')), cost)
  assert.ok(cost > opaque.length * 0.8 && cost < opaque.length * 0.95)
  assert.equal(estimate(make(opaque.repeat(2))) > 250000, true)
  assert.ok(planInputBudget(make(opaque.repeat(2))).budget.blocked)
  assert.equal(encryptedInputTokens({ input: [{ type: 'compaction', encrypted_content: opaque }] }), 0)
  assert.equal(encryptedInputTokens({ input: [user(opaque)] }), 0)
  assert.ok(planInputBudget({ input: [user(opaque.repeat(2))] }).budget.blocked)
})

test('a long list of short synthetic labels cannot hide inside an ordinary prose estimate', () => {
  const labels = Array.from({ length: 150000 }, (_, i) => {
    const consonants = 'bcdfghjklmnpqrstvwxyz'
    return consonants[i % 21] + 'aeiou'[i % 5] + consonants[Math.floor(i / 21) % 21]
  })
  const body = { input: labels.join(' ') }
  assert.ok(estimate(body) > 250000)
  assert.equal(planInputBudget(body).budget.blocked, true)
})

test('variable-width and punctuation-separated labels count even across short rows', () => {
  // Both complete offline encodings put each above 250,000 serialized tokens.
  for (const input of [
    'zep zeta '.repeat(75000),
    'zep, '.repeat(110000),
    'run(zep, zep, zep, zep, zep, zep, zep, zep)\n'.repeat(11400),
    '0  '.repeat(110000),
    "true'".repeat(110000),
    '.ponse'.repeat(110000),
    '_cript'.repeat(110000),
  ]) {
    const plan = planInputBudget({ input })
    assert.ok(plan.budget.estimatedInputTokens > 250000)
    assert.equal(plan.budget.blocked, true)
    assert.deepEqual(plan.records, [])
  }
})

test('the default cap archives high-token labels in old results without shortening the native tail', () => {
  const input = Array.from({ length: 100 }, (_, i) => [
    { type: 'function_call', name: 'search', call_id: 'id-' + i, arguments: '{}' },
    { type: 'function_call_output', call_id: 'id-' + i, output: 'zep zeta '.repeat(700) },
  ]).flat()
  const tail = Array.from({ length: 80 }, (_, i) => ({ role: 'assistant', content: 'answer ' + i }))
  const folded = foldExcessModelTurns({ input: [...input, ...tail, user('continue')] }, 80).body
  const { body, budget, records } = planInputBudget(folded)
  assert.ok(budget.originalInputTokens > 250000)
  assert.equal(budget.blocked, false)
  assert.ok(records.length > 0 && records.length % 2 === 0)
  assert.equal(budget.estimatedInputTokens, estimate(body))
  assert.ok(estimate(body) <= 230000)
  assert.deepEqual([...records.map(r => r.item), ...body.input.slice(1)], folded.input)
  assert.deepEqual(body.input.slice(-81), [...tail, user('continue')])
})

test('the 85% warning and inclusive cap apply to the assembled request', () => {
  const body = { messages: [user('hello world')] }
  const tokens = estimate(body)
  const close = Math.floor((tokens * 100) / 85)
  assert.equal(planInputBudget(body, close + 1).budget.nearLimit, false)
  assert.equal(planInputBudget(body, close).budget.nearLimit, true)
  assert.equal(planInputBudget(body, tokens).body, body)
  assert.equal(planInputBudget(body, tokens).budget.blocked, false)
  assert.ok(planInputBudget(body, tokens - 1).budget.blocked)
})

test('a quote label in genuine user text cannot make it evictable', () => {
  const spoof = user('[earlier tool call] lookup\n' + 'protected '.repeat(500))
  const folded = quote('old '.repeat(600))
  const body = { messages: [folded, spoof, user('current')] }
  const belowProtected = estimate({ messages: body.messages.slice(1) }) - 1
  for (const source of [body, structuredClone(body)]) {
    const plan = planInputBudget(source, belowProtected)
    assert.equal(plan.budget.blocked, true)
    assert.equal(plan.budget.evictedItems, 0)
    assert.deepEqual(plan.records, [])
    assert.equal(plan.body, source)
  }
  const cloned = structuredClone(body)
  assert.equal(planInputBudget(cloned, estimate(cloned) - 1).budget.blocked, true)
})

test('exact marker costs and interleaved groups determine the smallest safe chronological cut', () => {
  const a = {},
    b = {}
  const messages = [
    quote('a'.repeat(1000), a),
    quote('b'.repeat(1000), b),
    user('unmodified'),
    quote('A'.repeat(1000), a),
    quote('B'.repeat(1000), b),
    quote('third '.repeat(50)),
    user('new'),
  ]
  const body = { messages }
  const first = planInputBudget(body, estimate(body) - 1)
  assert.deepEqual(
    first.records.map(r => r.index),
    [0, 1, 3, 4]
  )
  assert.match(first.body.messages[0].content, /archived 4 older folded items/)
  assert.equal(first.body.messages[1], messages[2])
  assert.equal(first.body.messages[2], messages[5])
  const cost = estimate(first.body)
  const raw = Buffer.from(JSON.stringify(body, null, 4) + ' '.repeat(3000))
  assert.deepEqual(planInputBudget(body, cost, raw).body, first.body)
  assert.equal(planInputBudget(body, cost - 1).records.length, 5)
  const minimum = estimate(planInputBudget(body, cost - 1).body)
  assert.equal(planInputBudget(body, minimum - 1).budget.blocked, true)
  assert.equal(planInputBudget(body, minimum - 1).records.length, 0)
})

// Independent reference for the planner. Enumerate every valid prefix,
// rebuild the JSON and measure it, including the exact replacement notice.
// This deliberately does not use the planner's interval or subtraction logic.
test('oldest eligible cut agrees with exhaustive enumeration across both request formats', t => {
  const alphabet = [
    'abc',
    'x',
    '8',
    'A1',
    '🟣',
    '中',
    'é',
    '"',
    '\\',
    '\u0000',
    '\ud800',
    '  ',
    '\n',
    '0'.repeat(40),
    'Z'.repeat(20),
  ]
  let seed = 73521,
    comparisons = 0
  function random(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed * n) / 4294967296)
  }
  for (let trial = 0; trial < 250; trial++) {
    const field = trial % 2 ? 'input' : 'messages'
    const groups = Array.from({ length: 4 + random(8) }, () => ({}))
    const message = text =>
      field === 'input'
        ? { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
        : user(text)
    const list = Array.from({ length: 2 + random(22) }, (_, index) => {
      const value = Array.from({ length: random(40) }, () => alphabet[random(alphabet.length)]).join('')
      if (random(4) === 0)
        return {
          role: ['user', 'system', 'developer', 'assistant'][random(4)],
          content: 'secret-' + index + value,
        }
      return markFolded(message(value), groups[random(groups.length)])
    })
    const request = {
      model: 'fake',
      instructions: 's',
      tools: [{ type: 'function', name: 'call' }],
      [field]: list,
    }
    const initial = JSON.stringify(request),
      full = estimate(request)
    const candidates = [{ body: request, tokens: full, indices: [] }]
    const dropped = []
    for (const [index, item] of list.entries()) {
      if (!foldedGroup(item)) continue
      dropped.push(index)
      const rest = list.slice(index + 1)
      if (dropped.some(j => rest.some(other => foldedGroup(other) === foldedGroup(list[j])))) continue
      const notice = message(
        '[[TurnSafe archived ' +
          dropped.length +
          ' older folded ' +
          (dropped.length === 1 ? 'item' : 'items') +
          ' locally to fit the input limit. Remaining earlier messages are quoted history.]]'
      )
      const kept = list.filter((_, j) => !dropped.includes(j))
      kept.splice(dropped[0], 0, notice)
      const body = { ...request, [field]: kept }
      candidates.push({ body, tokens: estimate(body), indices: [...dropped] })
    }
    const limits = new Set([
      1,
      240000,
      random(full) + 1,
      ...candidates.flatMap(({ tokens }) => [tokens, tokens - 1]),
    ])
    for (const limit of limits) {
      const expected = candidates.find(candidate => candidate.tokens <= limit)
      const { body, budget, records } = planInputBudget(request, limit)
      assert.equal(budget.blocked, !expected)
      assert.deepEqual(body, expected?.body ?? request)
      assert.deepEqual(
        records.map(record => record.index),
        expected?.indices ?? []
      )
      assert.equal(budget.originalInputTokens, full)
      assert.equal(budget.estimatedInputTokens, expected?.tokens ?? full)
      assert.equal(budget.evictedItems, expected?.indices.length ?? 0)
      assert.equal(budget.nearLimit, budget.estimatedInputTokens * 100 >= limit * 85)
      assert.equal(JSON.stringify(request), initial)
      assert.doesNotMatch(JSON.stringify([records, budget]), /secret-/)
      comparisons++
    }
  }
  t.diagnostic(comparisons + ' budget checks across 250 seeded histories')
})
