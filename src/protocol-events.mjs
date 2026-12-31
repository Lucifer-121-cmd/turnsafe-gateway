import { errorCause, frames, parseEvent, Pushback, sessionLimit } from './stream.mjs'
import { extractInputTokens, extractUsage } from './usage.mjs'
import { providerReport } from './reasoning.mjs'
import { defined, hardRefusal, malformed, translateError } from './protocol-common.mjs'
import {
  callBlock, finishReason, googlePart, newAnswer, readMetadata, responseBody,
  responseItem, responsePart, stopFor, textBlock, usageFor, validateAnswer,
} from './protocol-output.mjs'

function frame(data, event) {
  return Buffer.from((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n')
}

// All four wire protocols share a small ordered list of visible output blocks.
// A source can send deltas, a final snapshot, or both. Keep the accumulated
// value to reconcile snapshots without re-emitting content or dropping bytes.
function streamWriter(client, answer, bindings) {
  const byKey = new Map()
  let started = false, sequence = 0, calls = 0, bytes = 0, active = null
  const response = (type, fields) => frame({ type, sequence_number: sequence++, ...fields }, type)
  const anthropic = (type, fields) => frame({ type, ...fields }, type)
  const chat = (delta, finish_reason = null) => frame({
    id: answer.id, object: 'chat.completion.chunk', created: answer.created, model: answer.model,
    choices: [{ index: 0, delta, finish_reason }],
  })
  const google = (parts, finishReason, usageMetadata) => frame({
    responseId: answer.id, modelVersion: answer.model,
    candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }], usageMetadata,
  })
  function* start() {
    if (started) return
    started = true
    if (client === 'chat') yield chat({ role: 'assistant' })
    if (client === 'responses') {
      yield response('response.created', { response: responseBody(answer, true) })
      yield response('response.in_progress', { response: responseBody(answer, true) })
    }
    if (client === 'anthropic') yield anthropic('message_start', { message: {
      id: answer.id, type: 'message', model: answer.model, role: 'assistant', content: [],
      stop_reason: null, stop_sequence: null, usage: defined({ input_tokens: answer.usage.input, output_tokens: 0 }),
    } })
  }
  function* open(block) {
    if (block.open || (block.kind === 'call' && !block.name)) return
    // Messages has a single active content block. Parallel tool deltas from
    // Chat are accumulated separately and emitted serially at the boundary.
    if (client === 'anthropic' && active && active !== block) return
    block.open = true
    const index = block.index
    if (client === 'responses') {
      const item = responseItem(block, 'in_progress')
      if (block.kind === 'call') item.arguments = ''
      yield response('response.output_item.added', { output_index: index, item })
      if (block.kind === 'text') yield response('response.content_part.added', {
        output_index: index, item_id: block.id, content_index: 0, part: responsePart({ ...block, text: '' }),
      })
    }
    if (client === 'anthropic') {
      active = block
      const content_block = block.kind === 'call'
        ? { type: 'tool_use', name: block.name, id: block.id, input: {} }
        : { type: 'text', text: '' }
      yield anthropic('content_block_start', { index, content_block })
    }
    if (client === 'chat' && block.kind === 'call') yield chat({
      tool_calls: [{ index: block.callIndex, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }],
    })
  }
  function* emit(block, delta) {
    if (!delta || !block.open) return
    const call = block.kind === 'call'
    if (client === 'chat') {
      if (call) yield chat({ tool_calls: [{ index: block.callIndex, function: { arguments: delta } }] })
      else yield chat(block.refusal ? { refusal: delta } : { content: delta })
    } else if (client === 'responses') {
      const fields = { output_index: block.index, item_id: call ? block.itemId : block.id, delta }
      if (call) yield response('response.function_call_arguments.delta', fields)
      else yield response(block.refusal ? 'response.refusal.delta' : 'response.output_text.delta', { ...fields, content_index: 0 })
    } else if (client === 'anthropic') {
      yield anthropic('content_block_delta', {
        index: block.index,
        delta: call ? { type: 'input_json_delta', partial_json: delta } : { type: 'text_delta', text: delta },
      })
    } else if (!call) yield google([{ text: delta }])
  }
  function* close(block) {
    if (block.closed) return
    if (block.kind === 'call' && !block.name) malformed()
    if (!block.open) {
      yield* open(block)
      yield* emit(block, block.kind === 'call' ? block.args : block.text)
    }
    const index = block.index
    if (client === 'anthropic') {
      yield anthropic('content_block_stop', { index })
      active = null
    } else if (client === 'responses') {
      const fields = { output_index: index, item_id: block.kind === 'call' ? block.itemId : block.id }
      if (block.kind === 'call') yield response('response.function_call_arguments.done', { ...fields, name: block.name, ...block.binding, arguments: block.args })
      else {
        fields.content_index = 0
        if (block.refusal) yield response('response.refusal.done', { ...fields, refusal: block.text })
        else yield response('response.output_text.done', { ...fields, text: block.text })
        yield response('response.content_part.done', { ...fields, part: responsePart(block) })
      }
      const status = ['length', 'content_filter'].includes(answer.finish) ? 'incomplete' : 'completed'
      yield response('response.output_item.done', { output_index: index, item: responseItem(block, status) })
    } else if (client === 'google' && block.kind === 'call') yield google([googlePart(block)])
    block.closed = true
  }
  function* append(key, delta, { call, id, name, itemId, snapshot, refusal } = {}) {
    if (typeof delta !== 'string') malformed()
    let block = byKey.get(key)
    if (!block) {
      if (!call && !delta) return
      if (byKey.size >= 4096) throw new RangeError('Too many output blocks')
      if (active?.kind === 'text') yield* close(active)
      block = call ? callBlock(id, name, '', itemId) : textBlock('', itemId)
      if (call) block.callIndex = calls++
      if (refusal) block.refusal = true
      block.index = answer.blocks.length
      answer.blocks.push(block)
      byKey.set(key, block)
    }
    if (!!call !== (block.kind === 'call')) malformed()
    if (call && block.open && ((id && block.id !== id) || (name && block.name !== name))) malformed()
    if (call && !block.open) {
      if (name) block.name = name
      if (id) block.id = id
      if (bindings) block.binding = bindings.get(block.name)
    }
    const field = call ? 'args' : 'text'
    if (snapshot) {
      if (!delta || delta === block[field]) return
      if (!delta.startsWith(block[field])) malformed()
      delta = delta.slice(block[field].length)
    }
    if (block.closed && delta) malformed()
    bytes += Buffer.byteLength(delta)
    if (bytes > 12 * 1024 * 1024) throw new RangeError('Oversized translated answer')
    block[field] += delta
    yield* start()
    const wasOpen = block.open
    yield* open(block)
    yield* emit(block, wasOpen ? delta : block[field])
  }
  function* finish() {
    if (!answer.blocks.length && answer.finish === 'stop') throw new Pushback('stream')
    validateAnswer(answer)
    yield* start()
    for (const block of answer.blocks) yield* close(block)
    const reason = stopFor(answer, client)
    const usage = usageFor(answer, client)
    if (client === 'responses') {
      const body = responseBody(answer)
      yield response('response.' + body.status, { response: body })
    } else if (client === 'anthropic') {
      yield anthropic('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage })
      yield anthropic('message_stop', {})
    } else if (client === 'google') yield google([], reason, usage)
    else {
      yield chat({}, reason)
      if (usage) yield frame({ id: answer.id, object: 'chat.completion.chunk', created: answer.created, model: answer.model, choices: [], usage })
      yield Buffer.from('data: [DONE]\n\n')
    }
  }
  return { append, finish, started: () => started, find: key => byKey.get(key) }
}

function* responseSnapshot(writer, item, index) {
  if (item?.type === 'reasoning') return
  if (item?.type === 'function_call') {
    yield* writer.append('call:' + index, item.arguments ?? '', {
      call: true, id: item.call_id, name: item.name, itemId: item.id, snapshot: true,
    })
  } else if (item?.type === 'message' && Array.isArray(item.content)) {
    for (const [i, part] of item.content.entries()) {
      if (!['output_text', 'refusal'].includes(part?.type)) malformed()
      yield* writer.append(index + ':' + i, part.text ?? part.refusal ?? '', { snapshot: true, refusal: part.type === 'refusal' })
    }
  } else malformed()
}
function* responsesChunk(writer, value, type) {
  const index = value.output_index ?? 0
  const callKey = 'call:' + index
  const textKey = index + ':' + (value.content_index ?? 0)
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    yield* responseSnapshot(writer, value.item, index)
  } else if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
    yield* writer.append(callKey, value.delta ?? value.arguments ?? '', {
      call: true, id: value.call_id, name: value.name, itemId: value.item_id, snapshot: type.endsWith('.done'),
    })
  } else if (['response.output_text.delta', 'response.output_text.done', 'response.refusal.delta', 'response.refusal.done'].includes(type)) {
    yield* writer.append(textKey, value.delta ?? value.text ?? value.refusal, {
      itemId: value.item_id, snapshot: type.endsWith('.done'), refusal: type.startsWith('response.refusal.'),
    })
  } else if (type === 'response.content_part.done') {
    const part = value.part
    if (part?.type === 'output_text' || part?.type === 'refusal') {
      yield* writer.append(textKey, part.text ?? part.refusal, { snapshot: true, refusal: part.type === 'refusal' })
    }
  }
}
function* chatChunk(writer, value) {
  if (value.choices == null && value.usage) return
  if (!Array.isArray(value.choices) || value.choices.length > 1) malformed()
  const delta = value.choices[0]?.delta
  if (Array.isArray(delta?.content)) {
    for (const part of delta.content) {
      if (part?.type === 'text') yield* writer.append('text', part.text)
      else if (part?.type !== 'reasoning') malformed()
    }
  } else if (delta?.content) yield* writer.append('text', delta.content)
  if (delta?.refusal) yield* writer.append('refusal', delta.refusal, { refusal: true })
  if (delta?.audio || delta?.function_call) malformed()
  if (delta?.tool_calls && !Array.isArray(delta.tool_calls)) malformed()
  for (const call of delta?.tool_calls ?? []) {
    if (!call || (call.type && call.type !== 'function')) malformed()
    yield* writer.append('call:' + (call.index ?? 0), call.function?.arguments ?? '', {
      call: true, id: call.id, name: call.function?.name,
    })
  }
}
function* anthropicChunk(writer, value, type) {
  const index = value.index ?? 0
  if (type === 'content_block_start') {
    const block = value.content_block
    if (block?.type === 'text') yield* writer.append(index, block.text ?? '')
    else if (block?.type === 'tool_use') {
      const args = block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : ''
      yield* writer.append(index, args, { call: true, id: block.id, name: block.name })
    } else if (!['thinking', 'redacted_thinking'].includes(block?.type)) malformed()
  } else if (type === 'content_block_delta') {
    const delta = value.delta
    if (delta?.type === 'text_delta') yield* writer.append(index, delta.text)
    else if (delta?.type === 'input_json_delta') yield* writer.append(index, delta.partial_json, { call: true })
    else if (!['thinking_delta', 'signature_delta', 'citations_delta'].includes(delta?.type)) malformed()
  } else if (type === 'content_block_stop') {
    const block = writer.find(index)
    if (block?.kind === 'call' && !block.args) yield* writer.append(index, '{}', { call: true })
  }
}
function* googleChunk(writer, value, answer) {
  if (value.candidates?.length > 1) malformed()
  const parts = value.candidates?.[0]?.content?.parts ?? []
  if (!Array.isArray(parts)) malformed()
  for (const part of parts) {
    if (part?.thought === true) continue
    if (typeof part?.text === 'string') {
      const latest = answer.blocks.at(-1)
      const index = latest?.kind === 'text' ? latest.index : answer.blocks.length
      yield* writer.append(index, part.text)
    } else if (part?.functionCall) {
      const { id, name, args } = part.functionCall
      yield* writer.append(answer.blocks.length, JSON.stringify(args ?? {}), { call: true, name, id })
    } else malformed()
  }
}

