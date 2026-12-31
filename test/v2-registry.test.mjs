import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openRegistry } from '../src/registry.mjs'
import { readBackup } from '../src/vault.mjs'

function setup(t, options) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-v2-registry-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const registry = openRegistry(dir, options)
  const edit = (action, input) => registry.edit(action, { revision: registry.revision, ...input })
  const add = (name, settings) => edit('provider', {
    name, baseUrl: 'https://mock.invalid/v1', apiKey: 'mock-secret-' + name, ...settings,
  })
  const token = key => edit('reveal', { id: key.keyId }).token
  return { dir, file, read, registry, edit, add, token }
}
const manual = { mode: 'manual', members: [], sticky: true, stickyTtlSec: 1800 }
const member = ({ profileId }, weight = 1) => ({ profileId, weight })
const automatic = ['failover', 'round-robin', 'weighted', 'least-latency']

test('new settings are opt-in and legacy configs upgrade only in memory until an edit', t => {
  const { dir, file, read, registry, add } = setup(t)
  assert.deepEqual(registry.routing, manual)
  const { config } = add('One', { keepTurns: 90 })
  const [p] = config.providers
  assert.deepEqual([p.codexContextWindow, p.codexAutoCompact], [1000000, 950000])
  const [profile] = config.profiles
  assert.deepEqual([p.protocol, p.modelMap, p.fallbackModels, p.reasoningEffort], ['native', {}, [], 'inherit'])
  assert.deepEqual([profile.foldStyle, profile.reasoningPolicy, profile.inputLimitEnabled], ['lossless', 'stable', false])
  assert.deepEqual([profile.foldStrategy, profile.retainTurns, profile.foldCache, profile.autoCompact],
    ['classic', 63, false, false])
  const old = read()
  delete old.providers[0].codexContextWindow
  delete old.providers[0].codexAutoCompact
  delete old.routing
  for (const key of ['protocol', 'modelMap', 'fallbackModels', 'reasoningEffort']) delete old.providers[0][key]
  for (const key of ['foldStrategy', 'retainTurns', 'foldCache', 'autoCompact']) delete old.profiles[0][key]
  fs.writeFileSync(file, JSON.stringify(old))
  const migrated = openRegistry(dir)
  assert.deepEqual(migrated.view(), config)
  assert.deepEqual(read(), old)
  migrated.edit('running', { revision: migrated.revision, running: false })
  assert.deepEqual(read().routing, manual)
  assert.equal(read().profiles[0].retainTurns, 63)
  assert.equal(read().providers[0].protocol, 'native')
  migrated.restore(old, true)
  assert.deepEqual(migrated.routing, manual)
  assert.equal(migrated.view().profiles[0].inputLimitEnabled, false)
})

