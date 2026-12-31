import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { inferenceRequest, inferenceResult } from '../web/ui.js'
import { activityReport } from '../web/activity-log.js'

installMemoryTransport()
const json = { 'content-type': 'application/json' }
const sse = { 'content-type': 'text/event-stream' }
const event = data => 'event: ' + data.type + '\ndata: ' + JSON.stringify(data) + '\n\n'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, respond, providerOptions = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-protocol-qa-'))
  const registry = openRegistry(dir)
  const hits = []
  const paths = []
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    hits.push(JSON.parse(Buffer.concat(chunks)))
    paths.push(req.url)
    respond(res, hits.length)
  })
  const base = await listen(provider)
  const gateway = createGateway({
    registry, dir, admin: 'translation-only-fixture-'.repeat(2),
    retry: { heartbeatMs: 0, baseDelayMs: 1, maxDelayMs: 2 },
  })
  t.after(async () => {
    await gateway.close()
    provider.closeAllConnections()
    provider.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const root = await listen(gateway.server)
  const edit = (op, data) => registry.edit(op, { revision: registry.revision, ...data })
  const { keyId } = edit('provider', {
    name: 'Test provider', baseUrl: base + '/v1', apiKey: 'qa-provider',
    mode: 'combined', protocol: 'anthropic', keepTurns: 4, ...providerOptions,
  })
  const { token } = edit('reveal', { id: keyId })
  const headers = { authorization: 'Bearer ' + token, ...json }
  const send = async (path, body) => {
    const result = await fetch(root + path, { headers, method: 'POST', body: JSON.stringify(body) })
    const text = await result.text()
    await wait(1)
    const stats = await (await fetch(root + '/stats', { headers })).json()
    return { status: result.status, text, row: stats.activity[0] }
  }
  return { hits, paths, send, registry, edit, dir }
}

const formats = {
  responses: {
    endpoint: 'responses', path: '/v1/responses',
    answer: { status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'pong' }] }] },
  },
  chat: {
    endpoint: 'chat/completions', path: '/v1/chat/completions',
    answer: { choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] },
  },
  anthropic: {
    endpoint: 'messages', path: '/v1/messages',
    answer: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn' },
  },
  google: {
    endpoint: 'google', path: '/v1/models/qa:generateContent',
    answer: { candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }] },
  },
}
const streamReply = {
  responses: event({ type: 'response.completed', response: formats.responses.answer }),
  chat: 'data: {"choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  anthropic: event({ type: 'message_start', message: { role: 'assistant' } }) +
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } }) +
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + event({ type: 'message_stop' }),
  google: 'data: ' + JSON.stringify(formats.google.answer) + '\n\n',
}

for (const [protocol, target] of Object.entries(formats)) {
  test('all four clients use the selected ' + protocol + ' provider over JSON and SSE', async t => {
    let streaming
    const { send, hits, paths } = await fixture(t, res => {
      if (streaming) res.writeHead(200, sse).end(streamReply[protocol])
      else res.writeHead(200, json).end(JSON.stringify(target.answer))
    }, { protocol, endpoints: ['chat/completions'], translateAll: true, model: 'qa' })
    for (const [client, { endpoint }] of Object.entries(formats)) {
      for (streaming of [false, true]) {
        const request = inferenceRequest(endpoint, 'qa', 'ping')
        if (client === 'google') {
          if (streaming) request.path = request.path.replace(':generateContent', ':streamGenerateContent?alt=sse')
        } else request.body.stream = streaming
        const { status, text, row } = await send(request.path, request.body)
        assert.equal(status, 200, text)
        assert.equal(paths.at(-1), protocol === 'google' && streaming
          ? '/v1/models/qa:streamGenerateContent?alt=sse' : target.path)
        const sent = hits.at(-1)
        assert.match(JSON.stringify(sent.input ?? sent.messages ?? sent.contents), /ping/)
        assert.equal(sent.stream, protocol === 'google' ? undefined : streaming)
        assert.equal(row.outcome, 'delivered')
        assert.equal(!!row.translated, client !== protocol)
        if (client !== protocol) assert.deepEqual([row.clientProtocol, row.upstreamProtocol], [client, protocol])
        assert.match(text, /pong/)
        assert.equal(inferenceResult(true, endpoint, text).done, true, client + ' ' + text)
      }
    }
    assert.equal(hits.length, 8)
  })
}

