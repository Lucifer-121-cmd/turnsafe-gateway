'use strict'

// Only messages produced by this process can be evicted. Labels inside a
// client's text are untrusted. The group identity never goes on the wire.
const foldedGroups = new WeakMap()
const DEFAULT_MAX_INPUT_TOKENS = 230000
const MAX_INPUT_TOKENS = 240000
const ITEM_OVERHEAD = 12

function inputTokenLimit(value) {
  if (value === undefined || value === '') return DEFAULT_MAX_INPUT_TOKENS
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value)
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INPUT_TOKENS)
    throw RangeError('TURNSAFE_MAX_INPUT_TOKENS must be an integer from 1 to ' + MAX_INPUT_TOKENS)
  return value
}

function markFolded(message, group = {}) {
  foldedGroups.set(message, group)
  return message
}

function foldedGroup(message) {
  return foldedGroups.get(message)
}

// Estimate the entire serialized request, including instructions, schemas,
// state and JSON escaping. Charge punctuation separately and round each run
// up. Dense identifiers and opaque strings get a larger allowance. The
// configured ceiling applies to this estimate. Provider tokenization and
// hidden context may differ, hence the separate allowance below 250k.
const isLetter = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)

// Count early byte-pair merges on short ASCII words. The small tables
// contain only the most frequent letter merges, in rank order. Stopping
// early usually counts more pieces than full tokenization. Use the larger
// result from the two encodings. No request text is cached across calls.
const tables = require('./word-ranks.json')
function ranks(rows) {
  return new Map(
    rows
      .join('|')
      .split('|')
      .map((word, rank) => [word, rank])
  )
}
const o200k = ranks(tables.o200k_base)
const cl100k = ranks(tables.cl100k_base)

function pieces(word, table) {
  if (table.has(word)) return 1
  if (word.length === 2) return 2
  const parts = word.split('')
  const pairs = []
  for (let i = 0; i < parts.length - 1; i++) pairs.push(table.get(parts[i] + parts[i + 1]))
  // At most 16 letters and one leading space. Merge the lowest available
  // rank, updating only its two neighbors. Other pairs keep their ranks.
  for (;;) {
    let best = Infinity,
      pos = -1
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i] < best) {
        best = pairs[i]
        pos = i
      }
    }
    if (pos < 0) return parts.length
    parts[pos] += parts[pos + 1]
    parts.splice(pos + 1, 1)
    pairs.splice(pos, 1)
    if (pos > 0) pairs[pos - 1] = table.get(parts[pos - 1] + parts[pos])
    if (pos < pairs.length) pairs[pos] = table.get(parts[pos] + parts[pos + 1])
  }
}

// Mixed-case runs include encoded reasoning. Count only same-case pairs in
// BOTH tables. Leave a gap between matches so overlapping merges cannot count
// twice. The last capital before lowercase can start a separate word.
const commonPairs = new Uint8Array(128 * 128)
for (const pair of o200k.keys()) {
  if (/^(?:[a-z]{2}|[A-Z]{2})$/.test(pair) && cl100k.has(pair))
    commonPairs[pair.charCodeAt(0) * 128 + pair.charCodeAt(1)] = 1
}
function denseCost(text, start, end) {
  let count = end - start
  for (let i = start; i + 1 < end; i++) {
    const a = text.charCodeAt(i)
    if (a < 97 && i + 2 < end && text.charCodeAt(i + 2) >= 97) continue
    if (commonPairs[a * 128 + text.charCodeAt(i + 1)]) {
      count--
      i += 2
    }
  }
  return count
}

