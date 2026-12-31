import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { providerHealth, CircuitOpen } from '../src/health.mjs'
import { usageStore, extractUsage, costFor, tokenEstimate } from '../src/usage.mjs'
import { protectRegistry, readRegistryFile } from '../src/vault.mjs'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-v11-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const provider = {
  id: 'p',
  account: 'account-1',
  name: 'North',
  rates: [{ model: 'model', inputRate: 2, outputRate: 8, context: 100000 }],
}
const profile = { id: 'r', name: 'Limited', dailyUsd: 0.0011, outputReserve: 100, maxAttempts: 1 }
test('provider-reported usage, model pricing, reservations and per-profile daily caps', t => {
  const dir = temp(t)
  const store = usageStore(dir)
  const first = store.reserve({ provider, profile, model: 'model', input: 'x'.repeat(400) })
  assert.equal(first.blocked, undefined)
  assert.equal(first.inputEstimate, 100)
  assert.equal(first.estimateUsd, 0.001)
  const competing = store.reserve({ provider, profile, model: 'model', input: 'x'.repeat(100) })
  assert.equal(competing.blocked, true)
  const saved = store.reconcile(first, {
    provider,
    profile,
    model: 'model',
    inputEstimate: 100,
    reported: { source: 'provider', input: 40, output: 20 },
  })
  assert.equal(saved.usd, 0.00024)
  assert.equal(saved.source, 'provider')
  assert.equal(store.today([{ provider, profile }])[0].inputTokens, 40)
  store.flush()
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'usage.json')).mode & 0o777, 0o600)
  const restored = usageStore(dir)
  assert.equal(restored.today([{ provider, profile }])[0].estimatedUsd, 0.00024)
})
test('unknown prices fail closed only when a daily cap is enabled', t => {
  const dir = temp(t),
    store = usageStore(dir)
  const noRates = { ...provider, rates: [] }
  const limited = store.reserve({ provider: noRates, profile, model: 'unknown', input: 'prompt' })
  assert.equal(limited.blocked, true)
  assert.equal(limited.unpriced, true)
  assert.equal(
    store.reserve({
      provider: noRates,
      profile: { ...profile, dailyUsd: 0 },
      model: 'unknown',
      input: 'prompt',
    }).blocked,
    undefined
  )
  const quote = {
    choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  }
  assert.deepEqual(extractUsage(quote), { source: 'provider', input: 3, output: 2 })
  assert.equal(costFor(provider.rates[0], 100, 1000), 0.0082)
  assert.equal(tokenEstimate('四字'), 2)
  assert.equal(tokenEstimate(Buffer.from('四字')), 2)
})
test('unpriced and priced totals never get merged', t => {
  const dir = temp(t),
    store = usageStore(dir)
  const uncapped = { ...profile, dailyUsd: 0 }
  const hold = store.reserve({
    provider: { ...provider, rates: [] },
    profile: uncapped,
    model: 'unknown',
    input: 'prompt',
  })
  store.reconcile(hold, {
    provider: { ...provider, rates: [] },
    profile: uncapped,
    model: 'unknown',
    input: 'prompt',
    responseBytes: 16,
  })
  const hold2 = store.reserve({ provider, profile: uncapped, model: 'model', input: 'prompt' })
  store.reconcile(hold2, {
    provider,
    profile: uncapped,
    model: 'model',
    reported: { source: 'provider', input: 5, output: 2 },
  })
  const rows = store.today([{ provider, profile: uncapped }])
  assert.equal(rows[0].estimatedUsd, 0.000026)
  assert.deepEqual(rows[0].unpricedModels, ['unknown'])
})
test('passive health opens after provider failures, excludes local errors and allows one recovery probe', async () => {
  const health = providerHealth({ windowMs: 10000, threshold: 2, cooldownMs: 4 })
  const providerKey = { ...provider, breakerThreshold: 2 }
  const empty = health.admit(providerKey)
  health.abandon(providerKey, empty)
  health.record(providerKey, false, 503, 100, 'upstream_5xx', {})
  health.record(providerKey, false, 401, 10, 'failed', {})
  const second = health.admit(providerKey)
  health.record(providerKey, false, 'transport_error', 50, 'network', second)
  assert.equal(health.snapshot([providerKey])[0].state, 'open')
  assert.equal(health.snapshot([providerKey])[0].recentFailures, 2)
  assert.throws(() => health.admit(providerKey), CircuitOpen)
  await new Promise(resolve => setTimeout(resolve, 7))
  const probe = health.admit(providerKey)
  assert.equal(probe.probe, true)
  assert.throws(() => health.admit(providerKey), CircuitOpen)
  health.record(providerKey, true, 200, 40, 'delivered', probe)
  assert.equal(health.snapshot([providerKey])[0].state, 'closed')
  assert.equal(health.snapshot([providerKey])[0].p95Ms, 100)
})
test('keyring config encrypts provider credentials and keys and key rotation still decrypts', t => {
  const dir = temp(t)
  const secrets = new Map()
  const service = (op, ref, value) => {
    if (op === 'store') secrets.set(ref, value)
    return secrets.get(ref) || ''
  }
  const admin = protectRegistry(
    dir,
    { version: 1, providers: [{ apiKey: 'upstream-secret' }], keys: [{ token: 'local-secret' }] },
    service
  )
  const file = readFileSync(join(dir, 'config.json'), 'utf8')
  assert.ok(!file.includes('upstream-secret') && !file.includes('local-secret'))
  assert.ok(!fs.existsSync(join(dir, 'portal.key')))
  const opened = readRegistryFile(join(dir, 'config.json'), service)
  assert.equal(opened.config.providers[0].apiKey, 'upstream-secret')
  assert.equal(opened.config.keys[0].token, 'local-secret')
  assert.equal(opened.vault.admin, admin.admin)
  const envelope = JSON.parse(file)
  const bytes = Buffer.from(envelope.data, 'base64')
  bytes[0] ^= 1
  const torn = JSON.stringify({ ...envelope, data: bytes.toString('base64') })
  fs.writeFileSync(join(dir, 'bad.json'), torn, { mode: 0o600 })
  assert.throws(() => readRegistryFile(join(dir, 'bad.json'), service), /protected file/)
})

