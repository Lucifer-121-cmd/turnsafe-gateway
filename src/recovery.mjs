// Native Responses compaction is a separate, opt-in provider operation. This
// module never sends requests. The relay owns cancellation, billing and retries.
import { createHash } from 'node:crypto'
import { estimateInputTokens, foldedGroup, inputTokenLimit } from './input-budget.cjs'
import { requestKeys, safeSessionKey } from './session-adapter.cjs'
import { supportsCompaction } from '../web/endpoint-routing.js'

const pairs = new Map([
  ['function_call', 'function_call_output'],
  ['custom_tool_call', 'custom_tool_call_output'],
  ['computer_call', 'computer_call_output'],
  ['local_shell_call', 'local_shell_call_output'],
  ['shell_call', 'shell_call_output'],
  ['tool_search_call', 'tool_search_output'],
  ['apply_patch_call', 'apply_patch_call_output'],
])
const outputs = new Set(pairs.values())
const controls = new Set([
  'compaction', 'context_compaction', 'configuration_update', 'additional_tools',
  'reasoning_deadline', 'agent_message', 'mcp_list_tools',
])
const standalone = new Set([
  'web_search_call', 'file_search_call', 'image_generation_call', 'code_interpreter_call', 'mcp_call',
])
const object = value => !!value && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const complete = item => item.status == null || item.status === 'completed'

// A group ends only after all overlapping calls in it have matching results.
// Reasoning stays attached to the transaction that follows it. Skip unfamiliar
// and incomplete histories instead of guessing where to cut a provider input.
function groupsOf(input, fromProvider = false) {
  const groups = []
  // Folded tool pairs still need one boundary even when both sides now
  // look like ordinary user messages. Only the local adapter marks them.
  const foldedEnds = new Map()
  for (let i = 0; i < input.length; i++) {
    const group = foldedGroup(input[i])
    if (group) foldedEnds.set(group, i)
  }
  let foldedThrough = -1
  const pending = new Map()
  const seen = new Set()
  let start = 0, anchored = false, model = false, tool = false
  for (let i = 0; i < input.length; i++) {
    const item = input[i]
    const group = foldedGroup(item)
    if (group) foldedThrough = Math.max(foldedThrough, foldedEnds.get(group))
    if (typeof item === 'string' && !fromProvider) {
      // String input items are user prompts. The active prompt is located
      // against the client input below, independent of archive notices.
    } else if (!object(item) || !complete(item)) return null
    else if (item.type && item.type !== 'message' && item.role != null) return null
    else if (item.type === 'message' || item.type == null) {
      if (item.tool_calls || item.function_call) return null
      if (typeof item.content !== 'string' && !Array.isArray(item.content)) return null
      if (item.role === 'developer' || item.role === 'system') {
        if (fromProvider) return null
        anchored = true
      } else if (item.role === 'assistant' || (item.role === 'user' && group)) model = true
      else if (item.role !== 'user') return null
    } else if (pairs.has(item.type)) {
      const id = item.call_id || item.id
      // Local shell results can identify either the call or the item.
      const ids = item.type === 'local_shell_call' && item.id && item.id !== id ? [id, item.id] : [id]
      const pair = { ids, output: pairs.get(item.type) }
      for (const key of ids) {
        if (!nonempty(key) || seen.has(key)) return null
        seen.add(key)
        pending.set(key, pair)
      }
      model = tool = true
    } else if (outputs.has(item.type)) {
      const id = item.call_id || item.id
      const pair = pending.get(id)
      if (pair?.output !== item.type) return null
      for (const key of pair.ids) pending.delete(key)
    } else if (controls.has(item.type)) {
      if (fromProvider && item.type !== 'compaction') return null
      if (item.type === 'compaction' && (!nonempty(item.encrypted_content) ||
          (item.id != null && !nonempty(item.id)))) return null
      anchored = true
    } else if (item.type === 'reasoning' || standalone.has(item.type)) {
      model = true
      if (item.type !== 'reasoning') tool = true
    } else return null
    if (i < foldedThrough || pending.size || (item?.type === 'reasoning' && i + 1 < input.length)) continue
    groups.push({ start, end: i + 1, anchored, model, tool })
    start = i + 1
    anchored = model = tool = false
  }
  return pending.size ? null : groups
}

