import { test } from 'node:test'
import assert from 'node:assert/strict'
import { providerHealth, CircuitOpen } from '../src/health.mjs'
import { createRouter } from '../src/routing.mjs'

function fixture(options = {}) {
  let time = 1000
  const now = () => time
  const health = providerHealth({ now, threshold: 2, cooldownMs: 100, windowMs: 1000, ...options })
  const provider = { id: 'a', account: 'first-account', name: 'First', enabled: true, endpoints: ['responses'] }
  const advance = ms => { time += ms }
  const snapshot = () => health.snapshot([provider])[0]
  const fail = (lease = health.admit(provider)) => health.record(provider, false, 503, 40, 'upstream_5xx', lease)
  const succeed = (lease = health.admit(provider)) => health.record(provider, true, 200, 12, 'delivered', lease)
  return { health, provider, now, advance, snapshot, fail, succeed }
}

test('routing eligibility is passive and only admission reserves the unique half-open request', () => {
  const { health, provider, advance, snapshot, fail, succeed, now } = fixture()
  const routes = [provider, { ...provider, id: 'b', account: 'backup' }].map(p => ({
    provider: p,
    profile: { id: 'profile-' + p.id, providerId: p.id },
  }))
  const route = { ...routes[0], pinned: false }
  const routing = {
    mode: 'failover',
    members: routes.map(({ profile }) => ({ profileId: profile.id, weight: 1 })),
  }
  const router = createRouter({ now })
  const plan = () => router.plan({
    route, routes, routing, available: health.available, path: '/v1/responses',
  }).map(r => r.provider.id)
  assert.equal(health.available({ ...provider, enabled: false }), false)
  assert.deepEqual(plan(), ['a', 'b'])
  assert.equal(snapshot(), undefined)
  const pending = health.admit(provider)
  fail()
  assert.equal(snapshot().state, 'closed')
  fail()
  assert.equal(snapshot().state, 'open')
  assert.deepEqual(plan(), ['b'])
  assert.throws(() => health.admit(provider), {
    name: 'CircuitOpen', status: 503, retryAt: now() + 100, code: 'PROVIDER_CIRCUIT_OPEN',
  })
  advance(99)
  assert.deepEqual(plan(), ['b'])
  advance(1)
  assert.equal(snapshot().state, 'half-open')
  assert.deepEqual(plan(), ['a', 'b'])
  assert.deepEqual(plan(), ['a', 'b'])
  const probe = health.admit(provider)
  assert.equal(probe.probe, true)
  assert.throws(() => health.admit(provider), CircuitOpen)
  assert.deepEqual(plan(), ['b'])
  succeed(pending)
  assert.deepEqual(plan(), ['b'])
  assert.equal(snapshot().state, 'half-open')
  succeed(probe)
  assert.equal(snapshot().state, 'closed')
  assert.equal(snapshot().recentFailures, 0)
  assert.deepEqual(plan(), ['a', 'b'])
})

test('an abandoned probe is reusable and stale requests cannot release its replacement', () => {
  const { health, provider, advance, snapshot, fail, succeed } = fixture({ threshold: 1 })
  fail()
  advance(100)
  const cancelled = health.admit(provider)
  health.abandon(provider, cancelled)
  assert.equal(health.available(provider), true)
  const replacement = health.admit(provider)
  assert.equal(replacement.probe, true)
  health.abandon(provider, cancelled)
  succeed(cancelled)
  assert.equal(health.available(provider), false)
  fail(replacement)
  assert.equal(snapshot().state, 'open')
  advance(100)
  const recovered = health.admit(provider)
  health.record(provider, false, 400, 2, 'refused', recovered)
  assert.equal(snapshot().state, 'closed')
  assert.equal(health.available(provider), true)
})

test('reset isolates accounts, keeps historical metrics and invalidates old circuit leases', () => {
  const { health, provider, advance, snapshot, fail } = fixture({ threshold: 1 })
  const otherAccount = { ...provider, account: 'second-account' }
  assert.equal(health.reset(provider), false)
  fail()
  assert.equal(health.available(otherAccount), true)
  assert.equal(health.reset(otherAccount), false)
  assert.equal(health.available(provider), false)
  assert.deepEqual(health.snapshot([otherAccount]), [])
  advance(100)
  const probe = health.admit(provider)
  assert.equal(health.reset(provider), true)
  fail(probe)
  assert.deepEqual(snapshot(), {
    providerId: 'a', name: 'First', state: 'closed', retryAt: null, recentFailures: 0,
    requests: 2, successes: 0, rateLimited: 0, lastStatus: 503, lastAt: 1100,
    lastOutcome: 'upstream_5xx', p50Ms: 40, p95Ms: 40,
  })
  assert.equal(health.available(provider), true)
  fail()
  assert.equal(snapshot().state, 'open')
})

test('failure windows expire and client refusals and rate limits do not trip transport circuits', () => {
  const { health, provider, advance, snapshot, fail, succeed } = fixture({ historySize: 3 })
  fail()
  advance(1001)
  assert.equal(snapshot().recentFailures, 0)
  fail()
  for (const [status, cause, duration] of [[429, 'rate_limit_exceeded', 90], [500, 'refused', 10]])
    health.record(provider, false, status, duration, cause, health.admit(provider))
  assert.equal(snapshot().state, 'closed')
  assert.equal(snapshot().recentFailures, 1)
  assert.equal(snapshot().rateLimited, 1)
  succeed()
  assert.equal(snapshot().recentFailures, 0)
  assert.equal(snapshot().p50Ms, 12)
  assert.equal(snapshot().p95Ms, 90)
})

test('per-provider settings override default thresholds and probe failures restart cooldown', () => {
  const { health, provider, advance, snapshot, fail, now } = fixture({ windowMs: 50 })
  provider.breakerThreshold = 3
  provider.breakerCooldownSec = 5
  fail()
  fail()
  assert.equal(health.available(provider), true)
  fail()
  assert.equal(snapshot().retryAt, now() + 5000)
  advance(5000)
  assert.equal(snapshot().recentFailures, 0)
  fail()
  assert.equal(snapshot().recentFailures, 1)
  assert.equal(snapshot().state, 'open')
  assert.equal(snapshot().retryAt, now() + 5000)
})
