import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalizeClient, detectProtocol, googleModel, prepareProtocol, protocolHeaders,
  ProtocolError, streamRequested,
} from '../src/protocol.mjs'

const urls = {
  chat: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages',
  google: '/v1beta/models/client-model:generateContent?key=local-only',
}
const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
const parameters = { city: 'Zürich' }
const args = JSON.stringify(parameters)
const examples = {
  chat: {
    model: 'client-model', max_completion_tokens: 100, temperature: 0,
    messages: [
      { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: args } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny.' },
    ],
    tools: [{ type: 'function', function: { name: 'weather', parameters: schema } }],
    tool_choice: { type: 'function', function: { name: 'weather' } },
  },
  responses: {
    model: 'client-model', instructions: 'Be brief.', max_output_tokens: 100, temperature: 0,
    input: [
      { role: 'user', content: 'Weather?' },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: args },
      { type: 'function_call_output', call_id: 'call_1', output: 'Sunny.' },
    ],
    tools: [{ type: 'function', name: 'weather', parameters: schema }],
    tool_choice: { type: 'function', name: 'weather' },
  },
  anthropic: {
    model: 'client-model', system: [{ type: 'text', text: 'Be brief.' }], max_tokens: 100, temperature: 0,
    messages: [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'weather', input: parameters }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny.' }] },
    ],
    tools: [{ name: 'weather', input_schema: schema }], tool_choice: { type: 'tool', name: 'weather' },
  },
  google: {
    systemInstruction: { parts: [{ text: 'Be brief.' }] }, generationConfig: { maxOutputTokens: 100, temperature: 0 },
    contents: [
      { role: 'user', parts: [{ text: 'Weather?' }] },
      { role: 'model', parts: [{ functionCall: { name: 'weather', id: 'call_1', args: parameters } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'weather', id: 'call_1', response: { output: 'Sunny.' } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'weather', parametersJsonSchema: schema }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['weather'] } },
  },
}
const outputs = {
  responses: {
    id: 'resp_1', output: [
      { type: 'reasoning', encrypted_content: 'private', summary: [{ text: 'private' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'OK' }] },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: args },
    ], usage: { input_tokens: 9, output_tokens: 5 },
  },
  chat: {
    choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: 'OK', reasoning_content: 'private',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: args } }],
    } }], usage: { prompt_tokens: 9, completion_tokens: 5 },
  },
  anthropic: {
    content: [
      { type: 'thinking', thinking: 'private', signature: 'private' },
      { type: 'text', text: 'OK' }, { type: 'tool_use', id: 'call_1', name: 'weather', input: parameters },
    ], stop_reason: 'tool_use', usage: { input_tokens: 9, output_tokens: 5 },
  },
  google: {
    candidates: [{ content: { parts: [
      { text: 'private', thought: true }, { text: 'OK' }, { functionCall: { id: 'call_1', name: 'weather', args: parameters } },
    ] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 5 },
  },
}
const plan = (client, protocol, body = examples[client], extra) => prepareProtocol({
  url: urls[client], body, provider: { protocol, apiKey: 'upstream-only' }, model: 'mapped-model', ...extra,
})

test('only recognized inference paths are routed, and client API keys never reach the provider', () => {
  assert.equal(detectProtocol('/v1/responses/?x=1'), 'responses')
  assert.equal(detectProtocol('/v1/responses/compact'), null)
  assert.equal(detectProtocol('/v1/models'), null)
  assert.equal(detectProtocol('/v1/models/../x:generateContent'), null)
  const google = '/v1beta/models/model-1.2:streamGenerateContent?key=secret'
  assert.equal(googleModel(google), 'model-1.2')
  assert.equal(streamRequested(google), true)
  assert.equal(streamRequested(urls.google), false)
  assert.equal(plan('google', 'google', undefined, { url: google }).url, '/v1/models/mapped-model:streamGenerateContent?alt=sse')
  assert.throws(() => plan('google', 'google', undefined, { model: '../model' }), ProtocolError)
  assert.deepEqual(protocolHeaders('anthropic', 'k'), { 'x-api-key': 'k', 'anthropic-version': '2023-06-01' })
  assert.deepEqual(protocolHeaders('google', 'k'), { 'x-goog-api-key': 'k' })
  assert.deepEqual(protocolHeaders('responses', 'k'), { authorization: 'Bearer k' })
  const native = plan('responses', 'native', undefined, { model: 'client-model', url: '/v1/responses?x=1&%6Bey=secret&x=2&KEY=secret' })
  assert.equal(native.url, '/v1/responses?x=1&x=2')
  assert.equal(native.body, examples.responses)
  assert.throws(() => plan('anthropic', 'native'), ProtocolError)
})

for (const client of Object.keys(urls)) {
  for (const upstream of Object.keys(urls)) {
    test(client + ' client via ' + upstream + ' preserves instructions, function exchange, schema and usage', () => {
      const original = structuredClone(examples[client])
      const prepared = plan(client, upstream)
      const body = prepared.body
      assert.equal(prepared.client, client)
      assert.equal(prepared.upstream, upstream)
      assert.equal(prepared.translated, client !== upstream)
      assert.equal(prepared.url, upstream === 'google' ? '/v1/models/mapped-model:generateContent' : urls[upstream])
      assert.deepEqual(examples[client], original)
      if (upstream !== 'google') assert.equal(body.model, 'mapped-model')
      const serialized = JSON.stringify(body)
      for (const text of ['Be brief.', 'Weather?', 'Sunny.', 'Zürich', 'call_1', 'weather']) assert.ok(serialized.includes(text), text)
      assert.ok(serialized.includes(JSON.stringify(schema)))
      assert.equal(body.generationConfig?.temperature ?? body.temperature, 0)
      assert.equal(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens, 100)
      if (upstream === 'chat') assert.equal(body.messages.at(-1).tool_call_id, 'call_1')
      if (upstream === 'anthropic') assert.equal(body.messages.at(-1).content[0].tool_use_id, 'call_1')
      if (upstream === 'google') assert.equal(body.contents.at(-1).parts[0].functionResponse.name, 'weather')
      if (upstream === 'responses') assert.equal(body.input.at(-1).call_id, 'call_1')
      const output = prepared.json(outputs[upstream], 200)
      if (client === upstream) return assert.equal(output, outputs[upstream])
      assert.doesNotMatch(JSON.stringify(output), /private/)
      if (client === 'chat') {
        assert.equal(output.choices[0].message.content, 'OK')
        assert.equal(output.choices[0].message.tool_calls[0].function.arguments, args)
        assert.equal(output.choices[0].finish_reason, 'tool_calls')
        assert.equal(output.usage.total_tokens, 14)
      } else if (client === 'responses') {
        assert.equal(output.output[0].content[0].text, 'OK')
        assert.equal(output.output[1].arguments, args)
        assert.equal(output.output[1].call_id, 'call_1')
        assert.equal(output.usage.total_tokens, 14)
      } else if (client === 'anthropic') {
        assert.equal(output.content[0].text, 'OK')
        assert.deepEqual(output.content[1].input, parameters)
        assert.equal(output.stop_reason, 'tool_use')
        assert.equal(output.usage.input_tokens, 9)
      } else {
        assert.equal(output.candidates[0].content.parts[0].text, 'OK')
        assert.deepEqual(output.candidates[0].content.parts[1].functionCall.args, parameters)
        assert.equal(output.usageMetadata.totalTokenCount, 14)
      }
    })
  }
}

test('canonicalized Messages and Google bodies can pass through history before delivery', () => {
  for (const client of ['anthropic', 'google']) {
    const body = canonicalizeClient({ body: examples[client], url: urls[client] })
    assert.equal(body.input[1].type, 'function_call')
    assert.equal(body.input[2].type, 'function_call_output')
    assert.equal(body.instructions, 'Be brief.')
    body.input[0].content[0].text = 'folded history'
    const prepared = plan(client, 'chat', body, { source: 'responses' })
    assert.equal(prepared.body.messages[1].content, 'folded history')
  }
})

test('text formatting and inline media survive translation while opaque reasoning is omitted', () => {
  const body = {
    model: 'client-model', instructions: 'rules', text: { format: { type: 'json_schema', name: 'weather', schema, strict: true } },
    input: [
      { type: 'reasoning', encrypted_content: 'private', summary: [{ text: 'private' }] },
      { role: 'developer', content: 'guide' },
      { role: 'user', content: [{ type: 'input_text', text: 'check' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ],
  }
  const chat = plan('responses', 'chat', body).body
  assert.equal(chat.messages[1].role, 'developer')
  assert.equal(chat.messages[2].content[1].image_url.url, 'data:image/png;base64,AAAA')
  assert.deepEqual(chat.response_format.json_schema.schema, schema)
  const anthropic = plan('responses', 'anthropic', body).body
  assert.equal(anthropic.system, 'rules\n\nguide')
  assert.equal(anthropic.messages[0].content[1].source.media_type, 'image/png')
  assert.deepEqual(anthropic.output_config.format.schema, schema)
  const google = plan('responses', 'google', body).body
  assert.deepEqual(google.contents[0].parts[1].inlineData, { mimeType: 'image/png', data: 'AAAA' })
  assert.deepEqual(google.generationConfig.responseJsonSchema, schema)
  assert.doesNotMatch(JSON.stringify([chat, anthropic, google]), /private/)
})

test('unsupported or malformed inputs are rejected before delivery without echoing content', () => {
  for (const request of [
    { input: [{ role: 'user', content: [{ type: 'input_audio', data: 'secret' }] }] },
    { input: [{ type: 'item_reference', id: 'secret' }] },
    { input: 'x', previous_response_id: 'secret' },
    { input: 'x', tools: [{ type: 'web_search' }] },
    { input: [{ type: 'function_call', name: 'fn', arguments: 'secret', call_id: 'foo' }] },
    { input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'secret' }] }] },
  ]) {
    assert.throws(() => plan('responses', 'anthropic', request), err => err instanceof ProtocolError && err.status === 400 && !/secret/.test(err.message))
  }
  assert.throws(() => plan('chat', 'responses', { n: 3, messages: [] }), ProtocolError)
  assert.throws(() => plan('anthropic', 'google').json({ candidates: [] }), { status: 502 })
})

