import { extractInputTokens, extractUsage } from './usage.mjs'
import { compatibilityError, providerReport } from './reasoning.mjs'

// Only recognized codes may appear in diagnostics. Provider error messages
// and unknown codes may include user inputs or credentials.
const clientCodes = new Set([
  'client_not_allowed',
  'session_turn_limit_exceeded',
  'session_request_limit_exceeded',
  'invalid_api_key',
  'invalid_request_error',
  'invalid_encrypted_content',
  'unknown_parameter',
  'unsupported_value',
  'unsupported_parameter',
  'context_length_exceeded',
  'insufficient_quota',
  'rate_limit_exceeded',
  'model_not_found',
])
const publicCodes = new Set([...clientCodes, 'gateway_queue_full', 'server_error', 'upstream_error'])
export const knownProviderCode = code => (publicCodes.has(code) ? code : undefined)
export const refused = code => clientCodes.has(code)

const hardLimits = new Set(['session_turn_limit_exceeded', 'session_request_limit_exceeded'])
const limitCode = error =>
  hardLimits.has(error?.code) ? error.code : hardLimits.has(error?.type) ? error.type : undefined

// Display only a count explicitly reported in a structured turn-limit error.
// Never use message text for retry decisions or retain it in diagnostics.
export function reportedTurns(error) {
  if (limitCode(error) !== 'session_turn_limit_exceeded') return
  const message = error.message
  if (typeof message !== 'string' || message.length > 4096) return
  const counts = new Set()
  const pattern = /\breached\s+(\d{1,7})\s+model\s+turns\b|已(?:回复|满)\s*(\d{1,7})\s*轮/gi
  for (const match of message.matchAll(pattern)) counts.add(Number(match[1] ?? match[2]))
  if (counts.size === 1) return counts.values().next().value
}

// A hard limit overrides conflicting transient or compatibility codes, even
// if the provider wraps an error in a successful HTTP response.
export function sessionLimit(value) {
  for (const error of [value?.response?.error, value?.error, value]) {
    const code = limitCode(error)
    if (code) return { code, reportedTurns: reportedTurns(error) }
  }
}

// Inspect structured errors only. A timeout *parameter* in a validation
// message or an arbitrary model answer is not a reason to repeat work.
export function permanent(error) {
  const values = [error?.code, error?.type].filter(v => typeof v === 'string').join(' ')
  return /invalid_|unsupported_|client_not_allowed|unauthori[sz]ed|authentication|permission|forbidden|insufficient_quota|billing|not_found|content_filter|context_length|cancelled|session_(request|turn)_limit/i.test(
    values
  )
}
export function contextError(error) {
  return [error?.code, error?.type].includes('context_length_exceeded')
}
export function errorCause(error) {
  if (permanent(error)) return
  const codes = [error?.code, error?.type, error?.status, error?.status_code]
    .filter(v => typeof v === 'string' || typeof v === 'number')
    .join(' ')
  const text = typeof error === 'string' ? error.trim() : codes
  if (/\bgateway_queue_full\b|^queue[ _-](is )?full$/i.test(text)) return 'gateway_queue_full'
  if (/\brate[ _-]?limit(ed|[ _-]exceeded|[ _-]error)?\b|\b429\b/i.test(text)) return 'rate_limit_exceeded'
  if (/\b(timeout|request_timeout|gateway_timeout|upstream_timeout)\b/i.test(text)) return 'timeout'
  if (/\b(server_error|upstream_error|overloaded|service_unavailable|5\d\d)\b/i.test(text))
    return 'upstream_5xx'
}

export class Pushback extends Error {
  constructor(cause, status = cause === 'rate_limit_exceeded' ? 429 : cause === 'timeout' ? 504 : 502) {
    super(cause)
    this.reason = cause
    this.status = status
  }
}

export function errorFrame(code, message) {
  const body = JSON.stringify({ type: 'error', code, message, error: { code, message } })
  return `event: error\ndata: ${body}\n\n`
}

// Preserve original bytes (including CRLF and multi-line data). A connection
// can break anywhere in a delimiter or UTF-8 codepoint. Keep the last partial
// frame private and avoid repeatedly copying an expanding buffer.
async function* frames(source) {
  const parts = []
  let bytes = 0,
    empty = true,
    cr = false,
    boundary = false
  function append(part) {
    if (!part.length) return
    bytes += part.length
    if (bytes > 16 * 1024 * 1024) throw new RangeError('Oversized SSE event')
    parts.push(part)
  }
  function take() {
    const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes)
    bytes = 0
    parts.length = 0
    return frame
  }
  for await (const chunk of source) {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]
      if (cr) {
        cr = false
        if (boundary) {
          const end = byte === 10 ? i + 1 : i
          append(chunk.subarray(start, end))
          yield take()
          start = end
        }
        if (byte === 10) continue
      }
      if (byte === 13 || byte === 10) {
        boundary = empty
        empty = true
        cr = byte === 13
        if (boundary && !cr) {
          append(chunk.subarray(start, i + 1))
          yield take()
          start = i + 1
        }
      } else {
        empty = false
      }
    }
    append(chunk.subarray(start))
  }
  if (cr && boundary) yield take()
}

