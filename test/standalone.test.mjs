import test from 'node:test'
import assert from 'node:assert/strict'
import { foldExcessModelTurns, historyShape } from '../src/session-adapter.cjs'
import { reportedTurns } from '../src/stream.mjs'

const reply = i => ({ role: 'assistant', content: [{ type: 'output_text', text: 'reply ' + i }] })
const call = i => ({ type: 'function_call', name: 'example', call_id: 'c' + i, arguments: '{}' })
const output = i => ({ type: 'function_call_output', call_id: 'c' + i, output: 'result ' + i })
const reasoning = i => ({
  type: 'reasoning',
  summary: [{ type: 'summary_text', text: 'summary ' + i }],
  encrypted_content: 'opaque-' + i,
})
const fold = (input, limit = 80) => foldExcessModelTurns({ input }, limit, 70, 'standalone')

// Synthetic agent histories with varying numbers of reasoning steps per reply or call.
function history(turns, calls, steps, offset = 0) {
  const items = []
  for (let i = 0; i < turns; i++) {
    const end = Math.floor(((i + 1) * steps) / turns)
    for (let j = Math.floor((i * steps) / turns); j < end; j++) items.push(reasoning(offset + '-' + j))
    if (i < calls) items.push(call(offset + i), output(offset + i))
    else items.push(reply(offset + i))
  }
  return items
}

for (const [total, recent, oldCalls, oldSteps, converted] of [
  [123, 37, 80, 86, 252],
  [146, 31, 100, 122, 337],
  [207, 32, 150, 266, 591],
]) {
  test('standalone window shares 80 slots across a resumed ' + total + '-turn history', () => {
    const older = history(total - recent, oldCalls, oldSteps)
    const tail = history(recent, recent - 8, 80 - recent, total - recent)
    const input = ['initial question', ...older, ...tail, { role: 'user', content: 'continue' }]
    const original = structuredClone(input)
    const result = fold(input)
    assert.deepEqual(input, original)
    assert.equal(result.providerTurns, recent)
    assert.equal(result.folded, converted)
    assert.equal(result.audit.encryptedOmitted, oldSteps)
    assert.equal(result.audit.summariesKept, oldSteps)
    assert.equal(result.audit.toolResults, oldCalls)
    assert.equal(result.audit.textKept, result.audit.textParts)
    assert.equal(result.preservedIndices.size, 0)
    assert.deepEqual(historyShape(result.body.input), {
      replies: 8,
      toolCalls: recent - 8,
      toolResults: recent - 8,
      reasoning: 80 - recent,
      toolLists: 0,
    })
    assert.equal(result.body.input[0], input[0])
    const prefix = result.body.input.slice(1, 1 + older.length)
    assert.ok(prefix.every(item => item.role === 'user'))
    assert.doesNotMatch(JSON.stringify(prefix), /opaque-/)
    assert.match(JSON.stringify(prefix), /summary 0-0/)
    assert.deepEqual(result.body.input.slice(1 + older.length), original.slice(1 + older.length))

    // Existing settings still select their own boundaries and preserve older ciphertext in Auto.
    const auto = foldExcessModelTurns({ input })
    const summaries = foldExcessModelTurns({ input }, 80, 70, 'lossless', 'summaries')
    assert.equal(auto.providerTurns, 80)
    assert.equal(summaries.providerTurns, 80)
    assert.equal(historyShape(auto.body.input).reasoning, oldSteps + 80 - recent)
    assert.ok(historyShape(summaries.body.input).reasoning > 80 - recent)
  })
}