// Prefer completed exchanges preceding the active user. For single-prompt
// coding runs, completed work between that prompt and the latest tool chain is
// also eligible. Never move instructions or state to a different position.
function interval(input, original) {
  const isUser = item => typeof item === 'string' || (item?.role === 'user' && !foldedGroup(item))
  const prompt = original.findLast(isUser)
  if (prompt === undefined) return null
  let active = input.lastIndexOf(prompt)
  if (active < 0) {
    // After a relay correction the same request can have been re-parsed.
    const serialized = JSON.stringify(prompt)
    active = input.findLastIndex(item => isUser(item) && JSON.stringify(item) === serialized)
    if (active < 0) return null
  }
  const groups = groupsOf(input)
  if (!groups?.length) return null
  const user = groups.findIndex(group => group.end > active)
  const tool = groups.findLastIndex(group => group.tool)
  const largest = (from, to) => {
    let best = null, weight = 0, total = 0, start = from
    for (let i = from; i < to; i++) {
      const group = groups[i]
      if (group.anchored) {
        start = i + 1
        total = 0
        continue
      }
      for (let j = group.start; j < group.end; j++) total += Buffer.byteLength(JSON.stringify(input[j]))
      if (total > weight && group.model) {
        best = { start: groups[start].start, end: group.end }
        weight = total
      }
    }
    return best
  }
  return largest(0, user) ?? largest(user + 1, tool >= 0 ? tool : groups.length - 1)
}

// A checkpoint can be accompanied by echoed input records. Store their
// positions instead of retaining prompt text, reasoning or tool output. If
// the provider rewrites those records, use the window once without caching.
function cacheValue(output, input) {
  const records = []
  let index = 0
  for (const item of output) {
    if (item.type === 'compaction') {
      if (Object.keys(item).some(k => !['id', 'type', 'encrypted_content', 'status'].includes(k))) return null
      records.push(item)
    } else {
      const value = JSON.stringify(item)
      while (index < input.length && JSON.stringify(input[index]) !== value) index++
      if (index === input.length) return null
      records.push(index++)
    }
  }
  return JSON.stringify(records)
}

// Reuse is opt-in, memory-only and isolated by account, client and session.
const caches = new WeakMap()
export function createRecoveryCache({ maxEntries = 16, maxBytes = 4 * 1024 * 1024, ttlMs = 900000, now = Date.now } = {}) {
  if (![maxEntries, maxBytes, ttlMs].every(n => Number.isSafeInteger(n) && n >= 0))
    throw new RangeError('Invalid checkpoint cache limits.')
  const entries = new Map()
  let bytes = 0, generation = 0
  function remove(key) {
    const entry = entries.get(key)
    if (entry) bytes -= entry.size
    entries.delete(key)
  }
  function prune() {
    const t = now()
    for (const [key, entry] of entries) if (t < entry.time || t - entry.time >= ttlMs) remove(key)
  }
  const cache = {
    clear() { entries.clear(); bytes = 0; generation++ },
    stats() { prune(); return { entries: entries.size, bytes } },
  }
  caches.set(cache, {
    get generation() { return generation },
    get(key) {
      prune()
      const entry = entries.get(key)
      return entry ? JSON.parse(entry.value) : null
    },
    set(key, value) {
      const size = Buffer.byteLength(value)
      if (!maxEntries || !ttlMs || size > maxBytes) return
      prune()
      remove(key)
      while (entries.size && (entries.size >= maxEntries || bytes + size > maxBytes))
        remove(entries.keys().next().value)
      entries.set(key, { value, size, time: now() })
      bytes += size
    },
  })
  return cache
}

const scopeHeaders = [
  'prompt_cache_key', 'session_id', 'x-session-id', 'session-id', 'openai-project', 'openai-organization',
]
function cacheKey({ provider, profile, keyId, body, originalBody = body }, headers, start, request) {
  // Use the original client hints even when the prepared request omits one.
  // Distinct hints keep their field positions, as in routing and history.
  const keys = requestKeys(originalBody, headers)
  const ids = keys.filter(Boolean)
  if (!ids.length || !ids.every(id => nonempty(id) && safeSessionKey(id)) ||
      ![provider.id, provider.account, profile.id, keyId].every(nonempty)) return null
  const session = ids.every(id => id === ids[0]) ? ids[0] : keys
  // Continue binding the actual forwarded controls and account headers.
  const scope = scopeHeaders.map(name => headers[name])
  const { input, ...controls } = body
  // Hash exact bytes of the full prefix, including untouched instructions.
  // A changed model, tool schema, account or earlier edit invalidates reuse.
  return createHash('sha256')
    .update(JSON.stringify([provider.id, provider.account, provider.protocol, profile.id, keyId, session, scope, controls]))
    .update(JSON.stringify(input.slice(0, start)))
    .update(JSON.stringify(request))
    .digest('hex')
}