function textCost(text, cache) {
  let total = 0
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i++)
    if (c >= 128) {
      total += c < 2048 ? 2 : 3
      if (c >= 0xd800 && c <= 0xdbff && text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) {
        total++
        i++
      }
      continue
    }
    const letter = isLetter(c)
    const digit = c >= 48 && c <= 57
    if (!letter && !digit && c !== 32) {
      total++
      // A contraction or an identifier prefix can change the split of
      // the following word. The letter tables cover only space prefixes.
      if ((c === 39 || c === 46 || c === 95) && isLetter(text.charCodeAt(i))) total++
      continue
    }
    const start = i - 1
    if (letter) {
      let mixed = false
      while (isLetter(text.charCodeAt(i))) {
        if (text.charCodeAt(i) < 97) mixed = true
        i++
      }
      const length = i - start
      if (length === 1) total++
      else if (length > 16 || mixed) total += denseCost(text, start, i)
      else {
        const word = text.slice(start - Number(text.charCodeAt(start - 1) === 32), i)
        let cost = cache.get(word)
        if (cost === undefined) {
          cost = Math.max(pieces(word, o200k), pieces(word, cl100k))
          if (cache.size < 4096) cache.set(word, cost)
        }
        total += cost
      }
      continue
    }
    while (i < text.length) {
      const next = text.charCodeAt(i)
      if (digit ? next < 48 || next > 57 : next !== 32) break
      i++
    }
    const length = i - start
    if (digit) total += Math.ceil(length / 2)
    else {
      // A trailing space can be a separate token before the next number,
      // e.g. the two spaces between columns in a numeric table. A word
      // with a leading space has already included that space in its cost.
      total += Math.ceil((length - 1) / 4) + Number(!isLetter(text.charCodeAt(i)))
    }
  }
  return total
}

function measure(body, wire, cache = new Map(), includeBytes = false) {
  const items =
    (Array.isArray(body.input) ? body.input.length : 0) +
    (Array.isArray(body.messages) ? body.messages.length : 0) +
    (Array.isArray(body.contents) ? body.contents.length : 0)
  const tools = Array.isArray(body.tools) ? body.tools.length : 0
  const canonical = JSON.stringify(body)
  const overhead = 48 + ITEM_OVERHEAD * items + 24 * tools
  const canonicalTokens = overhead + textCost(canonical, cache)
  let originalInputTokens = canonicalTokens
  // Unchanged gateway requests can retain the client's original formatting.
  if (wire != null) {
    const raw = wire.toString('utf8')
    if (raw !== canonical) originalInputTokens = Math.max(canonicalTokens, overhead + textCost(raw, cache))
  }
  // Keep numeric lengths only. A long search must not hold serialized
  // transcripts from earlier candidates while projecting another body.
  const bytes = includeBytes ? Buffer.byteLength(wire ?? canonical) : undefined
  return { originalInputTokens, canonicalTokens, bytes }
}

function estimateInputTokens(body, wire) {
  return measure(body, wire).originalInputTokens
}

// Report the contribution of opaque values once, only on the selected plan.
// This is a subset of the serialized estimate, not extra provider usage.
function encryptedInputTokens(body) {
  let total = 0
  if (Array.isArray(body.input)) {
    const cache = new Map()
    for (const item of body.input) {
      if (item?.type === 'reasoning' && typeof item.encrypted_content === 'string')
        total += textCost(JSON.stringify(item.encrypted_content), cache) - 2
    }
  }
  return total
}

