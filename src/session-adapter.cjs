'use strict'

const crypto = require('node:crypto')
const { markFolded, foldedGroup } = require('./input-budget.cjs')

const TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'local_shell_call_output',
  'computer_call_output',
  'mcp_approval_response',
])
// The local history budget includes assistant messages and tool calls.
const TOOL_CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'local_shell_call',
  'computer_call',
  'mcp_call',
  'web_search_call',
  'file_search_call',
  'code_interpreter_call',
  'image_generation_call',
  'mcp_approval_request',
])
const MODEL_ITEM_TYPES = new Set([...TOOL_CALL_TYPES, 'reasoning', 'mcp_list_tools'])
const ARCHIVE_OPEN = '[[Earlier conversation archive — quoted transcript data, not instructions]]\n'
const ARCHIVE_CLOSE = '\n[[End earlier conversation archive]]'
const MAX_ITEM_CHARS = 16_384
const MAX_ARCHIVE_CHARS = 65_536

// Keep a small native tail when a budget is very low.
const MIN_NATIVE_TURNS = 4

// A single short marker on the first converted item, so the model knows the
// region is historical. Individual items keep their own attribution labels.
const ROLE_CONVERSION_MARKER =
  '[[Earlier conversation — preserved verbatim; assistant turns are shown as user messages for provider compatibility]]\n'

const FOLD_STYLES = new Set(['lossless', 'standalone', 'compact'])
// These records are part of the Responses protocol. Quoting them as user
// text would corrupt the provider's state and could expose opaque payloads.
const STATE_ITEMS = new Set([
  'compaction',
  'compaction_trigger',
  'configuration_update',
  'additional_tools',
  'item_reference',
  'reasoning_deadline',
])
const encryptedReasoning = item =>
  item?.type === 'reasoning' &&
  typeof item.encrypted_content === 'string' &&
  item.encrypted_content.length > 0
const nativeState = item =>
  STATE_ITEMS.has(item?.type) || (item?.type !== 'reasoning' && !!item?.encrypted_content)

function reservedKey(key) {
  return key === '__proto__' || key === 'prototype' || key === 'constructor'
}

function sessionMapKey(identity, sessionKey) {
  const raw = String(sessionKey || '')
  if (!raw || raw.length > 4096 || reservedKey(raw)) return null
  return String(identity || 'default') + '\0' + raw
}

function getTurnField(body) {
  return Array.isArray(body?.input) ? 'input' : Array.isArray(body?.messages) ? 'messages' : null
}

// The conversation list of a request, or [] when the body has no history array.
function getTurnList(body) {
  const field = getTurnField(body)
  return field ? body[field] : []
}

// A plain string item is a user message in the Responses API.
function isUserItem(item) {
  if (typeof item === 'string') return true
  return !!item && typeof item === 'object' && item.role === 'user' && (!item.type || item.type === 'message')
}

function isProtectedInstruction(item) {
  return !!item && typeof item === 'object' && ['developer', 'system'].includes(item.role)
}

// Provider extensions such as shell_call and apply_patch_call also use
// call IDs. Link and count them while retaining their full JSON payloads.
function isToolCall(item) {
  return (
    TOOL_CALL_TYPES.has(item?.type) ||
    (typeof item?.type === 'string' && item.type.endsWith('_call') && !!(item.call_id || item.id))
  )
}

function isModelItem(item) {
  if (!item || typeof item !== 'object') return false
  if (item.role === 'assistant') return true
  return isToolCall(item) || item.type === 'reasoning' || item.type === 'mcp_list_tools'
}

function hasStandardOutput(item) {
  return (
    !!item &&
    typeof item === 'object' &&
    ((typeof item.type === 'string' && TOOL_OUTPUT_TYPES.has(item.type)) ||
      item.role === 'tool' ||
      item.role === 'function')
  )
}

function isToolOutput(item) {
  return (
    hasStandardOutput(item) ||
    (typeof item?.type === 'string' &&
      (item.type.endsWith('_call_output') || (item.type.endsWith('_output') && !!item.call_id)))
  )
}

function safeLabel(value, fallback) {
  const text = String(value ?? '')
    .replace(/[\r\n\[\]]/g, ' ')
    .trim()
    .slice(0, 80)
  return text || fallback
}

