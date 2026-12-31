import { randomUUID } from 'node:crypto'
import { defined, hardRefusal, malformed, record, translateError } from './protocol-common.mjs'

export const identifier = prefix => prefix + '_' + randomUUID().replaceAll('-', '')
export function newAnswer(model) {
  return { id: identifier('resp'), model, created: Math.floor(Date.now() / 1000), blocks: [], usage: {}, finish: 'stop' }
}
export function readMetadata(answer, data) {
  if (!data) return
  const id = data.id ?? data.responseId
  if (typeof id === 'string' && id) answer.id = id
  if (typeof (data.model ?? data.modelVersion) === 'string') answer.model = data.model ?? data.modelVersion
  if (Number.isInteger(data.created_at ?? data.created)) answer.created = data.created_at ?? data.created
  const usage = data.usage ?? data.usageMetadata
  if (!usage) return
  const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughtsTokenCount
  const output = usage.output_tokens ?? usage.completion_tokens ?? (usage.candidatesTokenCount == null ? undefined : usage.candidatesTokenCount + (reasoning ?? 0))
  const cached = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cachedContentTokenCount ?? usage.cache_read_input_tokens
  for (const [key, value] of Object.entries({ input, output, reasoning, cached })) {
    if (Number.isSafeInteger(value) && value >= 0) answer.usage[key] = value
  }
}
export function usageFor({ usage }, client) {
  const { input, output, cached, reasoning } = usage
  if (input == null && output == null) return
  const total = input != null && output != null ? input + output : undefined
  const prompt = cached == null ? undefined : { cached_tokens: cached }
  const completion = reasoning == null ? undefined : { reasoning_tokens: reasoning }
  if (client === 'chat') return defined({ prompt_tokens: input, completion_tokens: output, total_tokens: total, prompt_tokens_details: prompt, completion_tokens_details: completion })
  if (client === 'responses') return defined({ input_tokens: input, output_tokens: output, total_tokens: total, input_tokens_details: prompt, output_tokens_details: completion })
  if (client === 'google') return defined({ promptTokenCount: input, candidatesTokenCount: output == null ? undefined : Math.max(0, output - (reasoning ?? 0)), totalTokenCount: total, cachedContentTokenCount: cached, thoughtsTokenCount: reasoning })
  return defined({ input_tokens: input, output_tokens: output, cache_read_input_tokens: cached })
}
export function finishReason(reason) {
  if (['length', 'max_tokens', 'max_output_tokens', 'model_context_window_exceeded', 'MAX_TOKENS'].includes(reason)) return 'length'
  if (['content_filter', 'refusal', 'SAFETY', 'BLOCKLIST', 'RECITATION', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'LANGUAGE'].includes(reason)) return 'content_filter'
  if (['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'OTHER', 'NO_IMAGE', 'IMAGE_OTHER', 'pause_turn'].includes(reason)) malformed()
  if (['tool_calls', 'tool_use', 'function_call'].includes(reason)) return 'tool_calls'
  return 'stop'
}
export function stopFor(answer, client) {
  const stopped = answer.finish === 'stop' && answer.blocks.some(block => block.kind === 'call') ? 'tool_calls' : answer.finish
  if (client === 'anthropic') return { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens', content_filter: 'refusal' }[stopped]
  if (client === 'google') return { stop: 'STOP', tool_calls: 'STOP', length: 'MAX_TOKENS', content_filter: 'SAFETY' }[stopped]
  return stopped
}
export function textBlock(text = '', id = identifier('msg')) {
  if (typeof text !== 'string') malformed()
  return { kind: 'text', text, id }
}
export function callBlock(id, name, args = '', itemId = identifier('fc')) {
  if (typeof args !== 'string' && !record(args)) malformed()
  if (id != null && typeof id !== 'string') malformed()
  return { kind: 'call', id: id || identifier('call'), name, args: typeof args === 'string' ? args : JSON.stringify(args), itemId }
}
export function callArgs(block) {
  try {
    const args = JSON.parse(block.args || '{}')
    if (record(args)) return args
  } catch { /* Never echo malformed tool arguments in diagnostics. */ }
  malformed()
}
export function responsePart(block) {
  if (block.refusal) return { type: 'refusal', refusal: block.text }
  return { type: 'output_text', text: block.text, annotations: [] }
}
export function responseItem(block, status = 'completed') {
  if (block.kind === 'call') return {
    type: 'function_call', id: block.itemId, call_id: block.id, name: block.name, ...block.binding, arguments: block.args, status,
  }
  return { type: 'message', id: block.id, role: 'assistant', content: status === 'in_progress' ? [] : [responsePart(block)], status }
}
export function anthropicBlock(block) {
  if (block.kind === 'call') return { type: 'tool_use', id: block.id, name: block.name, input: callArgs(block) }
  return { type: 'text', text: block.text }
}
export function googlePart(block) {
  if (block.kind === 'call') return { functionCall: { id: block.id, name: block.name, args: callArgs(block) } }
  return { text: block.text }
}
export function responseBody(answer, running = false) {
  const incomplete = ['length', 'content_filter'].includes(answer.finish)
  const status = running ? 'in_progress' : incomplete ? 'incomplete' : 'completed'
  return {
    id: answer.id, object: 'response', model: answer.model, created_at: answer.created, status,
    error: null, incomplete_details: !running && incomplete ? { reason: answer.finish === 'length' ? 'max_output_tokens' : 'content_filter' } : null,
    output: running ? [] : answer.blocks.map(block => responseItem(block, status)),
    usage: running ? null : usageFor(answer, 'responses') ?? null,
  }
}
// Validate before sending a successful terminal event. An interrupted call may
// end in partial JSON, but should never be presented as ready for execution.
export function validateAnswer(answer) {
  let calls = 0
  for (const block of answer.blocks) {
    if (block.kind !== 'call') continue
    calls++
    if (typeof block.name !== 'string' || !block.name) malformed()
    if (!['length', 'content_filter'].includes(answer.finish)) {
      if (!block.args) malformed()
      callArgs(block)
    }
  }
  if (answer.finish === 'tool_calls' && !calls) malformed()
}
export function encodeAnswer(answer, client) {
  const { blocks, id, model, created } = answer
  validateAnswer(answer)
  const usage = usageFor(answer, client)
  const reason = stopFor(answer, client)
  if (client === 'responses') return responseBody(answer)
  if (client === 'anthropic') return defined({
    id, type: 'message', role: 'assistant', model, content: blocks.map(anthropicBlock), stop_reason: reason, stop_sequence: null, usage,
  })
  if (client === 'google') return defined({
    responseId: id, modelVersion: model,
    candidates: [{ index: 0, content: { role: 'model', parts: blocks.map(googlePart) }, finishReason: reason }], usageMetadata: usage,
  })
  const calls = blocks.filter(b => b.kind === 'call').map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.args } }))
  const text = blocks.filter(b => b.kind === 'text' && !b.refusal).map(b => b.text).join('')
  const refusal = blocks.filter(b => b.refusal).map(b => b.text).join('')
  const message = defined({ role: 'assistant', content: text || null, refusal: refusal || undefined, tool_calls: calls.length ? calls : undefined })
  return defined({ id, object: 'chat.completion', model, created, choices: [{ index: 0, message, finish_reason: reason }], usage })
}

