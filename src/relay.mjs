import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
  createGunzip,
  createBrotliDecompress,
  createInflate,
  gunzip,
  brotliDecompress,
  inflate,
} from 'node:zlib'
import {
  permanent,
  contextError,
  errorCause,
  errorFrame,
  forwardEvents,
  knownProviderCode,
  sessionLimit,
  eventError,
  Pushback,
} from './stream.mjs'
import { extractInputTokens, extractUsage } from './usage.mjs'
import { compatibilityError, providerReport, responseEffort } from './reasoning.mjs'
import { planCompaction } from './recovery.mjs'
import { providerBound } from './routing.mjs'
import { hardRefusal } from './protocol-common.mjs'
import { prepareProtocol, ProtocolError, protocolErrorBody, detectProtocol, googleModel, streamRequested,
  protocolHeaders, canonicalizeClient, withoutKey, upstreamProtocol as resolveUpstreamProtocol } from './protocol.mjs'
import { estimateInputTokens, inputTokenLimit } from './input-budget.cjs'
import { MiB, defaultLimits } from '../web/gateway-settings.js'

export const DEFAULT_RETRY = Object.freeze({
  maxWaitMs: 900_000,
  maxAttempts: 3,
  totalMs: 900_000,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  connectMs: 10_000,
  headersMs: 240_000,
  uploadMs: 120_000,
  timeoutMs: 120_000,
  heartbeatMs: 12_000,
  // Codex uploads the complete history, including opaque reasoning, before
  // folding can run. This byte ceiling is independent of the token option.
  maxBodyBytes: defaultLimits.maxBodyMiB * MiB,
})

const blockedHeaders = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-turnsafe-key',
  'x-gateway-admin',
  'x-relaydesk',
  'x-gateway',
  'host',
  'content-length',
  'expect',
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'x-goog-user-project',
  'x-auth-token',
  'origin',
  'referer',
  'forwarded',
  'content-security-policy',
  'clear-site-data',
  'service-worker-allowed',
]
const causes = {
  gateway_queue_full: 'gateway queue full',
  rate_limit_exceeded: 'rate limited',
  upstream_5xx: 'upstream 5xx',
  network: 'upstream connection interrupted',
  timeout: 'upstream timeout',
  context: 'Retry with a smaller history',
  reasoning: 'Provider rejected encrypted history · retry with older summaries',
  compaction: 'Provider rejected compaction · retry without the gateway threshold',
  stream: 'stream ended before a usable response',
  model: 'Requested model unavailable · trying the next configured model',
  native_compact: 'Requesting provider compaction',
}
const eventHeaders = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
}
const httpStatus = code => `${code} ${http.STATUS_CODES[code] || 'Upstream Error'}`
const correction = cause => ['context', 'reasoning', 'compaction'].includes(cause)

class RelayError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

function headers(source) {
  const result = { ...source }
  for (const name of blockedHeaders) delete result[name]
  for (const name of (source.connection || '').split(',')) delete result[name.toLowerCase().trim()]
  for (const name of Object.keys(result)) {
    if (/^(x-forwarded-|access-control-|x-turnsafe-|x-gateway-|sec-fetch-)/.test(name)) delete result[name]
  }
  return result
}

function requestPath(base, url) {
  // Only the configured URL determines the destination, even for unusual input
  // such as //host. Don't re-encode query strings, IDs or repeated parameters.
  const pathname = url.split('?', 1)[0]
  if (
    !/^\/v1(?:\/|$)/.test(pathname) ||
    url.includes('#') ||
    /\\|%5c|(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/i.test(pathname)
  ) {
    throw new RelayError(400, 'Invalid API path')
  }
  const suffix = url.slice(3)
  const prefix = base.pathname.replace(/\/$/, '')
  return (prefix || (suffix.startsWith('/') ? '' : '/')) + suffix
}

export function bodyLimitError(bytes, limit, stage = 'upload', partial = false) {
  const subject = stage === 'upload' ? 'Incoming request before folding' : 'Prepared request'
  const message = subject + ' (' + (partial ? 'at least ' : '') + bytes + ' bytes) exceeds the local gateway body limit of ' +
    limit + ' bytes. This limit is separate from input tokens. Review --max-body-mib.'
  const error = new RelayError(413, message, 'gateway_' + stage + '_too_large')
  error.bodyLimit = { stage, bytes, limit, partial }
  return error
}

export async function readBody(req, limit, signal, reserveChunk) {
  const declared = Number(req.headers['content-length'])
  if (declared > limit) throw bodyLimitError(declared, limit)
  const parts = []
  let bytes = 0
  const cancel = () => req.destroy()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length
      if (bytes > limit) throw bodyLimitError(bytes, limit, 'upload', true)
      if (reserveChunk && !reserveChunk(chunk.length)) throw new RelayError(503, 'Gateway is at capacity.')
      parts.push(chunk)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes)
}

