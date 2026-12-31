import http from 'node:http'
import fs from 'node:fs'
import { join, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { validModel } from '../web/codex-model.js'
import { MiB, defaultLimits } from '../web/gateway-settings.js'
import pkg from '../package.json' with { type: 'json' }
import { codexIntegration } from './codex-integration.mjs'
import { harnessIntegration } from './harness-integration.mjs'
import { activity, feed, activityLog } from './activity.mjs'
import { historyStore } from './history.mjs'
import { inputTokenLimit } from './input-budget.cjs'
import { providerHealth } from './health.mjs'
import { usageStore } from './usage.mjs'
import { isLocal } from './registry.mjs'
import { same, check, InputError, newToken } from './storage.mjs'
import { relay, readBody, bodyLimitError, DEFAULT_RETRY } from './relay.mjs'
import { createRouter, supportsPath } from './routing.mjs'
import { createRecoveryCache } from './recovery.mjs'
import { protocolHeaders, detectProtocol, protocolErrorBody } from './protocol.mjs'
import { createProviderQueue, ProviderQueueClosed } from './provider-queue.mjs'

const web = fileURLToPath(new URL('../web/', import.meta.url))
const assets = new Set([
  'index.html',
  'app.js',
  'codex-model.js',
  'gateway-settings.js',
  'endpoint-routing.js',
  'activity-log.js',
  'ui.js',
  'views.js',
  'overview.js',
  'breakdown.js',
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
  h['x-turnsafe-key'] || /^Bearer\s+(\S+)$/i.exec(h.authorization || '')?.[1] || h['x-api-key'] || h['x-goog-api-key']
const pathOf = req => req.url.split('?')[0]
const draftFingerprint = provider =>
  createHash('sha256')
    .update(provider.protocol + '\0' + provider.baseUrl + '\0' + provider.apiKey)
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
    check(size <= 131072, 'Settings request is too large.', 413)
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
      headers: { ...protocolHeaders(provider.protocol, provider.apiKey), accept: 'application/json' },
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
    if (provider.protocol === 'google' && Array.isArray(catalog?.models)) {
      catalog = { data: catalog.models.map(m => ({ id: typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : null })) }
    }
    if (!Array.isArray(catalog?.data) || (catalog.data.length && !catalog.data.some(m => typeof m?.id === 'string'))) {
      return {
        kind: 'unexpected',
        status,
        message: 'Expected a JSON model list. Check the URL for a login page or other response.',
      }
    }
    const models = [...new Set(catalog.data
      .map(m => typeof m?.id === 'string' ? m.id.trim() : '')
      .filter(id => validModel(id) && !id.includes(provider.apiKey)))]
    if (!models.length)
      return { kind: 'unsupported', status, message: 'No usable models were listed. Enter the exact model ID.' }
    return {
      kind: 'catalog',
      status,
      models,
      message: `Catalog verified · ${models.length} model${models.length === 1 ? '' : 's'}. Inference has not been tested.`,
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
  codexHome,
  harnessHome,
  retry = {},
  maxInflight = 32,
  perProvider = 12,
  maxBuffered: bufferOverride,
  maxInputTokens = process.env.TURNSAFE_MAX_INPUT_TOKENS,
  healthOptions = {},
  graceMs = 10000,
}) {
  check(admin && admin.length >= 24, 'A separate management secret is required.')
  const shutdown = new AbortController()
  const defaultMaxInputTokens = inputTokenLimit(maxInputTokens)
  const activeLimits = () => {
    const saved = registry.requestLimits ?? defaultLimits
    return { maxBodyBytes: retry.maxBodyBytes ?? saved.maxBodyMiB * MiB, maxBuffered: bufferOverride ?? saved.maxBufferMiB * MiB }
  }
  const history = historyStore(dir, { maxInputTokens: defaultMaxInputTokens })
  const router = createRouter()
  const recoveryCache = createRecoveryCache()
  const usage = usageStore(dir)
  const health = providerHealth(healthOptions)
  const logger = logActivity ? activityLog(dir) : null
  const events = feed(snapshot)
  const meter = activity(events.changed, logger, { usage, health })
  const providerQueue = createProviderQueue({ perProvider, onChange: () => events.changed() })
  const sessions = new Map()
  const cookieName = 'ug_' + newToken().slice(0, 12)
  const pending = new Set()
  let calls = 0,
    buffered = 0,
    closing = false,
    probes = 0
  const snapshots = new Map()
  const draftChecks = new Map()
  const endpoint = () => 'http://127.0.0.1:' + server.address().port + '/v1'
  const codex = codexHome && codexIntegration(codexHome, registry, endpoint)
  const harness = harnessHome ? harnessIntegration(harnessHome, registry, endpoint) : null
  function snapshot() {
    const routes = registry.routes()
    return {
      ...meter.snapshot(),
      routingStats: { ...router.snapshot(routes), ...meter.routingStats() },
      capacity: { inflight: calls, maxInflight, buffered, ...activeLimits(), perProvider, queue: providerQueue.snapshot() },
      foldCacheStats: history.foldCacheStats(),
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
    const harnessApps = [
      ...(codex ? [{ id: 'codex', name: 'Codex', protocol: 'responses' }] : []),
      ...(harness?.apps ?? []),
    ]
    return {
      ...cfg,
      gatewayVersion: pkg.version,
      codexIntegration: !!codex,
      harnessIntegrationSupported: harnessApps.length > 0,
      harnessApps,
      codexModelSettings: true,
      foldCacheStats: history.foldCacheStats(),
      standaloneFoldingSupported: true,
      tokenBudgetSupported: true,
      inputLimitToggleSupported: true,
      defaultMaxInputTokens,
      reasoningControls: true,
      endpoint: endpoint(),
      limits: {
        maxInflight,
        perProvider,
        ...activeLimits(),
        bodyOverride: retry.maxBodyBytes != null,
        bufferOverride: bufferOverride != null,
        queue: providerQueue.snapshot(),
      },
      checks: Object.fromEntries(snapshots),
      lastDeliveries: meter.lastDeliveries(registry.routes()),
      usage: usage.today(registry.routes()),
      providerHealth: health.snapshot(registry.routes().map(route => route.provider)),
      logging: logActivity,
    }
  }
  async function forward(req, res) {
    const acceptedAt = Date.now()
    const token = requestToken(req.headers)
    const route = registry.authenticate(token)
    const { maxBodyBytes, maxBuffered } = activeLimits()
    const routeRevision = registry.routeRevision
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
          retainTurns: profile.retainTurns,
          foldStrategy: profile.foldStrategy,
          foldCache: profile.foldCache,
          autoCompact: profile.autoCompact,
          protocol: provider.protocol,
          translateAll: provider.translateAll,
          inputLimitEnabled,
          maxBodyBytes,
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
    const inference = detectProtocol(req.url)
    const compact = path === '/v1/responses/compact'
    const routing = registry.routing
    const pooled = !route.pinned && routing.mode !== 'manual'
    if (path === '/v1/models') check(req.method === 'GET', 'Use GET for models.', 405)
    else if (compact || inference) {
      check(req.method === 'POST', compact ? 'Use POST for compaction.' : 'Use POST for inference.', 405)
      if (!pooled) check(supportsPath(provider, req.url), compact
        ? 'Standalone compaction is disabled for this provider.' : 'This endpoint is disabled for this provider.', 404)
    } else {
      check(supportsPath(provider, req.url), 'This route is disabled for this provider.', 404)
      check(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method), 'Unsupported method.', 405)
    }
    let initial = Number(req.headers['content-length'] ?? 0)
    const rejectBody = error => {
      const call = meter.begin(req, route, token)
      call.bodyLimit(error.bodyLimit)
      call.finish('413 Content Too Large')
      throw Object.assign(new InputError(error.message, 413), { code: error.code })
    }
    const reject = (candidate, status, message, label) => {
      meter.begin(req, candidate, token).finish(label)
      if (status === 503) res.setHeader('retry-after', '1')
      throw new InputError(message, status)
    }
    if (initial > maxBodyBytes) rejectBody(bodyLimitError(initial, maxBodyBytes))
    if (calls >= maxInflight || buffered + initial > maxBuffered)
      reject(route, 503, 'Gateway is at capacity.', '503 BUSY')
    const available = p => health.available(p)
    calls++
    buffered += initial
    const clientAbort = new AbortController()
    const abortClient = () => {
      if (!res.writableFinished) clientAbort.abort()
    }
    req.on('aborted', abortClient)
    req.on('error', abortClient)
    res.on('error', abortClient)
    res.on('close', abortClient)
    const requestSignal = AbortSignal.any([shutdown.signal, clientAbort.signal])
    // Count chunked uploads as they arrive. Reserving the entire per-body
    // ceiling for every small stream would needlessly block parallel clients.
    // The upload stays reserved across all candidates, unlike prepared bytes.
    const reserveChunk = req.headers['content-length'] === undefined ? bytes => {
      if (buffered + bytes > maxBuffered) return false
      buffered += bytes
      initial += bytes
      return true
    } : undefined
    let extra = 0
    const reserve = bytes => {
      if (buffered + bytes > maxBuffered) return false
      buffered += bytes
      extra += bytes
      return true
    }
    try {
      // Snapshot the approved pool before reading the body. A settings edit
      // must never change the destinations of a request already in progress.
      const routes = pooled ? registry.routes() : []
      let wire, parsed
      if (pooled && (inference || compact)) {
        check(!req.headers['content-encoding'] || req.headers['content-encoding'] === 'identity',
          'Automatic routing requires uncompressed JSON.', 415)
        const deadline = AbortSignal.timeout(retry.uploadMs ?? DEFAULT_RETRY.uploadMs)
        try {
          wire = await readBody(req, maxBodyBytes, AbortSignal.any([requestSignal, deadline]), reserveChunk)
        } catch (e) {
          if (e.bodyLimit) rejectBody(e)
          if (e.status === 503) reject(route, 503, 'Gateway is at capacity.', '503 BUSY')
          throw new InputError('Request upload was interrupted.', 408)
        }
        try { parsed = JSON.parse(wire) } catch {}
        check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Automatic routing requires a JSON object.')
        check(routeRevision === registry.routeRevision, 'Settings changed while receiving the request. Please retry.', 409)
      }
      let candidates = router.plan({ route, routes, routing, path: req.url, headers: req.headers, body: parsed, available })
      if (!candidates.length) reject(route, 503, 'No compatible provider is available. For provider-managed history, use its pinned profile.', '503 BUSY')
      // Keep the router's order for ready providers, but use another ready
      // member before waiting behind a saturated member. Once a request has
      // entered a provider queue, later requests cannot bypass it.
      const ready = candidates.filter(candidate => providerQueue.hasImmediateSlot(candidate))
      if (ready.length) candidates = [...ready, ...candidates.filter(candidate => !ready.includes(candidate))]
      let remaining = candidates[0].profile.maxAttempts
      let stopAt = acceptedAt + candidates[0].profile.timeoutSec * 1000
      let previous
      for (let i = 0; i < candidates.length && remaining > 0; i++) {
        const candidate = candidates[i]
        if (Date.now() >= stopAt) reject(candidate, 504, 'Gateway request deadline expired.', '504 Gateway Timeout')
        const { provider: p, profile: r } = candidate
        if (res.destroyed) return
        if (previous && !health.available(p) && i + 1 < candidates.length) continue
        // A later profile may shorten the shared deadline. The next hop
        // cannot extend it, even if its own timeout would be more generous.
        stopAt = Math.min(stopAt, acceptedAt + r.timeoutSec * 1000)
        remaining = Math.min(remaining, r.maxAttempts)
        if (Date.now() >= stopAt) reject(candidate, 504, 'Gateway request deadline expired.', '504 Gateway Timeout')
        const call = meter.begin(req, candidate, token)
        if (previous) call.rerouted(previous)
        const started = performance.now()
        const waitController = new AbortController()
        const waitMs = Math.max(1, stopAt - Date.now())
        const waitTimer = setTimeout(() => waitController.abort(), waitMs)
        waitTimer.unref?.()
        const waitSignal = AbortSignal.any([requestSignal, waitController.signal])
        try {
          const result = await providerQueue.run(candidate, async () => {
            clearTimeout(waitTimer)
            if (Date.now() >= stopAt) throw new InputError('Gateway request deadline expired.', 504)
            call.admitted?.()
            try {
              call.healthLease(health.admit(p))
            } catch (error) {
              call.finish('503 CIRCUIT OPEN')
              throw error
            }
            return relay(req, res, {
              provider: p, profile: r, keyId: candidate.keyId, history, call, retry: { ...retry, maxBodyBytes }, reserve, reserveChunk,
              signal: requestSignal, wire, parsed, maxInputTokens: defaultMaxInputTokens, recoveryCache,
              pauseProvider: delay => providerQueue.pause(p, delay),
              remaining, stopAt, allowFailover: Boolean(inference && i + 1 < candidates.length &&
                !Object.hasOwn(req.headers, 'idempotency-key')),
            })
          }, {
            signal: waitSignal,
            onQueued: position => call.queued(position),
          })
          if (result.success && inference) router.success(candidate, performance.now() - started)
          if (!result.failover) return
          remaining -= result.attempts
          previous = p.id
        } catch (error) {
          if (error instanceof ProviderQueueClosed || error.code === 'GATEWAY_STOPPING') {
            call.finish('503 STOPPED')
            throw new InputError('Gateway is shutting down.', 503, 'gateway_stopping')
          }
          if (waitController.signal.aborted && !requestSignal.aborted) {
            call.finish('504 Gateway Timeout')
            throw new InputError('Gateway request deadline expired.', 504, 'gateway_timeout')
          }
          if (error.code === 'CLIENT_GONE' || (requestSignal.aborted && res.destroyed)) {
            call.finish('CLIENT GONE')
            if (res.destroyed) return
            throw new InputError('Client disconnected while waiting for a provider slot.', 408, 'client_gone')
          }
          call.finish('RELAY ERR')
          throw error
        } finally {
          clearTimeout(waitTimer)
          buffered -= extra
          extra = 0
        }
      }
      throw new InputError('No further provider is available.', 503)
    } finally {
      req.off('aborted', abortClient)
      req.off('error', abortClient)
      res.off('error', abortClient)
      res.off('close', abortClient)
      calls--
      buffered -= initial + extra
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
    if (route === '/claude-desktop' || route.startsWith('/claude-desktop/')) {
      const suffix = req.url.slice('/claude-desktop'.length)
      req.url = /^\/v1(?:beta)?(?:\/|$)/.test(suffix)
        ? suffix
        : '/v1/messages' + (suffix.startsWith('?') ? suffix : '')
      return forward(req, res)
    }
    if (route === '/stats' || route === '/v1' || route.startsWith('/v1/') || detectProtocol(req.url) === 'google') return forward(req, res)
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
    if (['codex-preview', 'codex-apply', 'codex-undo'].includes(action)) {
      check(codex, 'Codex setup is unavailable in this gateway.', 403)
      check(req.headers.origin === 'http://' + req.headers.host, 'Use the local dashboard to update Codex.', 403)
      return send(res, codex(action, input, ticket))
    }
    if (['harness-preview', 'harness-apply', 'harness-undo'].includes(action)) {
      check(harness || (input.appId === 'codex' && codex), 'Harness setup is unavailable in this gateway.', 403)
      check(req.headers.origin === 'http://' + req.headers.host, 'Use the local dashboard to update harness settings.', 403)
      if (input.appId === 'codex') {
        const codexAction = { 'harness-preview': 'codex-preview', 'harness-apply': 'codex-apply', 'harness-undo': 'codex-undo' }[action]
        return send(res, { ...codex(codexAction, input, ticket), appId: 'codex', app: 'Codex' })
      }
      return send(res, harness.run(action, input, ticket))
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
    if (action === 'reset-health' || action === 'clear-fold-cache') {
      check(input.revision === registry.revision, 'Settings changed. Refresh and try again.', 409)
      if (action === 'reset-health') {
        const id = input.providerId ?? input.id
        const providers = new Map(registry.routes().map(item => [item.provider.id, item.provider]))
        if (id !== undefined) check(providers.has(id), 'Provider not found.', 404)
        for (const p of providers.values()) if (id === undefined || p.id === id) {
          health.reset(p)
          router.reset(p)
        }
      } else {
        history.clearFoldCache()
        recoveryCache.clear()
      }
      events.changed()
      return send(res, { ok: true, config: settings() })
    }
    const draft = action === 'provider' ? registry.draft(input) : null
    if (draft) check(draft.model, 'Select a model before saving this provider.')
    const keepCheck = draft && input.id && registry.matches(input.id, draft)
    const result = registry.edit(action, input)
    if (action === 'reveal') return send(res, result)
    router.configure(registry.routing)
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
        const clientProtocol = detectProtocol(req.url)
        if (clientProtocol === 'anthropic' || clientProtocol === 'google') {
          const status = expected ? error.status : 500
          const code = expected && error.code ? error.code : 'gateway_error'
          return send(res, protocolErrorBody(clientProtocol, code, expected ? error.message : 'Gateway operation failed.', status), status)
        }
        send(
          res,
          {
            error: {
              type: 'gateway_error',
              ...(expected && error.code && { code: error.code }),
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
    providerQueue.close()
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
