'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { foldExcessModelTurns } = require('../src/session-adapter.cjs')
const { foldedGroup, planInputBudget } = require('../src/input-budget.cjs')

function foldedPrefix(prefix, field = 'input') {
  const tail = Array.from({ length: 4 }, (_, i) => ({ role: 'assistant', content: 'reply ' + i }))
  const request = { [field]: [...prefix, ...tail] }
  const original = structuredClone(request)
  assert.equal(foldExcessModelTurns(request, 80).body, request)
  const { body } = foldExcessModelTurns(request, 4)
  assert.deepEqual(request, original)
  assert.deepEqual(body[field].slice(prefix.length), tail)
  assert.equal(planInputBudget(body).body, body)
  const quotes = body[field].slice(0, prefix.length)
  assert.ok(quotes.every(item => item.role === 'user' && foldedGroup(item)))
  assert.doesNotMatch(JSON.stringify(quotes), /PRIVATE-/)
  return quotes
}
const text = item => item.content.map(part => part.text).join('\n')

test('Chat custom calls preserve input and match reversed outputs by tool ID', () => {
  const input = '  first line\n第二行\n'
  const [calls, second, first] = foldedPrefix(
    [
      {
        role: 'assistant',
        tool_calls: [
          { type: 'custom', id: 'a', custom: { name: 'write', input, metadata: 'PRIVATE-META' } },
          { type: 'function', id: 'b', function: { name: 'read', arguments: '{"key":2}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'b', content: 'result B' },
      { role: 'tool', tool_call_id: 'a', content: 'result A' },
    ],
    'messages'
  )
  assert.ok(calls.content[0].text.endsWith('write (a)]\n' + input))
  assert.ok(calls.content[1].text.endsWith('read (b)]\n{"key":2}'))
  assert.ok(text(second).endsWith('(b)]\nresult B'))
  assert.ok(text(first).endsWith('(a)]\nresult A'))
  assert.equal(foldedGroup(calls), foldedGroup(first))
  assert.equal(foldedGroup(calls), foldedGroup(second))
})

test('Responses quotes link by call_id, including shell results that use the item ID', () => {
  const quotes = foldedPrefix([
    { type: 'function_call', name: 'find', id: 'fc_a', call_id: 'call_a', arguments: '{}' },
    { type: 'function_call', name: 'find', id: 'fc_b', call_id: 'call_b', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_b', output: 'second' },
    { type: 'function_call_output', call_id: 'call_a', output: 'first' },
    { type: 'local_shell_call', id: 'shell_item', call_id: 'shell_call', action: { command: ['example'] } },
    { type: 'local_shell_call_output', id: 'shell_item', output: 'shell result' },
  ])
  for (const [i, id] of ['call_a', 'call_b', 'call_b', 'call_a', 'shell_item', 'shell_item'].entries())
    assert.ok(text(quotes[i]).includes('(' + id + ')'))
  assert.ok(text(quotes[4]).includes('(shell_call)'))
})

test('interpreter and search quotes retain ordered text and exclude unrelated fields', () => {
  const code = 'print("é")\n'.repeat(1800)
  const [interpreter, files, web] = foldedPrefix([
    {
      type: 'code_interpreter_call',
      id: 'ci',
      code,
      container_id: 'PRIVATE-CONTAINER',
      outputs: [
        { type: 'logs', logs: '  log one\n', metadata: 'PRIVATE-META' },
        { type: 'image', url: 'PRIVATE-URL' },
        { type: 'output_text', text: 'second line', encrypted_content: 'PRIVATE-OPAQUE' },
      ],
    },
    {
      type: 'file_search_call',
      id: 'fs',
      queries: ['first query', '  second query '],
      results: [{ text: 'hit one', attributes: { key: 'PRIVATE-ATTRIBUTE' } }, { text: 'hit two' }],
    },
    { type: 'web_search_call', id: 'ws', action: { query: 'lookup' }, results: [{ text: 'excerpt' }] },
  ])
  const values = item => item.content.slice(1).map(part => part.text.slice(part.text.indexOf('\n') + 1))
  assert.deepEqual(values(interpreter), [code, '  log one\n', 'second line'])
  assert.deepEqual(values(files), ['first query', '  second query ', 'hit one', 'hit two'])
  assert.match(text(web), /excerpt/)
  assert.match(text(web), /lookup/)
  const plan = planInputBudget({ input: [interpreter, files, web] }, 2000)
  assert.deepEqual(plan.records, [{ index: 0, item: interpreter }])
  assert.equal(values(plan.records[0].item)[0], code)
})

test('MCP approvals preserve the linked decision and reason without provider credentials', () => {
  for (const approve of [false, true]) {
    const [request, decision] = foldedPrefix([
      { type: 'mcp_approval_request', id: 'approval_1', name: 'lookup', arguments: '{"index":1}' },
      {
        type: 'mcp_approval_response',
        approval_request_id: 'approval_1',
        approve,
        reason: '  review complete\n',
        authorization: 'PRIVATE-AUTH',
        headers: { key: 'PRIVATE-KEY' },
      },
    ])
    assert.match(text(request), /lookup \(approval_1\)/)
    assert.match(text(decision), /\(approval_1\)/)
    assert.match(text(decision), approve ? /approved/ : /denied/)
    assert.ok(text(decision).endsWith('  review complete\n'))
    assert.equal(foldedGroup(request), foldedGroup(decision))
  }
})
