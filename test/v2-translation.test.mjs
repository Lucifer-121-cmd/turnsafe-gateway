import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { inferenceResult, trace } from '../web/ui.js'

installMemoryTransport()
const host = '127.0.0.1'
const json = { 'content-type': 'application/json' }
const sse = { 'content-type': 'text/event-stream' }
const providerKey = 'synthetic-provider-key'
const admin = 'management-fixture-translation-only'
const args = '{"city":"Lima"}'
const parameters = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
const fn = { name: 'weather', arguments: args }
const usage = { input_tokens: 12, output_tokens: 5 }
const chatUsage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }
const chatAnswer = {
  id: 'chatcmpl-1', model: 'real',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Sunny.' }, finish_reason: 'stop' }],
  usage: chatUsage,
}
const responsesAnswer = {
  id: 'resp_1', object: 'response', model: 'real', status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.' }] }],
  usage,
}
const chatRequest = { model: 'alias', messages: [{ role: 'user', content: 'Weather?' }] }
const responsesRequest = { model: 'alias', input: 'Weather?' }
const messagesRequest = { ...chatRequest, max_tokens: 64 }
const googleRequest = { contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }] }
const googlePath = '/v1beta/models/alias:streamGenerateContent?alt=sse'
const aliases = { alias: 'real' }
const event = data => 'data: ' + JSON.stringify(data) + '\n\n'
const streamData = text => text.split(/\r?\n/)
  .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
  .map(line => JSON.parse(line.slice(6)))
const reply = (res, data, status = 200) => res.writeHead(status, json).end(JSON.stringify(data))

async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return 'http://' + host + ':' + server.address().port
}

