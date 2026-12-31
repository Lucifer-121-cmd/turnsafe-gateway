import {
  defined, detectProtocol, googleModel, invalid, ProtocolError, record, streamRequested, unsupported,
} from './protocol-common.mjs'

function list(value, name) {
  if (!Array.isArray(value)) invalid(name)
  return value
}
function string(value, name) {
  if (typeof value !== 'string' || !value) invalid(name)
  return value
}
function image(url, detail) {
  return defined({ type: 'input_image', image_url: string(url, 'image URL'), detail })
}
function inline(mime, data) {
  if (!/^[a-z\d.+-]+\/[a-z\d.+-]+$/i.test(mime)) invalid('media type')
  const uri = 'data:' + mime + ';base64,' + string(data, 'media data')
  if (mime.startsWith('image/')) return image(uri)
  return { type: 'input_file', file_data: uri, filename: 'attachment.' + mime.split('/')[1] }
}
function part(value, role) {
  const text = typeof value === 'string' ? value : value?.text
  if (typeof text === 'string' && (!value?.type || ['text', 'input_text', 'output_text'].includes(value.type))) {
    return role === 'assistant' ? { type: 'output_text', text, annotations: [] } : { type: 'input_text', text }
  }
  switch (value?.type) {
    case 'image_url': return image(value.image_url?.url ?? value.image_url, value.image_url?.detail)
    case 'input_image':
      if (value.file_id) return value
      return image(value.image_url, value.detail)
    case 'image':
    case 'document': {
      const source = value.source
      if (source?.type === 'base64') return inline(source.media_type, source.data)
      if (source?.type === 'url') {
        if (value.type === 'image') return image(source.url)
        return { type: 'input_file', file_url: string(source.url, 'document URL') }
      }
      unsupported('this media source')
      break
    }
    case 'file':
      if (!record(value.file)) invalid('file')
      return { ...value.file, type: 'input_file' }
    case 'input_file': return value
    case 'refusal': return part(string(value.refusal, 'refusal'), role)
    default:
      if (value?.inlineData) return inline(value.inlineData.mimeType, value.inlineData.data)
      if (value?.fileData) {
        const file_url = string(value.fileData.fileUri, 'file URI')
        if (value.fileData.mimeType?.startsWith('image/')) return image(file_url)
        return { type: 'input_file', file_url }
      }
      unsupported('this content block')
  }
}
function parts(content, role) {
  if (typeof content === 'string') return [part(content, role)]
  return list(content, 'message content').map(item => part(item, role))
}
function instructions(content) {
  return parts(content, 'system').map(p => {
    if (p.type !== 'input_text') unsupported('non-text instructions')
    return p.text
  }).join('\n')
}
function argsJSON(value) {
  if (typeof value === 'string') return value
  if (!record(value)) invalid('function arguments')
  return JSON.stringify(value)
}
function parseArgs(value) {
  if (record(value)) return value
  try {
    const parsed = JSON.parse(value)
    if (record(parsed)) return parsed
  } catch { /* Report only the field, never its contents. */ }
  invalid('function arguments')
}
function functionItem(id, name, args) {
  return { type: 'function_call', call_id: string(id, 'function call ID'), name: string(name, 'function name'), arguments: argsJSON(args) }
}
function resultItem(id, content) {
  return { type: 'function_call_output', call_id: string(id, 'tool result ID'), output: typeof content === 'string' ? content : parts(content, 'user') }
}