// Observe provider usage before translating or rejecting an event. Some client
// error envelopes have no usage field, and an interrupted turn can still be
// billed. The source counters are cumulative snapshots, never deltas.
function usageReporter(upstream, callback) {
  if (!callback) return
  let input, previous
  return (value, type) => {
    const data = type === 'message_start' ? value?.message : value
    input = extractInputTokens(data) ?? input
    // Messages includes a provisional token count in the opening snapshot.
    if (upstream === 'anthropic' && type === 'message_start') return
    const usage = data?.response?.usage ?? data?.usage ?? data?.completion?.usage ?? data?.error?.usage
    const current = extractUsage(data) ?? (usage && extractUsage({ usage: { input_tokens: input, ...usage } }))
    if (!current || (current.input === previous?.input && current.output === previous?.output)) return
    previous = current
    callback(current)
  }
}

export async function* translateEvents(client, upstream, model, readable, onUpstreamUsage, bindings, onUpstreamReport) {
  const reportUsage = usageReporter(upstream, onUpstreamUsage)
  const answer = newAnswer(model)
  const writer = streamWriter(client, answer, bindings)
  let finished = false
  try {
    for await (const chunk of frames(readable)) {
      const { text, event, value } = parseEvent(chunk)
      if ((!text && event !== 'error') || event === 'ping') continue
      if (text === '[DONE]') {
        if (upstream === 'chat' && writer.started()) finished = true
        break
      }
      const type = value?.type || event
      reportUsage?.(value, type)
      // Only the original stream can establish a provider-reported effort.
      // The translated response may omit the source's diagnostic fields.
      if (onUpstreamReport) {
        const report = providerReport(value?.response ?? (type === 'message_start' ? value?.message : value))
        if (report) onUpstreamReport(report)
      }
      const failed = ['error', 'response.error', 'response.failed', 'response.cancelled']
      if (value?.error || value?.response?.error || failed.includes(type) || failed.includes(event) ||
          sessionLimit(value) || hardRefusal(value) || errorCause({ code: value?.code, type })) {
        const error = translateError(client, value ?? { type })
        if (client === 'responses') Object.assign(error, { type: 'error', code: error.error.code, message: error.error.message })
        yield frame(error, client === 'google' || client === 'chat' ? undefined : 'error')
        return
      }
      if (!value || typeof value !== 'object') throw new Pushback('stream')
      const data = value.response ?? (type === 'message_start' ? value.message : value)
      const id = answer.id
      readMetadata(answer, data)
      // A start frame's provisional output count cannot confirm the final bill.
      if (type === 'message_start') delete answer.usage.output
      if (writer.started()) answer.id = id
      if (upstream === 'chat') {
        yield* chatChunk(writer, value)
        const reason = value.choices?.[0]?.finish_reason
        if (reason) {
          answer.finish = finishReason(reason)
          // A separate usage-only chunk commonly follows the finish reason.
          finished = true
        }
      } else if (upstream === 'responses') {
        yield* responsesChunk(writer, value, type)
        if (['response.completed', 'response.incomplete', 'response.done'].includes(type)) {
          if (data.output && !Array.isArray(data.output)) malformed()
          for (const [index, item] of (data.output ?? []).entries()) yield* responseSnapshot(writer, item, index)
          if (type === 'response.incomplete' || data.status === 'incomplete') {
            answer.finish = data.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length'
          } else if (data.status && data.status !== 'completed') malformed()
          finished = true
          break
        }
      } else if (upstream === 'anthropic') {
        yield* anthropicChunk(writer, value, type)
        if (type === 'message_delta') answer.finish = finishReason(value.delta?.stop_reason)
        if (type === 'message_stop') {
          finished = true
          break
        }
      } else {
        yield* googleChunk(writer, value, answer)
        const reason = value.candidates?.[0]?.finishReason
        if (reason || value.promptFeedback?.blockReason) {
          answer.finish = value.promptFeedback?.blockReason ? 'content_filter' : finishReason(reason)
          finished = true
          break
        }
      }
    }
  } catch (error) {
    // A Chat transport reset after a complete finish_reason can lose the
    // optional usage trailer, but cannot invalidate an already complete turn.
    if (!finished) throw error
  }
  if (!finished) throw new Pushback('stream')
  yield* writer.finish()
}