test('Codex limits accept only safe whole tokens in order, independent of gateway budgets', t => {
  const { dir, read, registry, edit, add } = setup(t)
  const first = add('A', { model: 'picked', codexContextWindow: 200000, codexAutoCompact: 180000, inputLimitEnabled: false })
  const before = read()
  const change = { name: 'A', id: first.providerId, baseUrl: 'https://mock.invalid/v1' }
  for (const bad of [0, -1, 0.25, '999', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    for (const field of ['codexContextWindow', 'codexAutoCompact']) {
      assert.throws(() => edit('provider', { ...change, [field]: bad }), /whole|Auto-compact/)
      const snapshot = structuredClone(before)
      snapshot.providers[0][field] = bad
      assert.throws(() => registry.restore(snapshot, true), /whole|Auto-compact/)
    }
  }
  for (const codexAutoCompact of [200000, 200001])
    assert.throws(() => edit('provider', { ...change, codexAutoCompact }), /below the context window/)
  assert.deepEqual(read(), before)
  edit('provider', { ...change, name: 'Renamed' })
  const loaded = openRegistry(dir, { readOnly: true }).view()
  const [p] = loaded.providers
  assert.deepEqual([p.model, p.codexContextWindow, p.codexAutoCompact], ['picked', 200000, 180000])
  assert.equal(loaded.profiles[0].inputLimitEnabled, false)
})

test('model rules, routing and folding survive partial edits, restart and encrypted restore', t => {
  const { dir, registry, edit, add, token } = setup(t)
  const first = add('A', {
    model: 'alias', codexContextWindow: 480000, codexAutoCompact: 425000,
    protocol: 'responses', modelMap: { ' alias ': ' model-a ' }, fallbackModels: [' b ', 'c'],
    reasoningEffort: 'xhigh', mode: 'combined', nativeCompact: true, autoCompact: true,
    foldStrategy: 'windowed', keepTurns: 16, retainTurns: 9, foldCache: true,
  })
  const second = add('B', { protocol: 'anthropic' })
  const key = token(first)
  const routing = { mode: 'weighted', members: [member(first, 100), member(second)], sticky: false, stickyTtlSec: 1 }
  edit('routing', routing)
  edit('provider', { id: first.providerId, name: 'Renamed', baseUrl: 'https://mock.invalid/v1' })
  edit('profile', { id: first.profileId, providerId: first.providerId, name: 'Profile' })
  const saved = registry.view()
  const [provider] = saved.providers
  const [profile] = saved.profiles
  assert.deepEqual([provider.protocol, provider.modelMap, provider.fallbackModels, provider.reasoningEffort],
    ['responses', { alias: 'model-a' }, ['b', 'c'], 'xhigh'])
  assert.deepEqual([profile.foldStrategy, profile.retainTurns, profile.foldCache, profile.autoCompact],
    ['windowed', 9, true, true])
  assert.deepEqual(openRegistry(dir).view(), saved)
  const path = join(dir, 'snapshot.ugbackup')
  const password = 'test fixture for an encrypted backup'
  registry.backup(path, password)
  const { config } = readBackup(path, password)
  edit('provider-delete', { id: first.providerId })
  const before = registry.view()
  assert.equal(registry.restore(config).providers, 2)
  assert.deepEqual(registry.view(), before)
  registry.restore(config, true)
  assert.deepEqual(openRegistry(dir).view(), { ...saved, revision: before.revision + 1 })
  assert.deepEqual(registry.routing, routing)
  assert.equal(registry.authenticate(key).profile.id, first.profileId)
})

test('public views and routing snapshots are detached and contain only declared public fields', t => {
  const { registry, read, add, edit, token } = setup(t)
  const first = add('A', { modelMap: { x: 'y' }, fallbackModels: ['z'] })
  const key = token(first)
  const source = { ...member(first), extra: key }
  edit('routing', { mode: 'failover', members: [source], extra: key })
  const raw = read()
  raw.profiles[0].unknown = raw.keys[0].token
  raw.providers[0].extra = raw.providers[0].apiKey
  registry.restore(raw, true)
  const view = registry.view()
  const serialized = JSON.stringify(view)
  for (const value of [key, raw.providers[0].apiKey, raw.providers[0].account]) assert.ok(!serialized.includes(value))
  const [provider] = view.providers
  provider.modelMap.x = 'edited'
  provider.fallbackModels.pop()
  provider.endpoints.pop()
  view.routing.members[0].weight = 77
  source.weight = 39
  registry.routing.members.pop()
  const current = registry.view()
  assert.deepEqual(current.routing.members, [member(first)])
  assert.deepEqual(current.providers[0].modelMap, { x: 'y' })
  assert.deepEqual(current.providers[0].fallbackModels, ['z'])
  assert.deepEqual(current.providers[0].endpoints, ['responses', 'chat/completions'])
})

test('automatic modes follow the first enabled member, never an unselected provider or pinned key', t => {
  const { dir, registry, edit, add, token } = setup(t)
  const a = add('A'), b = add('B'), c = add('C')
  const follower = token(a), pinned = token(b)
  assert.equal(registry.authenticate(follower).pinned, false)
  assert.equal(registry.authenticate(pinned).pinned, true)
  const enable = (item, enabled) => edit('provider-enabled', { id: item.providerId, enabled })
  const members = [member(c), member(b)]
  for (const mode of automatic) {
    edit('routing', { mode, members, stickyTtlSec: 86400 })
    assert.equal(registry.authenticate(follower).profile.id, c.profileId)
    assert.equal(registry.authenticate(pinned).profile.id, b.profileId)
    enable(c, false)
    assert.equal(openRegistry(dir).authenticate(follower).profile.id, b.profileId)
    enable(b, false)
    assert.throws(() => registry.authenticate(follower), { status: 503 })
    enable(c, true)
    assert.throws(() => registry.authenticate(pinned), { status: 503 })
    enable(b, true)
  }
  edit('routing', { mode: 'manual' })
  assert.equal(registry.authenticate(follower).profile.id, a.profileId)
  assert.deepEqual(registry.routes().map(route => Object.keys(route).sort()),
    Array.from({ length: 3 }, () => ['profile', 'provider']))
})

test('provider onboarding reuses one shared gateway key while retaining provider-pinned keys as an option', t => {
  const { registry, edit, token } = setup(t)
  const first = edit('provider', {
    name: 'A', baseUrl: 'https://a.invalid/v1', apiKey: 'provider-secret-a',
    clientKeyMode: 'shared',
  })
  assert.equal(registry.view().keys.length, 1)
  assert.equal(registry.view().keys[0].name, 'Shared gateway key')
  assert.equal(registry.view().keys[0].profileId, null)
  const sharedToken = token(first)

  const second = edit('provider', {
    name: 'B', baseUrl: 'https://b.invalid/v1', apiKey: 'provider-secret-b',
    clientKeyMode: 'shared',
  })
  assert.equal(second.keyId, first.keyId)
  assert.equal(second.keyReused, true)
  assert.equal(registry.view().keys.length, 1)
  assert.equal(registry.authenticate(sharedToken).profile.id, first.profileId)
  edit('activate', { id: second.profileId })
  assert.equal(registry.authenticate(sharedToken).provider.name, 'B')

  const separate = edit('provider', {
    name: 'C', baseUrl: 'https://c.invalid/v1', apiKey: 'provider-secret-c',
    clientKeyMode: 'pinned',
  })
  assert.equal(separate.keyReused, undefined)
  assert.equal(registry.view().keys.length, 2)
  assert.equal(registry.view().keys.find(key => key.id === separate.keyId).profileId, separate.profileId)
  assert.notEqual(token(separate), sharedToken)
  assert.equal(registry.authenticate(sharedToken).provider.name, 'B')
})

test('environment keys remain pinned and environment profiles cannot enter a routing pool', t => {
  const env = {
    TURNSAFE_UPSTREAM: 'https://example.invalid/v1',
    TURNSAFE_UPSTREAM_API_KEY: 'fixture-env-provider',
    TURNSAFE_API_KEY: 'fixture-env-key'.repeat(3),
  }
  const { registry, add, edit, token, read } = setup(t, { env })
  const a = add('A')
  const follower = token(edit('key', { name: 'Follower', profileId: null }))
  edit('routing', { mode: 'round-robin', members: [member(a)] })
  assert.equal(registry.authenticate(follower).profile.id, a.profileId)
  const fixed = registry.authenticate(env.TURNSAFE_API_KEY)
  assert.equal(fixed.pinned, true)
  assert.equal(fixed.profile.id, 'env-turnsafe')
  assert.throws(() => edit('routing', { members: [{ profileId: 'env-turnsafe', weight: 1 }] }))
  assert.ok(!JSON.stringify(read()).includes('fixture-env'))
})

test('profile moves and deletions remove members and the last removal clears the manual destination', t => {
  const { dir, registry, edit, add, token } = setup(t)
  const a = add('A'), b = add('B'), c = add('C')
  const d = edit('profile', { name: 'Second C', providerId: c.providerId })
  const key = token(a)
  edit('routing', { mode: 'weighted', members: [member(d, 3), member(b, 4), member(c)] })
  edit('profile', { id: d.profileId, name: 'Moved', providerId: a.providerId })
  assert.deepEqual(registry.routing.members, [member(b, 4), member(c)])
  edit('profile-delete', { id: b.profileId })
  assert.deepEqual(registry.routing.members, [member(c)])
  assert.equal(registry.authenticate(key).profile.id, c.profileId)
  edit('provider-delete', { id: c.providerId })
  const saved = openRegistry(dir)
  assert.deepEqual(saved.routing, manual)
  assert.equal(saved.view().activeId, null)
  assert.throws(() => saved.authenticate(key), { status: 503 })
  edit('activate', { id: a.profileId })
  edit('routing', { mode: 'failover', members: [member(d)] })
  edit('profile', { id: d.profileId, name: 'Again', providerId: b.providerId })
  assert.deepEqual(registry.routing, manual)
  assert.equal(registry.view().activeId, null)
  assert.throws(() => registry.authenticate(key), { status: 503 })
})

test('retention defaults, the minimum and full or partial history budget reductions', t => {
  const { add, registry, edit } = setup(t)
  const a = add('A', { keepTurns: 4 })
  assert.equal(a.config.profiles[0].retainTurns, 4)
  const p = edit('profile', { name: 'P', providerId: a.providerId, keepTurns: 19, foldStrategy: 'maximal' })
  const current = () => registry.view().profiles.at(-1)
  assert.equal(current().retainTurns, 13)
  edit('profile', { ...current(), keepTurns: 11 })
  assert.equal(current().retainTurns, 11)
  edit('profile', { id: p.profileId, name: 'P', providerId: a.providerId, keepTurns: 9 })
  assert.equal(current().retainTurns, 9)
  assert.throws(() => edit('profile', { ...current(), keepTurns: 6, retainTurns: 8 }))
  edit('profile', { ...current(), keepTurns: 10, retainTurns: 4 })
  assert.equal(current().retainTurns, 4)
  assert.equal(current().foldStrategy, 'maximal')
})

test('compaction opt-in requires provider support and is cleared when the capability disappears', t => {
  const { add, edit, registry } = setup(t)
  const a = add('A', { mode: 'combined', protocol: 'responses', nativeCompact: true })
  const b = add('B', { protocol: 'google' })
  const profile = () => registry.view().profiles[0]
  const provider = () => registry.view().providers[0]
  assert.equal(profile().autoCompact, false)
  for (const change of [{ protocol: 'chat' }, { endpoints: ['chat/completions'] }, { nativeCompact: false }]) {
    const original = provider()
    edit('profile', { ...profile(), autoCompact: true })
    edit('provider', { ...original, ...change })
    assert.equal(profile().autoCompact, false)
    assert.throws(() => edit('profile', { ...profile(), autoCompact: true }), /compaction/)
    edit('provider', original)
    assert.equal(profile().autoCompact, false)
  }
  edit('provider', { ...provider(), protocol: 'native' })
  edit('profile', { ...profile(), autoCompact: true })
  edit('profile', { ...profile(), providerId: b.providerId })
  assert.equal(profile().autoCompact, false)
  assert.equal(profile().id, a.profileId)
})

test('invalid rules are rejected atomically on edit and restore, including stale routing revisions', t => {
  const { add, registry, read, edit } = setup(t)
  const a = add('A')
  const original = read()
  const before = registry.view()
  const p = member(a)
  const invalid = {
    provider: [
      { protocol: 'unknown' }, { protocol: null }, { reasoningEffort: 42 }, { reasoningEffort: 'unknown' },
      { modelMap: [] }, { modelMap: null }, { modelMap: { '': 'x' } }, { modelMap: { a: ' ' } },
      { modelMap: { a: false } }, { modelMap: { ' a': 'b', a: 'c' } },
      { modelMap: { ['__proto__']: 'a' } }, { modelMap: { constructor: 'a' } },
      { modelMap: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [i, 'x'])) },
      { fallbackModels: null }, { fallbackModels: 'x' }, { fallbackModels: ['a', ' a '] },
      { fallbackModels: [1] }, { fallbackModels: ['x\ny'] }, { fallbackModels: ['x'.repeat(161)] },
    ],
    profile: [
      { foldStrategy: 'wrong' }, { foldStrategy: null }, { retainTurns: 3 }, { retainTurns: 81 },
      { retainTurns: 4.5 }, { retainTurns: '4' }, { retainTurns: null }, { foldCache: 'true' },
      { foldCache: null }, { autoCompact: 1 }, { autoCompact: null }, { autoCompact: true },
      { standaloneFolding: true, foldStrategy: 'windowed' }, { standaloneFolding: true, foldStrategy: 'maximal' },
    ],
    routing: [
      { mode: 'unknown' }, { mode: 'failover' }, { mode: null }, { sticky: 1 }, { sticky: null },
      { stickyTtlSec: 0 }, { stickyTtlSec: 86401 }, { stickyTtlSec: 1.5 }, { stickyTtlSec: '1' },
      { members: {} }, { members: null }, { members: [null] }, { members: [p, p] },
      { members: [{ ...p, profileId: 'missing' }] }, { members: [{ profileId: a.profileId }] },
      ...[0, 101, 1.5, '1', null].map(weight => ({ members: [{ ...p, weight }] })),
    ],
  }
  for (const [action, entries] of Object.entries(invalid)) {
    for (const patch of entries) {
      const base = action === 'routing' ? before.routing : before[action + 's'][0]
      assert.throws(() => edit(action, { ...base, ...patch }), { status: 400 })
      const backup = structuredClone(original)
      Object.assign(action === 'routing' ? backup.routing : backup[action + 's'][0], patch)
      assert.throws(() => registry.restore(backup, true), { status: 400 })
    }
  }
  assert.throws(() => edit('routing', { revision: 0, mode: 'failover', members: [p] }), { status: 409 })
  assert.deepEqual(registry.view(), before)
  assert.deepEqual(read(), original)
})