test('provider failures remain errors in each target envelope and truncated output stays incomplete', () => {
  const failure = { error: { status: 'RESOURCE_EXHAUSTED', code: 429, message: 'limited' } }
  assert.equal(plan('anthropic', 'google').json(failure, 429).error.type, 'rate_limit_error')
  assert.equal(plan('responses', 'google').json(failure, 429).error.code, 'rate_limit_exceeded')
  assert.equal(plan('google', 'chat').json({ error: { code: 'invalid_api_key' } }, 401).error.status, 'UNAUTHENTICATED')
  const result = plan('responses', 'anthropic').json({ content: [{ type: 'text', text: 'short' }], stop_reason: 'max_tokens' })
  assert.equal(result.status, 'incomplete')
  assert.equal(result.incomplete_details.reason, 'max_output_tokens')
})

test('folding native signed Messages or Google turns preserves settings and hidden blocks only on retained turns', async () => {
  const { foldExcessModelTurns } = await import('../src/session-adapter.cjs')
  for (const client of ['anthropic', 'google']) {
    const body = structuredClone(examples[client])
    const google = client === 'google'
    const rows = google ? body.contents : body.messages
    if (google) {
      rows[1].parts[0].thoughtSignature = 'PRIVATE_SIGNED_CALL'
      body.safetySettings = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
      body.generationConfig.thinkingConfig = { thinkingBudget: 800 }
    } else {
      rows[1].content.unshift({ type: 'thinking', thinking: 'PRIVATE_THOUGHT', signature: 'PRIVATE_SIGNED_CALL' })
      rows[2].content[0].is_error = true
      body.thinking = { type: 'enabled', budget_tokens: 1500 }
      body.tools[0].cache_control = { type: 'ephemeral' }
    }
    const recent = structuredClone(rows)
    const prefix = Array.from({ length: 7 }, (_, i) => google ? [
      { role: 'user', parts: [{ text: 'question-' + i }] },
      { role: 'model', parts: [{ text: 'answer-' + i, thoughtSignature: 'PRIVATE_OLD_' + i }] },
    ] : [
      { role: 'user', content: 'question-' + i },
      { role: 'assistant', content: [
        { type: 'redacted_thinking', data: 'PRIVATE_OLD_' + i }, { type: 'text', text: 'answer-' + i },
      ] },
    ]).flat()
    rows.unshift(...prefix)
    const canonical = canonicalizeClient({ url: urls[client], body, native: true, model: 'mapped-model' })
    assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/)
    const folded = foldExcessModelTurns(canonical, 4)
    assert.ok(folded.folded > 0)
    const prepared = plan(client, client, folded.body, { source: 'responses' }).body
    assert.deepEqual((google ? prepared.contents : prepared.messages).slice(-3), recent)
    assert.deepEqual(prepared.tools, body.tools)
    assert.deepEqual(prepared.thinking, body.thinking)
    assert.deepEqual(prepared.safetySettings, body.safetySettings)
    assert.deepEqual(prepared.generationConfig, body.generationConfig)
    assert.doesNotMatch(JSON.stringify(prepared), /PRIVATE_OLD_0/)
    assert.match(JSON.stringify(prepared), /answer-0/)
    assert.throws(() => plan(client, 'chat', folded.body, { source: 'responses' }), ProtocolError)
  }
})