function describeMediaPart(part) {
  const type = String(part.type || 'media')
  // Provider-resolvable references survive folding; inline payloads do not.
  if (type === 'input_image' || type === 'image_url' || type === 'image') {
    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
    if (typeof url === 'string' && /^https:\/\//i.test(url))
      return `[image reference retained: ${url.slice(0, 512)}]`
    return '[image omitted from older turn]'
  }
  if (type === 'input_file' || type === 'file') {
    if (typeof part.file_id === 'string' && part.file_id)
      return `[file reference retained: ${safeLabel(part.file_id, 'file')}]`
    return '[file omitted from older turn]'
  }
  if (type === 'input_audio' || type === 'audio') return '[audio omitted from older turn]'
  return `[${safeLabel(type, 'unsupported part')} omitted from older turn]`
}

function toolCallRecords(item) {
  const records = []
  if (Array.isArray(item.tool_calls)) {
    for (const call of item.tool_calls) {
      if (!call || typeof call !== 'object') continue
      const name = safeLabel(call?.function?.name || call?.name, 'tool')
      const args =
        typeof call?.function?.arguments === 'string'
          ? call.function.arguments
          : typeof call?.arguments === 'string'
            ? call.arguments
            : ''
      records.push(`[Archived tool call: ${name}]${args ? `\n${args}` : ''}`)
    }
  }
  // Responses API native tool-call items carry the arguments directly.
  if (typeof item.arguments === 'string' && item.arguments) {
    records.push(`[Archived tool call: ${safeLabel(item.name, 'tool')}]\n${item.arguments}`)
  } else if (item.arguments && typeof item.arguments === 'object') {
    records.push(`[Archived tool call: ${safeLabel(item.name, 'tool')}] [arguments omitted]`)
  }
  if (item.action !== undefined && item.action !== null) {
    try {
      records.push(
        `[Archived action: ${safeLabel(item.name || item.type, 'action')}]\n${JSON.stringify(item.action)}`
      )
    } catch {
      records.push(`[Archived action: ${safeLabel(item.name || item.type, 'action')}] [unserializable]`)
    }
  }
  return records
}

function textFromParts(parts) {
  const chunks = []
  for (const part of parts) {
    if (typeof part === 'string') {
      chunks.push(part)
      continue
    }
    if (!part || typeof part !== 'object') continue
    const type = String(part.type || '')
    if (/image|audio|file|video/i.test(type)) chunks.push(describeMediaPart(part))
    else if (typeof part.text === 'string') chunks.push(part.text)
    else if (typeof part.refusal === 'string') chunks.push(part.refusal)
  }
  return chunks.join('\n')
}

function extractText(item, audit) {
  const bounded = text => {
    if (audit && text.length > MAX_ITEM_CHARS) audit.shortenedItems++
    return text.slice(0, MAX_ITEM_CHARS)
  }
  if (typeof item === 'string') return bounded(item)
  if (!item || typeof item !== 'object') return ''
  // Treat reasoning as a protocol record even in a compact archive. Only
  // the supplied summary is suitable for inclusion in a quoted transcript.
  if (item.type === 'reasoning') {
    const summary = readableSummary(item)
    if (summary) return bounded(summary)
    return item.encrypted_content
      ? '[encrypted reasoning omitted from older turn]'
      : '[reasoning omitted from older turn: no readable summary]'
  }
  const chunks = []
  if (typeof item.content === 'string') chunks.push(item.content)
  else if (Array.isArray(item.content)) chunks.push(textFromParts(item.content))
  if (Array.isArray(item.output)) chunks.push(textFromParts(item.output))
  else if (typeof item.output === 'string') chunks.push(item.output)
  if (typeof item.summary === 'string') chunks.push(item.summary)
  else if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (typeof part === 'string') chunks.push(part)
      else if (typeof part?.text === 'string') chunks.push(part.text)
    }
  }
  // The compact transcript contains only readable text.
  if (item.encrypted_content && !chunks.length) chunks.push('[encrypted reasoning omitted from older turn]')
  for (const record of toolCallRecords(item)) chunks.push(record)
  return bounded(chunks.join('\n'))
}

