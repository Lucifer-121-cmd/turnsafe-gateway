import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareProtocol } from '../src/protocol.mjs'
import { errorFrame, forwardEvents, parseEvent, Pushback } from '../src/stream.mjs'

const urls = {
  chat: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages',
  google: '/v1beta/models/test:streamGenerateContent?alt=sse&key=client',
}
const bodies = {
  chat: { messages: [{ role: 'user', content: 'hello' }] }, responses: { input: 'hello' },
  anthropic: { messages: [{ role: 'user', content: 'hello' }], max_tokens: 200 },
  google: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
}
function plan(client, protocol) {
  return prepareProtocol({ url: urls[client], provider: { protocol, apiKey: 'synthetic' }, body: bodies[client], stream: true, model: 'test' })
}
const sse = value => (value.type ? 'event: ' + value.type + '\r\n' : '') + 'data: ' + JSON.stringify(value) + '\r\n\r\n'
const message = (type, data = {}) => sse({ type, ...data })
const chat = (delta, finish_reason = null) => sse({ id: 'chatcmpl_1', choices: [{ index: 0, delta, finish_reason }] })
const done = 'data: [DONE]\n\n'
const text = 'Hé💧'
const args = '{"x":1}'
const choice = { id: 'call_1', type: 'function', index: 0, function: { name: 'check', arguments: '{"x":' } }
const output = [
  { id: 'msg_1', type: 'message', content: [{ type: 'output_text', text }] },
  { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'check', arguments: args },
]
const usage = { input_tokens: 6, output_tokens: 4 }
const fixtures = {
  chat: [
    chat({ role: 'assistant', content: '' }), chat({ reasoning_content: 'hidden' }),
    chat({ content: text }), chat({ tool_calls: [choice] }), chat({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
    chat({}, 'tool_calls'), sse({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 4 } }), done,
  ],
  responses: [
    message('response.created', { response: { id: 'resp_1', model: 'test' } }),
    message('response.reasoning_summary_text.delta', { delta: 'hidden' }),
    message('response.output_text.delta', { output_index: 0, content_index: 0, delta: text }),
    message('response.output_text.done', { output_index: 0, text }),
    message('response.output_item.done', { output_index: 0, item: output[0] }),
    message('response.output_item.added', { output_index: 1, item: { ...output[1], arguments: '' } }),
    message('response.function_call_arguments.delta', { output_index: 1, delta: args }),
    message('response.output_item.done', { output_index: 1, item: output[1] }),
    message('response.completed', { response: { id: 'resp_1', status: 'completed', output, usage } }),
  ],
  anthropic: [
    message('message_start', { message: { id: 'msg_1', usage: { input_tokens: 6, output_tokens: 0 } } }),
    message('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    message('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'hidden' } }),
    message('content_block_stop', { index: 0 }),
    message('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    message('content_block_delta', { index: 1, delta: { type: 'text_delta', text } }),
    message('content_block_stop', { index: 1 }),
    message('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'call_1', name: 'check', input: {} } }),
    message('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: args } }),
    message('content_block_stop', { index: 2 }),
    message('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }),
    message('message_stop'),
  ],
  google: [
    sse({ candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }] } }] }),
    sse({ candidates: [{ content: { parts: [{ text }] } }] }),
    sse({ candidates: [{ content: { parts: [{ functionCall: { name: 'check', id: 'call_1', args: { x: 1 } } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 4 } }),
  ],
}
// Split every UTF-8 sequence, CRLF delimiter and JSON string across reads.
function* pieces(data) {
  const bytes = Buffer.from(data)
  for (let index = 0; index < bytes.length; index++) yield bytes.subarray(index, index + 1)
}
async function read(client, upstream, data, replay = () => false) {
  const chunks = []
  const counts = []
  const source = plan(client, upstream).events(pieces(data))
  const result = await forwardEvents(source, b => chunks.push(b), client, replay, value => counts.push(value))
  const raw = Buffer.concat(chunks).toString()
  const events = chunks.map(chunk => parseEvent(chunk).value).filter(Boolean)
  return { raw, result, events, counts }
}
for (const client of Object.keys(urls)) {
  for (const upstream of Object.keys(urls)) {
    test('stream ' + upstream + ' → ' + client + ' preserves event ordering, tool arguments and terminal usage', async () => {
      const data = fixtures[upstream].join('')
      const { result, events, counts, raw } = await read(client, upstream, data)
      assert.equal(result, true)
      assert.deepEqual(counts.at(-1), { source: 'provider', input: 6, output: 4 })
      if (client === upstream) return assert.equal(raw, data)
      assert.doesNotMatch(raw, /hidden/)
      if (client === 'responses') {
        assert.equal(events[0].type, 'response.created')
        assert.equal(events.at(-1).type, 'response.completed')
        assert.deepEqual(events.map(e => e.sequence_number), events.map((_, i) => i))
        assert.equal(events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''), text)
        assert.equal(events.at(-1).response.output[1].arguments, args)
        assert.equal(events.at(-1).response.output[1].call_id, 'call_1')
        assert.equal(events.at(-1).response.usage.total_tokens, 10)
      } else if (client === 'chat') {
        const deltas = events.flatMap(e => e.choices.map(c => c.delta))
        assert.equal(deltas.map(d => d.content ?? '').join(''), text)
        assert.equal(deltas.map(d => d.tool_calls?.[0]?.function?.arguments ?? '').join(''), args)
        assert.equal(events.at(-2).choices[0].finish_reason, 'tool_calls')
        assert.ok(raw.endsWith(done))
      } else if (client === 'anthropic') {
        assert.equal(events[0].type, 'message_start')
        assert.equal(events.at(-1).type, 'message_stop')
        assert.equal(events.at(-2).delta.stop_reason, 'tool_use')
        assert.equal(events.filter(e => e.delta?.text).map(e => e.delta.text).join(''), text)
        assert.equal(events.filter(e => e.delta?.partial_json).map(e => e.delta.partial_json).join(''), args)
        assert.deepEqual(events.filter(e => e.type === 'content_block_stop').map(e => e.index), [0, 1])
      } else {
        const parts = events.flatMap(e => e.candidates[0].content.parts)
        assert.equal(parts[0].text, text)
        assert.equal(parts[1].functionCall.name, 'check')
        assert.deepEqual(parts[1].functionCall.args, { x: 1 })
        assert.equal(events.at(-1).candidates[0].finishReason, 'STOP')
      }
    })
  }
}

test('a translated stream yields useful text before the provider sends its finish reason', async () => {
  let delivered = false
  async function* source() {
    yield chat({ content: 'first' })
    assert.equal(delivered, true)
    yield chat({ content: 'second' }, 'stop') + done
  }
  await forwardEvents(plan('anthropic', 'chat').events(source()), frame => {
    if (parseEvent(frame).value?.delta?.text === 'first') delivered = true
  }, 'anthropic')
  assert.equal(delivered, true)
})

test('interleaved Chat calls become separate contiguous Messages blocks', async () => {
  const calls = [choice, { ...choice, index: 1, id: 'call_2' }]
  const tails = [1, 0].map(index => ({ index, function: { arguments: index + '}' } }))
  const { events } = await read('anthropic', 'chat', chat({ tool_calls: calls }) + chat({ tool_calls: tails }, 'tool_calls') + done)
  let active = null
  const blocks = ['', '']
  for (const event of events) {
    if (event.type === 'content_block_start') {
      assert.equal(active, null)
      active = event.index
    }
    if (event.type === 'content_block_delta') {
      assert.equal(active, event.index)
      blocks[active] += event.delta.partial_json
    }
    if (event.type === 'content_block_stop') active = null
  }
  assert.deepEqual(blocks, ['{"x":0}', '{"x":1}'])
})

test('early overloads remain replayable, and errors after a delta never become success events', async () => {
  const failure = message('error', { error: { type: 'overloaded_error', message: 'busy' } })
  const start = fixtures.anthropic[0]
  for (const client of Object.keys(urls)) {
    await assert.rejects(read(client, 'anthropic', start + failure, () => true), { reason: 'upstream_5xx' })
    const { result, raw } = await read(client, 'anthropic', start + fixtures.anthropic[5] + failure, () => true)
    assert.equal(result, false)
    assert.match(raw, /busy/)
    assert.doesNotMatch(raw, /response.completed|message_stop|\[DONE\]/)
  }
})

test('incomplete, blocked and interrupted streams retain distinct outcomes', async () => {
  for (const client of Object.keys(urls)) {
    assert.equal((await read(client, 'chat', chat({ content: 'short' }, 'length') + done)).result, 'incomplete')
    const blocked = sse({ promptFeedback: { blockReason: 'SAFETY' } })
    assert.equal((await read(client, 'google', blocked)).result, 'incomplete')
    await assert.rejects(read(client, 'anthropic', fixtures.anthropic.slice(0, -1).join('')), Pushback)
    await assert.rejects(read(client, 'google', fixtures.google[1] + done), Pushback)
    await assert.rejects(read(client, 'responses', fixtures.responses[2] + done), Pushback)
    await assert.rejects(read(client, 'chat', chat({ role: 'assistant' }) + done), Pushback)
  }
  assert.equal(parseEvent(errorFrame('upstream_error', 'failed', 'anthropic')).value.error.type, 'api_error')
  assert.equal(parseEvent(errorFrame('upstream_error', 'failed', 'google')).value.error.code, 502)
})

test('hidden reasoning and signature preludes never commit a failed attempt', async () => {
  const starts = {
    chat: chat({ role: 'assistant' }) + chat({ reasoning_content: 'private' }),
    responses: fixtures.responses.slice(0, 2).join('') + message('response.output_item.done', { item: { type: 'reasoning', encrypted_content: 'private' } }),
    anthropic: fixtures.anthropic.slice(0, 4).join(''),
    google: fixtures.google[0],
  }
  for (const [client, prelude] of Object.entries(starts)) {
    for (const target of [client, client === 'chat' ? 'responses' : 'chat']) {
      const error = message('error', { error: { type: 'overloaded_error', message: 'busy' } })
      const written = []
      const source = plan(target, client).events(pieces(prelude + error))
      await assert.rejects(forwardEvents(source, frame => written.push(frame), target, () => true), { reason: 'upstream_5xx' })
      assert.deepEqual(written, [])
    }
  }
})

test('a hard session refusal always takes priority over a wrapped temporary error', async () => {
  for (const client of ['responses', 'anthropic', 'google']) {
    const refusal = message('error', { error: {
      type: 'session_turn_limit_exceeded', code: 'gateway_queue_full', message: 'Reached 17 model turns',
    } })
    const failures = []
    const replay = () => assert.fail('a hard refusal must never be replayed')
    replay.failure = (...args) => failures.push(args)
    const { result } = await read(client, 'chat', refusal, replay)
    assert.equal(result, false)
    assert.deepEqual(failures, [['session_turn_limit_exceeded', undefined, 17]])
  }
})

test('a usage-only Chat trailer is accepted and a provisional Messages count is never billed as final', async () => {
  const raw = chat({ content: 'yes' }, 'stop') + sse({ usage: { prompt_tokens: 8, completion_tokens: 2 } }) + done
  const response = await read('responses', 'chat', raw)
  assert.deepEqual(response.counts, [{ source: 'provider', input: 8, output: 2 }])
  const message = fixtures.anthropic[0] + fixtures.anthropic[5] + fixtures.anthropic.at(-1)
  const translated = await read('responses', 'anthropic', message)
  assert.deepEqual(translated.counts, [])
  assert.deepEqual(translated.events.at(-1).response.usage, { input_tokens: 6 })
})

test('malformed tool arguments never get a success terminal, while a length stop keeps partial JSON', async () => {
  const unfinished = chat({ tool_calls: [choice] })
  for (const client of ['responses', 'anthropic', 'google']) {
    const frames = []
    const source = plan(client, 'chat').events([unfinished + chat({}, 'tool_calls') + done])
    await assert.rejects(forwardEvents(source, frame => frames.push(frame), client), { status: 502 })
    assert.doesNotMatch(Buffer.concat(frames).toString(), /response.completed|message_stop|finishReason/)
  }
  const truncated = await read('responses', 'chat', unfinished + chat({}, 'length') + done)
  assert.equal(truncated.result, 'incomplete')
  assert.equal(truncated.events.at(-1).response.output[0].arguments, choice.function.arguments)
})

test('a Responses final snapshot works without deltas, and error-only events cannot become successful output', async () => {
  const complete = await read('anthropic', 'responses', fixtures.responses.at(-1))
  assert.equal(complete.events.at(-1).type, 'message_stop')
  assert.equal(complete.events.filter(e => e.delta?.text).map(e => e.delta.text).join(''), text)
  const failed = await read('responses', 'chat', 'event: error\ndata: {"code":"invalid_request_error"}\n\n')
  assert.equal(failed.result, false)
  assert.equal(failed.events[0].code, 'invalid_request_error')
})

test('upstream usage callback sees source counts before translated errors or malformed output', async () => {
  const failures = {
    responses: message('response.failed', { response: { usage, error: { code: 'server_error' } } }),
    chat: sse({ usage: { prompt_tokens: 6, completion_tokens: 4 }, error: { code: 'server_error' } }),
    anthropic: fixtures.anthropic[0] + message('error', { usage: { output_tokens: 4 }, error: { type: 'overloaded_error' } }),
    google: sse({ error: { code: 503, status: 'UNAVAILABLE' }, usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3, thoughtsTokenCount: 1 } }),
  }
  for (const [upstream, data] of Object.entries(failures)) {
    const client = upstream === 'chat' ? 'responses' : 'chat'
    const counts = []
    const stream = plan(client, upstream).events(pieces(data), detail => counts.push(detail))
    await assert.rejects(forwardEvents(stream, () => assert.fail('early failed attempt was visible'), client), Pushback)
    assert.deepEqual(counts, [{ source: 'provider', input: 6, output: 4 }], upstream)
  }
  const counts = []
  const source = plan('chat', 'responses').events([message('response.completed', {
    response: { output: [{ type: 'unsupported_item' }], usage },
  })], detail => counts.push(detail))
  await assert.rejects(forwardEvents(source, () => {}, 'chat'), { status: 502 })
  assert.deepEqual(counts, [{ source: 'provider', input: 6, output: 4 }])
})

