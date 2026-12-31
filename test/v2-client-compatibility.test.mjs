import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareProtocol } from '../src/protocol.mjs'
import { providerReport } from '../src/reasoning.mjs'
import { activityReport } from '../web/activity-log.js'

const fn = { type: 'function', name: 'find', description: 'Locate a file', strict: false,
  parameters: { type: 'object', properties: { name: { type: 'string' } } } }
const group = name => ({ type: 'namespace', name, description: 'Workspace: ' + name, tools: [fn] })
const testBody = () => ({
  model: 'fixture', input: [
    { role: 'user', content: 'find the file' },
    { type: 'function_call', namespace: 'workspace', name: 'find', call_id: 'a', arguments: '{"name":"one"}' },
    { type: 'function_call_output', call_id: 'a', output: 'one' },
    { role: 'user', content: 'continue' },
  ], tools: [fn, group('workspace'), group('other')],
  tool_choice: { type: 'function', namespace: 'workspace', name: 'find' },
})
function request(body = testBody(), protocol = 'chat') {
  return prepareProtocol({ url: '/v1/responses', body, provider: { protocol, apiKey: 'synthetic' } })
}
const frame = event => Buffer.from('data: ' + JSON.stringify(event) + '\n\n')
const reply = name => ({ id: 'test', type: 'function', function: { name, arguments: '{"name":"two"}' } })

test('translated namespaces retain all schemas, disambiguate matching tool names, and restore JSON replies', () => {
  const body = testBody()
  const snapshot = structuredClone(body)
  const adapter = request(body)
  const tools = adapter.body.tools.map(t => t.function)
  const names = tools.map(tool => tool.name)
  assert.equal(new Set(names).size, 3)
  assert.equal(names[0], fn.name)
  assert.ok(names.every(name => /^[A-Za-z0-9_-]{1,64}$/.test(name)))
  for (const tool of tools) assert.deepEqual(tool.parameters, fn.parameters)
  assert.match(tools[1].description, /Workspace: workspace\n\nLocate a file/)
  assert.equal(adapter.body.tool_choice.function.name, names[1])
  assert.equal(adapter.body.messages[1].tool_calls[0].function.name, names[1])
  assert.equal(adapter.body.messages[2].tool_call_id, 'a')
  const json = adapter.json({ choices: [{ message: { role: 'assistant', tool_calls: [reply(names[2])] }, finish_reason: 'tool_calls' }] })
  assert.equal(json.output[0].namespace, 'other')
  assert.equal(json.output[0].name, 'find')
  assert.equal(json.output[0].arguments, '{"name":"two"}')
  assert.equal(json.output[0].call_id, 'test')
  assert.deepEqual(body, snapshot)
  assert.equal(request(body, 'responses').body, body)
  assert.deepEqual(request(body, 'google').body.tools[0].functionDeclarations.map(t => t.name), names)
  assert.deepEqual(request(body, 'anthropic').body.tools.map(t => t.name), names)
})

test('a translated streamed call restores the same namespace at all Responses lifecycle stages', async () => {
  const adapter = request()
  const name = adapter.body.tools[1].function.name
  const stream = [frame({ choices: [{ index: 0, delta: { tool_calls: [{ ...reply(name), index: 0 }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }), Buffer.from('data: [DONE]\n\n')]
  const values = []
  for await (const chunk of adapter.events(stream)) {
    const text = chunk.toString()
    assert.ok(!text.includes(name))
    const event = JSON.parse(text.split('data: ')[1])
    if (event.item) values.push(event.item)
    if (event.type === 'response.function_call_arguments.done') values.push(event)
    if (event.type === 'response.completed') values.push(event.response.output[0])
  }
  assert.equal(values.length, 4)
  for (const item of values) assert.deepEqual([item.namespace, item.name], ['workspace', 'find'])
})

test('namespace translation is per request and rejects collisions, unknown options and ambiguous members', () => {
  const original = testBody()
  const reserved = request(original).body.tools[1].function.name
  const adapter = request({ model: 'fixture', input: 'hi', tools: [fn] })
  const unbound = adapter.json({ choices: [{ message: { tool_calls: [reply(reserved)] }, finish_reason: 'tool_calls' }] })
  assert.equal(unbound.output[0].namespace, undefined)
  assert.equal(unbound.output[0].name, reserved)
  for (const body of [
    { ...original, tools: [...original.tools, { ...fn, name: reserved }] },
    { ...original, tools: [fn] },
    { ...original, tools: [group('workspace'), group('workspace')] },
    { ...original, tools: [{ ...group('workspace'), tools: [fn, fn] }] },
    { ...original, tools: [{ ...group('workspace'), tools: [group('other')] }] },
    { ...original, tools: [{ ...group('workspace'), custom: true }] },
    { ...original, tools: [group('unrelated')] },
    { ...original, tool_choice: { type: 'function', name: 'missing', namespace: 'workspace' } },
  ]) assert.throws(() => request(body), { status: 400 })
})

test('Messages accepts the keep-all no-op only and rejects actual provider-managed edits', () => {
  const base = { model: 'fixture', messages: [{ role: 'user', content: 'question' }], thinking: { type: 'adaptive' },
    output_config: { effort: 'high' }, max_tokens: 250, stream: true }
  const edit = { type: 'clear_thinking_20251015', keep: 'all' }
  const prepare = controls => prepareProtocol({ url: '/v1/messages', provider: { protocol: 'responses' },
    body: { ...base, context_management: controls } }).body
  const result = prepare({ edits: [edit] })
  assert.deepEqual(result, prepare(undefined))
  assert.equal(result.reasoning.effort, 'high')
  assert.equal(result.max_output_tokens, 250)
  for (const config of [
    { edits: [{ ...edit, keep: { type: 'thinking_turns', value: 2 } }] },
    { edits: [{ ...edit, custom: 'active' }] }, { edits: [{ ...edit, type: 'clear_tool_uses' }] },
    { edits: [edit], custom: true }, { edits: [edit, { type: 'compact' }] },
  ]) assert.throws(() => prepare(config), { code: 'unsupported_parameter' })
})

test('provider effort is observed separately from request settings and exports only accepted values', () => {
  assert.deepEqual(providerReport({ reasoning: { effort: 'high' } }), { effort: 'high' })
  assert.deepEqual(providerReport({ reasoning_effort: 'medium' }), { effort: 'medium' })
  assert.equal(providerReport({ reasoning: { effort: 'PRIVATE' } }), undefined)
  const rows = ['medium', 'PRIVATE'].map(effort => ({ timeline: [], reasoningEffort: 'xhigh', providerReport: { effort } }))
  const output = activityReport(rows, { snapshotAt: 0, exportedAt: 0 })
  assert.equal(output.requests[0].reasoningEffort, 'xhigh')
  assert.equal(output.requests[0].providerReport.effort, 'medium')
  assert.doesNotMatch(JSON.stringify(output), /PRIVATE/)
})