test('reasoning levels map in both directions without changing structured output or a disabled setting', () => {
  const base = { input: 'review', text: { format: { type: 'json_schema', name: 'review', schema } } }
  for (const [effort, messages, google] of [
    ['minimal', 'low', 'MINIMAL'], ['high', 'high', 'HIGH'], ['xhigh', 'max', 'HIGH'],
  ]) {
    const request = { ...base, reasoning: { effort } }
    const anth = plan('responses', 'anthropic', request).body
    const gemini = plan('responses', 'google', request).body
    assert.equal(anth.output_config.effort, messages)
    assert.deepEqual(anth.output_config.format.schema, schema)
    assert.equal(gemini.generationConfig.thinkingConfig.thinkingLevel, google)
    assert.deepEqual(gemini.generationConfig.responseJsonSchema, schema)
  }
  const disabled = { ...base, reasoning: { effort: 'none' } }
  assert.deepEqual(plan('responses', 'anthropic', disabled).body.thinking, { type: 'disabled' })
  assert.deepEqual(plan('responses', 'google', disabled).body.generationConfig.thinkingConfig, { thinkingBudget: 0 })
  const anth = { ...examples.anthropic, output_config: { effort: 'max' } }
  assert.equal(plan('anthropic', 'chat', anth).body.reasoning_effort, 'xhigh')
  const google = { ...examples.google, generationConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } } }
  assert.equal(plan('google', 'responses', google).body.reasoning.effort, 'medium')
  google.generationConfig.thinkingConfig = { thinkingBudget: 0 }
  assert.equal(plan('google', 'chat', google).body.reasoning_effort, 'none')
  google.generationConfig.thinkingConfig = { thinkingBudget: 4096 }
  assert.throws(() => plan('google', 'chat', google), { code: 'unsupported_parameter' })
  assert.throws(() => plan('anthropic', 'chat', { ...anth, thinking: { type: 'enabled', budget_tokens: 4096 } }), { code: 'unsupported_parameter' })
})