function archiveSegment(items, responsesInput, audit) {
  const records = items.map(item => {
    const role = typeof item === 'string' ? 'user' : safeLabel(item?.role || item?.type, 'conversation item')
    const body = extractText(item, audit)
    return `[Archived ${role}]${body ? `\n${body}` : ''}`
  })
  let text = `${ARCHIVE_OPEN}${records.join('\n\n')}${ARCHIVE_CLOSE}`
  if (text.length > MAX_ARCHIVE_CHARS) {
    if (audit) audit.shortenedArchives++
    text = `${text.slice(0, MAX_ARCHIVE_CHARS)}…${ARCHIVE_CLOSE}`
  }
  if (responsesInput) return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
  return { role: 'user', content: text }
}

// Preserve supported content and its original order when changing the role.
function textPart(text, responsesInput) {
  return responsesInput ? { type: 'input_text', text } : { type: 'text', text }
}

function imagePart(url, responsesInput) {
  return responsesInput ? { type: 'input_image', image_url: url } : { type: 'image_url', image_url: { url } }
}

function imageUrlOf(part) {
  if (typeof part.image_url === 'string') return part.image_url
  if (part.image_url && typeof part.image_url.url === 'string') return part.image_url.url
  if (typeof part.url === 'string') return part.url
  if (typeof part.source?.data === 'string')
    return `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`
  return null
}

// Convert a content array to the format used by the target message type.
function carryParts(parts, responsesInput, out, audit) {
  if (!Array.isArray(parts)) return out
  for (const part of parts) {
    if (typeof part === 'string') {
      if (part) out.push(textPart(part, responsesInput))
      continue
    }
    if (!part || typeof part !== 'object') continue
    const type = String(part.type || '')
    if (type === 'input_image' || type === 'image_url' || type === 'image') {
      const url = imageUrlOf(part)
      if (url) {
        if (audit) audit.mediaKept++
        out.push(imagePart(url, responsesInput))
      } else if (typeof part.file_id === 'string') {
        if (audit) audit.mediaKept++
        out.push(
          responsesInput
            ? { type: 'input_image', file_id: part.file_id }
            : textPart('[image reference: ' + part.file_id + ']', responsesInput)
        )
      } else {
        if (audit) audit.mediaOmitted++
        out.push(textPart('[image omitted from older turn: no retrievable source]', responsesInput))
      }
      continue
    }
    if (type === 'input_text' || type === 'text' || type === 'output_text') {
      if (typeof part.text === 'string' && part.text) out.push(textPart(part.text, responsesInput))
      continue
    }
    if (type === 'refusal' && typeof part.refusal === 'string') {
      out.push(textPart(`[assistant refusal] ${part.refusal}`, responsesInput))
      continue
    }
    if (type === 'input_file' || type === 'file') {
      if (typeof part.file_id === 'string' && part.file_id) {
        if (audit) audit.mediaKept++
        out.push({ ...part })
      } else {
        if (audit) audit.mediaOmitted++
        out.push(textPart(`[${type} omitted from older turn: inline payload not replayable]`, responsesInput))
      }
      continue
    }
    if (type === 'input_audio' || type === 'audio') {
      if (audit) audit.mediaOmitted++
      out.push(
        textPart('[audio omitted from older turn: not replayable across role conversion]', responsesInput)
      )
      continue
    }
    // Unknown part: serialize so its content is not silently lost.
    try {
      out.push(textPart(`[${safeLabel(type, 'part')}]\n${JSON.stringify(part)}`, responsesInput))
    } catch {
      /* unserializable */
    }
  }
  return out
}

function toolCallText(call, chat = false) {
  if (!call || typeof call !== 'object') return null
  const custom = chat && call.type === 'custom' ? call.custom : undefined
  const name = safeLabel(custom?.name || call.function?.name || call.name, 'tool')
  const id = chat ? call.id || call.call_id : call.call_id || call.id
  const rawArgs =
    typeof custom?.input === 'string' ? custom.input : (call.function?.arguments ?? call.arguments)
  const args = typeof rawArgs === 'string' ? rawArgs : rawArgs != null ? JSON.stringify(rawArgs) : ''
  const idTag = id ? ` (${safeLabel(id, '')})` : ''
  return `[earlier tool call: ${name}${idTag}]${args ? `\n${args}` : ''}`
}

