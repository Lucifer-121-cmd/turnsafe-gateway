'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { foldExcessModelTurns, providerTurnCount } = require('../src/session-adapter.cjs')
const { foldedGroup, estimateInputTokens, planInputBudget } = require('../src/input-budget.cjs')

const payload = 'synthetic tool data '.repeat(50)
const reply = content => ({ role: 'assistant', content })
const user = content => ({ role: 'user', content })
const call = id => ({ type: 'function_call', name: 'lookup', call_id: id, arguments: '{}' })
const result = id => ({ type: 'function_call_output', call_id: id, output: payload })
const tail = () => Array.from({ length: 4 }, (_, i) => reply('recent-' + i))

function evictOldest(body) {
  const plan = planInputBudget(body, estimateInputTokens(body) - 1)
  assert.equal(plan.budget.blocked, false)
  assert.ok(plan.records.length)
  return plan
}

for (const field of ['input', 'messages']) {
  test(field + ' keeps the active user and instructions through a long tool loop', () => {
    const active = user('[earlier assistant reply]\nACTIVE_REQUEST')
    const rules = [
      { role: 'system', content: 'SYSTEM_RULE' },
      { role: 'developer', content: 'DEV_RULE' },
    ]
    const chain = Array.from({ length: 9 }, (_, i) => {
      const id = 'c' + i
      return field === 'input'
        ? [call(id), result(id)]
        : [
            { role: 'assistant', tool_calls: [{ id, function: { name: 'lookup', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: id, content: payload },
          ]
    }).flat()
    const body = { [field]: [...rules, active, ...chain] }
    const original = structuredClone(body)
    for (const style of ['lossless', 'compact']) {
      const folded = foldExcessModelTurns(body, 4, 1, style)
      const plan = evictOldest(folded.body)
      assert.deepEqual(plan.body[field].slice(0, 3), [...rules, active])
      assert.equal(plan.body[field][2], active)
      assert.equal(foldedGroup(active), undefined)
      assert.doesNotMatch(JSON.stringify(plan.records), /ACTIVE_REQUEST|SYSTEM_RULE|DEV_RULE/)
      assert.equal(providerTurnCount(plan.body[field]), 4)
      assert.deepEqual(body, original)
    }
  })
}

test('compact folding keeps a plain string request even inside a call interval', () => {
  const input = [call('old'), 'CURRENT_REQUEST', result('old'), reply(payload), ...tail()]
  const folded = foldExcessModelTurns({ input }, 4, 1, 'compact')
  const plan = evictOldest(folded.body)
  assert.deepEqual(plan.body.input.slice(0, 3), input.slice(0, 3))
  assert.doesNotMatch(JSON.stringify(plan.records), /CURRENT_REQUEST/)
})

test('Responses links extension calls, shell IDs and interleaved results', () => {
  for (const [kind, outputType, shellId] of [
    ['apply_patch_call', 'apply_patch_call_output', 'b'],
    ['shell_call', 'shell_call_output', 'shell-item'],
    ['tool_search_call', 'tool_search_output', 'b'],
  ]) {
    const interval = [
      { type: kind, call_id: 'a', operation: { detail: 'specific payload' } },
      { type: 'local_shell_call', id: 'shell-item', call_id: 'b', action: { command: ['example'] } },
      { type: outputType, call_id: 'a', output: payload },
      { type: 'local_shell_call_output', id: shellId, output: payload },
    ]
    assert.equal(providerTurnCount(interval), 2)
    const folded = foldExcessModelTurns({ input: [...interval, ...tail()] }, 4)
    const plan = evictOldest(folded.body)
    assert.deepEqual(
      plan.records.map(record => record.index),
      [0, 1, 2, 3]
    )
    assert.match(JSON.stringify(plan.records), /specific payload/)
    assert.deepEqual(plan.body.input.slice(1), tail())
    const native = foldExcessModelTurns({ input: [reply(payload), ...interval, ...tail()] }, 6)
    assert.deepEqual(native.body.input.slice(1, 5), interval)
  }
})

test('completed Responses IDs can recur on the 105th call or on every call', () => {
  for (const repeated of [false, true]) {
    const input = Array.from({ length: 105 }, (_, i) => {
      const id = repeated || i === 104 ? 'c0' : 'c' + i
      return [call(id), { ...result(id), output: 'result ' + i + '\n' + payload }]
    }).flat()
    const original = structuredClone(input)
    for (const style of ['lossless', 'standalone']) {
      const folded = foldExcessModelTurns({ input }, 80, 70, style)
      assert.equal(folded.providerTurns, 80)
      assert.equal(folded.folded, 50)
      assert.deepEqual(folded.body.input.slice(50), original.slice(50))
      const plan = evictOldest(folded.body)
      assert.deepEqual(plan.records.map(record => record.index), [0, 1])
      assert.match(JSON.stringify(plan.records), /result 0/)
      assert.deepEqual(plan.body.input.slice(1), folded.body.input.slice(2))
    }
    assert.deepEqual(input, original)
  }
})

test('multiple outputs stay linked until a new call starts, including either local shell alias', () => {
  const shell = { type: 'local_shell_call', id: 'shell', call_id: 'run', action: { command: ['test'] } }
  const output = id => ({ type: 'local_shell_call_output', id, output: payload })
  for (const [first, second] of [['shell', 'run'], ['run', 'shell']]) {
    const input = [shell, output(first), output(second), { ...shell }, output(second), ...tail()]
    const folded = foldExcessModelTurns({ input }, 4)
    assert.equal(folded.folded, 5)
    const plan = evictOldest(folded.body)
    assert.deepEqual(plan.records.map(record => record.index), [0, 1, 2])
    assert.deepEqual(plan.body.input.slice(1), folded.body.input.slice(3))
    const single = [shell, output(first), call(second), result(second), ...tail()]
    const quotes = foldExcessModelTurns({ input: single }, 4)
    assert.equal(quotes.folded, 4)
    assert.deepEqual(evictOldest(quotes.body).records.map(record => record.index), [0, 1])
  }
})

test('nested Chat calls track completions separately and protect unresolved duplicates', () => {
  const start = (...ids) => ({
    role: 'assistant',
    tool_calls: ids.map(id => ({ id, function: { name: 'lookup', arguments: '{}' } })),
  })
  const end = id => ({ role: 'tool', tool_call_id: id, content: payload })
  const messages = Array.from({ length: 35 }, () => [start('a', 'b'), end('b'), end('a')]).flat()
  const folded = foldExcessModelTurns({ messages }, 80)
  assert.equal(folded.providerTurns, 78)
  assert.equal(folded.folded, 27)
  assert.deepEqual(folded.body.messages.slice(27), messages.slice(27))
  const plan = evictOldest(folded.body)
  assert.deepEqual(plan.records.map(record => record.index), [0, 1, 2])
  for (const uncertain of [
    [start('a', 'b'), end('a'), start('b'), end('b')],
    [start('a', 'b'), end('a')],
    [start('a', 'a'), end('a')],
  ]) {
    const body = { messages: [...uncertain, reply(payload), ...tail()] }
    const quotes = foldExcessModelTurns(body, 4)
    assert.deepEqual(quotes.body.messages.slice(0, uncertain.length), uncertain)
    assert.deepEqual(evictOldest(quotes.body).records.map(record => record.index), [uncertain.length])
  }
})

test('duplicate call IDs and missing result IDs leave the affected records native', () => {
  const uncertain = [
    call('reused'),
    call('reused'),
    result('reused'),
    call('missing'),
    { type: 'function_call_output', output: 'missing ID' },
  ]
  const input = [...uncertain, reply(payload), ...tail()]
  const folded = foldExcessModelTurns({ input }, 4)
  const plan = evictOldest(folded.body)
  assert.deepEqual(plan.body.input.slice(0, uncertain.length), uncertain)
  assert.deepEqual(
    plan.records.map(record => record.index),
    [uncertain.length]
  )
})

test('Chat function names can be reused while instructions protect a whole call interval', () => {
  const start = () => ({ role: 'assistant', function_call: { name: 'lookup', arguments: '{}' } })
  const end = () => ({ role: 'function', name: 'lookup', content: payload })
  const protectedPair = [start(), { role: 'developer', content: 'KEEP_RULE' }, end()]
  const messages = [start(), end(), ...protectedPair, start(), end(), ...tail()]
  const folded = foldExcessModelTurns({ messages }, 4)
  const plan = evictOldest(folded.body)
  assert.deepEqual(
    plan.records.map(record => record.index),
    [0, 1]
  )
  assert.deepEqual(plan.body.messages.slice(1, 4), protectedPair)
  assert.doesNotMatch(JSON.stringify(plan.records), /KEEP_RULE/)
  assert.ok(foldedGroup(folded.body.messages[5]))
  assert.equal(foldedGroup(folded.body.messages[5]), foldedGroup(folded.body.messages[6]))
})

test('reasoning and tool lists cannot consume the last four native replies', () => {
  const recent = [...tail(), { type: 'reasoning', summary: [] }, { type: 'mcp_list_tools', tools: [] }]
  const input = [reply(payload), ...recent]
  for (const style of ['lossless', 'compact']) {
    const folded = foldExcessModelTurns({ input }, 4, 1, style)
    assert.equal(folded.providerTurns, 4)
    const plan = evictOldest(folded.body)
    assert.deepEqual(plan.body.input.slice(1), recent)
  }
})