test('usage observer ignores partial and duplicate reports and keeps the latest cumulative count', async () => {
  const data = fixtures.anthropic[0] + fixtures.anthropic[5] + [1, 1, 4].map(output_tokens =>
    message('message_delta', { usage: { output_tokens } })).join('') + fixtures.anthropic.at(-1)
  const counts = []
  const source = plan('responses', 'anthropic').events(pieces(data), detail => counts.push(detail))
  assert.equal(await forwardEvents(source, () => {}, 'responses'), true)
  assert.deepEqual(counts, [
    { source: 'provider', input: 6, output: 1 },
    { source: 'provider', input: 6, output: 4 },
  ])
  const partial = plan('responses', 'anthropic').events([fixtures.anthropic[0]], () => assert.fail('provisional usage was billed'))
  await assert.rejects(forwardEvents(partial, () => {}, 'responses'), Pushback)
})

test('4xx SSE errors select a structured refusal across CRLFs, comments and malformed fragments', async () => {
  const { eventError, eventSessionLimit } = await import('../src/stream.mjs')
  const hard = { type: 'response.failed', response: { error: {
    code: 'session_turn_limit_exceeded', message: 'Reached 34 model turns',
  }, usage } }
  const raw = Buffer.from((': wait\n\ndata: {bad}\n\n' + sse({ type: 'response.created' }) +
    sse({ error: { code: 'gateway_queue_full' } }) + sse(hard) + done).replaceAll('\n', '\r\n'))
  const input = []
  assert.deepEqual(eventSessionLimit(raw, n => input.push(n)), { code: 'session_turn_limit_exceeded', reportedTurns: 34 })
  assert.deepEqual(input, [6])
  const data = eventError(raw)
  assert.deepEqual(data, hard)
  const result = plan('anthropic', 'responses').json(data, 429)
  assert.equal(result.error.code, 'session_turn_limit_exceeded')
  assert.equal(eventError(Buffer.from(sse({ type: 'response.created' }))), undefined)
  const first = eventError(Buffer.from('event: error\ndata: {"code":"invalid_request_error",\ndata: "message":"Bad schema"}\n\n'))
  assert.deepEqual(first, { code: 'invalid_request_error', message: 'Bad schema' })
})