// Keep calls and results as structured, adjacent items so the history engine
// can retain an entire tool exchange even when it straddles the fold boundary.
function inputItems(body, source, pending = new Map(), native, baseIndex = 0) {
  const rows = source === 'google' ? body.contents : body.messages
  const input = []
  for (const row of list(rows, 'messages')) {
    if (!record(row)) invalid('message')
    const role = row?.role === 'model' ? 'assistant' : row?.role ?? (source === 'google' ? 'user' : undefined)
    if (role === 'tool' && source === 'chat') {
      input.push(resultItem(row.tool_call_id, row.content))
      continue
    }
    if (!['assistant', 'user', 'system', 'developer'].includes(role)) unsupported('this message role')
    if (row.function_call || row.audio || row.name) unsupported('this chat message')
    const content = source === 'google' ? row.parts : row.content
    let chunk = [], first = 0
    const bind = end => {
      if (native) native.set(input.at(-1), { row, blocks: blocks.slice(first, end) })
      first = end
    }
    const flush = end => {
      if (!chunk.length) return
      input.push({ type: 'message', role, content: chunk })
      bind(end)
      chunk = []
    }
    const blocks = typeof content === 'string' ? [content] : list(content ?? (row.tool_calls || row.refusal ? [] : null), 'message content')
    if (row.refusal) chunk.push(part(string(row.refusal, 'refusal'), 'assistant'))
    for (const [offset, block] of blocks.entries()) {
      // Hidden thoughts and signatures are protocol-specific, never prompt text.
      if (['thinking', 'redacted_thinking', 'reasoning'].includes(block?.type) || block?.thought === true) continue
      if (block?.type === 'tool_use') {
        flush(offset)
        input.push(functionItem(block.id, block.name, block.input ?? {}))
      } else if (block?.type === 'tool_result') {
        flush(offset)
        const result = resultItem(block.tool_use_id, block.content ?? '')
        if (block.is_error) {
          result.output = typeof result.output === 'string' ? 'Tool error: ' + result.output : [part('Tool error:', 'user'), ...result.output]
        }
        input.push(result)
      } else if (block?.functionCall) {
        flush(offset)
        const { name, args, id = 'call_' + (baseIndex + input.length) } = block.functionCall
        if (!pending.has(name)) pending.set(name, [])
        pending.get(name).push(id)
        input.push(functionItem(id, name, args ?? {}))
      } else if (block?.functionResponse) {
        if (block.functionResponse.parts?.length) unsupported('media in Google function responses')
        flush(offset)
        const { name, response, id } = block.functionResponse
        const queue = pending.get(name)
        const match = id ? queue?.indexOf(id) : 0
        const paired = match >= 0 ? queue?.splice(match, 1)[0] : undefined
        input.push(resultItem(id ?? paired, JSON.stringify(response)))
      } else {
        chunk.push(part(block, role))
        continue
      }
      bind(offset + 1)
    }
    flush(blocks.length)
    if (native && first < blocks.length && input.length) {
      const last = native.get(input.at(-1))
      last.blocks = last.blocks.concat(blocks.slice(first))
    }
    for (const call of list(row.tool_calls ?? [], 'tool calls')) {
      if (call?.type !== 'function') unsupported('non-function tools')
      input.push(functionItem(call.id, call.function?.name, call.function?.arguments))
    }
  }
  return input
}

// Google responseSchema and parameters use an OpenAPI-style enum for types.
// responseJsonSchema and parametersJsonSchema already contain JSON Schema.
function googleSchema(schema, depth = 0) {
  if (depth > 96 || !record(schema)) invalid('Google schema')
  const { nullable, propertyOrdering, ...out } = schema
  if (out.type != null) out.type = string(out.type, 'schema type').toLowerCase()
  if (out.properties) {
    if (!record(out.properties)) invalid('schema properties')
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([key, node]) => [key, googleSchema(node, depth + 1)]))
  }
  if (out.items) out.items = googleSchema(out.items, depth + 1)
  if (out.anyOf) out.anyOf = list(out.anyOf, 'anyOf').map(node => googleSchema(node, depth + 1))
  if (out.additionalProperties && record(out.additionalProperties)) out.additionalProperties = googleSchema(out.additionalProperties, depth + 1)
  if (propertyOrdering) {
    const keys = list(propertyOrdering, 'property ordering')
    if (!out.properties || keys.some(key => !Object.hasOwn(out.properties, key))) invalid('property ordering')
    const ordered = keys.map(key => [key, out.properties[key]])
    out.properties = Object.fromEntries([...ordered, ...Object.entries(out.properties)])
  }
  return nullable ? { anyOf: [out, { type: 'null' }] } : out
}