function normalizedHeaders(headers) {
  const entries = typeof headers?.entries === 'function' ? [...headers.entries()] : Object.entries(headers ?? {})
  return Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), value]))
}

function selfContained(body) {
  return object(body) && Array.isArray(body.input) && !body.messages &&
    !body.previous_response_id && !body.conversation && !body.background &&
    (body.instructions == null || typeof body.instructions === 'string') &&
    !body.input.some(item => item?.type === 'item_reference' || item?.type === 'compaction_trigger')
}

// A null plan means the relay must not issue a compact request. A null result
// means the original error should stand. Do not loop on a failed checkpoint.
export function planCompaction(options = {}) {
  const { body, originalBody = body, provider, profile, headers = {}, cache, maxInputTokens,
    cause, committed, attemptsLeft, maxBodyBytes = Infinity } = options
  if (cause !== 'context' || committed || !Number.isInteger(attemptsLeft) || attemptsLeft < 2 ||
      profile?.autoCompact !== true || profile.mode === 'relaydesk' || !supportsCompaction(provider) ||
      !selfContained(body) || !selfContained(originalBody) || !nonempty(body.model) ||
      Object.hasOwn(originalBody, 'context_management')) return null
  const normalized = normalizedHeaders(headers)
  if (Object.hasOwn(normalized, 'idempotency-key')) return null
  const limit = profile.inputLimitEnabled === false ? Infinity : inputTokenLimit(profile.maxInputTokens ?? maxInputTokens)
  const beforeTokens = estimateInputTokens(body)
  const beforeBytes = Buffer.byteLength(JSON.stringify(body))
  // Compact only what the relay actually sent. An archive marker can
  // replace exactly one item, so matching array lengths prove nothing.
  const range = interval(body.input, originalBody.input)
  if (!range) return null
  const { start, end } = range
  const prefixItems = end - start, retainedItems = body.input.length - prefixItems
  const request = { model: body.model, input: body.input.slice(start, end) }
  if (typeof body.instructions === 'string') request.instructions = body.instructions
  if (Buffer.byteLength(JSON.stringify(request)) > maxBodyBytes || estimateInputTokens(request) > limit) return null
  const storage = profile.foldCache === true && caches.get(cache)
  const key = storage && cacheKey(options, normalized, start, request)
  const generation = storage?.generation

  function replacement(output, reused) {
    if (!Array.isArray(output) || !output.some(item => item?.type === 'compaction') || !groupsOf(output, true)) return null
    const input = [...body.input.slice(0, start), ...output, ...body.input.slice(end)]
    // Recheck for tool ID collisions with the untouched part of the request.
    if (!groupsOf(input)) return null
    const retryBody = { ...body, input }
    const bytes = Buffer.from(JSON.stringify(retryBody))
    if (bytes.length >= beforeBytes || bytes.length > maxBodyBytes) return null
    const afterTokens = estimateInputTokens(retryBody)
    if (afterTokens >= beforeTokens || afterTokens > limit) return null
    const saved = key && !reused && cacheValue(output, request.input)
    return {
      body: retryBody, bytes, beforeTokens, afterTokens, prefixItems, retainedItems, reused,
      remember() { if (saved && generation === storage.generation) storage.set(key, saved) },
    }
  }
  return {
    request, prefixItems, retainedItems,
    cached() {
      const saved = key && generation === storage.generation && storage.get(key)
      if (!saved) return null
      return replacement(saved.map(item => Number.isInteger(item) ? structuredClone(request.input[item]) : item), true)
    },
    apply(result) {
      if (!object(result) || result.error || !complete(result) ||
          (result.object != null && result.object !== 'response.compaction')) return null
      return replacement(result.output, false)
    },
  }
}