test('a late success cannot release a different recovery probe or end the cooldown early', t => {
  let clock = 10000
  t.mock.method(Date, 'now', () => clock)
  const health = providerHealth({ threshold: 1, cooldownMs: 2000 })
  const late = health.admit(provider)
  const lateFailure = health.admit(provider)
  const failure = health.admit(provider)
  health.record(provider, false, 503, 90, 'upstream_5xx', failure)
  health.record(provider, true, 200, 100, 'delivered', late)
  assert.throws(() => health.admit(provider), CircuitOpen)
  clock += 2000
  assert.equal(health.snapshot([provider])[0].state, 'half-open')
  const probe = health.admit(provider)
  assert.equal(probe.probe, true)
  health.record(provider, false, 503, 2200, 'upstream_5xx', lateFailure)
  assert.throws(() => health.admit(provider), CircuitOpen)
  health.abandon(provider, probe)
  const next = health.admit(provider)
  assert.equal(next.probe, true)
  health.record(provider, true, 200, 50, 'delivered', next)
  const row = health.snapshot([{ ...provider, name: 'Renamed' }])[0]
  assert.equal(row.state, 'closed')
  assert.equal(row.successes, 2)
  assert.equal(row.name, 'Renamed')
})

test('a delay through midnight cannot reduce the new day’s available budget', t => {
  const store = usageStore(temp(t))
  const now = Date.UTC(2026, 0, 1, 23, 59, 55)
  t.mock.timers.enable({ apis: ['Date'], now })
  const held = store.reserve({ provider, profile, model: 'model', input: 'x' })
  assert.ok(held.id)
  assert.ok(store.today([{ provider, profile }])[0].reservedUsd > 0)
  t.mock.timers.tick(6000)
  assert.equal(store.today([{ provider, profile }])[0].reservedUsd, 0)
  const again = store.reserve({ provider, profile, model: 'model', input: 'x' })
  assert.ok(again.id)
  store.cancel(held)
  store.cancel(again)
  store.flush()
})