function toolsFor(body, source) {
  if (!body.tools) return undefined
  return list(body.tools, 'tools').flatMap(tool => {
    if (!record(tool)) invalid('tool')
    let definitions
    if (source === 'google') {
      if (!tool.functionDeclarations || Object.keys(tool).length !== 1) unsupported('Google built-in tools')
      definitions = list(tool.functionDeclarations, 'function declarations')
    } else if (source === 'chat' && tool.type === 'function') definitions = [tool.function]
    else if (source === 'anthropic' && tool.input_schema) definitions = [tool]
    else if (source === 'responses' && tool.type === 'function') definitions = [tool]
    else unsupported('non-function tools')
    return definitions.map(fn => {
      if (!record(fn)) invalid('function declaration')
      if (fn.response || fn.responseJsonSchema || fn.behavior || fn.defer_loading || fn.allowed_callers)
        unsupported('provider-specific function options')
      const schema = source === 'google' && fn.parameters != null ? googleSchema(fn.parameters) : fn.parameters
      const parameters = fn.parametersJsonSchema ?? schema ?? fn.input_schema ?? { type: 'object', properties: {} }
      if (!record(parameters)) invalid('tool schema')
      return defined({
        type: 'function', name: string(fn.name, 'function name'), description: fn.description,
        parameters, strict: fn.strict,
      })
    })
  })
}
function choiceFor(body, source) {
  let choice = body.tool_choice
  if (source === 'google') {
    const config = body.toolConfig?.functionCallingConfig
    if (!config) return
    if (config.allowedFunctionNames && (!Array.isArray(config.allowedFunctionNames) || (config.allowedFunctionNames.length && config.mode !== 'ANY'))) unsupported('this tool configuration')
    if (config.allowedFunctionNames?.length > 1) unsupported('a subset of allowed tools')
    if (config.allowedFunctionNames?.length === 1) return { type: 'function', name: string(config.allowedFunctionNames[0], 'allowed function name') }
    choice = new Map([['AUTO', 'auto'], ['ANY', 'required'], ['NONE', 'none']]).get(config.mode)
    if (!choice) unsupported('this tool configuration')
  }
  if (choice == null || ['auto', 'required', 'none'].includes(choice)) return choice ?? undefined
  if (choice.type === 'any') return 'required'
  if (['none', 'auto'].includes(choice.type)) return choice.type
  if (['tool', 'function'].includes(choice.type)) return { type: 'function', name: string(choice.function?.name ?? choice.name, 'tool choice') }
  unsupported('this tool choice')
}
function formatFor(body, source) {
  let format = body.text?.format
  if (source === 'chat') {
    format = body.response_format
    if (format?.type === 'json_schema') format = { ...format.json_schema, type: 'json_schema' }
  } else if (source === 'anthropic') {
    format = body.output_config?.format ?? body.output_format
  } else if (source === 'google') {
    const config = body.generationConfig
    const schema = config?.responseJsonSchema ?? (config?.responseSchema && googleSchema(config.responseSchema))
    if (schema) format = { type: 'json_schema', schema }
    else if (config?.responseMimeType === 'application/json') format = { type: 'json_object' }
    else if (config?.responseMimeType && config.responseMimeType !== 'text/plain') unsupported('this response MIME type')
  }
  if (!format || format.type === 'text') return
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type !== 'json_schema' || !record(format.schema)) unsupported('this output format')
  return { name: 'result', ...format }
}

// Keep protocol-specific data out of the fold cache, archive, and translated
// representations. A symbol survives the history engine's shallow object
// spreads, while JSON serialization cannot include its value. Native items
// retain identity across a fold. Generated quotes have no entry in this map.
const nativeHistory = Symbol('native history')
function captureNative(body, source, model, stream) {
  const google = source === 'google'
  const field = google ? 'contents' : 'messages'
  const input = []
  const owned = new WeakMap()
  const pending = new Map()
  for (const row of list(body[field], field)) {
    let items
    try {
      items = inputItems({ [field]: [row] }, source, pending, owned, input.length)
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
    }
    if (!items?.length || items.some(item => !owned.has(item))) {
      // Signed, hosted and unknown blocks have no portable representation.
      // Protect their original row instead of converting any part to text.
      const marker = { type: 'item_reference' }
      owned.set(marker, { row })
      input.push(marker)
    } else for (const item of items) input.push(item)
  }
  return {
    model, stream, input, max_output_tokens: body.max_tokens ?? body.generationConfig?.maxOutputTokens,
    [nativeHistory]: { body, source, owned },
  }
}
function restoreNative(canonical, target) {
  const { body, source, owned } = canonical[nativeHistory]
  if (source !== target) unsupported('provider-specific history')
  const google = target === 'google'
  const field = google ? 'contents' : 'messages'
  const content = google ? 'parts' : 'content'
  const messages = []
  let previous
  for (const item of canonical.input) {
    const owner = owned.get(item)
    if (owner) {
      const { row, blocks } = owner
      if (!blocks || typeof row[content] === 'string') messages.push(row)
      else if (previous === row) {
        for (const block of blocks) messages.at(-1)[content].push(block)
      } else messages.push({ ...row, [content]: [...blocks] })
      previous = row
    } else {
      // Only folded quotes and budget notices are synthesized by TurnSafe.
      if (item?.role !== 'user') unsupported('this folded item')
      const blocks = parts(item.content, 'user').map(p => renderPart(p, target))
      messages.push({ role: 'user', [content]: blocks })
      previous = undefined
    }
  }
  const out = { ...body, [field]: messages }
  if (!google && canonical.model) out.model = canonical.model
  return out
}