function metadata(body, req, needsHistory) {
  // Parse once. Untouched requests keep their original bytes for every attempt.
  const acceptsEvents = req.headers.accept?.includes('text/event-stream')
  const encoding = req.headers['content-encoding']
  if (
    body.length &&
    (!encoding || encoding === 'identity') &&
    (needsHistory || /json|text\/plain|^$/i.test(req.headers['content-type'] || ''))
  ) {
    try {
      const parsed = JSON.parse(body)
      const { model, stream } = parsed
      return {
        parsed,
        model,
        stream: stream === true || (stream == null && acceptsEvents),
      }
    } catch {
      /* Invalid or non-JSON bodies are the upstream's decision. */
    }
  }
  return { stream: acceptsEvents }
}

function open(base, options, body, retry, timeout, signal) {
  const transport = base.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const upstream = transport.request(base, { ...options, signal }, resolve)
    upstream.on('error', reject)
    upstream.once('upgrade', (_response, socket) => {
      socket.destroy()
      reject(new RelayError(502, 'Unexpected protocol upgrade'))
    })
    // Socket timeouts alone don't cover DNS, connection setup, and a provider
    // that dribbles incomplete headers without ever finishing the handshake.
    const handshake = setTimeout(timeout, retry.headersMs)
    const connect = setTimeout(timeout, retry.connectMs)
    const connected = () => clearTimeout(connect)
    upstream.once('socket', socket => {
      if (upstream.reusedSocket || (!socket.connecting && (!socket.encrypted || socket.getProtocol?.()))) {
        connected()
      } else {
        socket.once(base.protocol === 'https:' ? 'secureConnect' : 'connect', connected)
      }
    })
    upstream.once('response', connected)
    upstream.once('close', connected)
    upstream.once('response', () => clearTimeout(handshake))
    upstream.once('close', () => clearTimeout(handshake))
    upstream.setTimeout(retry.timeoutMs, timeout)
    upstream.end(body)
  })
}

function retryAfter(header) {
  if (!header) return 0
  if (/^\d+(\.\d+)?$/.test(header)) return Math.ceil(Number(header) * 1000)
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

function backoff(retry, number, hint) {
  const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** Math.min(number - 1, 30))
  return Math.max(1, Math.ceil(ceiling * (0.5 + Math.random() * 0.5)), retryAfter(hint))
}

function eventSource(response) {
  const encoding = response.headers['content-encoding']?.toLowerCase()
  if (!encoding || encoding === 'identity') return response
  const decode = new Map([
    ['gzip', createGunzip],
    ['br', createBrotliDecompress],
    ['deflate', createInflate],
  ]).get(encoding)
  if (!decode) throw new RelayError(502, 'Unsupported event encoding')
  const decoder = decode()
  response.on('error', error => decoder.destroy(error))
  return response.pipe(decoder)
}

const probeLimit = 1024 * 1024
const bodyDecoders = new Map([
  ['gzip', promisify(gunzip)],
  ['br', promisify(brotliDecompress)],
  ['deflate', promisify(inflate)],
])

