import { createHash } from 'node:crypto'
import { detectProtocol, pathOnly } from './protocol-common.mjs'
import { upstreamProtocol, supportsCompaction } from '../web/endpoint-routing.js'
import { requestKeys, safeSessionKey } from './session-adapter.cjs'

const modes = new Set(['failover', 'round-robin', 'weighted', 'least-latency'])
const modelsPath = '/v1/models'
const compactPath = '/v1/responses/compact'
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const accountKey = provider => provider.id + '\0' + provider.account
const profileKey = ({ provider, profile }) => accountKey(provider) + '\0' + profile.id

// Only inference can be translated. Extra routes never grant compaction.
export function supportsPath(provider, pathname) {
  return allowed(provider, pathOnly(pathname), detectProtocol(pathname))
}

function allowed(provider, path, client) {
  if (path === modelsPath) return true
  if (path === compactPath) return supportsCompaction(provider)
  if (client) return !!upstreamProtocol(provider, client)
  return provider.extraRoutes === true && (path === '/v1' || path.startsWith('/v1/'))
}

// Only compare explicit conversation keys. Prefixes shared by unrelated chats
// must not create affinity, and the router never stores the key or user text.
function affinityKey(keyId, headers, body) {
  if (!keyId) return null
  const keys = requestKeys(body, headers)
  const ids = keys.filter(Boolean)
  if (!ids.length || !ids.every(safeSessionKey)) return null
  // A single identifier may move between body and header. When the client
  // sends multiple hints, a shared cache prefix must not hide another ID.
  if (ids.every(id => id === ids[0])) return digest([keyId, ids[0]])
  return digest([keyId, keys])
}

const stateItems = new Set([
  'item_reference', 'compaction', 'context_compaction', 'compaction_trigger',
  'configuration_update', 'additional_tools', 'reasoning_deadline', 'agent_message',
  'encrypted_content', 'redacted_thinking', 'signed_thinking',
])
const present = value => typeof value === 'string' && value.length > 0
const references = ids => Array.isArray(ids) && ids.some(present)