export function canonicalizeClient({ url, body, model, stream, source = detectProtocol(url), native = false }) {
  if (!record(body)) invalid('JSON request body')
  if (source === 'responses') return body
  if (native && ['google', 'anthropic'].includes(source)) return captureNative(body, source, model, stream)
  const google = source === 'google'
  const config = google ? body.generationConfig ?? {} : body
  if (body.functions || body.function_call || body.audio || body.modalities?.some?.(v => v !== 'text') ||
      config.responseModalities?.some?.(v => v !== 'TEXT') || body.cachedContent || body.safetySettings?.length) unsupported('provider-specific options')
  if ((config.candidateCount ?? body.n ?? 1) !== 1) unsupported('multiple candidates')
  if (body.logprobs || body.top_logprobs != null || body.logit_bias || body.prediction || body.web_search_options ||
      body.frequency_penalty || body.presence_penalty || body.seed != null || config.seed != null ||
      config.responseLogprobs || config.logprobs != null || config.presencePenalty || config.frequencyPenalty)
    unsupported('provider-specific sampling or prediction options')
  // A keep-all edit is a no-op on a fresh Messages request. In particular,
  // never treat an actual edit or instructions to clear older tools as a no-op.
  const controls = body.context_management
  const keepAll = source === 'anthropic' && record(controls) && Object.keys(controls).length === 1 &&
    Array.isArray(controls.edits) && controls.edits.every(edit => record(edit) && Object.keys(edit).length === 2 &&
      edit.type === 'clear_thinking_20251015' && edit.keep === 'all')
  if (body.mcp_servers?.length || body.container || (controls && !keepAll) || body.toolConfig?.retrievalConfig)
    unsupported('provider-managed tools or context')
  const format = formatFor(body, source)
  const system = google ? body.systemInstruction?.parts : body.system
  let effort = body.reasoning_effort ?? body.output_config?.effort ?? config.thinkingConfig?.thinkingLevel?.toLowerCase?.()
  if (body.thinking?.type === 'disabled' || config.thinkingConfig?.thinkingBudget === 0) effort = 'none'
  if (source === 'anthropic' && effort === 'max') effort = 'xhigh'
  if (body.thinking?.budget_tokens != null || config.thinkingConfig?.thinkingBudget > 0)
    unsupported('a fixed reasoning token budget')
  return defined({
    model: model ?? googleModel(url) ?? body.model,
    stream: stream ?? (streamRequested(url) || body.stream === true),
    input: inputItems(body, source),
    instructions: system == null ? undefined : instructions(system),
    tools: toolsFor(body, source), tool_choice: choiceFor(body, source),
    parallel_tool_calls: body.parallel_tool_calls ?? (body.tool_choice?.disable_parallel_tool_use ? false : undefined),
    max_output_tokens: config.maxOutputTokens ?? body.max_completion_tokens ?? body.max_tokens,
    temperature: config.temperature, top_p: config.topP ?? body.top_p,
    top_k: config.topK ?? body.top_k, stop: config.stopSequences ?? body.stop_sequences ?? body.stop,
    reasoning: effort ? { effort } : undefined,
    text: format ? { format } : undefined,
    metadata: body.metadata, store: body.store, user: body.user,
  })
}