// Probe small JSON responses before committing. Some providers return queue
// errors inside a 200 or 400 envelope. Large or binary downloads stream with
// backpressure instead of accumulating unbounded response buffers.
async function transfer(response, write, expectAnswer, replay, adapter) {
  const status = response.statusCode
  const reason = status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'upstream_5xx' : null
  const type = response.headers['content-type']
  const translated = adapter?.translated
  const cap = translated ? 16 * 1024 * 1024 : probeLimit
  if (
    expectAnswer &&
    status >= 200 &&
    status < 300 &&
    /(?:text\/html|application\/xhtml\+xml)/i.test(type || '')
  ) {
    response.destroy()
    throw new RelayError(
      502,
      'The provider returned HTML instead of an inference response. Check the API root.'
    )
  }
  const encoding = response.headers['content-encoding']?.toLowerCase()
  const encoded = encoding && encoding !== 'identity'
  const json = /json/i.test(type)
  let probe = translated || !type || json || status >= 400 || (expectAnswer && /^text\/plain/i.test(type))
  const parts = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (probe && bytes <= cap) {
      parts.push(chunk)
      continue
    }
    if (translated) throw new RelayError(502, 'Provider response is too large for translation.')
    // Unclassified errors, including 5xx, can contain a definitive refusal.
    // Do not infer permission to replay from an oversized response prefix.
    if (probe) {
      for (const part of parts) await write(part)
      probe = false
    }
    await write(chunk)
  }
  if (expectAnswer && status === 200 && !bytes) throw new Pushback('network')
  if (!probe && bytes) return
  const body = Buffer.concat(parts)
  // Some providers compress despite Accept-Encoding: identity. Decode a
  // bounded copy for inspection only. Forward the original wire bytes.
  let inspected = body
  if (encoded && body.length) {
    const decode = bodyDecoders.get(encoding)
    if (!decode && translated) throw new RelayError(502, 'Unknown response encoding.')
    if (!decode) return write(body)
    try {
      inspected = await decode(body, { maxOutputLength: cap })
    } catch {
      if (translated) throw new RelayError(502, 'Unable to decode provider response.')
      return write(body)
    }
  }
  let data
  if (inspected.length) {
    try {
      data = JSON.parse(inspected)
    } catch {
      if (expectAnswer && status === 200 && json && !encoded) throw new Pushback('network')
    }
  }
  if (status >= 400 && /^text\/event-stream\b/i.test(type)) data ??= eventError(inspected, replay.input)
  if (data) {
    const input = extractInputTokens(data)
    if (input !== undefined) replay.input?.(input)
    const usage = extractUsage(data)
    if (usage) replay.usage?.(usage)
    if (replay.report) {
      const report = providerReport(data.response ?? data)
      if (report) replay.report(report)
    }
  }
  const forward = () => write(translated ? Buffer.from(JSON.stringify(adapter.json(data, status))) : body)
  const limit = sessionLimit(data) ?? hardRefusal(data)
  if (limit) {
    replay.code = limit.code
    replay.failure?.(limit.code, undefined, limit.reportedTurns)
    await forward()
    if (status >= 200 && status < 300) return 'UPSTREAM ERR'
    return
  }
  // Some gateways return a bare error code with HTTP 200. Match only exact
  // codes there, never words inside a successful answer.
  const bare = expectAnswer && !data && inspected.length < 128 ? inspected.toString('utf8').trim() : ''
  const bareCode = /^(gateway_queue_full|rate_limit_exceeded)$/i.test(bare) ? bare : undefined
  const error =
    data?.error ??
    data?.response?.error ??
    (status >= 400
      ? (data ?? inspected.toString('utf8'))
      : { code: data?.code ?? bareCode, type: data?.type })
  const compat =
    status === 400 || status === 422 || (status === 200 && (data?.error || data?.response?.error))
      ? compatibilityError(error)
      : undefined
  const cause =
    compat?.cause ??
    (contextError(error) && [200, 400, 413, 422].includes(status)
      ? 'context'
      : permanent(error) || [401, 402, 403, 404, 405, 413, 415, 422].includes(status)
        ? null
        : (errorCause(error) ?? reason))
  if (status >= 400 || data?.error || data?.response?.error || cause) {
    replay.code = knownProviderCode(error?.code ?? error?.type)
    replay.failure?.(replay.code, cause)
  }
  if ([400, 404, 422].includes(status) && ['model_not_found', 'unsupported_model', 'model_not_supported'].includes(error?.code ?? error?.type) &&
      replay('model')) throw new Pushback('model', status)
  if (cause && replay(cause, compat?.index)) throw new Pushback(cause, reason ? status : undefined)
  if (cause && !correction(cause) && status === 200) {
    throw new Pushback(cause)
  }
  await forward()
  if (
    data?.status === 'incomplete' ||
    data?.response?.status === 'incomplete' ||
    (Array.isArray(data?.choices) && data.choices.some(choice => ['length', 'content_filter'].includes(choice?.finish_reason))) ||
    ['max_tokens', 'model_context_window_exceeded', 'refusal'].includes(data?.stop_reason) ||
    data?.promptFeedback?.blockReason ||
    (Array.isArray(data?.candidates) && data.candidates.some(c => c?.finishReason && c.finishReason !== 'STOP'))
  )
    return 'INCOMPLETE'
  if (status >= 200 && status < 300 && (data?.error || data?.response?.error ||
      ['error', 'response.error', 'response.failed', 'response.cancelled'].includes(data?.type) ||
      ['failed', 'cancelled'].includes(data?.status) || ['failed', 'cancelled'].includes(data?.response?.status)))
    return 'UPSTREAM ERR'
}

function sendFailure(res, error, protocol) {
  const status = error.status || 502
  const code = error.code || error.reason || 'relay_error'
  const message =
    error instanceof RelayError || error instanceof ProtocolError
      ? error.message
      : `Gateway exhausted its retry budget (${causes[code] || 'upstream error'})`
  if (res.headersSent) {
    res.write(errorFrame(code, message, protocol, status))
    return 'STREAM ERR'
  }
  if (status === 413 || status === 400) res.setHeader('connection', 'close')
  if (error.retryAfter) res.setHeader('retry-after', error.retryAfter)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.write(JSON.stringify(['anthropic', 'google'].includes(protocol) ? protocolErrorBody(protocol, code, message, status) : { error: { type: 'relay_error', code, message } }))
  return httpStatus(status)
}

function budgetError() {
  return new RelayError(413,
    'Protected input exceeds the TurnSafe token limit. Shorten the request or start a new context.',
    'input_token_limit_exceeded')
}

