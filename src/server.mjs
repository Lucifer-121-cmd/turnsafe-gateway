import http from 'node:http'
import fs from 'node:fs'
import { join, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { activity, feed, activityLog } from './activity.mjs'
import { historyStore } from './history.mjs'
import { inputTokenLimit } from './input-budget.cjs'
import { providerHealth } from './health.mjs'
import { usageStore } from './usage.mjs'
import { isLocal } from './registry.mjs'
import { same, check, InputError, newToken } from './storage.mjs'
import { relay, DEFAULT_RETRY } from './relay.mjs'

const web = fileURLToPath(new URL('../web/', import.meta.url))
const assets = new Set([
  'index.html',
  'app.js',
  'activity-log.js',
  'ui.js',
  'views.js',
  'style.css',
  'icons.svg',
  'mark.svg',
  'tower.svg',
  'fonts/dm-sans.woff2',
  'fonts/newsreader.woff2',
  'fonts/geist-mono.woff2',
])
const mime = {
  '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
}
const send = (res, data, status = 200) =>
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data))
const requestToken = h =>
  h['x-turnsafe-key'] || /^Bearer\s+(\S+)$/i.exec(h.authorization || '')?.[1] || h['x-api-key']
const pathOf = req => req.url.split('?')[0]
const draftFingerprint = provider =>
  createHash('sha256')
    .update(provider.baseUrl + '\0' + provider.apiKey)
    .digest('hex')
const local = req => {
  const { host, origin } = req.headers
  return (
    isLocal(req.socket.remoteAddress) &&
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(host) &&
    (!origin || origin === 'http://' + host) &&
    ['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])
  )
}
async function body(req) {
  check(
    req.headers['x-gateway'] === '1' && /^application\/json\b/i.test(req.headers['content-type']),
    'Expected a local JSON request.',
    403
  )
  const parts = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    check(size <= 32768, 'Settings request is too large.', 413)
    parts.push(chunk)
  }
  let data
  try {
    data = JSON.parse(Buffer.concat(parts))
  } catch {}
  check(data && typeof data === 'object' && !Array.isArray(data), 'Expected a JSON object.')
  return data
}
export async function testProvider(provider, signal) {
  const timeout = AbortSignal.timeout(10000)
  try {
    const response = await fetch(provider.baseUrl + '/models', {
      headers: { authorization: 'Bearer ' + provider.apiKey, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    })
    const { status } = response
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(status))
        return {
          kind: 'auth',
          status,
          message: 'Access was refused. Check the key and model-list permissions.',
        }
      if ([404, 405, 501].includes(status))
        return {
          kind: 'unsupported',
          status,
          message: 'Model listing is unavailable. Check the API root or enter a model manually.',
        }
      return {
        kind: 'http',
        status,
        message:
          status >= 300 && status < 400
            ? 'Redirect refused. Use the final API root.'
            : 'The provider could not return a catalog.',
      }
    }
    const parts = []
    let bytes = 0
    if (response.body)
      for await (const chunk of response.body) {
        bytes += chunk.length
        if (bytes > 1048576)
          return { kind: 'large', status, message: 'Catalog exceeds 1 MiB. Enter a model manually.' }
        parts.push(chunk)
      }
    let catalog
    try {
      catalog = JSON.parse(Buffer.concat(parts))
    } catch {}
    if (!Array.isArray(catalog?.data) || !catalog.data.every(m => typeof m?.id === 'string' && m.id.trim())) {
      return {
        kind: 'unexpected',
        status,
        message: 'Expected a JSON model list. Check the URL for a login page or other response.',
      }
    }
    const models = catalog.data
      .map(m => m.id)
      .filter(v => v.length <= 160 && !v.includes(provider.apiKey) && !/[\x00-\x1f]/.test(v))
      .slice(0, 200)
    return {
      kind: 'catalog',
      status,
      models,
      message: `Catalog verified · ${catalog.data.length} models. Inference has not been tested.`,
    }
  } catch {
    return timeout.aborted
      ? { kind: 'timeout', message: 'The provider took longer than 10 seconds.' }
      : { kind: 'network', message: 'Could not connect. Check the API root, network and TLS certificate.' }
  }
}