// Render only recognized fields. In particular, don't stringify a message
// object to recover text, as it can contain private reasoning or signatures.
function renderPart(p, target) {
  if (['input_text', 'output_text'].includes(p.type)) return target === 'google' ? { text: p.text } : { type: 'text', text: p.text }
  if (p.file_id) unsupported('provider-managed files')
  const isImage = p.type === 'input_image'
  const url = string(isImage ? p.image_url : p.file_url ?? p.file_data, 'media URL')
  if (target === 'chat') {
    if (isImage) return { type: 'image_url', image_url: defined({ url, detail: p.detail }) }
    if (!p.file_data) unsupported('remote document URLs')
    return { type: 'file', file: defined({ filename: p.filename, file_data: p.file_data }) }
  }
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([a-z\d+/=\r\n]+)$/i.exec(url)
  if (target === 'google') {
    if (match) return { inlineData: { mimeType: match[1], data: match[2] } }
    if (!/^(?:https?|gs):\/\//i.test(url)) unsupported('this file URI')
    return { fileData: { fileUri: url } }
  }
  if (!match && !/^https?:\/\//i.test(url)) unsupported('this media URL')
  if (match && !isImage && match[1] !== 'application/pdf') unsupported('this attachment MIME type')
  return {
    type: isImage ? 'image' : 'document',
    source: match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url },
  }
}

function renderMessages(body, target) {
  const chat = target === 'chat'
  const google = target === 'google'
  const messages = []
  const system = []
  const tools = new Map()
  const add = (role, blocks) => {
    const previous = messages.at(-1)
    if (chat) {
      const text = blocks.length === 1 && blocks[0].type === 'text'
      messages.push({ role, content: text ? blocks[0].text : blocks })
    } else if (google) {
      role = role === 'assistant' ? 'model' : role
      if (role === previous?.role) for (const block of blocks) previous.parts.push(block)
      else messages.push({ role, parts: blocks })
    } else if (role === previous?.role) {
      for (const block of blocks) previous.content.push(block)
    } else messages.push({ role, content: blocks })
  }
  const addSystem = (content, role = 'system') => {
    const text = instructions(content)
    if (chat) add(role, [{ type: 'text', text }])
    else system.push(text)
  }
  if (body.instructions != null) addSystem(body.instructions)
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : list(body.input, 'input')
  for (const item of input) {
    if (typeof item === 'string') {
      add('user', [renderPart(part(item, 'user'), target)])
      continue
    }
    if (item?.type === 'reasoning') continue
    if (item?.type === 'function_call') {
      const id = string(item.call_id ?? item.id, 'function call ID')
      const name = string(item.name, 'function name')
      tools.set(id, name)
      if (chat) {
        const call = { id, type: 'function', function: { name, arguments: argsJSON(item.arguments) } }
        if (messages.at(-1)?.role !== 'assistant') messages.push({ role: 'assistant', content: null })
        const last = messages.at(-1)
        last.tool_calls ??= []
        last.tool_calls.push(call)
      } else {
        const args = parseArgs(item.arguments)
        add('assistant', [google ? { functionCall: { id, name, args } } : { type: 'tool_use', id, name, input: args }])
      }
      continue
    }
    if (item?.type === 'function_call_output') {
      const id = string(item.call_id, 'tool result ID')
      const output = item.output
      const content = typeof output === 'string' ? output : parts(output, 'user').map(p => renderPart(p, target))
      if (chat) {
        if (Array.isArray(content) && content.some(p => p.type !== 'text')) unsupported('media in tool results')
        messages.push({ role: 'tool', tool_call_id: id, content })
      } else if (google) {
        const name = tools.get(id)
        if (!name) invalid('unpaired tool result')
        let response = { output: content }
        if (typeof content === 'string') {
          try {
            const parsed = JSON.parse(content)
            if (record(parsed)) response = parsed
          } catch { /* Ordinary text tool result. */ }
        }
        add('user', [{ functionResponse: { id, name, response } }])
      } else add('user', [{ type: 'tool_result', tool_use_id: id, content }])
      continue
    }
    if (item?.type && item.type !== 'message') unsupported('this Responses input item')
    if (['system', 'developer'].includes(item?.role)) addSystem(item.content, item.role)
    else if (['assistant', 'user'].includes(item?.role)) add(item.role, parts(item.content, item.role).map(p => renderPart(p, target)))
    else unsupported('this message role')
  }
  return { messages, system: system.length ? system.join('\n\n') : undefined }
}

export function encodeRequest(body, target) {
  if (body[nativeHistory]) return restoreNative(body, target)
  if (target === 'responses') {
    if ((body.stop != null && (!Array.isArray(body.stop) || body.stop.length)) || body.top_k != null) unsupported('stop sequences or top-k sampling')
    const { stop, top_k, ...request } = body
    return request
  }
  if (body.previous_response_id || body.conversation || body.prompt || body.background || body.context_management?.length)
    unsupported('provider-managed conversation state')
  if (body.max_tool_calls != null || body.truncation === 'auto' || body.top_logprobs != null)
    unsupported('provider-specific generation limits')
  if (body.include != null && list(body.include, 'include').some(item => item !== 'reasoning.encrypted_content'))
    unsupported('the requested response extensions')
  const { messages, system } = renderMessages(body, target)
  const tools = toolsFor(body, 'responses')
  const choice = choiceFor(body, 'responses')
  const selected = choice?.name
  const format = formatFor(body, 'responses')
  const stop = typeof body.stop === 'string' ? [body.stop] : body.stop
  if (target === 'chat') {
    if (body.top_k != null) unsupported('top-k sampling')
    const response_format = format?.type === 'json_schema'
      ? { type: 'json_schema', json_schema: defined({ name: format.name, description: format.description, strict: format.strict, schema: format.schema }) }
      : format
    return defined({
      model: body.model, messages, stream: body.stream,
      stream_options: body.stream ? { include_usage: true } : undefined,
      max_completion_tokens: body.max_output_tokens, temperature: body.temperature, top_p: body.top_p, stop,
      tools: tools?.map(({ type, ...fn }) => ({ type, function: fn })),
      tool_choice: selected ? { type: 'function', function: { name: selected } } : choice,
      parallel_tool_calls: body.parallel_tool_calls, response_format, reasoning_effort: body.reasoning?.effort,
      store: body.store, metadata: body.metadata, user: body.user,
    })
  }
  if (target === 'anthropic') {
    let tool_choice
    if (choice || (tools?.length && body.parallel_tool_calls === false)) {
      tool_choice = selected ? { type: 'tool', name: selected } : { type: choice === 'required' ? 'any' : choice ?? 'auto' }
      if (body.parallel_tool_calls === false && choice !== 'none') tool_choice.disable_parallel_tool_use = true
    }
    const effort = body.reasoning?.effort
    const output_config = defined({
      format: format ? { type: 'json_schema', schema: format.schema ?? { type: 'object' } } : undefined,
      effort: effort === 'none' ? undefined : effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'max' : effort,
    })
    return defined({
      model: body.model, system, messages, stream: body.stream, max_tokens: body.max_output_tokens ?? 4096,
      temperature: body.temperature, top_p: body.top_p, top_k: body.top_k, stop_sequences: stop,
      tools: tools?.map(fn => defined({ name: fn.name, description: fn.description, input_schema: fn.parameters, strict: fn.strict })),
      thinking: effort === 'none' ? { type: 'disabled' } : undefined,
      tool_choice, output_config: Object.keys(output_config).length ? output_config : undefined,
    })
  }
  if (target !== 'google') unsupported('this provider protocol')
  const mode = selected || choice === 'required' ? 'ANY' : choice?.toUpperCase()
  if (body.parallel_tool_calls === false && tools?.length && choice !== 'none') unsupported('a parallel function call limit')
  const effort = body.reasoning?.effort
  const generationConfig = defined({
    temperature: body.temperature, maxOutputTokens: body.max_output_tokens, topP: body.top_p, topK: body.top_k,
    stopSequences: stop, responseMimeType: format ? 'application/json' : undefined,
    responseJsonSchema: format?.schema,
    thinkingConfig: effort === 'none' ? { thinkingBudget: 0 } : effort
      ? { thinkingLevel: effort === 'xhigh' ? 'HIGH' : string(effort, 'reasoning effort').toUpperCase() }
      : undefined,
  })
  return defined({
    contents: messages, systemInstruction: system === undefined ? undefined : { parts: [{ text: system }] },
    tools: tools?.length ? [{ functionDeclarations: tools.map(fn => defined({ name: fn.name, description: fn.description, parametersJsonSchema: fn.parameters })) }] : undefined,
    toolConfig: mode ? { functionCallingConfig: defined({ mode, allowedFunctionNames: selected ? [selected] : undefined }) } : undefined,
    generationConfig: Object.keys(generationConfig).length ? generationConfig : undefined,
  })
}