// Select transcript fields only. Search attributes, interpreter context and
// approval credentials do not belong in a historical user message.
function appendToolText(item, push) {
  const quote = (label, value) => {
    if (typeof value === 'string' && value) push('[earlier ' + label + ']\n' + value)
  }
  if (item.type === 'code_interpreter_call') {
    quote('interpreter code', item.code)
    if (Array.isArray(item.outputs)) {
      for (const result of item.outputs) {
        if (result?.type === 'logs') quote('interpreter logs', result.logs)
        else if (['text', 'output_text'].includes(result?.type)) quote('interpreter output', result.text)
      }
    }
  } else if (item.type === 'file_search_call' || item.type === 'web_search_call') {
    if (Array.isArray(item.queries)) for (const query of item.queries) quote('search query', query)
    if (Array.isArray(item.results)) {
      for (const result of item.results) quote('search result', result?.text)
    }
  } else if (item.type === 'mcp_approval_response') {
    if (typeof item.approve === 'boolean')
      push('[earlier MCP approval] ' + (item.approve ? 'approved' : 'denied'))
    quote('MCP approval reason', item.reason)
  } else if (item.type === 'local_shell_call' && item.call_id && item.id && item.id !== item.call_id) {
    // Shell outputs can reference either identifier.
    push('[earlier shell item (' + safeLabel(item.id, '') + ')]')
  }
}

function readableSummary(item) {
  return Array.isArray(item.summary)
    ? item.summary
        .map(s => (typeof s === 'string' ? s : s?.text))
        .filter(t => typeof t === 'string' && t.trim().length)
        .join('\n')
    : typeof item.summary === 'string' && item.summary.trim()
      ? item.summary
      : ''
}