test('optional search is reported on translated calls, never silently dropped when required', async t => {
  const { send, hits, registry, edit } = await fixture(t, res =>
    res.writeHead(200, json).end(JSON.stringify(formats.chat.answer)), {
    protocol: 'chat', translateAll: true, mode: 'relaydesk',
  })
  const tools = [{ type: 'web_search' }, { type: 'function', name: 'lookup', parameters: { type: 'object' } }]
  const body = { model: 'qa', input: 'hello', tools }
  const endpoint = '/v1/responses'
  const result = await send(endpoint, body)
  assert.equal(result.status, 200)
  assert.deepEqual(hits[0].tools.map(tool => tool.function.name), ['lookup'])
  const log = activityReport([result.row], { snapshotAt: 1, exportedAt: 2 })
  assert.ok(log.requests[0].timeline.some(entry => entry.event === 'Optional web search omitted'))
  for (const controls of [
    { tool_choice: 'required' }, { tool_choice: { type: 'web_search' } },
    { tools: [tools[0]] }, { tools: [...tools, { type: 'file_search' }] },
  ]) {
    const rejected = await send(endpoint, { ...body, ...controls })
    assert.equal(rejected.status, 400)
    assert.equal(JSON.parse(rejected.text).error.code, 'unsupported_parameter')
  }
  const [saved] = registry.view().providers
  edit('provider', { ...saved, translateAll: false })
  assert.equal((await send(endpoint, body)).status, 400)
  assert.equal(hits.length, 1)
  edit('provider', { ...saved, protocol: 'responses' })
  const direct = await send(endpoint, body)
  assert.equal(direct.status, 200)
  assert.deepEqual(hits[1], body)
  assert.ok(!direct.row.timeline.some(entry => entry.event === 'Optional web search omitted'))
})

test('conversion survives restart and restores the original permissions when turned off', async t => {
  const { hits, paths, send, registry, edit, dir } = await fixture(t, res => {
    res.writeHead(200, json).end(JSON.stringify(formats.chat.answer))
  }, { protocol: 'native', endpoints: ['chat/completions'], mode: 'relaydesk', model: 'qa' })
  const saved = () => openRegistry(dir, { readOnly: true }).view().providers[0]
  const change = translateAll => edit('provider', { ...registry.view().providers[0], translateAll })
  const codex = () => send('/v1/responses', { input: 'ping' })
  assert.equal(saved().translateAll, false)
  assert.equal((await codex()).status, 404)
  for (const invalid of ['true', null, 1, {}]) assert.throws(() => change(invalid), /true or false/)
  change(true)
  assert.equal(saved().translateAll, true)
  assert.deepEqual(saved().endpoints, ['chat/completions'])
  assert.equal((await send('/v1/responses', [])).status, 400)
  assert.equal((await send('/v1/responses/compact', { input: 'ping' })).status, 404)
  assert.equal((await send('/v1/files', {})).status, 404)
  assert.equal(hits.length, 0)
  assert.equal((await codex()).status, 200)
  assert.equal(hits[0].model, 'qa')
  assert.deepEqual(hits[0].messages, [{ role: 'user', content: 'ping' }])
  for (const endpoint of ['messages', 'google']) {
    const { path, body } = inferenceRequest(endpoint, 'qa', 'ping')
    assert.equal((await send(path, body)).status, 200)
  }
  assert.deepEqual(paths, Array(3).fill('/v1/chat/completions'))
  change(false)
  assert.equal(saved().translateAll, false)
  assert.equal((await codex()).status, 404)
  assert.equal((await send('/v1/messages', {})).status, 404)
  assert.equal(hits.length, 3)
})

