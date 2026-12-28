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
  eventSessionLimit,
  Pushback,
} from './stream.mjs'
import { extractInputTokens, extractUsage } from './usage.mjs'
import { compatibilityError, providerReport } from './reasoning.mjs'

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
  maxBodyBytes: 32 * 1024 * 1024,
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

async function readBody(req, limit, signal) {
  if (Number(req.headers['content-length']) > limit) throw new RelayError(413, 'Request body too large')
  const parts = []
  let bytes = 0
  const cancel = () => req.destroy()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length
      if (bytes > limit) throw new RelayError(413, 'Request body too large')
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
async function transfer(response, write, expectAnswer, replay) {
  const status = response.statusCode
  const reason = status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'upstream_5xx' : null
  const type = response.headers['content-type']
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
  let probe = !type || json || status >= 400 || (expectAnswer && /^text\/plain/i.test(type))
  const parts = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (probe && bytes <= probeLimit) {
      parts.push(chunk)
      continue
    }
    // A large 429 body may hide a hard session refusal. Forward it once so the
    // gateway never retries an unclassified session error. Large 5xx bodies
    // retain RelayDesk's normal temporary-failure retry behavior.
    if (status >= 500 && replay(reason)) throw new Pushback(reason, status)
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
    if (!decode) return write(body)
    try {
      inspected = await decode(body, { maxOutputLength: probeLimit })
    } catch {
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
  const limit =
    sessionLimit(data) ??
    (status >= 400 && /^text\/event-stream\b/i.test(type)
      ? eventSessionLimit(inspected, replay.input)
      : undefined)
  if (limit) {
    replay.code = limit.code
    replay.failure?.(limit.code, undefined, limit.reportedTurns)
    await write(body)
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
      : permanent(error) || [401, 403, 404, 405, 413, 415, 422].includes(status)
        ? null
        : (errorCause(error) ?? reason))
  if (status >= 400 || data?.error || data?.response?.error || cause) {
    replay.code = knownProviderCode(error?.code ?? error?.type)
    replay.failure?.(replay.code, cause)
  }
  if (cause && replay(cause, compat?.index)) throw new Pushback(cause, reason ? status : undefined)
  if (cause && !correction(cause) && status === 200) {
    throw new Pushback(cause)
  }
  await write(body)
  if (
    data?.status === 'incomplete' ||
    data?.response?.status === 'incomplete' ||
    data?.choices?.some(choice => ['length', 'content_filter'].includes(choice?.finish_reason))
  )
    return 'INCOMPLETE'
  if (status === 200 && (data?.error || data?.response?.error || data?.status === 'failed'))
    return 'UPSTREAM ERR'
}

function sendFailure(res, error) {
  const status = error.status || 502
  const code = error.code || error.reason || 'relay_error'
  const message =
    error instanceof RelayError
      ? error.message
      : `Gateway exhausted its retry budget (${causes[code] || 'upstream error'})`
  if (res.headersSent) {
    res.write(errorFrame(code, message))
    return 'STREAM ERR'
  }
  if (status === 413 || status === 400) res.setHeader('connection', 'close')
  if (error.retryAfter) res.setHeader('retry-after', error.retryAfter)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.write(JSON.stringify({ error: { type: 'relay_error', code, message } }))
  return httpStatus(status)
}

// One coordinator owns the only upstream attempt loop. The history engine
// proposes a prepared body, then delivery may reuse those exact bytes.
export async function relay(
  req,
  res,
  { provider, profile, keyId, history, retry: settings, call, signal, reserve }
) {
  const retry = { ...DEFAULT_RETRY, ...settings }
  if (profile) {
    retry.maxAttempts = profile.maxAttempts
    retry.totalMs = profile.timeoutSec * 1000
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
  const end = performance.now() + retry.totalMs
  const hardStop = setTimeout(() => total.abort(), retry.totalMs)
  const upload = setTimeout(() => total.abort(), retry.uploadMs)
  try {
    const base = new URL(provider.baseUrl)
    const path = requestPath(base, req.url)
    let body = await readBody(req, retry.maxBodyBytes, lifetime)
    clearTimeout(upload)
    const expectAnswer =
      req.method === 'POST' && /^\/v1\/(responses|chat\/completions)\/?(?:\?|$)/.test(req.url)
    const route = req.url.split('?')[0].replace(/\/$/, '')
    const standalone = req.method === 'POST' && route === '/v1/responses/compact'
    const responses = route === '/v1/responses'
    if (standalone) retry.maxAttempts = 1
    const delivery = profile?.mode !== 'turnsafe' && (expectAnswer || ['GET', 'HEAD'].includes(req.method))
    const needsHistory = (expectAnswer || standalone) && profile && profile.mode !== 'relaydesk'
    const { model, stream, parsed } = metadata(body, req, needsHistory)
    const selectedModel = typeof model === 'string' && model ? model : provider.model
    if (selectedModel) call.model(selectedModel)
    if (needsHistory) {
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
        throw new RelayError(415, 'TurnSafe requires uncompressed JSON.')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RelayError(400, 'TurnSafe requires a JSON object.')
      }
      session = history.begin({
        provider,
        profile,
        body: parsed,
        headers: req.headers,
        call,
        keyId,
        model: selectedModel || '',
        responses: responses || standalone,
        compaction: standalone,
        wire: body,
        maxBodyBytes: retry.maxBodyBytes,
      })
      if (session.blocked)
        throw new RelayError(
          413,
          'Protected input exceeds the TurnSafe token limit. Shorten the request or start a new context.',
          'input_token_limit_exceeded'
        )
      if (session.prepared !== parsed) {
        body = Buffer.from(JSON.stringify(session.prepared))
        if (body.length > retry.maxBodyBytes)
          throw new RelayError(413, 'Prepared body exceeds request limit.')
        if (reserve && !reserve(body.length))
          throw new RelayError(503, 'Prepared body exceeds available capacity.')
      }
    }
    if (profile && (expectAnswer || standalone)) {
      const explicitOutput = parsed
        ? (parsed.max_output_tokens ?? parsed.max_tokens ?? parsed.max_completion_tokens)
        : null
      const outputReserve =
        Number.isSafeInteger(explicitOutput) && explicitOutput > 0
          ? Math.min(profile.outputReserve, explicitOutput)
          : profile.outputReserve
      if (!call.reserve?.(body.toString('utf8'), selectedModel || '', outputReserve, retry.maxAttempts)) {
        throw new RelayError(
          429,
          call.limitReason?.() ||
            'The profile spending limit would be exceeded, or this model has no configured price.',
          'daily_limit'
        )
      }
    }
    const outgoing = headers(req.headers)
    const options = {
      method: req.method,
      path,
      headers: { ...outgoing, authorization: 'Bearer ' + provider.apiKey, 'accept-encoding': 'identity' },
    }
    const until = Math.min(end, retry.maxWaitMs ? performance.now() + retry.maxWaitMs : Infinity)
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
      waiting.throwIfAborted()
      events = false
      call.attempt(body.length)
      const timeout = new AbortController()
      const stop = AbortSignal.any([waiting, timeout.signal])
      let upstream, replacement, delay
      const replay = (cause, index) => {
        if (attempt >= retry.maxAttempts || waiting.aborted || committed) return false
        if (!correction(cause) && !delivery) return false
        delay = correction(cause)
          ? retryAfter(upstream?.headers['retry-after'])
          : backoff(retry, attempt, upstream?.headers['retry-after'])
        if (delay >= until - performance.now() || delay > 2147483647) return false
        if (correction(cause)) {
          replacement = session?.correct(body, cause, index, length => {
            // Smaller replacements fit the original byte and usage reservations.
            if (length <= body.length) return true
            return !profile?.dailyUsd && (!reserve || reserve(length - body.length))
          })
          return !!replacement
        }
        return true
      }
      replay.usage = detail => call.usage?.(detail)
      replay.input = count => call.reportedInputTokens?.(count)
      replay.failure = (code, reason, turns) => call.providerError?.(code, reason, turns)
      replay.terminal = event => call.terminal?.(event)
      if (responses || standalone) replay.report = report => call.providerReport?.(report)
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
          const protocol = expectAnswer && (req.url.startsWith('/v1/responses') ? 'responses' : 'chat')
          const result = await forwardEvents(eventSource(upstream), write, protocol, replay, detail =>
            call.usage?.(detail)
          )
          if (result === 'incomplete') outcome = 'INCOMPLETE'
          else if (!result) outcome = 'STREAM ERR'
        } else {
          const special = await transfer(upstream, write, expectAnswer || standalone, replay)
          if (special) outcome = special
        }
        break
      } catch (error) {
        if (waiting.aborted || committed || error instanceof RelayError) throw error
        if (error instanceof RangeError) throw new RelayError(502, 'Upstream stream buffer limit exceeded')
        const rejection =
          error instanceof Pushback
            ? error
            : timeout.signal.aborted
              ? new Pushback('timeout', 504)
              : new Pushback(events ? 'stream' : 'network')
        rejection.retryAfter = upstream?.headers['retry-after']
        if (correction(rejection.reason) ? !replacement : !delivery || attempt >= retry.maxAttempts)
          throw rejection
        if (delay === undefined && !replay(rejection.reason)) throw rejection
        if (delay >= until - performance.now() || delay > 2147483647) throw rejection
        upstream?.destroy()
        if (replacement) {
          await archive()
          body = replacement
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
              : error instanceof RelayError || error instanceof Pushback
                ? error
                : new RelayError(502, 'Upstream request failed')
        if (failure instanceof Pushback || committed)
          call.providerError?.(undefined, failure.reason ?? 'stream')
        outcome = sendFailure(res, failure)
      }
    }
  } finally {
    clearInterval(heartbeat)
    clearTimeout(deadline)
    clearTimeout(upload)
    clearTimeout(hardStop)
    if (!res.destroyed) {
      res.end()
      await finished(res, { cleanup: true }).catch(onClose)
    }
    req.off('error', onClose)
    res.off('error', onClose)
    res.off('close', onClose)
    if (signal?.aborted) outcome = 'STOPPED'
    else if (!truncated && (client.signal.aborted || !res.writableFinished)) outcome = 'CLIENT GONE'
    session?.finish(/^2\d\d /.test(outcome))
    call.finish(outcome)
  }
}