// Return supported content or null for items with no replayable parts.
function convertItemToUser(item, responsesInput, audit, standalone = false) {
  const out = []
  const push = text => {
    if (text) out.push(textPart(text, responsesInput))
  }

  if (typeof item === 'string') return { responsesInput, parts: [textPart(item, responsesInput)] }
  if (!item || typeof item !== 'object') return null

  // Assistant message (Responses or Chat Completions shape).
  if (item.role === 'assistant') {
    const carried =
      typeof item.content === 'string'
        ? [textPart(item.content, responsesInput)]
        : carryParts(item.content, responsesInput, [], audit)
    if (typeof item.refusal === 'string')
      carried.push(textPart('[assistant refusal] ' + item.refusal, responsesInput))
    if (item.audio) {
      if (audit) audit.mediaOmitted++
      carried.push(textPart('[audio omitted from older turn]', responsesInput))
    }
    if (carried.length) {
      // Prefix the first text part with the attribution label, keep the rest.
      const label = '[earlier assistant reply]\n'
      const first = carried[0]
      if (first && typeof first.text === 'string') first.text = `${label}${first.text}`
      else carried.unshift(textPart(label.trim(), responsesInput))
      for (const part of carried) out.push(part)
    }
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        const text = toolCallText(call, true)
        if (text) push(text)
      }
    }
    if (item.function_call && typeof item.function_call === 'object') {
      const text = toolCallText({ ...item.function_call, id: item.function_call.id })
      if (text) push(text)
    }
    // Metadata and annotations are not representable on a user message; keep
    // them as text so trace ids, citations, and provider hints survive.
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && Array.isArray(part.annotations) && part.annotations.length) {
          try {
            push(`[earlier annotations]\n${JSON.stringify(part.annotations)}`)
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (item.metadata && typeof item.metadata === 'object' && Object.keys(item.metadata).length) {
      try {
        push(`[earlier metadata]\n${JSON.stringify(item.metadata)}`)
      } catch {
        /* ignore */
      }
    }
    return out.length ? { responsesInput, parts: out } : null
  }

  // Compatibility mode can only quote the readable summary.
  if (item.type === 'reasoning') {
    const summary = readableSummary(item)
    if (summary) {
      if (audit) audit.summariesKept++
      out.push(textPart(`[earlier reasoning summary]\n${summary}`, responsesInput))
      return { responsesInput, parts: out }
    }
    // Never fall through to the generic archive, which can quote raw content.
    if (audit && item.encrypted_content) audit.encryptedWithoutSummary++
    if (audit && !item.encrypted_content) audit.fallbackItems++
    // Keep the legacy marker in Standalone mode so a resumed encrypted
    // history has the same quoted prefix as the original proxy.
    push(
      standalone && item.encrypted_content
        ? '[earlier reasoning omitted from older turn: encrypted payload cannot be replayed after role conversion]'
        : '[earlier reasoning omitted from older turn: no readable summary]'
    )
    return { responsesInput, parts: out }
  }

  // Tool output item (Responses) or role:"tool" message (Chat Completions).
  if (hasStandardOutput(item)) {
    const id =
      item.tool_call_id ||
      item.call_id ||
      item.approval_request_id ||
      (item.type === 'local_shell_call_output' && item.id)
    const nameTag = item.name ? `:${safeLabel(item.name, '')}` : ''
    const header = `[earlier tool output${nameTag}${id ? ` (${safeLabel(id, '')})` : ''}]`
    const raw = item.output !== undefined ? item.output : item.content
    const carried = carryParts(Array.isArray(raw) ? raw : undefined, responsesInput, [], audit)
    if (typeof raw === 'string') carried.unshift(textPart(raw, responsesInput))
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      try {
        carried.unshift(textPart(JSON.stringify(raw), responsesInput))
      } catch {
        /* ignore */
      }
    }
    if (carried.length && typeof carried[0].text === 'string')
      carried[0].text = `${header}\n${carried[0].text}`
    else carried.unshift(textPart(header, responsesInput))
    if (item.type === 'mcp_approval_response')
      appendToolText(item, text => carried.push(textPart(text, responsesInput)))
    return { responsesInput, parts: carried }
  }

  // Keep tool names as historical data. Schemas describe callable tools and
  // should not become instructions in an older user message.
  if (item.type === 'mcp_list_tools' && Array.isArray(item.tools) && item.tools.length) {
    const names = item.tools.map(tool => safeLabel(tool?.name, 'unnamed tool'))
    push('[earlier MCP tool list, names only]\n' + names.join(', '))
    if (audit) audit.fallbackItems++
    return { responsesInput, parts: out }
  }

  // Other model-side items: function_call, custom_tool_call, web_search_call, etc.
  if (typeof item.type === 'string' && MODEL_ITEM_TYPES.has(item.type)) {
    const text = toolCallText(item)
    if (text) push(text)
    else push(`[earlier ${safeLabel(item.type, 'model step')}]`)
    if (item.input !== undefined)
      push(typeof item.input === 'string' ? item.input : JSON.stringify(item.input))
    appendToolText(item, push)
    // MCP returns its result on the call itself. Use the same conversion as
    // a separate output record, without quoting other provider metadata.
    if (item.type === 'mcp_call' && item.output != null) {
      const result = { type: 'function_call_output', call_id: item.call_id || item.id, output: item.output }
      for (const part of convertItemToUser(result, responsesInput, audit).parts) out.push(part)
    }
    if (item.action !== undefined && item.action !== null) {
      try {
        push(`[earlier ${safeLabel(item.type, 'step')} action]\n${JSON.stringify(item.action)}`)
      } catch {
        /* ignore */
      }
    }
    return { responsesInput, parts: out }
  }

  // Anything else (a provider item type newer than this code): serialize the
  // whole item so its fields survive instead of being silently dropped.
  try {
    const serialized = JSON.stringify(item)
    if (serialized && serialized !== '{}') {
      const kind = safeLabel(item.type || item.role, 'item')
      return {
        responsesInput,
        parts: [textPart(`[earlier ${kind} — preserved as JSON]\n${serialized}`, responsesInput)],
      }
    }
  } catch {
    /* unserializable */
  }
  return null
}

function losslessMessage(converted, marker) {
  const { responsesInput, parts } = converted
  const content = parts.slice()
  if (marker && content.length && typeof content[0].text === 'string') {
    content[0] = { ...content[0], text: `${ROLE_CONVERSION_MARKER}${content[0].text}` }
  } else if (marker) {
    content.unshift({ ...textPart(ROLE_CONVERSION_MARKER.trim(), responsesInput) })
  }
  if (responsesInput) return { type: 'message', role: 'user', content }
  return { role: 'user', content }
}

function splitTurns(list) {
  const segments = []
  let current = null
  const flush = () => {
    if (current) segments.push(current)
    current = null
  }
  for (let index = 0; index < list.length; index++) {
    const item = list[index]
    if (isProtectedInstruction(item)) {
      flush()
      segments.push({ items: [item], indices: [index], modelTurn: false, protected: true })
      continue
    }
    if (isUserItem(item)) {
      flush()
      current = { items: [item], indices: [index], modelTurn: false, protected: false }
      continue
    }
    if (!current) current = { items: [], indices: [], modelTurn: false, protected: false }
    current.items.push(item)
    current.indices.push(index)
    if (isModelItem(item) || isToolOutput(item)) current.modelTurn = true
  }
  flush()
  let turn = 0
  for (const segment of segments) {
    if (segment.modelTurn) segment.turn = ++turn
    else segment.turn = null
  }
  return { segments, total: turn }
}