test('a single Native Chat endpoint translates Codex Responses to Chat Completions', async t => {
  const { hits, paths, send } = await fixture(t, res => res.writeHead(200, json).end(JSON.stringify({
    id: 'chatcmpl-1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'translated reply' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  })), { protocol: 'native', endpoints: ['chat/completions'], translateAll: true })
  const { status, text, row } = await send('/v1/responses', { model: 'qa', input: 'hello' })
  assert.equal(status, 200, text)
  assert.equal(paths[0], '/v1/chat/completions')
  assert.deepEqual(hits[0].messages, [{ role: 'user', content: 'hello' }])
  assert.equal(JSON.parse(text).output[0].content[0].text, 'translated reply')
  assert.equal(row.clientProtocol, 'responses')
  assert.equal(row.upstreamProtocol, 'chat')
  assert.equal(row.translated, true)
})

test('a single Native Responses endpoint translates Chat Completions in the other direction', async t => {
  const { hits, paths, send } = await fixture(t, res => res.writeHead(200, json).end(JSON.stringify({
    id: 'resp-1',
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'translated reply' }] }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  })), { protocol: 'native', endpoints: ['responses'], translateAll: true })
  const { status, text, row } = await send('/v1/chat/completions', {
    model: 'qa', messages: [{ role: 'user', content: 'hello' }],
  })
  assert.equal(status, 200, text)
  assert.equal(paths[0], '/v1/responses')
  assert.equal(hits[0].input[0].content[0].text, 'hello')
  assert.equal(JSON.parse(text).choices[0].message.content, 'translated reply')
  assert.equal(row.clientProtocol, 'chat')
  assert.equal(row.upstreamProtocol, 'responses')
  assert.equal(row.translated, true)
})

test('native Messages uses original session hints for counters without adding them to any quotation', async t => {
  const { hits, send } = await fixture(t, res => res.writeHead(200, json).end(JSON.stringify({
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
  })))
  const sendFor = async id => {
    const metadata = { user_id: 'client-sess-' + id }
    const result = await send('/v1/messages', { model: 'qa', max_tokens: 16, metadata,
      messages: [{ role: 'user', content: 'Same prompt in two chats' }] })
    assert.equal(result.status, 200)
    assert.deepEqual(hits.at(-1).metadata, metadata)
    assert.ok(!JSON.stringify(result.row).includes(metadata.user_id))
    return result.row.history
  }
  const a = await sendFor('a'.repeat(32))
  const b = await sendFor('b'.repeat(32))
  const again = await sendFor('a'.repeat(32))
  assert.ok(a.session && b.session && a.session !== b.session)
  assert.equal(a.session, again.session)
  assert.deepEqual([a.sessionRequests, b.sessionRequests, again.sessionRequests], [1, 1, 2])
})

test('combined Messages folds visible history and retains recent signed blocks and tool settings', async t => {
  const { hits, send } = await fixture(t, res => res.writeHead(200, json).end(JSON.stringify({
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
  })))
  const messages = Array.from({ length: 7 }, (_, i) => [
    { role: 'user', content: 'question-' + i },
    { role: 'assistant', content: [
      { type: 'redacted_thinking', data: 'opaque-' + i }, { type: 'text', text: 'answer-' + i },
    ] },
  ]).flat()
  const tools = [{ type: 'web_search_20250305', name: 'web_search' }]
  const body = {
    model: 'qa', max_tokens: 2000, thinking: { type: 'enabled', budget_tokens: 1024 }, tools,
    messages: [...messages, { role: 'user', content: 'next' }],
  }
  const { status, text, row } = await send('/v1/messages', body)
  assert.equal(status, 200, text)
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0].tools, tools)
  assert.deepEqual(hits[0].messages.at(-2), messages.at(-1))
  assert.deepEqual(hits[0].thinking, body.thinking)
  assert.doesNotMatch(JSON.stringify(hits[0]), /opaque-0/)
  assert.match(JSON.stringify(hits[0]), /answer-0/)
  assert.doesNotMatch(JSON.stringify(row), /opaque-|question-|answer-/)
})

test('translated stream failures account for split provider usage exactly once before retry', async t => {
  const { hits, send } = await fixture(t, (res, number) => {
    res.writeHead(200, sse)
    res.write(event({ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } }))
    if (number === 1) return res.end(event({
      type: 'error', error: { type: 'overloaded_error', message: 'busy' }, usage: { output_tokens: 3 },
    }))
    res.write(event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }))
    res.write(event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }))
    res.end(event({ type: 'message_stop' }))
  })
  const { status, text, row } = await send('/v1/responses', { model: 'qa', input: 'ok', stream: true })
  assert.equal(status, 200, text)
  assert.equal(hits.length, 2)
  assert.equal(row.tries, 2)
  assert.equal(row.usage.input, 10)
  assert.equal(row.usage.output, 4)
  assert.equal(row.usage.source, 'provider')
  assert.doesNotMatch(text, /busy/)
  assert.match(text, /response.completed/)
})

test('translated HTTP 429 with event framing preserves a terminal session refusal and usage', async t => {
  const { hits, send } = await fixture(t, res => res.writeHead(429, sse).end(event({
    type: 'error', error: { type: 'session_turn_limit_exceeded', message: 'Reached 91 model turns' },
    usage: { input_tokens: 3, output_tokens: 2 },
  })))
  const { status, text, row } = await send('/v1/responses', { model: 'qa', input: 'ok' })
  assert.equal(status, 429)
  assert.equal(hits.length, 1)
  assert.equal(JSON.parse(text).error.code, 'session_turn_limit_exceeded')
  assert.equal(row.reportedTurns, 91)
  assert.equal(row.usage.input, 3)
  assert.equal(row.usage.output, 2)
  assert.equal(row.usage.source, 'provider')
})