export function createGateway({
  registry,
  dir,
  admin,
  listener,
  logActivity = false,
  retry = {},
  maxInflight = 32,
  perProvider = 12,
  maxBuffered = 256 * 1024 * 1024,
  maxInputTokens = process.env.TURNSAFE_MAX_INPUT_TOKENS,
  healthOptions = {},
  graceMs = 10000,
}) {
  check(admin && admin.length >= 24, 'A separate management secret is required.')
  const shutdown = new AbortController()
  const defaultMaxInputTokens = inputTokenLimit(maxInputTokens)
  const history = historyStore(dir, { maxInputTokens: defaultMaxInputTokens })
  const usage = usageStore(dir)
  const health = providerHealth(healthOptions)
  const logger = logActivity ? activityLog(dir) : null
  const events = feed(snapshot)
  const meter = activity(events.changed, logger, { usage, health })
  const sessions = new Map()
  const cookieName = 'ug_' + newToken().slice(0, 12)
  const counts = new Map()
  const profileCounts = new Map()
  const pending = new Set()
  let calls = 0,
    buffered = 0,
    closing = false,
    probes = 0
  const snapshots = new Map()
  const draftChecks = new Map()
  const endpoint = () => 'http://127.0.0.1:' + server.address().port + '/v1'
  function snapshot() {
    const routes = registry.routes()
    return {
      ...meter.snapshot(),
      running: registry.running,
      revision: registry.revision,
      endpoint: endpoint(),
      checks: Object.fromEntries(snapshots),
      lastDeliveries: meter.lastDeliveries(routes),
      sessions: history.snapshot(routes),
      usage: usage.today(routes),
      providerHealth: health.snapshot(routes.map(route => route.provider)),
    }
  }
  function settings() {
    const cfg = registry.view()
    return {
      ...cfg,
      gatewayVersion: pkg.version,
      standaloneFoldingSupported: true,
      tokenBudgetSupported: true,
      inputLimitToggleSupported: true,
      defaultMaxInputTokens,
      reasoningControls: true,
      endpoint: endpoint(),
      limits: { maxInflight, perProvider, maxBuffered },
      checks: Object.fromEntries(snapshots),
      lastDeliveries: meter.lastDeliveries(registry.routes()),
      usage: usage.today(registry.routes()),
      providerHealth: health.snapshot(registry.routes().map(route => route.provider)),
      logging: logActivity,
    }
  }
  async function forward(req, res) {
    const token = requestToken(req.headers)
    const route = registry.authenticate(token)
    if (req.headers['x-gateway-revision'] !== undefined) {
      check(
        String(route.revision) === req.headers['x-gateway-revision'],
        'Configuration changed before the request.',
        409
      )
    }
    const { provider, profile } = route
    const path = pathOf(req).replace(/\/$/, '')
    if (path === '/stats') {
      check(req.method === 'GET', 'Use GET for statistics.', 405)
      const stats = meter.snapshot(route)
      const folding = profile.mode !== 'relaydesk'
      const inputLimitEnabled = folding && profile.inputLimitEnabled !== false
      const style = profile.standaloneFolding ? 'standalone' : profile.foldStyle
      return send(res, {
        ...stats,
        sessions: history.snapshot([route]),
        config: {
          provider: provider.name,
          profile: profile.name,
          keepTurns: profile.keepTurns,
          inputLimitEnabled,
          maxInputTokens: inputLimitEnabled ? (profile.maxInputTokens ?? defaultMaxInputTokens) : null,
          foldStyle: folding ? style : 'unchanged',
          reasoningPolicy: !folding
            ? 'unchanged'
            : style === 'lossless'
              ? profile.reasoningPolicy
              : 'summaries',
          compactThreshold: profile.compactThreshold,
          mode: profile.mode,
          maxAttempts: profile.maxAttempts,
        },
      })
    }
    check(!closing && registry.running, 'Gateway forwarding is paused.', 503)
    if (path === '/v1/models') check(req.method === 'GET', 'Use GET for models.', 405)
    else if (path === '/v1/responses/compact') {
      check(req.method === 'POST', 'Use POST for compaction.', 405)
      check(
        provider.nativeCompact && provider.endpoints.includes('responses'),
        'Standalone compaction is disabled for this provider.',
        404
      )
    } else if (['/v1/responses', '/v1/chat/completions'].includes(path)) {
      check(req.method === 'POST', 'Use POST for inference.', 405)
      check(provider.endpoints.includes(path.slice(4)), 'This endpoint is disabled for this provider.', 404)
    } else {
      check(provider.extraRoutes, 'This route is disabled for this provider.', 404)
      check(
        ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method),
        'Unsupported method.',
        405
      )
    }
    const call = meter.begin(req, route, token)
    let lease
    try {
      lease = health.admit(provider)
      call.healthLease(lease)
    } catch (error) {
      call.finish('503 CIRCUIT OPEN')
      throw error
    }
    const size = retry.maxBodyBytes || DEFAULT_RETRY.maxBodyBytes
    let reserved =
      req.headers['content-length'] !== undefined
        ? Number(req.headers['content-length'])
        : req.headers['transfer-encoding']
          ? size
          : 0
    if (reserved > size) {
      call.finish('413 Content Too Large')
      throw new InputError('Request body too large.', 413)
    }
    const n = counts.get(provider.id) || 0
    const profileBusy = (profileCounts.get(profile.id) ?? 0) >= (profile.concurrency || perProvider)
    if (calls >= maxInflight || n >= perProvider || profileBusy || buffered + reserved > maxBuffered) {
      call.finish('503 BUSY')
      res.setHeader('retry-after', '1')
      throw new InputError('Gateway is at capacity.', 503)
    }
    calls++
    counts.set(provider.id, n + 1)
    profileCounts.set(profile.id, (profileCounts.get(profile.id) ?? 0) + 1)
    buffered += reserved
    const reserve = bytes => {
      if (buffered + bytes > maxBuffered) return false
      buffered += bytes
      reserved += bytes
      return true
    }
    try {
      await relay(req, res, {
        provider,
        profile,
        keyId: route.keyId,
        history,
        call,
        retry,
        reserve,
        signal: shutdown.signal,
      })
    } catch (error) {
      call.finish('RELAY ERR')
      throw error
    } finally {
      buffered -= reserved
      calls--
      const profileLeft = profileCounts.get(profile.id) - 1
      if (profileLeft) profileCounts.set(profile.id, profileLeft)
      else profileCounts.delete(profile.id)
      const left = counts.get(provider.id) - 1
      if (left) counts.set(provider.id, left)
      else counts.delete(provider.id)
    }
  }

  async function handle(req, res) {
    const route = pathOf(req)
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    )
    if (['/health', '/healthz'].includes(route) && ['GET', 'HEAD'].includes(req.method)) {
      return send(res, {
        ok: !closing,
        name: 'TurnSafe Gateway',
        version: pkg.version,
        status: 'ok',
        relay: registry.running ? 'online' : 'stopped',
      })
    }
    if (route === '/stats' || route === '/v1' || route.startsWith('/v1/')) return forward(req, res)
    check(local(req), 'Use the local gateway address.', 403)
    check(!closing, 'Gateway is shutting down.', 503)
    if (route === '/' || route === '/portal/') return res.writeHead(302, { location: '/portal' }).end()
    const asset = route === '/portal' ? 'index.html' : route.startsWith('/portal/') ? route.slice(8) : ''
    if (assets.has(asset) && ['GET', 'HEAD'].includes(req.method)) {
      res.setHeader(
        'content-security-policy',
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      )
      return res
        .writeHead(200, { 'content-type': mime[extname(asset)] })
        .end(fs.readFileSync(join(web, asset)))
    }
    if (route === '/portal/unlock' && req.method === 'POST') {
      const input = await body(req)
      check(same(input.key, admin), 'Invalid portal key. Open the link printed by npm run portal.', 401)
      const ticket = newToken()
      if (sessions.size >= 32) {
        const oldest = sessions.keys().next().value
        sessions.delete(oldest)
        events.revoke(oldest)
      }
      sessions.set(ticket, Date.now() + 12 * 3600 * 1000)
      res.setHeader(
        'set-cookie',
        `${cookieName}=${ticket}; Path=/portal; HttpOnly; SameSite=Strict; Max-Age=43200`
      )
      return send(res, { ok: true })
    }
    const ticket = (req.headers.cookie || '')
      .split(/;\s*/)
      .find(s => s.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1)
    const expires = sessions.get(ticket)
    check(expires && expires > Date.now(), 'Unlock the local portal first.', 401)
    if (req.method === 'GET') {
      if (route === '/portal/config') return send(res, settings())
      if (route === '/portal/metrics') return send(res, snapshot())
      if (route === '/portal/events') return events.add(res, expires, ticket)
      if (route === '/portal/activity.log') {
        res.setHeader('content-disposition', 'attachment; filename="gateway-activity.jsonl"')
        return res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(
          meter
            .snapshot()
            .activity.map(row => JSON.stringify(row) + '\n')
            .join('')
        )
      }
      throw new InputError('Page not found.', 404)
    }
    check(req.method === 'POST' && route.startsWith('/portal/'), 'Unknown portal operation.', 405)
    const input = await body(req)
    const action = route.slice(8)
    if (action === 'lock') {
      sessions.delete(ticket)
      events.revoke(ticket)
      res.setHeader('set-cookie', `${cookieName}=; Path=/portal; HttpOnly; SameSite=Strict; Max-Age=0`)
      return send(res, { ok: true })
    }
    if (action === 'test') {
      check(probes < 4, 'Too many connection checks. Try again shortly.', 503)
      const p = registry.draft(input)
      probes++
      try {
        const result = await testProvider(p, shutdown.signal)
        if (registry.revision === input.revision) {
          const entry = { kind: result.kind, status: result.status, time: Date.now() }
          if (input.id && registry.matches(input.id, p)) {
            snapshots.set(input.id, entry)
            events.changed()
          } else {
            if (draftChecks.size >= 32) draftChecks.delete(draftChecks.keys().next().value)
            draftChecks.set(draftFingerprint(p), entry)
          }
        }
        return send(res, result)
      } finally {
        probes--
      }
    }
    const draft = action === 'provider' ? registry.draft(input) : null
    const keepCheck = draft && input.id && registry.matches(input.id, draft)
    const result = registry.edit(action, input)
    if (action === 'reveal') return send(res, result)
    if (action === 'provider-delete') snapshots.delete(input.id)
    if (draft && !keepCheck) {
      snapshots.delete(input.id)
      const fingerprint = draftFingerprint(draft)
      const entry = draftChecks.get(fingerprint)
      if (entry && Date.now() - entry.time < 600000) snapshots.set(result.providerId, entry)
      draftChecks.delete(fingerprint)
    }
    events.changed()
    return send(res, { ...result, config: settings() })
  }
  const server = listener ?? http.createServer({ headersTimeout: 15000, requestTimeout: 120000 })
  server.on('request', (req, res) => {
    const operation = handle(req, res)
      .catch(error => {
        if (res.destroyed || res.headersSent) return res.destroy()
        if (!req.complete) res.setHeader('connection', 'close')
        const expected = error instanceof InputError
        if (!expected) console.error('Gateway operation failed', error.code || error.name)
        if (error.status === 401 && pathOf(req).startsWith('/v1/'))
          res.setHeader('www-authenticate', 'Bearer')
        if (error.retryAt)
          res.setHeader('retry-after', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
        send(
          res,
          {
            error: {
              type: 'gateway_error',
              message: expected ? error.message : 'Gateway operation failed. Check local storage.',
            },
          },
          expected ? error.status : 500
        )
      })
      .finally(() => pending.delete(operation))
    pending.add(operation)
  })
  let stopping
  function close() {
    if (stopping) return stopping
    closing = true
    events.close()
    sessions.clear()
    stopping = new Promise(resolve => {
      const force = setTimeout(() => {
        shutdown.abort()
        server.closeAllConnections()
      }, graceMs).unref()
      server.close(() => {
        clearTimeout(force)
        resolve()
      })
    }).then(async () => {
      shutdown.abort()
      // Socket close can precede the relay's finally block, especially on
      // forced shutdown. Finish accounting before flushing or unlocking.
      await Promise.allSettled(pending)
      try {
        history.flush()
      } finally {
        try {
          usage.flush()
        } finally {
          await logger?.close()
        }
      }
    })
    return stopping
  }
  return { server, endpoint, close, snapshot, settings }
}