// Exercise the public API, normal registry and actual relay together. The
// memory adapter only matches locally registered synthetic HTTP destinations.
async function fixture(t, options, handler) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-translation-'))
  const registry = openRegistry(dir)
  const hits = []
  const upstream = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const hit = { path: req.url, headers: req.headers, raw, body: JSON.parse(raw) }
    hits.push(hit)
    handler(res, hit, hits.length)
  })
  const base = await listen(upstream)
  const gateway = createGateway({
    registry, dir, admin, retry: { baseDelayMs: 1, maxDelayMs: 2, heartbeatMs: 0 },
  })
  t.after(async () => {
    try {
      await gateway.close()
    } finally {
      upstream.closeAllConnections()
      upstream.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  const root = await listen(gateway.server)
  const edit = (op, fields) => registry.edit(op, { revision: registry.revision, ...fields })
  const { keyId } = edit('provider', {
    name: 'Synthetic provider', apiKey: providerKey,
    baseUrl: base + (options.protocol === 'google' ? '/edge/v1beta' : '/edge/v1'),
    mode: 'combined', ...options,
  })
  const { token } = edit('reveal', { id: keyId })
  const authorization = 'Bearer ' + token
  async function send(path, body, headers = { authorization }) {
    const result = await fetch(root + path, {
      method: 'POST', headers: { ...json, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await result.text()
    await wait(1)
    for (const hit of hits) {
      assert.ok(!JSON.stringify(hit).includes(token), 'gateway credential leaked upstream')
      assert.equal(Number(hit.headers['content-length']), Buffer.byteLength(hit.raw))
    }
    return { status: result.status, headers: result.headers, text }
  }
  async function stats() {
    const r = await fetch(root + '/stats', { headers: { authorization } })
    assert.equal(r.status, 200)
    const value = await r.json()
    const text = JSON.stringify(value)
    assert.ok(!text.includes(token) && !text.includes(providerKey))
    return value.activity[0]
  }
  return { hits, send, stats, token }
}

test('a translated 403 recognizes an authorization failure without copying private detail or retrying', async t => {
  const model = 'moonshotai/kimi-k3.1-pro'
  const { hits, send, stats } = await fixture(t, { protocol: 'chat', translateAll: true, reasoningEffort: 'max' },
    (res, hit, n) => reply(res, {
      title: 'Forbidden', status: 403, detail: n === 1 ? 'Authorization failed' : 'PRIVATE-DENIAL',
      requestId: 'PRIVATE-REQUEST',
    }, 403))
  for (const recognized of [true, false]) {
    const result = await send('/v1/responses', { model, input: 'Reply with OK.', stream: true })
    assert.equal(result.status, 403)
    assert.equal(hits.at(-1).path, '/edge/v1/chat/completions')
    assert.equal(hits.at(-1).body.reasoning_effort, 'max')
    const error = JSON.parse(result.text).error
    assert.equal(error.code, 'permission_error')
    assert.match(error.message, recognized ? /Authorization failed/ : /denied access/)
    const row = await stats()
    assert.equal(row.tries, 1)
    assert.equal(row.providerStatus, 403)
    assert.match(trace(row), /Last upstream HTTP status<\/dt><dd>403/)
    const check = inferenceResult(false, 'responses', result.text, result.status)
    assert.equal(check.done, false)
    assert.match(check.message, /inference access/)
    assert.doesNotMatch(result.text + JSON.stringify(row) + check.message, /PRIVATE-/)
  }
  assert.equal(hits.length, 2)
})

test('inference recognizes access denials and timeouts even after a streaming heartbeat started HTTP 200', () => {
  for (const [http, code, message] of [[504, 'timeout', /timed out/], [403, 'permission_error', /inference access/]]) {
    const payload = ': waiting\n\nevent: error\n' + event({ error: { code, message: 'private' } })
    for (const [status, body] of [[http, ''], [200, payload]]) {
      const check = inferenceResult(status === 200, 'responses', body, status)
      assert.equal(check.done, false)
      assert.match(check.message, message)
      assert.doesNotMatch(check.message, /private/)
    }
  }
})

test('a disconnect after translation labels the output reserve without implying a provider reply', () => {
  const row = {
    status: 'CLIENT GONE', mode: 'combined', translated: true, clientProtocol: 'responses',
    upstreamProtocol: 'chat', durationMs: 90000, tries: 1,
    usage: { source: 'estimate', input: 43, output: 4096, unknownAttempts: 1 },
    timeline: [{ engine: 'Gateway', ms: 90000, event: 'CLIENT GONE' }],
  }
  const view = trace(row)
  assert.match(view, /OpenAI Responses → OpenAI Chat Completions/)
  assert.match(view, /client disconnected before delivery finished/)
  assert.match(view, /output reserve for unconfirmed attempts/)
  assert.doesNotMatch(view, /Last upstream HTTP status|Provider-reported/)
  row.usage.unknownAttempts = 0
  assert.doesNotMatch(trace(row), /output reserve/)
})

test('Messages → Chat preserves the prior tool exchange and converts a compressed JSON tool reply', async t => {
  const { hits, send, stats, token } = await fixture(t, { protocol: 'chat', modelMap: aliases }, res => {
    const data = gzipSync(JSON.stringify({ ...chatAnswer, choices: [{
      index: 0, finish_reason: 'tool_calls', message: {
        role: 'assistant', content: 'Checking.', reasoning_content: 'opaque',
        tool_calls: [{ id: 'call_new', type: 'function', function: fn }],
      },
    }] }))
    res.writeHead(200, { ...json, 'content-encoding': 'gzip', 'content-length': data.length }).end(data)
  })
  const result = await send('/v1/messages', {
    ...messagesRequest, system: 'Be brief.',
    messages: [
      ...messagesRequest.messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_old', name: fn.name, input: JSON.parse(args) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_old', content: 'Forecast ready.' }] },
    ],
    tools: [{ name: fn.name, input_schema: parameters }],
  }, { 'x-api-key': token, 'anthropic-version': '2023-06-01' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.headers.get('content-encoding'), null)
  const body = JSON.parse(result.text)
  assert.equal(body.type, 'message')
  assert.equal(body.stop_reason, 'tool_use')
  assert.deepEqual(body.content[1], { type: 'tool_use', id: 'call_new', name: fn.name, input: JSON.parse(args) })
  assert.deepEqual(body.usage, usage)
  assert.doesNotMatch(result.text, /opaque/)
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.path, '/edge/v1/chat/completions')
  assert.equal(hit.headers.authorization, 'Bearer ' + providerKey)
  assert.equal(hit.headers['x-api-key'], undefined)
  assert.equal(hit.headers['anthropic-version'], undefined)
  assert.equal(hit.body.model, 'real')
  assert.deepEqual(hit.body.messages[0], { role: 'system', content: 'Be brief.' })
  assert.equal(hit.body.messages.at(-2).tool_calls[0].id, 'call_old')
  assert.equal(hit.body.messages.at(-1).tool_call_id, 'call_old')
  assert.deepEqual(hit.body.tools[0].function.parameters, parameters)
  const row = await stats()
  assert.equal(row.usage.source, 'provider')
  assert.equal(row.reportedInputTokens, 12)
})

test('Responses → Messages uses provider headers and streams tool arguments, split usage and one terminal', async t => {
  const { send, hits, stats } = await fixture(t, { protocol: 'anthropic', modelMap: aliases }, res => {
    const parts = [
      { type: 'message_start', message: { id: 'msg_1', model: 'real', usage: { input_tokens: 12, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: fn.name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args.slice(0, 8) } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args.slice(8) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { ...sse, 'content-encoding': 'gzip' }).end(gzipSync(parts.map(event).join('')))
  })
  const result = await send('/v1/responses', {
    ...responsesRequest, instructions: 'Be brief.', stream: true, max_output_tokens: 128,
    tools: [{ type: 'function', name: fn.name, parameters }],
  })
  assert.equal(result.status, 200, result.text)
  assert.match(result.headers.get('content-type'), /text\/event-stream/)
  assert.equal(result.headers.get('content-encoding'), null)
  const events = streamData(result.text)
  assert.equal(events[0].type, 'response.created')
  assert.equal(events.filter(e => e.type === 'response.completed').length, 1)
  assert.equal(events.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta).join(''), args)
  const response = events.at(-1).response
  assert.equal(response.output[0].call_id, 'call_1')
  assert.equal(response.output[0].arguments, args)
  assert.equal(response.usage.total_tokens, 17)
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.path, '/edge/v1/messages')
  assert.equal(hit.headers.authorization, undefined)
  assert.equal(hit.headers['x-api-key'], providerKey)
  assert.equal(hit.headers['anthropic-version'], '2023-06-01')
  assert.equal(hit.body.model, 'real')
  assert.equal(hit.body.system, 'Be brief.')
  assert.equal(hit.body.max_tokens, 128)
  assert.deepEqual(hit.body.tools[0].input_schema, parameters)
  assert.equal((await stats()).usage.source, 'provider')
})

test('Google v1beta streaming client authenticates by header and receives Responses deltas once', async t => {
  const { send, hits, stats, token } = await fixture(t, { protocol: 'responses', modelMap: aliases }, res => {
    res.writeHead(200, sse)
    res.write(event({ type: 'response.created', response: { id: 'resp_1', model: 'real' } }))
    res.write(event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Sunny.' }))
    res.end(event({ type: 'response.completed', response: responsesAnswer }))
  })
  const result = await send(googlePath, googleRequest, { 'x-goog-api-key': token })
  assert.equal(result.status, 200, result.text)
  assert.match(result.headers.get('content-type'), /text\/event-stream/)
  const events = streamData(result.text)
  assert.equal(events.flatMap(e => e.candidates[0].content.parts).map(part => part.text).join(''), 'Sunny.')
  assert.equal(events.at(-1).candidates[0].finishReason, 'STOP')
  assert.equal(events.at(-1).usageMetadata.totalTokenCount, 17)
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.path, '/edge/v1/responses')
  assert.equal(hit.headers.authorization, 'Bearer ' + providerKey)
  assert.equal(hit.headers['x-goog-api-key'], undefined)
  assert.equal(hit.body.model, 'real')
  assert.equal(hit.body.stream, true)
  assert.equal(hit.body.input[0].content[0].text, 'Weather?')
  assert.equal((await stats()).usage.source, 'provider')
})

test('Chat → Google rewrites the model in the API path and accounts for provider JSON usage', async t => {
  const { send, hits, stats } = await fixture(t, { protocol: 'google', modelMap: aliases }, res => reply(res, {
    responseId: 'resp_1', modelVersion: 'real',
    candidates: [{ content: { role: 'model', parts: [{ text: 'Sunny.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
  }))
  const result = await send('/v1/chat/completions', chatRequest)
  assert.equal(result.status, 200, result.text)
  const data = JSON.parse(result.text)
  assert.equal(data.choices[0].message.content, 'Sunny.')
  assert.equal(data.choices[0].finish_reason, 'stop')
  assert.deepEqual(data.usage, chatUsage)
  assert.equal(hits.length, 1)
  const [hit] = hits
  assert.equal(hit.path, '/edge/v1beta/models/real:generateContent')
  assert.equal(hit.headers.authorization, undefined)
  assert.equal(hit.headers['x-goog-api-key'], providerKey)
  assert.deepEqual(hit.body.contents, googleRequest.contents)
  assert.equal(hit.body.model, undefined)
  assert.equal(hit.body.stream, undefined)
  const row = await stats()
  assert.equal(row.reportedInputTokens, 12)
  assert.equal(row.usage.source, 'provider')
})

test('Google pass-through strips client query credentials and uses the mapped streaming path', async t => {
  const native = event({
    candidates: [{ content: { role: 'model', parts: [{ text: 'Sunny.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
  })
  const { send, hits, token } = await fixture(t, { protocol: 'google', mode: 'relaydesk', modelMap: aliases }, res => {
    res.writeHead(200, sse).end(native)
  })
  const result = await send(googlePath + '&key=never-forward', googleRequest, { 'x-goog-api-key': token })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.text, native)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].path, '/edge/v1beta/models/real:streamGenerateContent?alt=sse')
  assert.equal(hits[0].headers['x-goog-api-key'], providerKey)
  assert.deepEqual(hits[0].body, googleRequest)
})

test('JSON cancellation and error envelopes are never counted as a delivered answer', async t => {
  let body
  const { hits, send, stats } = await fixture(t, { protocol: 'native' }, res => reply(res, body))
  for (body of [{ status: 'cancelled' }, { type: 'error', code: 'invalid_request_error' },
    { type: 'response.failed', response: { status: 'failed' } }]) {
    const result = await send('/v1/responses', responsesRequest)
    assert.deepEqual(JSON.parse(result.text), body)
    assert.equal((await stats()).outcome, 'failed')
  }
  assert.equal(hits.length, 3)
})

test('native mode keeps both OpenAI request bodies and responses byte-for-byte', async t => {
  const response = ' { "id": "provider-id", "provider_extension" : true } \n'
  const { send, hits } = await fixture(t, { protocol: 'native', mode: 'relaydesk' }, res => {
    res.writeHead(200, json).end(response)
  })
  for (const [path, body] of [['/v1/responses', responsesRequest], ['/v1/chat/completions', chatRequest]]) {
    const raw = '  ' + JSON.stringify({ ...body, provider_extension: ['kept'] }, null, 2) + '\n'
    const result = await send(path + '?x=1&x=%2f', raw)
    assert.equal(result.status, 200)
    assert.equal(result.text, response)
    assert.equal(hits.at(-1).path, '/edge' + path + '?x=1&x=%2f')
    assert.equal(hits.at(-1).raw, raw)
    assert.equal(hits.at(-1).headers.authorization, 'Bearer ' + providerKey)
  }
  assert.equal(hits.length, 2)
})

test('Messages pass-through keeps provider-specific content and native terminal events', async t => {
  const stream = [
    { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sunny.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ].map(value => 'event: ' + value.type + '\n' + event(value)).join('')
  const { send, hits, token, stats } = await fixture(t, { protocol: 'anthropic', mode: 'relaydesk' }, res => {
    res.writeHead(200, sse).end(stream)
  })
  const request = { ...messagesRequest, stream: true, thinking: { type: 'adaptive' } }
  const result = await send('/v1/messages', request, { 'x-api-key': token, 'anthropic-version': '2023-06-01' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.text, stream)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].path, '/edge/v1/messages')
  assert.equal(hits[0].headers['x-api-key'], providerKey)
  assert.equal(hits[0].headers['anthropic-version'], '2023-06-01')
  assert.equal(hits[0].headers.authorization, undefined)
  assert.deepEqual(hits[0].body, request)
  assert.equal((await stats()).usage.source, 'provider')
})

test('combined mode tries the mapped model then a configured fallback on a structured 404', async t => {
  const { send, hits } = await fixture(t, {
    protocol: 'chat', mode: 'combined', modelMap: aliases, fallbackModels: ['backup'], reasoningEffort: 'high',
  }, (res, hit, n) => {
    if (n === 1) return reply(res, { error: { type: 'invalid_request_error', code: 'model_not_found', message: 'Missing.' } }, 404)
    reply(res, { ...chatAnswer, model: hit.body.model })
  })
  const result = await send('/v1/responses', { ...responsesRequest, reasoning: { effort: 'low' } })
  assert.equal(result.status, 200, result.text)
  assert.equal(JSON.parse(result.text).output[0].content[0].text, 'Sunny.')
  assert.deepEqual(hits.map(hit => hit.body.model), ['real', 'backup'])
  assert.deepEqual(hits.map(hit => hit.body.reasoning_effort), ['high', 'high'])
  assert.equal(hits[0].path, '/edge/v1/chat/completions')
  assert.deepEqual(hits[1].body, { ...hits[0].body, model: 'backup' })
})

for (const protocol of ['responses', 'chat']) {
  test(protocol + ' effort override preserves unrelated parameters and ignores inherited model names', async t => {
    const responses = protocol === 'responses'
    const { send, hits } = await fixture(t, { protocol, reasoningEffort: 'medium', modelMap: aliases }, res => {
      reply(res, responses ? responsesAnswer : chatAnswer)
    })
    const body = responses
      ? { ...responsesRequest, reasoning: { effort: 'low', summary: 'auto' } }
      : { ...chatRequest, reasoning_effort: 'low' }
    const path = responses ? '/v1/responses' : '/v1/chat/completions'
    for (const model of ['alias', 'toString']) {
      const result = await send(path, { ...body, model })
      assert.equal(result.status, 200, result.text)
      const sent = hits.at(-1).body
      assert.equal(sent.model, model === 'alias' ? 'real' : model)
      if (responses) assert.deepEqual(sent.reasoning, { effort: 'medium', summary: 'auto' })
      else assert.equal(sent.reasoning_effort, 'medium')
    }
    assert.equal(hits.length, 2)
  })
}

test('unsupported translations are refused locally without trying another model', async t => {
  const { send, hits } = await fixture(t, { protocol: 'chat', fallbackModels: ['backup'] }, res => reply(res, chatAnswer))
  const result = await send('/v1/responses', {
    ...responsesRequest, input: [{ type: 'item_reference', id: 'private-reference' }],
  })
  assert.equal(result.status, 400, result.text)
  assert.equal(JSON.parse(result.text).error.code, 'unsupported_parameter')
  assert.doesNotMatch(result.text, /private-reference/)
  assert.equal(hits.length, 0)
})

test('native mode refuses Messages locally and never sends an unsupported endpoint to the provider', async t => {
  const { send, hits, token } = await fixture(t, { protocol: 'native', fallbackModels: ['backup'] }, res => reply(res, chatAnswer))
  const result = await send('/v1/messages', messagesRequest, { 'x-api-key': token })
  assert.ok([400, 404].includes(result.status), result.text)
  assert.equal(hits.length, 0)
})

test('a non-model 404 is returned once in the Messages envelope despite a fallback list', async t => {
  const { send, hits, token } = await fixture(t, { protocol: 'chat', fallbackModels: ['backup'] }, res => {
    reply(res, { error: { code: 'not_found_error', message: 'Missing resource.' } }, 404)
  })
  const result = await send('/v1/messages', messagesRequest, { 'x-api-key': token })
  assert.equal(result.status, 404, result.text)
  const error = JSON.parse(result.text)
  assert.equal(error.type, 'error')
  assert.equal(error.error.type, 'not_found_error')
  assert.equal(hits.length, 1)
})

test('Messages → Chat retries an early stream overload without exposing the failed attempt', async t => {
  const { send, hits, token, stats } = await fixture(t, { protocol: 'chat' }, (res, hit, n) => {
    res.writeHead(200, sse)
    res.write(event({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] }))
    if (n === 1) return res.end(event({ error: { code: 'server_error', message: 'early-overload' } }))
    res.write(event({ choices: [{ delta: { content: 'Sunny.' }, finish_reason: 'stop' }] }))
    res.write(event({ choices: [], usage: chatUsage }))
    res.end('data: [DONE]\n\n')
  })
  const result = await send('/v1/messages', { ...messagesRequest, stream: true }, { 'x-api-key': token })
  assert.equal(result.status, 200, result.text)
  assert.equal(hits.length, 2)
  assert.equal(hits[0].raw, hits[1].raw)
  assert.doesNotMatch(result.text, /early-overload|\[DONE\]/)
  const events = streamData(result.text)
  assert.equal(events.filter(e => e.type === 'message_start').length, 1)
  assert.equal(events.filter(e => e.type === 'content_block_delta').map(e => e.delta.text).join(''), 'Sunny.')
  assert.equal(events.at(-2).usage.output_tokens, 5)
  assert.equal(events.at(-1).type, 'message_stop')
  assert.equal((await stats()).tries, 2)
})

test('Messages → Chat forwards one stream error and stops after the first visible token', async t => {
  const { send, hits, token } = await fixture(t, { protocol: 'chat', fallbackModels: ['backup'] }, res => {
    res.writeHead(200, sse)
    res.write(event({ choices: [{ delta: { content: 'First.' }, finish_reason: null }] }))
    res.end(event({ error: { code: 'server_error', message: 'failed after delivery' } }))
  })
  const result = await send('/v1/messages', { ...messagesRequest, stream: true }, { 'x-api-key': token })
  assert.equal(result.status, 200, result.text)
  assert.equal(hits.length, 1)
  const events = streamData(result.text)
  assert.equal(events.filter(e => e.type === 'content_block_delta').map(e => e.delta.text).join(''), 'First.')
  assert.equal(events.filter(e => e.type === 'error').length, 1)
  assert.equal(events.at(-1).type, 'error')
  assert.doesNotMatch(result.text, /message_stop|\[DONE\]/)
})

for (const protocol of ['responses', 'chat']) {
  test(protocol + ' effort reports survive native and translated JSON and SSE delivery', async t => {
    const chat = protocol === 'chat'
    const { send, stats } = await fixture(t, { protocol, reasoningEffort: 'high' }, (res, { body }) => {
      const data = chat
        ? { ...chatAnswer, reasoning_effort: 'medium' }
        : { ...responsesAnswer, reasoning: { effort: 'medium', private: 'PRIVATE-NONPUBLIC' } }
      if (!body.stream) return reply(res, data)
      const output = chat
        ? event({ ...data, choices: [{ index: 0, delta: { content: 'Sunny.' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
        : event({ type: 'response.completed', response: data })
      res.writeHead(200, sse).end(output)
    })
    for (const [path, body] of [['/v1/chat/completions', chatRequest], ['/v1/responses', responsesRequest]]) {
      for (const stream of [true, false]) {
        const result = await send(path, { ...body, stream })
        assert.equal(result.status, 200, result.text)
        const row = await stats()
        assert.equal(row.outcome, 'delivered')
        assert.equal(row.reasoningEffort, 'high')
        assert.deepEqual(row.providerReport, { effort: 'medium' })
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE-NONPUBLIC/)
      }
    }
  })
}