test('Google OpenAPI schemas become JSON Schema and JSON Schema input is preserved exactly', () => {
  const spec = {
    type: 'OBJECT', propertyOrdering: ['children', 'label'], required: ['children'],
    properties: {
      label: { type: 'STRING', nullable: true },
      children: { type: 'ARRAY', items: { type: 'INTEGER' } },
    },
  }
  const body = {
    ...examples.google, generationConfig: { responseMimeType: 'application/json', responseSchema: spec },
    tools: [{ functionDeclarations: [{ name: 'weather', parameters: spec }] }],
  }
  const out = plan('google', 'chat', body).body
  const expected = {
    type: 'object', required: ['children'], properties: {
      children: { type: 'array', items: { type: 'integer' } },
      label: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    },
  }
  assert.deepEqual(out.response_format.json_schema.schema, expected)
  assert.deepEqual(out.tools[0].function.parameters, expected)
  assert.deepEqual(Object.keys(out.tools[0].function.parameters.properties), ['children', 'label'])
  assert.equal(spec.type, 'OBJECT')
  assert.deepEqual(plan('google', 'responses', {
    ...examples.google, generationConfig: { responseJsonSchema: schema },
  }).body.text.format.schema, schema)
})

test('provider-specific controls are rejected explicitly instead of discarded or converted to chat text', () => {
  for (const options of [{ logprobs: true }, { prediction: { type: 'content', content: 'private' } }, { seed: 8 }]) {
    assert.throws(() => plan('chat', 'responses', { ...examples.chat, ...options }), { code: 'unsupported_parameter' })
  }
  assert.throws(() => plan('responses', 'chat', { input: 'x', max_tool_calls: 1 }), { code: 'unsupported_parameter' })
  assert.throws(() => plan('responses', 'chat', { input: 'x', include: ['file_search_call.results'] }), { code: 'unsupported_parameter' })
  assert.throws(() => plan('google', 'chat', { contents: [null] }), { code: 'invalid_request_error' })
  const { messages } = plan('responses', 'chat', { input: ['hello', { role: 'assistant', content: 'hi' }, 'next'] }).body
  assert.deepEqual(messages.map(m => m.content), ['hello', 'hi', 'next'])
})

test('folding before translation cannot bypass unsupported target settings', () => {
  const body = { ...examples.anthropic, stop_sequences: ['END'] }
  const canonical = canonicalizeClient({ body, url: urls.anthropic, model: 'mapped-model' })
  assert.throws(() => plan('anthropic', 'responses', canonical, { source: 'responses' }), { code: 'unsupported_parameter' })
  const withoutStops = plan('anthropic', 'responses', { ...canonical, stop: [] }, { source: 'responses' })
  assert.equal('stop' in withoutStops.body, false)
})