// A provider handle can occur inside a tool result, agent message or media
// part. Never parse strings as embedded JSON or copy large histories. Limit
// recursion conservatively so deeply nested payloads stay on one account.
function boundRecord(value, depth = 0) {
  if (!value || typeof value !== 'object') return false
  if (depth >= 96) return true
  if (Array.isArray(value)) {
    for (const item of value) if (boundRecord(item, depth + 1)) return true
    return false
  }
  if (stateItems.has(value.type) || value.encrypted_content || value.encryptedContent ||
      value.thoughtSignature || value.thought_signature || (value.type === 'thinking' && value.signature)) return true
  if (present(value.file_id) || present(value.fileId) || present(value.container_id) ||
      references(value.file_ids) || references(value.vector_store_ids)) return true
  // Google Files API handles may be fully qualified or relative. Public
  // HTTP(S) resources and inline data need no provider-specific handle.
  const uri = value.fileData?.fileUri ?? value.file_data?.file_uri
  if (present(uri) && !/^data:/i.test(uri)) {
    if (!/^https?:\/\//i.test(uri)) return true
    if (/^https?:\/\/[^/]*\.googleapis\.com(?::\d+)?\/(?:[^?#]*\/)?files\//i.test(uri)) return true
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && boundRecord(value[key], depth + 1)) return true
  }
  return false
}

export function providerBound(path, body) {
  if (path === compactPath || body?.previous_response_id || body?.conversation || body?.prompt?.id || body?.background) return true
  if (body?.cachedContent || body?.cached_content || body?.container) return true
  // Inspect actual records, not examples inside function declarations.
  if (Array.isArray(body?.tools)) {
    for (const tool of body.tools) {
      if (tool?.type === 'file_search' && references(tool.vector_store_ids)) return true
      if (tool?.type === 'code_interpreter' && (present(tool.container) || boundRecord(tool.container))) return true
    }
  }
  return boundRecord(body?.input) || boundRecord(body?.messages) || boundRecord(body?.contents) ||
    boundRecord(body?.system) || boundRecord(body?.systemInstruction) || boundRecord(body?.instructions) ||
    boundRecord(body?.attachments)
}

function put(map, key, value, capacity) {
  map.delete(key)
  map.set(key, value)
  while (map.size > capacity) map.delete(map.keys().next().value)
}

// Per-request candidates carry credentials only for the forwarding layer. The
// long-lived state below holds digests, internal IDs, counts and timings only.
export function createRouter({ now = Date.now, maxSticky = 2048, latencyTtlMs = 300000 } = {}) {
  const affinity = new Map()
  const latency = new Map()
  const schedules = new Map()
  const issued = new WeakMap()
  let sequence = 0
  const epochs = new Map()
  let policy
  let policyVersion = 0

  // A pool edit starts a new rotation. Retain account-level timing samples,
  // but never reapply an old binding if a prior policy is restored later.
  function configure(routing) {
    const next = digest([
      routing?.mode, routing?.sticky, routing?.stickyTtlSec,
      routing?.members?.map(({ profileId, weight }) => [profileId, weight]),
    ])
    if (policy === next) return
    policy = next
    policyVersion++
    affinity.clear()
    schedules.clear()
  }

  function recent(provider) {
    const key = accountKey(provider)
    const row = latency.get(key)
    if (row && row.at + latencyTtlMs <= now()) {
      latency.delete(key)
      return
    }
    return row
  }

  function schedule(mode, pool, eligible, endpoint) {
    if (mode === 'failover') return
    if (mode === 'least-latency') {
      // Give unmeasured and stale providers a sample before ranking the pool.
      const ms = route => recent(route.provider)?.ms ?? -1
      eligible.sort((a, b) => ms(a) - ms(b))
      return
    }
    // Smooth weighted round robin, with a unit weight for ordinary rotation.
    // Unavailable providers neither earn credit nor use up their next slot.
    const key = digest([mode, endpoint, pool.map(({ route, weight }) => [profileKey(route), weight])])
    const credits = schedules.get(key) ?? new Map()
    put(schedules, key, credits, 32)
    const weights = new Map(pool.map(item => [item.route, item.weight]))
    let total = 0
    for (const candidate of eligible) {
      const id = candidate.profile.id
      const weight = mode === 'weighted' ? weights.get(candidate) : 1
      credits.set(id, (credits.get(id) ?? 0) + weight)
      total += weight
    }
    eligible.sort((a, b) => credits.get(b.profile.id) - credits.get(a.profile.id))
    const chosen = eligible[0].profile.id
    credits.set(chosen, credits.get(chosen) - total)
  }

  function plan({ route, routes, routing, path: pathname, body, headers, available = () => true }) {
    if (routing) configure(routing)
    const manual = route.pinned !== false || !modes.has(routing?.mode)
    if (manual) {
      if (!route.provider.enabled) return []
      issued.set(route, { epoch: epochs.get(accountKey(route.provider)) })
      return [route]
    }
    if (!routing.members?.length) return []
    const byId = new Map(routes.map(r => [r.profile.id, r]))
    const pool = []
    for (const { profileId, weight = 1 } of routing.members) {
      const member = byId.get(profileId)
      if (!member?.provider || member.profile.providerId !== member.provider.id) continue
      byId.delete(profileId)
      pool.push({ route: { ...route, provider: member.provider, profile: member.profile }, weight })
    }
    const path = pathOnly(pathname)
    const client = detectProtocol(pathname)
    let eligible = pool.map(item => item.route).filter(({ provider, profile }) =>
      provider.enabled && allowed(provider, path, client) && available(provider, profile)
    )
    if (!eligible.length) return []
    if (path === modelsPath) return [eligible[0]]
    if (path !== compactPath && !client) {
      // Never distribute unrelated API operations (uploads, writes, deletes).
      return eligible.filter(r => profileKey(r) === profileKey(route)).slice(0, 1)
    }

    const key = routing.sticky ? affinityKey(route.keyId, headers, body) : null
    if (key && affinity.get(key)?.expires <= now()) affinity.delete(key)
    const binding = key && affinity.get(key)
    const pinned = binding && eligible.find(r => profileKey(r) === binding.profile)
    if (providerBound(path, body)) {
      // Provider-managed state cannot be recreated by a fallback destination.
      // Without an established binding, only a deterministic primary is safe.
      if (!binding && routing.members.length !== 1 && routing.mode !== 'failover') return []
      const target = binding ? pinned : eligible.find(r => r.profile.id === routing.members[0].profileId)
      if (!target) return []
      eligible = [target]
    } else if (pinned) eligible.unshift(...eligible.splice(eligible.indexOf(pinned), 1))
    else schedule(routing.mode, pool, eligible, client)

    // Profiles can share an upstream account. A second profile for the same
    // account must not receive an implicit second delivery of this request.
    const accounts = new Set()
    const destinations = new Set()
    const order = ++sequence
    return eligible.filter(candidate => {
      const { provider } = candidate
      const account = provider.account ?? provider.id
      const destination = provider.baseUrl && provider.apiKey
        ? digest([provider.baseUrl, provider.apiKey])
        : accountKey(provider)
      if (accounts.has(account) || destinations.has(destination)) return false
      accounts.add(account)
      destinations.add(destination)
      issued.set(candidate, {
        key,
        order,
        policyVersion,
        ttl: (routing.stickyTtlSec ?? 1800) * 1000,
        epoch: epochs.get(accountKey(provider)),
      })
      return true
    })
  }

  function success(candidate, elapsedMs) {
    const { provider } = candidate
    const account = accountKey(provider)
    const decision = issued.get(candidate)
    if (decision && decision.epoch !== epochs.get(account)) return
    if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
      const last = recent(provider)
      put(latency, account, {
        providerId: provider.id,
        ms: last ? last.ms * 0.75 + elapsedMs * 0.25 : elapsedMs,
        samples: (last?.samples ?? 0) + 1,
        at: now(),
      }, 256)
    }
    if (!decision?.key || decision.policyVersion !== policyVersion) return
    if (affinity.get(decision.key)?.order > decision.order) return
    put(affinity, decision.key, {
      account,
      profile: profileKey(candidate),
      order: decision.order,
      expires: now() + decision.ttl,
    }, Math.max(0, maxSticky))
  }

  function reset(provider) {
    const account = accountKey(provider)
    put(epochs, account, ++sequence, 256)
    latency.delete(account)
    for (const [key, row] of affinity) if (row.account === account) affinity.delete(key)
  }

  function snapshot(routes) {
    const allowed = routes && new Set(routes.map(r => accountKey(r.provider)))
    const profiles = routes && new Set(routes.map(profileKey))
    const providers = []
    for (const [key, row] of latency) {
      if (row.at + latencyTtlMs <= now()) latency.delete(key)
      else if (!allowed || allowed.has(key))
        providers.push({ providerId: row.providerId, latencyMs: Math.round(row.ms), samples: row.samples })
    }
    let stickySessions = 0
    for (const [key, row] of affinity) {
      if (row.expires <= now()) affinity.delete(key)
      else if (!profiles || profiles.has(row.profile)) stickySessions++
    }
    return { stickySessions, providers }
  }
  return { plan, success, snapshot, reset, configure }
}