const prelude = new Set([
  'ping',
  'keepalive',
  'response.created',
  'response.queued',
  'response.in_progress',
  'response.output_item.added',
  'response.content_part.added',
  'response.reasoning_summary_part.added',
])
const terminal = new Set(['response.completed', 'response.incomplete', 'response.done'])
const failure = new Set(['error', 'response.error', 'response.failed', 'response.cancelled'])

function parseEvent(frame) {
  let event = ''
  const data = []
  for (const line of frame
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  const text = data.join('\n').trim()
  let value
  if (text !== '[DONE]' && (text.startsWith('{') || text.startsWith('['))) {
    try {
      value = JSON.parse(text)
    } catch {
      throw new Pushback('stream')
    }
  }
  return { event, text, value }
}

// Some 4xx responses use event framing. Inspect the bounded error body but
// keep its HTTP status, headers and bytes intact for the client.
export function eventSessionLimit(body, onInput) {
  let limit
  for (const frame of body.toString('utf8').replace(/\r\n?/g, '\n').split('\n\n')) {
    if (!frame.includes('data:')) continue
    try {
      const { value } = parseEvent(frame)
      const input = extractInputTokens(value)
      if (input !== undefined) onInput?.(input)
      limit ??= sessionLimit(value)
    } catch {
      // A malformed error frame carries no structured diagnostic.
    }
  }
  return limit
}

function inspect(frame, report, onInput) {
  const { value, text, event } = parseEvent(frame)
  if (text === '[DONE]') return { done: true }
  const type = value?.type || event
  const input = extractInputTokens(value)
  if (input !== undefined) onInput?.(input)
  if (report) {
    const details = providerReport(value?.response ?? value)
    if (details) report(details)
    if (type === 'response.output_item.done' && value?.item?.type === 'compaction')
      report({ compaction: true })
  }
  const limit = sessionLimit(value)
  if (limit) return { failed: true, ...limit, usage: extractUsage(value) }
  const explicit = errorCause({ code: value?.code, type })
  if (failure.has(type) || failure.has(event) || value?.error || value?.response?.error || explicit) {
    const error = value?.response?.error ?? value?.error ?? value ?? text
    return {
      failed: true,
      code: error?.code ?? error?.type,
      usage: extractUsage(value),
      context: contextError(error),
      compatibility: compatibilityError(error),
      reason: permanent(error) ? undefined : (errorCause(error) ?? explicit),
    }
  }
  if (terminal.has(type))
    return {
      terminal: true,
      terminalEvent: type,
      incomplete: type === 'response.incomplete' || value?.response?.status === 'incomplete',
      usage: extractUsage(value),
    }
  if (!text || prelude.has(type) || value?.delta === '') return { hold: true }
  if (Array.isArray(value?.choices)) {
    // Chat may emit an empty role delta before any text or tool call.
    const incomplete = value.choices.some(choice =>
      ['length', 'content_filter'].includes(choice?.finish_reason)
    )
    const terminal = value.choices.some(choice => typeof choice?.finish_reason === 'string')
    const useful = value.choices.some(
      choice =>
        choice?.finish_reason ||
        choice?.text ||
        Object.entries(choice?.delta ?? {}).some(([key, v]) => key !== 'role' && !!v)
    )
    return {
      hold: !useful,
      terminal,
      terminalEvent: terminal ? 'finish_reason' : null,
      incomplete,
      usage: extractUsage(value),
    }
  }
  return {}
}

export async function forwardEvents(source, write, needsTerminal, replay = () => true, onUsage = () => {}) {
  let started = false,
    completed = false,
    incomplete = false,
    buffered = 0
  const pending = []
  try {
    for await (const frame of frames(source)) {
      const event = inspect(frame, replay.report, replay.input)
      if (event.usage) onUsage(event.usage)
      if (event.failed) replay.failure?.(event.code, event.reason, event.reportedTurns)
      if (event.failed && !started) {
        const cause = event.context ? 'context' : (event.compatibility?.cause ?? event.reason)
        if (cause && replay(cause, event.compatibility?.index)) throw new Pushback(cause)
      }
      // Chat can finish with [DONE] after content. A Responses client
      // also needs a terminal response event before the sentinel.
      if (event.done && needsTerminal && (!started || (needsTerminal === 'responses' && !completed)))
        throw new Pushback('stream')
      if (!started && event.hold) {
        buffered += frame.length
        if (buffered > 2 * 1024 * 1024 || pending.length >= 4096)
          throw new RangeError('Oversized SSE prelude')
        pending.push(frame)
        continue
      }
      if (!started) {
        started = true
        for (const saved of pending) await write(saved)
        pending.length = 0
      }
      await write(frame)
      if (event.failed) return false
      if (event.done) {
        if (!completed) replay.terminal?.('[DONE]')
        return incomplete ? 'incomplete' : true
      }
      if (event.terminal) {
        replay.terminal?.(event.terminalEvent)
        completed = true
        incomplete ||= event.incomplete
      }
    }
  } catch (error) {
    // A reset after the terminal event cannot invalidate an already complete answer.
    if (!completed) throw error
  }
  if (!started || (needsTerminal && !completed)) throw new Pushback('stream')
  return incomplete ? 'incomplete' : true
}