export function decodeAnswer(upstream, data, model) {
  const answer = newAnswer(model)
  readMetadata(answer, data)
  const blocks = answer.blocks
  const addText = (text, id, refusal) => {
    if (typeof text !== 'string') malformed()
    const block = textBlock(text, id)
    if (refusal) block.refusal = true
    blocks.push(block)
  }
  if (upstream === 'chat') {
    const choice = data?.choices?.[0]
    const message = choice?.message
    if (!record(message) || data.choices.length !== 1 || message.audio || message.function_call) malformed()
    if (typeof message.content === 'string') {
      if (message.content || !message.tool_calls?.length) addText(message.content)
    }
    else if (message.content != null) {
      if (!Array.isArray(message.content)) malformed()
      for (const part of message.content) {
        if (part?.type === 'text') addText(part.text)
        else if (part?.type !== 'reasoning') malformed()
      }
    }
    if (message.refusal) addText(message.refusal, undefined, true)
    if (message.tool_calls != null && !Array.isArray(message.tool_calls)) malformed()
    for (const call of message.tool_calls ?? []) blocks.push(callBlock(call?.id, call?.function?.name, call?.function?.arguments))
    answer.finish = finishReason(choice.finish_reason)
  } else if (upstream === 'responses') {
    if (!Array.isArray(data?.output)) malformed()
    for (const item of data.output) {
      if (item?.type === 'reasoning') continue
      if (item?.type === 'function_call') blocks.push(callBlock(item.call_id, item.name, item.arguments, item.id))
      else if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text') addText(part.text, item.id)
          else if (part?.type === 'refusal') addText(part.refusal, item.id, true)
          else malformed()
        }
      } else malformed()
    }
    if (data.status === 'incomplete') answer.finish = data.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length'
    else if (data.status && data.status !== 'completed') malformed()
  } else if (upstream === 'anthropic') {
    if (!Array.isArray(data?.content)) malformed()
    for (const part of data.content) {
      if (part?.type === 'text') addText(part.text)
      else if (part?.type === 'tool_use') blocks.push(callBlock(part.id, part.name, part.input ?? {}))
      else if (!['thinking', 'redacted_thinking'].includes(part?.type)) malformed()
    }
    answer.finish = finishReason(data.stop_reason)
  } else {
    if (data?.promptFeedback?.blockReason) answer.finish = 'content_filter'
    else {
      const candidate = data?.candidates?.[0]
      if (!candidate || data.candidates.length !== 1) malformed()
      if (candidate.content && !Array.isArray(candidate.content?.parts)) malformed()
      for (const part of candidate.content?.parts ?? []) {
        if (part?.thought === true) continue
        if (typeof part?.text === 'string') addText(part.text)
        else if (part?.functionCall) {
          const { id, name, args } = part.functionCall
          blocks.push(callBlock(id, name, args ?? {}))
        } else malformed()
      }
      answer.finish = finishReason(candidate.finishReason)
    }
  }
  if (!blocks.length && answer.finish === 'stop') malformed()
  return answer
}

export function translateJson(client, upstream, model, data, status = 200, bindings) {
  if (status >= 400 || data?.error || data?.response?.error || data?.type === 'error' ||
      ['failed', 'cancelled'].includes(data?.status) || hardRefusal(data))
    return translateError(client, data, status)
  const answer = decodeAnswer(upstream, data, model)
  if (bindings) for (const block of answer.blocks) if (block.kind === 'call') block.binding = bindings.get(block.name)
  return encodeAnswer(answer, client)
}
