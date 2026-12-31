import { InputError } from './storage.mjs'

export class CircuitOpen extends InputError {
  constructor(retryAt) {
    super('Provider circuit is open while recent transport failures cool down.', 503)
    this.name = 'CircuitOpen'
    this.status = 503
    this.retryAt = retryAt
    this.code = 'PROVIDER_CIRCUIT_OPEN'
  }
}
const pct = (values, n) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * n) - 1)]
}
export function providerHealth({
  windowMs = 60000,
  threshold = 5,
  cooldownMs = 30000,
  historySize = 120,
  now: clock = () => Date.now(),
} = {}) {
  const rows = new Map()
  const key = provider => provider.id + '\0' + provider.account
  const take = provider => {
    const id = key(provider)
    let row = rows.get(id)
    if (!row) {
      row = {
        id,
        providerId: provider.id,
        name: provider.name,
        events: [],
        latencies: [],
        openUntil: 0,
        probe: false,
        generation: 0,
        requests: 0,
        successes: 0,
        rateLimited: 0,
        lastStatus: null,
        lastAt: null,
        lastOutcome: null,
      }
      rows.set(id, row)
      while (rows.size > 256) rows.delete(rows.keys().next().value)
    }
    row.name = provider.name
    return row
  }
  const clean = (row, now) => {
    while (row.events.length && now - row.events[0].at > windowMs) row.events.shift()
  }
  // Checking a whole pool must not reserve a half-open probe on each provider.
  // The caller must still acquire a lease with admit() just before delivery.
  function available(provider) {
    if (provider.enabled === false) return false
    const row = rows.get(key(provider))
    return !row || (!row.probe && row.openUntil <= clock())
  }
  function reset(provider) {
    const row = rows.get(key(provider))
    if (!row) return false
    // Only reset the circuit. Late requests can still contribute to historical
    // metrics but cannot close or re-trip the circuit after a manual reset.
    row.generation++
    row.events.length = 0
    row.openUntil = 0
    row.probe = false
    return true
  }
  function admit(provider) {
    const row = take(provider)
    const now = clock()
    clean(row, now)
    if (row.openUntil > now) throw new CircuitOpen(row.openUntil)
    let probe = false
    if (row.openUntil && row.openUntil <= now) {
      if (row.probe) throw new CircuitOpen(now + 1000)
      row.probe = true
      probe = true
    }
    return { probe, generation: row.generation }
  }
  function abandon(provider, lease) {
    const row = rows.get(key(provider))
    if (!row) return
    if (lease?.probe && lease.generation === row.generation) {
      row.generation++
      row.probe = false
      // A local cancellation or admission limit gave us no recovery signal.
      // Allow the next normal request to take the same half-open slot.
      row.openUntil = clock()
    }
  }
  function record(provider, successful, status, elapsed, cause, lease) {
    const row = take(provider)
    const now = clock()
    clean(row, now)
    row.requests++
    row.lastStatus = status
    row.lastAt = now
    row.lastOutcome = cause
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      row.latencies.push(Math.round(elapsed))
      if (row.latencies.length > historySize) row.latencies.shift()
    }
    if (status === 429 || cause === 'rate_limit_exceeded') row.rateLimited++
    if (successful) row.successes++
    // A request admitted before the last trip may finish well after it.
    // Keep its latency and outcome, but only the current probe may recover.
    if (lease?.generation !== undefined && lease.generation !== row.generation) return
    if (lease?.probe) row.generation++
    if (successful) {
      row.events.length = 0
      row.openUntil = 0
      row.probe = false
    } else if (
      cause !== 'refused' &&
      (cause === 'network' ||
        cause === 'stream' ||
        cause === 'timeout' ||
        cause === 'upstream_5xx' ||
        Number(status) >= 500 ||
        status === 'transport_error' ||
        status === 'UPSTREAM ERR')
    ) {
      row.probe = false
      row.events.push({ at: now, code: status, outcome: cause })
      const providerThreshold = provider.breakerThreshold || threshold
      const providerCooldown = provider.breakerCooldownSec ? provider.breakerCooldownSec * 1000 : cooldownMs
      if (lease?.probe || row.events.length >= providerThreshold) {
        if (!lease?.probe) row.generation++
        row.openUntil = now + providerCooldown
      }
    } else if (lease?.probe) {
      // A usable HTTP response proves the endpoint is reachable, even when the
      // request itself was invalid. Release the half-open slot.
      row.openUntil = 0
      row.events.length = 0
      row.probe = false
    }
  }
  function snapshot(providers) {
    const now = clock()
    const allowed = new Map(providers.map(provider => [key(provider), provider]))
    return [...rows.values()]
      .filter(row => allowed.has(row.id))
      .map(row => {
        clean(row, now)
        return {
          providerId: row.providerId,
          name: allowed.get(row.id).name,
          state: row.openUntil > now ? 'open' : row.openUntil ? 'half-open' : 'closed',
          retryAt: row.openUntil || null,
          recentFailures: row.events.length,
          requests: row.requests,
          successes: row.successes,
          rateLimited: row.rateLimited,
          lastStatus: row.lastStatus,
          lastAt: row.lastAt,
          lastOutcome: row.lastOutcome,
          p50Ms: pct(row.latencies, 0.5),
          p95Ms: pct(row.latencies, 0.95),
        }
      })
  }
  return { admit, abandon, record, snapshot, available, reset }
}