function withEffort(body, protocol, effort) {
  if (!effort || effort === 'inherit' || effort === 'ultra') return body
  if (effort === 'persistent') {
    if (protocol !== 'responses') throw new RelayError(400, 'Persistent reasoning requires the Responses API.', 'unsupported_parameter')
    const reasoning = { ...body.reasoning }
    delete reasoning.effort
    reasoning.experimental = { ...reasoning.experimental, persistent: { deadline: '24h' } }
    const tools = body.tools ?? []
    const hasClock = tools.some(tool => tool?.type === 'clock')
    return { ...body, reasoning, tools: hasClock ? tools : [...tools, { type: 'clock' }] }
  }
  if (protocol === 'chat') return { ...body, reasoning_effort: effort }
  if (protocol === 'responses') return { ...body, reasoning: { ...body.reasoning, effort } }
  if (protocol === 'anthropic') {
    const output = { ...body.output_config }
    const request = { ...body, output_config: output }
    if (effort === 'none') {
      request.thinking = { type: 'disabled' }
      delete output.effort
      if (!Object.keys(output).length) delete request.output_config
    } else output.effort = { minimal: 'low', xhigh: 'max' }[effort] ?? effort
    return request
  }
  const generationConfig = { ...body.generationConfig }
  const thinkingConfig = { ...generationConfig.thinkingConfig }
  delete thinkingConfig.thinkingLevel
  delete thinkingConfig.thinkingBudget
  if (effort === 'none') thinkingConfig.thinkingBudget = 0
  else thinkingConfig.thinkingLevel = effort === 'xhigh' ? 'HIGH' : effort.toUpperCase()
  return { ...body, generationConfig: { ...generationConfig, thinkingConfig } }
}

// Show the requested setting even when a provider spells it differently.
// A fixed thinking budget is not an effort level, except for explicit zero.
function requestedEffort(body, override) {
  if (override && override !== 'inherit') return override
  const thinking = body?.generationConfig?.thinkingConfig
  if (thinking?.thinkingBudget === 0 || body?.thinking?.type === 'disabled') return 'none'
  const value = body?.reasoning?.effort ?? body?.reasoning_effort ?? body?.output_config?.effort ??
    thinking?.thinkingLevel?.toLowerCase?.()
  return responseEffort(body) ?? (value === 'max' ? 'max' : value)
}

// A native compaction is a billable operation in the same attempt budget.
// Buffer only this bounded JSON checkpoint. Its raw bytes never reach logs.
async function compactPrefix({ plan, base, options, retry, call, waiting, reserve, checkTime }) {
  checkTime()
  const cached = plan.cached()
  if (cached) return cached
  const bytes = Buffer.from(JSON.stringify(plan.request))
  if (reserve && !reserve(bytes.length)) throw new RelayError(503, 'Insufficient buffer for compaction.')
  const timer = new AbortController()
  const abort = () => timer.abort()
  const stop = AbortSignal.any([waiting, timer.signal])
  const headers = { ...options.headers, 'content-length': bytes.length, 'content-type': 'application/json', accept: 'application/json' }
  let response
  const estimate = estimateInputTokens(plan.request, bytes)
  checkTime()
  call.retry('native_compact', 0, causes.native_compact)
  call.attempt(bytes.length, estimate)
  try {
    response = await open(base, { method: 'POST', headers, path: requestPath(base, '/v1/responses/compact') }, bytes, retry, abort, stop)
    call.providerResponse(response.statusCode)
    const parts = []
    let size = 0
    for await (const part of eventSource(response)) {
      size += part.length
      if (size > Math.min(retry.maxBodyBytes, 16 * 1024 * 1024)) return null
      parts.push(part)
    }
    let result
    try { result = JSON.parse(Buffer.concat(parts)) } catch {}
    const usage = extractUsage(result)
    if (usage) call.usage(usage)
    const tokens = extractInputTokens(result)
    if (tokens !== undefined) call.reportedInputTokens(tokens)
    const status = response.statusCode
    if (status >= 400 || result?.error) {
      const reason = sessionLimit(result) ?? hardRefusal(result) ?? result?.error
      const code = knownProviderCode(reason?.code ?? reason?.type)
      call.providerError?.(code, errorCause(reason), reason?.reportedTurns)
      throw new RelayError(status >= 400 ? status : 502, 'Provider declined the compact request.', code ?? 'compact_failed')
    }
    return status === 200 ? plan.apply(result) : null
  } catch (error) {
    waiting.throwIfAborted()
    if (error instanceof RelayError) throw error
    const timedOut = timer.signal.aborted
    call.providerError?.(undefined, timedOut ? 'timeout' : 'network')
    throw new RelayError(timedOut ? 504 : 502, 'Unable to complete provider compaction.', 'compact_failed')
  } finally {
    response?.destroy()
  }
}