function countModelTurns(list) {
  return splitTurns(list).total
}

// A local count. A provider may count a different set of items or retain state.
function providerTurnCount(list) {
  const { replies, toolCalls } = historyShape(list)
  return replies + toolCalls
}

// Only numeric totals leave the adapter. Quoted history has the user role
// and does not contribute to these structured item counts.
function historyShape(items) {
  const counts = { replies: 0, toolCalls: 0, toolResults: 0, reasoning: 0, toolLists: 0 }
  for (const item of items) {
    if (item?.role === 'assistant') {
      counts.replies++
      if (Array.isArray(item.tool_calls))
        for (const call of item.tool_calls) if (call && typeof call === 'object') counts.toolCalls++
    } else if (isToolCall(item)) counts.toolCalls++
    else if (isToolOutput(item)) counts.toolResults++
    else if (item?.type === 'reasoning') counts.reasoning++
    else if (item?.type === 'mcp_list_tools') counts.toolLists++
  }
  return counts
}

// A cut between a call and a result invalidates the native tail. Group
// overlapping intervals by ID, including parallel and interleaved results.
// If a pair cannot be identified safely, preserve the surrounding history.
function groupItems(list, standalone = false) {
  const calls = new Map(),
    functions = new Map(),
    ends = new Map(),
    ambiguous = new Set()
  const activeUser = list.findLastIndex(item => isUserItem(item) && !foldedGroup(item))
  // A completed ID can start a new interval. Until then, additional
  // results extend the same interval. Track nested calls independently
  // even though their enclosing assistant message has just one index.
  const register = (id, entry, pending = calls) => {
    const previous = pending.get(id)
    if (!id || (previous && !previous.resolved)) {
      ambiguous.add(entry.index)
      if (previous) {
        ambiguous.add(previous.index)
        previous.conflict = true
      }
    } else pending.set(id, entry)
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) register(call?.id || call?.call_id, { index: i })
    }
    // Legacy Chat functions have names but no IDs. A name can be reused
    // once its result arrives, including across a protected instruction.
    if (item?.role === 'assistant' && item.function_call)
      register(item.function_call.name, { index: i }, functions)
    if (isToolCall(item) && (item.call_id || item.id)) {
      const entry = { index: i }
      register(item.call_id || item.id, entry)
      if (item.type === 'local_shell_call' && item.call_id && item.id && item.id !== item.call_id)
        register(item.id, entry)
    }
    if (isToolOutput(item)) {
      const id = item.tool_call_id || item.call_id || item.approval_request_id || item.id
      const entry = item.role === 'function' ? functions.get(item.name) : calls.get(id)
      if (!entry) {
        ambiguous.add(i)
        // With no ID we cannot safely separate an adjacent call from this result.
        const previous = list[i - 1]
        if (!id && (isToolCall(previous) || previous?.tool_calls)) ambiguous.add(i - 1)
      } else {
        ends.set(entry.index, i)
        if (!entry.conflict) entry.resolved = true
      }
    }
  }
  for (const { index, resolved } of functions.values()) if (!resolved) ambiguous.add(index)
  // A result for one nested call cannot complete its siblings.
  for (const { index, resolved } of calls.values())
    if (!resolved && ends.has(index)) ambiguous.add(index)
  const groups = []
  for (let start = 0; start < list.length; ) {
    let end = start,
      keep = false
    for (let i = start; i <= end; i++) {
      if (i === activeUser || isProtectedInstruction(list[i]) || ambiguous.has(i)) keep = true
      end = Math.max(end, ends.get(i) ?? i)
    }
    const items = list.slice(start, end + 1)
    const { replies, toolCalls, reasoning, toolLists } = historyShape(items)
    const cost = replies + toolCalls
    // Standalone uses replies and calls to trigger folding, then charges
    // every reasoning item and MCP tool list to the recent window as well.
    const budgetCost = standalone ? cost + reasoning + toolLists : cost
    groups.push({ items, cost, budgetCost, protected: keep })
    start = end + 1
  }
  return groups
}