test('lowering the Auto trigger alone can leave all 314 encrypted items in a 207-turn input', () => {
  // Synthetic groups reproduce both reported sets of counters. Actual item
  // order and the provider's own counting method are unknown.
  function section(offset, turns, calls, steps, extraText) {
    const items = history(turns, calls, steps, offset)
    for (const item of items) {
      if (item.type === 'reasoning') item.summary = []
      if (item.type === 'function_call_output' && extraText-- > 0)
        item.output = [
          { type: 'text', text: item.output },
          { type: 'text', text: 'details' },
        ]
    }
    return items
  }
  const input = [
    'question',
    ...Array.from({ length: 12 }, () => ({ type: 'mcp_list_tools', tools: [] })),
    ...Array.from({ length: 72 }, () => ({ type: 'reasoning', summary: 'summary only' })),
    ...section(0, 127, 113, 286, 100),
    ...section(127, 20, 18, 11, 15),
    ...section(147, 60, 53, 17, 0),
    'continue',
  ]
  for (const [cap, older, converted, keptText] of [
    [80, 286, 324, 340],
    [60, 297, 362, 393],
  ]) {
    const auto = foldExcessModelTurns({ input }, cap)
    assert.equal(auto.providerTurns, cap)
    assert.equal(auto.preservedIndices.size, older)
    assert.equal(auto.folded, converted)
    assert.equal(auto.audit.textKept, keptText)
    assert.equal(auto.audit.summariesKept, 72)
    assert.equal(historyShape(auto.body.input).reasoning, 314)
    const standalone = fold(input, cap)
    const sent = historyShape(standalone.body.input)
    assert.equal(standalone.providerTurns + sent.reasoning + sent.toolLists, cap)
    assert.ok(standalone.providerTurns < cap)
    assert.equal(standalone.audit.encryptedWithoutSummary, 314 - sent.reasoning)
    assert.equal(standalone.audit.textKept, standalone.audit.textParts)
  }
})

test('the standalone threshold counts replies and calls only, including at 80 and 81', () => {
  for (const limit of [60, 80]) {
    for (const n of [0, 1, limit - 1, limit]) {
      const input = ['hello', ...history(n, Math.floor(n / 2), n * 2)]
      const plan = fold(input, limit)
      assert.equal(plan.body.input, input)
      assert.equal(plan.folded, 0)
      assert.equal(plan.providerTurns, n)
    }
    const plan = fold(history(limit + 1, 0, limit + 1), limit)
    assert.equal(plan.providerTurns, limit / 2)
    assert.equal(historyShape(plan.body.input).reasoning, limit / 2)
    assert.equal(fold(history(limit + 1, 0, 0), limit).providerTurns, limit)
  }
})

test('summary-only reasoning and MCP tool lists use slots, results stay with calls', () => {
  const tail = [
    { type: 'reasoning', summary: 'only summary' },
    { type: 'mcp_list_tools', tools: [] },
    call(7),
    output(7),
    reply(8),
    reply(9),
    reply(10),
  ]
  const result = fold([reasoning('old'), ...history(7, 0, 0), ...tail], 6)
  assert.equal(result.providerTurns, 4)
  assert.deepEqual(result.body.input.slice(-tail.length), tail)
  assert.deepEqual(historyShape(result.body.input), {
    replies: 3,
    toolCalls: 1,
    toolResults: 1,
    reasoning: 1,
    toolLists: 1,
  })
})

test('folded MCP calls retain inline results, while archived lists show names only', () => {
  const prefix = [
    { type: 'mcp_list_tools', tools: [{ name: 'lookup', description: 'PRIVATE-SCHEMA' }] },
    { type: 'mcp_call', id: 'search', name: 'lookup', arguments: '{}', output: 'answer from lookup' },
    {
      type: 'mcp_call',
      id: 'other',
      name: 'list',
      arguments: '[]',
      output: [{ type: 'text', text: 'a second result' }],
    },
  ]
  const input = [...prefix, ...history(8, 0, 0)]
  for (const style of ['standalone', 'lossless']) {
    const { body, audit } = foldExcessModelTurns({ input }, 8, 70, style)
    assert.match(body.input[0].content[0].text, /earlier MCP tool list, names only\]\nlookup/)
    assert.ok(body.input[1].content[1].text.endsWith('answer from lookup'))
    assert.ok(body.input[2].content[1].text.endsWith('a second result'))
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE-SCHEMA/)
    assert.deepEqual([audit.textKept, audit.textParts, audit.fallbackItems], [4, 4, 1])
  }
})

test('blank summaries never substitute raw reasoning, even when the item has content', () => {
  const input = [
    { type: 'reasoning', summary: ' \t ', encrypted_content: 'opaque' },
    { type: 'reasoning', summary: [{ text: '  ' }], content: 'PRIVATE-CONTENT' },
    { type: 'reasoning', summary: [{ text: '  ' }, { text: ' kept ' }] },
    ...history(9, 0, 0),
  ]
  const { body, audit } = fold(input, 8)
  assert.equal(audit.encryptedWithoutSummary, 1)
  assert.equal(audit.summariesKept, 1)
  assert.match(body.input[0].content[0].text, /encrypted payload cannot be replayed after role conversion/)
  assert.match(body.input[1].content[0].text, /no readable summary/)
  assert.ok(body.input[2].content[0].text.endsWith(' kept '))
  assert.doesNotMatch(JSON.stringify(body), /opaque|PRIVATE-CONTENT/)
})