// One coordinator owns the only upstream attempt loop. The history engine
// proposes a prepared body, then delivery may reuse those exact bytes.
export async function relay(
  req,
  res,
  { provider, profile, keyId, history, retry: settings, call, signal, reserve, reserveChunk, wire, parsed: preParsed,
    maxInputTokens, recoveryCache, remaining, stopAt, allowFailover = false, pauseProvider }
) {
  const retry = { ...DEFAULT_RETRY, ...settings }
  if (profile) {
    retry.maxAttempts = Math.min(remaining ?? Infinity, profile.maxAttempts)
    retry.totalMs = Math.min(stopAt == null ? Infinity : Math.max(0, stopAt - Date.now()), profile.timeoutSec * 1000)
  }
  const client = new AbortController()
  const total = new AbortController()
  const first = new AbortController()
  const lifetime = AbortSignal.any([client.signal, total.signal, ...(signal ? [signal] : [])])
  const waiting = AbortSignal.any([lifetime, first.signal])
  const onClose = () => {
    if (!res.writableFinished) client.abort()
  }
  req.on('error', onClose)
  res.on('error', onClose)
  res.on('close', onClose)
  let heartbeat, deadline, session
  let committed = false,
    events = false,
    truncated = false
  let outcome = 'CLIENT GONE'
  let failover = false, attempts = 0, recovered, triedRecovery = false
  const clientProtocol = detectProtocol(req.url)
  const end = performance.now() + retry.totalMs
  let until = end
  function checkTime() {
    // A zero-delay timer alone cannot prevent synchronous issuance when a
    // deadline expires while folding, reading the upload or writing an archive.
    if (performance.now() >= until || (stopAt != null && Date.now() >= stopAt)) total.abort()
    waiting.throwIfAborted()
  }
  const hardStop = setTimeout(() => total.abort(), retry.totalMs)
  const upload = setTimeout(() => total.abort(), retry.uploadMs)
  try {
    checkTime()
    const base = new URL(provider.baseUrl)
    const originalBytes = wire ?? await readBody(req, retry.maxBodyBytes, lifetime, reserveChunk)
    call.upload?.(originalBytes.length, retry.maxBodyBytes)
    clearTimeout(upload)
    checkTime()
    const expectAnswer = req.method === 'POST' && !!clientProtocol
    const route = req.url.split('?')[0].replace(/\/$/, '')
    const standalone = req.method === 'POST' && route === '/v1/responses/compact'
    const responses = clientProtocol === 'responses'
    if (standalone) retry.maxAttempts = 1
    const delivery = profile?.mode !== 'turnsafe' && (expectAnswer || ['GET', 'HEAD'].includes(req.method))
    const needsHistory = (expectAnswer || standalone) && profile && profile.mode !== 'relaydesk'
    const explicitProtocol = provider.protocol && provider.protocol !== 'native'
    const upstreamProtocol = resolveUpstreamProtocol(provider, clientProtocol)
    const needsModel = !!(provider.fallbackModels?.length || Object.keys(provider.modelMap ?? {}).length ||
      (provider.reasoningEffort && provider.reasoningEffort !== 'inherit'))
    const requiresJson = needsHistory ||
      ((expectAnswer || standalone) && (explicitProtocol || needsModel || upstreamProtocol !== clientProtocol))
    const meta = preParsed ? { parsed: preParsed, model: preParsed.model,
      stream: preParsed.stream ?? req.headers.accept?.includes('text/event-stream') } : metadata(originalBytes, req, requiresJson)
    const stream = streamRequested(req.url) || meta.stream === true
    const { parsed } = meta
    if (requiresJson) {
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
        throw new RelayError(415, 'TurnSafe requires uncompressed JSON.')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new RelayError(400, 'TurnSafe requires a JSON object.')
    }
    const requested = googleModel(req.url) ?? (typeof meta.model === 'string' ? meta.model : '')
    const mapped = requested && Object.hasOwn(provider.modelMap ?? {}, requested) ? provider.modelMap[requested] : requested
    let selectedModel = mapped || provider.model || ''
    const fallbacks = (provider.fallbackModels ?? []).filter(name => name !== selectedModel)
    if (selectedModel) call.model(selectedModel)
    const canChangeModel = fallbacks.length > 0 && delivery && expectAnswer && !Object.hasOwn(req.headers, 'idempotency-key') &&
      !providerBound(route, parsed)
    const additional = ['anthropic', 'google'].includes(clientProtocol)
    let input = parsed, source = clientProtocol
    if (needsHistory && additional) {
      input = canonicalizeClient({ url: req.url, body: parsed, model: selectedModel, stream, native: upstreamProtocol === clientProtocol })
      source = 'responses'
    }
    const originalModel = selectedModel
    const maxTokens = needsHistory && profile.inputLimitEnabled !== false
      ? inputTokenLimit(profile.maxInputTokens ?? maxInputTokens) : null
    // Budgeting and dispatch use the same pure conversion. A translated body
    // may carry native schemas, signed blocks or settings invisible to the
    // internal shape that is used to choose the history boundary.
    function encode(candidate) {
      const nativeExtra = additional && source === 'responses' && upstreamProtocol === clientProtocol && candidate === input
      const payload = nativeExtra ? parsed : candidate
      const model = selectedModel || undefined
      // Same-protocol requests preserve the supplied wire bytes unless settings
      // explicitly change a field. No cross-provider headers are copied in.
      const effectiveModel = requested || explicitProtocol || selectedModel !== originalModel ? model : undefined
      const adapter = expectAnswer ? prepareProtocol({ url: req.url, body: payload, provider, model: effectiveModel,
        stream, source: nativeExtra ? clientProtocol : source }) : null
      if (adapter && !adapter.translated && !requested && !explicitProtocol && selectedModel === originalModel)
        adapter.body = payload
      let outgoing = adapter ? withEffort(adapter.body, adapter.upstream, provider.reasoningEffort) : payload
      if (standalone && effectiveModel && payload && payload.model !== effectiveModel)
        outgoing = { ...payload, model: effectiveModel }
      return { adapter, outgoing }
    }
    if (needsHistory) {
      const project = additional || clientProtocol !== upstreamProtocol || needsModel || (explicitProtocol && !requested)
      session = history.begin({
        provider, profile: source === 'responses' && upstreamProtocol !== 'responses' && !standalone
          ? { ...profile, compactThreshold: 0 } : profile,
        body: input, identityBody: parsed, headers: req.headers, call, keyId, model: selectedModel,
        responses: source === 'responses' || standalone, compaction: standalone,
        wire: input === parsed ? originalBytes : undefined, maxBodyBytes: retry.maxBodyBytes,
        projectBody: maxTokens !== null && project ? candidate => encode(candidate).outgoing : undefined,
      })
      if (session.blocked) throw budgetError()
    }
    let prepared = session?.prepared ?? input
    let body = originalBytes, adapter, outgoing, options, addedBytes = 0
    function buildRequest() {
      const encoded = encode(prepared)
      adapter = encoded.adapter
      outgoing = encoded.outgoing
      if (adapter?.translated) call.translation?.(clientProtocol, adapter.upstream, adapter.webSearchOmitted)
      if (adapter) call.effort?.(requestedEffort(outgoing, provider.reasoningEffort))
      if (outgoing === parsed) body = originalBytes
      else body = Buffer.from(JSON.stringify(outgoing))
      if (body.length > retry.maxBodyBytes) throw bodyLimitError(body.length, retry.maxBodyBytes, 'prepared')
      if (body !== originalBytes && body.length > addedBytes) {
        if (reserve && !reserve(body.length - addedBytes)) throw new RelayError(503, 'Prepared body exceeds available capacity.')
        addedBytes = body.length
      }
      if (outgoing !== prepared || adapter?.translated || additional) {
        if (needsHistory) {
          const estimate = estimateInputTokens(outgoing, body)
          call.wireEstimate?.(estimate, maxTokens, !!adapter?.translated && clientProtocol === 'responses')
          if (maxTokens !== null && estimate > maxTokens) throw budgetError()
        }
      }
      const outgoingHeaders = headers(req.headers)
      if (adapter?.translated) {
        for (const name of Object.keys(outgoingHeaders)) {
          if (/^(anthropic-|openai-|x-goog-|x-stainless-)/i.test(name)) delete outgoingHeaders[name]
        }
        outgoingHeaders.accept = stream ? 'text/event-stream' : 'application/json'
        outgoingHeaders['content-type'] = 'application/json'
      }
      const target = adapter?.url ?? withoutKey(req.url)
      options = {
        method: req.method, path: requestPath(base, target),
        headers: { ...outgoingHeaders, ...(adapter?.headers ?? protocolHeaders(provider.protocol, provider.apiKey)),
          'accept-encoding': 'identity' },
      }
    }
    function reserveUsage(count) {
      if (!profile || (!expectAnswer && !standalone)) return
      const explicitOutput = parsed?.max_output_tokens ?? parsed?.max_tokens ?? parsed?.max_completion_tokens ?? parsed?.generationConfig?.maxOutputTokens
      const outputReserve = Number.isSafeInteger(explicitOutput) && explicitOutput > 0
        ? Math.min(profile.outputReserve, explicitOutput) : profile.outputReserve
      if (!call.reserve?.(body, selectedModel, outputReserve, count))
        throw new RelayError(429, call.limitReason?.() || 'The profile spending limit would be exceeded.', 'daily_limit')
    }
    buildRequest()
    reserveUsage(retry.maxAttempts)
    until = Math.min(end, retry.maxWaitMs ? performance.now() + retry.maxWaitMs : Infinity)
    if (retry.maxWaitMs) deadline = setTimeout(() => first.abort(), retry.maxWaitMs)
    async function archive() {
      try {
        await session?.saveArchive?.()
      } catch {
        throw new RelayError(
          507,
          'Could not save folded history. Check free space and data directory permissions.',
          'fold_archive_unavailable'
        )
      }
    }
    // Finish persistence before sending a heartbeat or opening an upstream
    // connection. A transient retry reuses the exact bytes and saved archive.
    if (session) await archive()
    if (stream && expectAnswer && retry.heartbeatMs) {
      heartbeat = setInterval(() => {
        if (waiting.aborted || res.destroyed || res.writableNeedDrain) return
        if (!res.headersSent) res.writeHead(200, eventHeaders)
        res.write(': TurnSafe Gateway waiting\n\n')
      }, retry.heartbeatMs)
    }

    for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
      checkTime()
      events = false
      attempts++
      call.attempt(body.length)
      const timeout = new AbortController()
      const stop = AbortSignal.any([waiting, timeout.signal])
      let upstream, replacement, delay, recoveryPlan
      const replay = (cause, index) => {
        if (attempt >= retry.maxAttempts || waiting.aborted || committed) return false
        if (cause === 'model') return !!(canChangeModel && fallbacks.length && !recovered)
        if (!correction(cause) && !delivery) return false
        if (cause === 'context' && responses && !adapter?.translated && !triedRecovery && profile?.autoCompact) {
          recoveryPlan = planCompaction({ body: outgoing, originalBody: parsed, provider, profile, keyId,
            headers: req.headers, maxInputTokens, maxBodyBytes: retry.maxBodyBytes, cause, committed,
            attemptsLeft: retry.maxAttempts - attempt, cache: recoveryCache })
          if (recoveryPlan) return true
        }
        delay = correction(cause)
          ? retryAfter(upstream?.headers['retry-after'])
          : backoff(retry, attempt, upstream?.headers['retry-after'])
        if (delay >= until - performance.now() || delay > 2147483647) return false
        if (correction(cause)) {
          if (adapter?.translated || additional || recovered) return false
          replacement = session?.correct(body, cause, index, length => {
            // Smaller replacements fit the original byte and usage reservations.
            if (length <= body.length) return true
            // buildRequest reserves the final serialized replacement once,
            // after applying model aliases and configured effort.
            return !profile?.dailyUsd
          })
          return !!replacement
        }
        return true
      }
      replay.usage = detail => call.usage?.(detail)
      replay.input = count => call.reportedInputTokens?.(count)
      replay.failure = (code, reason, turns) => call.providerError?.(code, reason, turns)
      replay.terminal = event => call.terminal?.(event)
      if (expectAnswer || standalone) replay.report = report => call.providerReport?.(report)
      try {
        options.headers['content-length'] = body.length
        upstream = await open(base, options, body, retry, () => timeout.abort(), stop)
        const status = upstream.statusCode
        call.providerResponse?.(status)
        events =
          status >= 200 && status < 300 && /^text\/event-stream\b/i.test(upstream.headers['content-type'])
        const write = async chunk => {
          if (!committed) {
            waiting.throwIfAborted()
            clearInterval(heartbeat)
            clearTimeout(deadline)
            if (res.headersSent && !events) {
              throw new RelayError(
                status >= 400 ? status : 502,
                `Expected an event stream, received HTTP ${status}`,
                replay.code
              )
            }
            if (!res.headersSent) {
              const fields = headers(upstream.headers)
              if (events) {
                delete fields['content-encoding']
                Object.assign(fields, eventHeaders)
              } else if (adapter?.translated) {
                delete fields['content-encoding']
                delete fields.etag
                fields['content-type'] = 'application/json; charset=utf-8'
                fields['content-length'] = chunk.length
              } else if (upstream.headers['content-length'])
                fields['content-length'] = upstream.headers['content-length']
              res.writeHead(status, fields)
            }
            committed = true
            call.received()
          }
          call.responseBytes?.(chunk.length)
          if (chunk.length && !res.write(chunk)) {
            const stall = setTimeout(() => res.destroy(), retry.timeoutMs)
            try {
              await once(res, 'drain', { signal: lifetime })
            } finally {
              clearTimeout(stall)
            }
          }
        }
        outcome = httpStatus(status)
        if (events) {
          const sourceStream = eventSource(upstream)
          const frames = adapter?.translated ? adapter.events(sourceStream, detail => {
            replay.input(detail.input)
            replay.usage(detail)
          }, replay.report) : sourceStream
          const result = await forwardEvents(frames, write, expectAnswer && clientProtocol, replay,
            adapter?.translated ? undefined : replay.usage)
          if (result === 'incomplete') outcome = 'INCOMPLETE'
          else if (!result) outcome = 'STREAM ERR'
        } else {
          const special = await transfer(upstream, write, expectAnswer || standalone, replay, adapter)
          if (special) outcome = special
        }
        break
      } catch (error) {
        if (waiting.aborted || committed || error instanceof RelayError || error instanceof ProtocolError) throw error
        if (error instanceof RangeError) throw new RelayError(502, 'Upstream stream buffer limit exceeded')
        const rejection =
          error instanceof Pushback
            ? error
            : timeout.signal.aborted
              ? new Pushback('timeout', 504)
              : new Pushback(events ? 'stream' : 'network')
        rejection.retryAfter = upstream?.headers['retry-after']
        const providerPause = rejection.reason === 'rate_limit_exceeded' ? retryAfter(rejection.retryAfter) : 0
        if (providerPause) pauseProvider?.(providerPause)
        if (rejection.reason === 'model' && fallbacks.length && canChangeModel) {
          upstream?.destroy()
          call.fallback()
          selectedModel = fallbacks.shift()
          call.model(selectedModel)
          if (session && maxTokens !== null) {
            session.refitModel(selectedModel)
            if (session.blocked) throw budgetError()
            prepared = session.prepared
          }
          buildRequest()
          reserveUsage(retry.maxAttempts - attempt)
          if (session && maxTokens !== null) await archive()
          call.retry('model', 0, causes.model)
          continue
        }
        if (recoveryPlan) {
          triedRecovery = true
          upstream?.destroy()
          recovered = await compactPrefix({ plan: recoveryPlan, base, options, retry, call, waiting, reserve, checkTime })
          if (!recovered?.reused) { attempt++; attempts++ }
          if (!recovered) throw new RelayError(400, 'Provider compaction failed to produce a smaller, usable checkpoint.', 'context_length_exceeded')
          call.compacted(recovered)
          outgoing = recovered.body
          body = recovered.bytes
          call.wireEstimate?.(recovered.afterTokens, maxTokens, false)
          call.retry('context', 0, 'Retry with provider checkpoint')
          continue
        }
        if (allowFailover && !recovered && !res.headersSent && attempt < retry.maxAttempts && delivery &&
            retryAfter(rejection.retryAfter) < until - performance.now() &&
            ['upstream_5xx', 'network', 'timeout', 'gateway_queue_full', 'stream', 'rate_limit_exceeded'].includes(rejection.reason)) {
          call.providerError?.(replay.code, rejection.reason)
          outcome = httpStatus(rejection.status)
          failover = true
          break
        }
        if (correction(rejection.reason) ? !replacement : !delivery || attempt >= retry.maxAttempts)
          throw rejection
        if (delay === undefined && !replay(rejection.reason)) throw rejection
        if (delay >= until - performance.now() || delay > 2147483647) throw rejection
        upstream?.destroy()
        if (replacement) {
          await archive()
          prepared = session.prepared
          buildRequest()
        }
        call.retry(rejection.reason, delay, causes[rejection.reason])
        if (delay) await sleep(delay, undefined, { signal: waiting })
      } finally {
        upstream?.destroy()
      }
    }
  } catch (error) {
    if (!client.signal.aborted && !res.destroyed) {
      if (committed && !events) {
        call.providerError?.(undefined, 'stream')
        truncated = true
        res.destroy()
        outcome = 'STREAM ERR'
      } else {
        const failure = signal?.aborted
          ? new RelayError(503, 'Gateway is stopping')
          : committed
            ? new RelayError(502, 'Upstream event stream interrupted after delivery started')
            : first.signal.aborted || total.signal.aborted
              ? new Pushback('timeout', 504)
              : error instanceof RelayError || error instanceof ProtocolError || error instanceof Pushback
                ? error
                : new RelayError(502, 'Upstream request failed')
        if (failure instanceof Pushback || committed)
          call.providerError?.(undefined, failure.reason ?? 'stream')
        if (failure.bodyLimit) call.bodyLimit?.(failure.bodyLimit)
        outcome = sendFailure(res, failure, clientProtocol)
      }
    }
  } finally {
    clearInterval(heartbeat)
    clearTimeout(deadline)
    clearTimeout(upload)
    clearTimeout(hardStop)
    if (!failover && !res.destroyed) {
      res.end()
      await finished(res, { cleanup: true }).catch(onClose)
    }
    req.off('error', onClose)
    res.off('error', onClose)
    res.off('close', onClose)
    if (signal?.aborted) outcome = 'STOPPED'
    else if (!failover && !truncated && (client.signal.aborted || !res.writableFinished)) outcome = 'CLIENT GONE'
    session?.finish(/^2\d\d /.test(outcome))
    call.finish(outcome)
  }
  const success = /^2\d\d /.test(outcome)
  if (success) recovered?.remember()
  return { success, attempts, failover: failover && !signal?.aborted && !res.destroyed }
}