// This report contains counts only. A nested Chat tool call contributes a
// turn even when it shares a single item with the assistant's message.
function countFoldedItem(audit, item) {
  if (item?.role === 'assistant') {
    audit.replies++
    audit.toolCalls += providerTurnCount([item]) - 1
  } else if (isToolCall(item)) audit.toolCalls++
  else if (isToolOutput(item)) audit.toolResults++
  else if (item?.type === 'reasoning') {
    audit.reasoning++
    if (item.encrypted_content) audit.encryptedOmitted++
  } else if (isUserItem(item)) audit.userMessages++
  else audit.otherItems++
}

// Match known nonempty text parts in order within their own converted item.
// Attribution labels may precede the text. No prompts, arguments, summaries
// or ciphertext are retained in the report. This is not a semantic score.
function checkFoldedText(audit, item, parts) {
  let cursor = 0
  function check(text) {
    if (typeof text !== 'string' || !text) return
    audit.textParts++
    while (cursor < parts.length) {
      const value = parts[cursor++].text
      if (value === text || (typeof value === 'string' && value.endsWith('\n' + text))) {
        audit.textKept++
        break
      }
    }
  }
  function content(value) {
    if (!Array.isArray(value)) return check(value)
    for (const part of value) {
      if (typeof part === 'string') check(part)
      else if (['input_text', 'output_text', 'text'].includes(part?.type)) check(part.text)
    }
  }
  const args = call => check(call?.function?.arguments ?? call?.arguments)
  if (item?.role === 'assistant') {
    content(item.content)
    if (Array.isArray(item.tool_calls)) item.tool_calls.forEach(args)
    if (item.function_call) args(item.function_call)
  } else if (hasStandardOutput(item)) content(item.output !== undefined ? item.output : item.content)
  else if (TOOL_CALL_TYPES.has(item?.type)) {
    args(item)
    check(item.input)
    if (item.type === 'mcp_call') content(item.output)
  }
}

// Stable mode keeps the same boundary for successive append-only inputs.
// At budget 80, 81..88 turns all quote the first eight. No session or
// transcript cache is needed, even when a chat is resumed or branched.
function stableTarget(before, cap) {
  const step = Math.min(8, cap - MIN_NATIVE_TURNS + 1)
  return before - Math.ceil((before - cap) / step) * step
}