test('Compact also quotes only supplied summaries when folding reasoning', () => {
  const input = [
    { type: 'reasoning', summary: '   ', content: 'PRIVATE-RAW' },
    {
      type: 'reasoning',
      summary: [{ text: 'visible summary' }],
      content: [{ type: 'reasoning_text', text: 'PRIVATE-TEXT' }],
      output: 'PRIVATE-OUTPUT',
      encrypted_content: 'PRIVATE-OPAQUE',
    },
    { type: 'reasoning', summary: [], encrypted_content: 'PRIVATE-EMPTY' },
    ...history(9, 0, 0),
  ]
  const { body } = foldExcessModelTurns({ input }, 8, 70, 'compact')
  const archive = body.input[0].content[0].text
  assert.match(archive, /visible summary/)
  assert.match(archive, /reasoning omitted/)
  assert.doesNotMatch(archive, /PRIVATE-/)
  assert.deepEqual(body.input.slice(1), input.slice(-8))
})

test('standalone keeps long text, instructions, checkpoints and the four-turn minimum', () => {
  const text = 'long text '.repeat(5000)
  const start = [
    { role: 'developer', content: 'instruction' },
    { type: 'compaction', encrypted_content: 'unchanged checkpoint' },
    { type: 'item_reference', id: 'keep' },
  ]
  const tail = [...history(4, 0, 0), ...Array.from({ length: 12 }, (_, i) => reasoning(i))]
  const result = fold(
    [
      ...start,
      { type: 'reasoning', encrypted_content: 'private-older', summary: [] },
      { role: 'assistant', content: text },
      ...tail,
    ],
    4
  )
  assert.deepEqual(result.body.input.slice(0, start.length), start)
  assert.deepEqual(result.body.input.slice(-tail.length), tail)
  assert.equal(result.providerTurns, 4)
  assert.equal(result.audit.encryptedWithoutSummary, 1)
  assert.doesNotMatch(JSON.stringify(result.body), /private-older/)
  assert.match(
    result.body.input[start.length].content[0].text,
    /encrypted payload cannot be replayed after role conversion/
  )
  assert.ok(result.body.input[start.length + 1].content[0].text.endsWith(text))
  assert.doesNotMatch(JSON.stringify(result.audit), /opaque-|private-older|long text/)
})

test('standalone never splits parallel calls, interleaved results or nested Chat calls', () => {
  const parallel = [call(10), reasoning('parallel'), call(11), output(10), output(11)]
  const input = [...history(8, 0, 0), ...parallel, ...history(4, 0, 0)]
  const smaller = fold(input, 6)
  assert.equal(smaller.providerTurns, 4)
  assert.equal(smaller.audit.toolCalls, 2)
  assert.equal(smaller.audit.toolResults, 2)
  assert.equal(smaller.audit.encryptedOmitted, 1)
  const larger = fold(input, 7)
  assert.deepEqual(larger.body.input.slice(8), input.slice(8))
  assert.equal(larger.providerTurns, 6)
  const messages = [
    ...history(6, 0, 0),
    { role: 'assistant', tool_calls: [{ id: 'one' }, { id: 'two' }] },
    { role: 'tool', tool_call_id: 'two', content: 'b' },
    { role: 'tool', tool_call_id: 'one', content: 'a' },
    { role: 'assistant', content: 'result' },
  ]
  const chat = foldExcessModelTurns({ messages }, 4, 70, 'standalone')
  assert.deepEqual(chat.body.messages.slice(6), messages.slice(6))
  assert.equal(chat.providerTurns, 4)
})

test('only unambiguous counts in structured provider turn errors appear in diagnostics', () => {
  const code = 'session_turn_limit_exceeded'
  const message = 'Session has reached 105 model turns. 已回复 105 轮。'
  assert.equal(reportedTurns({ code, message }), 105)
  assert.equal(reportedTurns({ type: code, message: '已满 100 轮' }), 100)
  for (const error of [
    { message },
    { code: 'session_request_limit_exceeded', message },
    { code, message: 'Only 105 remaining' },
    { code, message: message + ' 已满 120 轮' },
    { code, message: message.repeat(200) },
    { code, message: 'reached 12345678 model turns' },
    { code, message: [message] },
    null,
  ])
    assert.equal(reportedTurns(error), undefined)
})