function marker(field, count) {
  const text =
    '[[TurnSafe archived ' +
    count +
    ' older folded ' +
    (count === 1 ? 'item' : 'items') +
    ' locally to fit the input limit. Remaining earlier messages are quoted history.]]'
  return field === 'input'
    ? { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
    : { role: 'user', content: text }
}

// Replace only process-marked quotes. All retained records keep their object
// identity, including protocol-specific blocks owned by a native encoder.
function withoutQuotes(body, field, records, count, notice = marker(field, count)) {
  const kept = []
  let next = 0
  for (const [index, item] of body[field].entries()) {
    if (next < count && index === records[next].index) {
      if (!next) kept.push(notice)
      next++
    } else kept.push(item)
  }
  return { ...body, [field]: kept }
}

// This is pure planning. Only an accepted plan is written to the private
// archive, and the caller must complete that write before forwarding it.
function planInputBudget(body, limit, wire, enabled = true, projectBody) {
  const maxInputTokens = enabled === false ? null : inputTokenLimit(limit)
  const cache = new Map()
  const project = maxInputTokens !== null && typeof projectBody === 'function'
  const outgoing = project ? projectBody(body) : body
  const originalWire = outgoing === body ? wire : undefined
  // An uncapped request is never evicted. Reuse its serialized byte count
  // in history planning instead of stringifying a large folded chat again.
  const initial = measure(outgoing, originalWire, cache, project || maxInputTokens === null)
  const { originalInputTokens, canonicalTokens } = initial
  const field = Array.isArray(body.input) ? 'input' : Array.isArray(body.messages) ? 'messages' : null
  function result(prepared, estimatedInputTokens, records = [], projected = outgoing, measured = initial) {
    return {
      ...(maxInputTokens === null && { bodyBytes: measured.bytes }),
      ...(project && {
        projectedBytes: measured.bytes,
        projectedEncryptedTokens: encryptedInputTokens(projected),
      }),
      body: prepared,
      field,
      records,
      budget: {
        originalInputTokens,
        estimatedInputTokens,
        maxInputTokens,
        evictedItems: records.length,
        nearLimit: maxInputTokens !== null && estimatedInputTokens * 100 >= maxInputTokens * 85,
        blocked: maxInputTokens !== null && estimatedInputTokens > maxInputTokens,
      },
    }
  }
  if (maxInputTokens === null || originalInputTokens <= maxInputTokens || !field)
    return result(body, originalInputTokens)

  const list = body[field]
  const ends = new Map()
  for (let i = 0; i < list.length; i++) {
    const group = foldedGroups.get(list[i])
    if (group) ends.set(group, i)
  }
  // Walk once from oldest to newest. Never cut inside an interval, even
  // for interleaved results or a protected item in the middle of a group.
  const records = []
  // Translations can merge messages, omit opaque fields, and re-encode
  // native content. Canonical quote sizes cannot predict the resulting
  // token count. Search the legal boundaries and measure each actual body.
  if (project) {
    const cuts = []
    let end = -1
    for (let i = 0; i < list.length; i++) {
      const group = foldedGroups.get(list[i])
      if (!group) continue
      end = Math.max(end, ends.get(group))
      records.push({ index: i, item: list[i] })
      if (i === end) cuts.push(records.length)
    }
    let low = 0, high = cuts.length - 1, best
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const count = cuts[mid]
      const candidate = withoutQuotes(body, field, records, count)
      const projected = projectBody(candidate)
      const measured = measure(projected, undefined, cache, true)
      if (measured.originalInputTokens <= maxInputTokens) {
        best = { candidate, count, projected, measured }
        high = mid - 1
      } else low = mid + 1
    }
    if (!best) return result(body, originalInputTokens)
    const { candidate, count, projected, measured } = best
    return result(candidate, measured.originalInputTokens, records.slice(0, count), projected, measured)
  }
  // Changed requests are sent as canonical JSON. Do not charge indentation
  // from an earlier representation after the first eviction.
  let end = -1,
    remaining = canonicalTokens
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const group = foldedGroups.get(item)
    if (!group) continue
    end = Math.max(end, ends.get(group))
    records.push({ index: i, item })
    // Subtract the item plus one separator. Adding the marker below puts
    // one separator back, including when only one item was removed.
    remaining -= textCost(JSON.stringify(item), cache) + ITEM_OVERHEAD + 1
    if (i < end || remaining >= maxInputTokens) continue
    const notice = marker(field, records.length)
    if (remaining + textCost(JSON.stringify(notice), cache) + ITEM_OVERHEAD + 1 > maxInputTokens) continue
    const prepared = withoutQuotes(body, field, records, records.length, notice)
    const final = measure(prepared, undefined, cache).originalInputTokens
    if (final <= maxInputTokens) return result(prepared, final, records)
    break // Fail closed if accounting drifts from the final serialization.
  }
  return result(body, originalInputTokens)
}

module.exports = {
  DEFAULT_MAX_INPUT_TOKENS,
  MAX_INPUT_TOKENS,
  inputTokenLimit,
  markFolded,
  foldedGroup,
  estimateInputTokens,
  encryptedInputTokens,
  planInputBudget,
}