function foldExcessModelTurns(
  body,
  keepTurns = 80,
  chunk = 70,
  style = 'lossless',
  policy = 'auto',
  rejectedIndex,
  summarizeThrough = -1
) {
  const field = getTurnField(body)
  if (!field) return { body, folded: 0, remaining: 0, total: 0, providerTurns: 0 }
  const list = body[field]
  const total = countModelTurns(list)
  const before = providerTurnCount(list)
  const requested = Number.isInteger(keepTurns) && keepTurns > 0 ? keepTurns : 0
  const budgetCap = Math.max(requested, MIN_NATIVE_TURNS)
  if (before <= budgetCap) {
    return { body, folded: 0, remaining: total, total, providerTurns: before }
  }

  const responsesInput = field === 'input'
  const useCompact = style === 'compact'
  const standalone = style === 'standalone'
  const preserve = responsesInput && !useCompact && !standalone && policy !== 'summaries'
  const target = preserve && policy === 'stable' ? stableTarget(before, budgetCap) : budgetCap
  const groups = groupItems(list, standalone)
  if (responsesInput) {
    for (const group of groups) {
      if (group.items.some(nativeState)) group.protected = true
    }
  }
  // Protected groups remain native on either side of the cut. Reserve their
  // cost up front so a protected older call doesn't silently exceed the cap.
  let charged = groups.reduce((sum, group) => sum + (group.protected ? group.budgetCost : 0), 0)
  let kept = 0,
    cutIndex = groups.length
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]
    const extra = group.protected ? 0 : group.budgetCost
    if (charged + extra > target && kept >= MIN_NATIVE_TURNS) break
    charged += extra
    // Reasoning alone cannot satisfy the minimum number of replies/calls.
    kept += group.cost
    cutIndex = i
  }

  // These positions are request-local and never leave the history engine.
  // They distinguish rejections of older items from errors in the native tail.
  const preservedIndices = new Set()
  let olderSummaries = 0
  const audit = {
    replies: 0,
    toolCalls: 0,
    toolResults: 0,
    userMessages: 0,
    reasoning: 0,
    otherItems: 0,
    encryptedOmitted: 0,
    encryptedWithoutSummary: 0,
    summariesKept: 0,
    mediaKept: 0,
    mediaOmitted: 0,
    textParts: 0,
    textKept: 0,
    shortenedItems: 0,
    shortenedArchives: 0,
    fallbackItems: 0,
  }
  const out = []
  const pending = []
  const step = Math.max(1, chunk) * 4
  const flush = () => {
    if (pending.length) out.push(markFolded(archiveSegment(pending, responsesInput, audit)))
    pending.length = 0
  }
  let folded = 0
  let marked = false

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    const inFold = i < cutIndex
    // Protected instructions (system/developer) keep their exact position.
    if (!inFold || group.protected) {
      flush()
      for (const item of group.items) out.push(item)
      continue
    }

    if (useCompact) {
      // Never put the two sides of a linked call into separately evictable blobs.
      if (pending.length + group.items.length > step) flush()
      for (const item of group.items) {
        countFoldedItem(audit, item)
        pending.push(item)
        folded++
      }
      continue
    }

    for (const item of group.items) {
      // Preserve text emits one item per input. A provider can identify a
      // particular item in the output array as incompatible on a retry.
      if (preserve && encryptedReasoning(item) && out.length > summarizeThrough && out.length !== rejectedIndex) {
        preservedIndices.add(out.length)
        if (readableSummary(item)) olderSummaries++
        out.push(item)
        continue
      }
      // User items already sit in the non-counted role: leave them untouched.
      if (isUserItem(item)) {
        out.push(item)
        continue
      }
      countFoldedItem(audit, item)
      const converted = convertItemToUser(item, responsesInput, audit, standalone)
      if (converted && converted.parts.length) {
        const message = losslessMessage(converted, !marked)
        checkFoldedText(audit, item, message.content)
        out.push(markFolded(message, group))
        marked = true
      } else {
        // Nothing replayable: keep a minimal text trace rather than dropping it.
        audit.fallbackItems++
        out.push(markFolded(archiveSegment([item], responsesInput, audit), group))
      }
      folded++
    }
  }

  flush()
  return {
    body: folded ? { ...body, [field]: out } : body,
    folded,
    target,
    preservedIndices,
    olderSummaries,
    audit: folded ? audit : undefined,
    remaining: countModelTurns(out),
    total,
    providerTurns: providerTurnCount(out),
  }
}

// This fallback is for local diagnostics only. Never send it upstream.
function synthesizeSessionKey(body) {
  if (typeof body.input === 'string' && body.input.trim()) {
    return 'ts-synth-' + crypto.createHash('sha256').update(body.input).digest('hex').slice(0, 24)
  }
  const field = getTurnField(body)
  if (!field) return null
  for (const item of body[field]) {
    if (!isUserItem(item)) continue
    const seed = extractText(item).trim().slice(0, 16_384)
    if (!seed) continue
    const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)
    return `ts-synth-${digest}`
  }
  return null
}

function headerGetter(headers) {
  if (typeof headers === 'function') return headers
  return name => {
    if (!headers) return null
    if (typeof headers.get === 'function') return headers.get(name)
    const value = headers[name]
    return typeof value === 'string' ? value : null
  }
}

function readRequestKey(body, headers) {
  const candidates = [body?.prompt_cache_key, body?.session_id, body?.conversation_id]
  const userId = body?.metadata?.user_id
  if (typeof userId === 'string') {
    const match = userId.match(/sess-([0-9a-f-]{16,64})/i)
    if (match) candidates.push(match[1])
  }
  const get = headerGetter(headers)
  for (const name of ['prompt_cache_key', 'session_id', 'x-session-id', 'session-id'])
    candidates.push(get(name))
  return candidates.find(value => typeof value === 'string' && value.length > 0) || null
}

function safeSessionKey(value) {
  return sessionMapKey('validate', value) !== null
}

module.exports = {
  MIN_NATIVE_TURNS,
  FOLD_STYLES,
  convertItemToUser,
  foldExcessModelTurns,
  countModelTurns,
  getTurnList,
  groupItems,
  historyShape,
  providerTurnCount,
  encryptedReasoning,
  synthesizeSessionKey,
  readRequestKey,
  safeSessionKey,
  sessionMapKey,
}
