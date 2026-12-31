import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openRegistry } from '../src/registry.mjs'
import { acquireWriter, adminSecret } from '../src/storage.mjs'
import { readBackup } from '../src/vault.mjs'
import { choosePort, parsePort } from '../src/ports.mjs'

function setup(t, options) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const registry = openRegistry(dir, options)
  const edit = (name, data) => registry.edit(name, { revision: registry.view().revision, ...data })
  const add = (name = 'One', props) =>
    edit('provider', { name, baseUrl: 'https://mock.invalid/v1', apiKey: 'mock-' + name, ...props })
  const get = keyId => edit('reveal', { id: keyId }).token
  return { dir, registry, edit, add, get }
}
function simulated(used, inputs = '') {
  let log = ''
  const ports = []
  const server = Object.assign(new EventEmitter(), {
    listen({ port, host }) {
      assert.equal(host, '127.0.0.1')
      ports.push(port)
      queueMicrotask(() =>
        used.includes(port)
          ? server.emit('error', Object.assign(Error(), { code: 'EADDRINUSE' }))
          : server.emit('listening')
      )
    },
    close() {
      this.closed = true
    },
  })
  const input = Readable.from([inputs])
  const output = new Writable({
    write(chunk, encoding, cb) {
      log += chunk
      cb()
    },
  })
  return { server, ports, log: () => log, options: { input, output } }
}
test('first launch, invalid input, busy replacements, saved port and a later conflict', async t => {
  const { dir, registry } = setup(t)
  assert.equal(registry.port, 20570)
  const launch = async (reg, busy, lines) => {
    const s = simulated(busy, lines)
    await choosePort(s.server, reg.port, { ...s.options, afterBind: p => reg.savePort(p) })
    assert.equal(s.server.listenerCount('error'), 0)
    return s
  }
  const first = await launch(registry, [20570, 20571], '205712\n0\nabc\n-1\n12.3\n\n20571\n20572\n')
  assert.deepEqual(first.ports, [20570, 20571, 20572])
  assert.match(first.log(), /The port 20570 is being used\. Please type a new port to use/)
  assert.match(first.log(), /65535/)
  assert.match(first.log(), /The port 20571 is being used/)
  const reboot = await launch(openRegistry(dir), [], '')
  assert.deepEqual(reboot.ports, [20572])
  assert.equal(reboot.log(), '')
  const later = await launch(openRegistry(dir), [20572], '25001\n')
  assert.deepEqual(later.ports, [20572, 25001])
  assert.equal(openRegistry(dir).port, 25001)
})
test('input ends, headless conflict, bind errors and failed saves do not overwrite the port', async t => {
  const { dir, registry } = setup(t)
  for (const prompt of [true, false]) {
    const s = simulated([20570], '')
    await assert.rejects(
      choosePort(s.server, 20570, { ...s.options, prompt, afterBind: registry.savePort }),
      /--port/
    )
  }
  const s = simulated([20570], '25500\n')
  await assert.rejects(
    choosePort(s.server, 20570, {
      ...s.options,
      afterBind() {
        throw Error('disk full')
      },
    }),
    /disk full/
  )
  assert.equal(s.server.closed, true)
  await assert.rejects(
    choosePort(s.server, 20570, {
      listen() {
        throw Object.assign(Error('no access'), { code: 'EACCES' })
      },
    }),
    /no access/
  )
  assert.equal(openRegistry(dir).port, 20570)
  assert.equal(parsePort('65535'), 65535)
  assert.throws(() => parsePort('205712'))
})
test('provider edits retain the local key, change destination atomically, isolate snapshots and reject stale edits', t => {
  const { dir, registry, add, edit, get } = setup(t)
  const { providerId: id, keyId } = add()
  const key = get(keyId)
  const before = registry.authenticate(key)
  const baseUrl = before.provider.baseUrl
  const update = props => edit('provider', { id, name: 'Two', baseUrl, apiKey: '', ...props })
  const old = registry.view()
  update()
  assert.equal(registry.authenticate(key).provider.account, before.provider.account)
  assert.equal(registry.authenticate(key).provider.name, 'Two')
  assert.throws(() => update({ revision: old.revision }), /changed/)
  assert.throws(() => update({ baseUrl: 'https://other.invalid/v1' }), /Re-enter/)
  update({ apiKey: 'new-key' })
  assert.notEqual(registry.authenticate(key).provider.account, before.provider.account)
  update({ baseUrl: 'https://new.invalid/v1/', apiKey: 'fresh-key' })
  const saved = openRegistry(dir)
  assert.equal(saved.authenticate(key).provider.apiKey, 'fresh-key')
  assert.equal(saved.authenticate(key).provider.baseUrl, 'https://new.invalid/v1')
  assert.equal(before.provider.name, 'One')
  assert.equal(before.provider.apiKey, 'mock-One')
  assert.ok(!JSON.stringify(saved.view()).includes('fresh-key'))
  assert.ok(!JSON.stringify(saved.view()).includes(key))
  if (process.platform !== 'win32') assert.equal(fs.statSync(join(dir, 'config.json')).mode & 0o777, 0o600)
})
test('pinned keys, activation, disable, revoke, rotation and deletion never fall back to another provider', t => {
  const { registry, add, edit, get } = setup(t)
  const a = add(),
    b = add('B', { mode: 'combined' })
  const follower = get(a.keyId),
    fixed = get(b.keyId)
  assert.equal(registry.authenticate(follower).profile.id, a.profileId)
  assert.equal(registry.authenticate(fixed).profile.id, b.profileId)
  edit('activate', { id: b.profileId })
  assert.equal(registry.authenticate(follower).profile.mode, 'combined')
  edit('rotate', { id: b.keyId })
  assert.throws(() => registry.authenticate(fixed))
  const rotated = get(b.keyId)
  edit('revoke', { id: b.keyId })
  assert.throws(() => registry.authenticate(rotated))
  edit('provider-enabled', { id: b.providerId, enabled: false })
  assert.throws(() => registry.authenticate(follower), /disabled/)
  edit('provider-delete', { id: b.providerId })
  assert.throws(() => registry.authenticate(follower), /active profile/)
  assert.equal(registry.view().profiles.length, 1)
  edit('activate', { id: a.profileId })
  assert.equal(registry.authenticate(follower).profile.id, a.profileId)
})
test('existing profiles upgrade in memory and the new reasoning options persist independently', t => {
  const { dir, add, get } = setup(t)
  const first = add('Old provider', { mode: 'combined', apiKey: 'mock-old-provider' })
  const token = get(first.keyId)
  const file = join(dir, 'config.json')
  const before = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete before.providers[0].nativeCompact
  delete before.profiles[0].reasoningPolicy
  delete before.profiles[0].standaloneFolding
  delete before.profiles[0].compactThreshold
  delete before.profiles[0].maxInputTokens
  delete before.profiles[0].inputLimitEnabled
  fs.writeFileSync(file, JSON.stringify(before))
  const upgrade = openRegistry(dir)
  const { provider, profile } = upgrade.authenticate(token)
  assert.equal(provider.nativeCompact, false)
  assert.equal(profile.standaloneFolding, false)
  assert.equal(profile.maxInputTokens, null)
  assert.equal(profile.inputLimitEnabled, true)
  assert.deepEqual(
    [profile.reasoningPolicy, profile.compactThreshold, profile.keepTurns, profile.foldStyle],
    ['auto', 0, 80, 'lossless']
  )
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(before))
  const update = (what, data) => upgrade.edit(what, { revision: upgrade.revision, ...data })
  const [p] = upgrade.view().profiles
  update('profile', { ...p, reasoningPolicy: 'stable', compactThreshold: 120000 })
  update('provider', { ...upgrade.view().providers[0], nativeCompact: true })
  update('profile', { ...p, id: undefined, name: 'Smaller history', reasoningPolicy: 'summaries' })
  const restored = openRegistry(dir)
  assert.equal(restored.authenticate(token).provider.nativeCompact, true)
  assert.deepEqual(
    restored.view().profiles.map(p => [p.reasoningPolicy, p.compactThreshold]),
    [
      ['stable', 120000],
      ['summaries', 0],
    ]
  )
  assert.equal(restored.authenticate(token).profile.id, first.profileId)
  assert.doesNotMatch(JSON.stringify(restored.view()), /mock-old-provider/)
})

test('profiles sharing a provider can set, retain and clear independent input token limits', t => {
  const { dir, registry, add, edit, get } = setup(t)
  const { profileId: id, providerId, keyId } = add('Main', { mode: 'combined' })
  const token = get(keyId)
  const main = { id, name: 'Main', providerId }
  assert.equal(registry.view().profiles[0].maxInputTokens, null)
  edit('profile', { ...main, maxInputTokens: 240000 })
  edit('profile', { name: 'Small', providerId, mode: 'turnsafe', maxInputTokens: 1 })
  edit('profile', { ...main, keepTurns: 50 })
  const saved = openRegistry(dir)
  assert.equal(saved.authenticate(token).profile.maxInputTokens, 240000)
  assert.deepEqual(
    saved.view().profiles.map(p => p.maxInputTokens),
    [240000, 1]
  )
  edit('profile', { ...main, maxInputTokens: null })
  const config = JSON.parse(fs.readFileSync(join(dir, 'config.json'), 'utf8'))
  assert.deepEqual(
    config.profiles.map(p => p.maxInputTokens),
    [null, 1]
  )
  assert.equal(openRegistry(dir).authenticate(token).profile.maxInputTokens, null)
})

test('invalid input token limits cannot replace a saved limit on edit or restore', t => {
  const { dir, registry, add, edit } = setup(t)
  add('Main', { mode: 'turnsafe' })
  edit('profile', { ...registry.view().profiles[0], maxInputTokens: 120000 })
  const before = registry.view()
  const config = JSON.parse(fs.readFileSync(join(dir, 'config.json'), 'utf8'))
  for (const maxInputTokens of [0, -1, 1.5, 240001, '100', '', false]) {
    assert.throws(() => edit('profile', { ...before.profiles[0], maxInputTokens }), /Maximum input tokens/)
    config.profiles[0].maxInputTokens = maxInputTokens
    assert.throws(() => registry.restore(config, true), /Maximum input tokens/)
  }
  assert.deepEqual(registry.view(), before)
  assert.deepEqual(openRegistry(dir).view(), before)
})

test('input budget switch persists independently from the amount and from other profiles', t => {
  const { dir, add, get, registry, edit } = setup(t)
  const a = add('Capped', { mode: 'combined', inputLimitEnabled: true })
  const b = add('Other', { mode: 'turnsafe', inputLimitEnabled: false })
  const other = get(b.keyId)
  const profile = b.config.profiles[1]
  assert.equal(profile.inputLimitEnabled, false)
  assert.equal(a.config.profiles[0].inputLimitEnabled, true)
  edit('profile', { ...profile, maxInputTokens: 210000 })
  const update = { id: profile.id, providerId: profile.providerId, name: 'Renamed' }
  edit('profile', { ...update, mode: 'relaydesk' })
  edit('profile', { ...update, mode: 'combined' })
  const saved = openRegistry(dir).authenticate(other).profile
  assert.equal(saved.inputLimitEnabled, false)
  assert.equal(saved.maxInputTokens, 210000)
  const backup = JSON.parse(fs.readFileSync(join(dir, 'config.json')))
  edit('profile', { ...update, inputLimitEnabled: true })
  assert.equal(openRegistry(dir).authenticate(other).profile.maxInputTokens, 210000)
  assert.equal(openRegistry(dir).authenticate(other).profile.inputLimitEnabled, true)
  registry.restore(backup, true)
  assert.deepEqual(openRegistry(dir).view().profiles.map(p => p.inputLimitEnabled), [true, false])
  const before = registry.view()
  for (const inputLimitEnabled of ['false', 0, 1, null]) {
    assert.throws(() => edit('profile', { ...update, inputLimitEnabled }), /true or false/)
    backup.profiles[1].inputLimitEnabled = inputLimitEnabled
    assert.throws(() => registry.restore(backup, true), /true or false/)
  }
  assert.deepEqual(registry.view(), before)
})

test('standalone folding is opt-in per profile, persists and retains the previous reasoning setting', t => {
  const { dir, registry, add, edit, get } = setup(t)
  const first = add('Main', { mode: 'combined' })
  add('Other', { mode: 'turnsafe' })
  const token = get(first.keyId)
  const [p] = registry.view().profiles
  assert.equal(p.standaloneFolding, false)
  edit('profile', { ...p, reasoningPolicy: 'stable', standaloneFolding: true, keepTurns: 60 })
  const saved = openRegistry(dir)
  const profile = saved.authenticate(token).profile
  assert.equal(profile.foldStyle, 'lossless')
  assert.equal(profile.standaloneFolding, true)
  assert.equal(profile.keepTurns, 60)
  assert.equal(saved.view().profiles[1].standaloneFolding, false)
  saved.edit('profile', { ...profile, revision: saved.revision, standaloneFolding: false })
  const restored = openRegistry(dir).authenticate(token).profile
  assert.equal(restored.reasoningPolicy, 'stable')
  assert.equal(restored.standaloneFolding, false)
})

test('invalid reasoning options leave both live and saved profiles unchanged', t => {
  const { dir, registry, add, edit } = setup(t)
  add('Local', { mode: 'combined' })
  const config = registry.view()
  for (const values of [
    { reasoningPolicy: 'invalid' },
    { standaloneFolding: 'false' },
    { standaloneFolding: true, foldStyle: 'compact' },
    { compactThreshold: 999 },
    { compactThreshold: -1 },
    { compactThreshold: 1.5 },
    { compactThreshold: 100000001 },
  ])
    assert.throws(() => edit('profile', { ...config.profiles[0], ...values }))
  assert.throws(() => edit('provider', { ...config.providers[0], nativeCompact: 'false' }))
  assert.throws(() => add('Invalid', { baseUrl: 'https://example.invalid/v1/responses/compact' }))
  assert.deepEqual(registry.view(), config)
  assert.deepEqual(openRegistry(dir).view(), config)
})

test('environment setup never copies environment secrets, migration previews conflicts, state has one writer', t => {
  const env = {
    TURNSAFE_API_KEY: 'b'.repeat(48),
    TURNSAFE_UPSTREAM_API_KEY: 'private-upstream',
    TURNSAFE_UPSTREAM: 'https://legacy.invalid/v1',
    TURNSAFE_REASONING_POLICY: 'summaries',
    TURNSAFE_FOLD_STYLE: 'standalone',
    TURNSAFE_NATIVE_COMPACT: '1',
    TURNSAFE_COMPACT_THRESHOLD: '130000',
  }
  const { dir, registry, edit } = setup(t, { env })
  assert.equal(registry.authenticate(env.TURNSAFE_API_KEY).profile.mode, 'turnsafe')
  assert.equal(registry.view().profiles[0].reasoningPolicy, 'summaries')
  assert.equal(registry.view().profiles[0].standaloneFolding, true)
  assert.equal(registry.view().providers[0].nativeCompact, true)
  assert.equal(registry.view().profiles[0].compactThreshold, 130000)
  assert.equal(registry.view().profiles[0].maxInputTokens, null)
  assert.equal(registry.view().profiles[0].readOnly, true)
  assert.equal(registry.view().profiles[0].inputLimitEnabled, true)
  const noLimit = openRegistry(dir, { env: { ...env, TURNSAFE_INPUT_LIMIT_ENABLED: '0' } })
  assert.equal(noLimit.view().profiles[0].inputLimitEnabled, false)
  assert.throws(() => openRegistry(dir, { env: { ...env, TURNSAFE_INPUT_LIMIT_ENABLED: 'off' } }))
  assert.throws(() => edit('provider-delete', { id: 'env-turnsafe' }))
  const p = {
    name: 'Imported',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'private-other',
    token: env.TURNSAFE_API_KEY,
  }
  assert.equal(registry.importRelay({ providers: [p] })[0].collision, true)
  assert.throws(() => registry.importRelay({ providers: [p] }, true))
  assert.equal(registry.view().providers.length, 1)
  p.token = 'c'.repeat(48)
  registry.importRelay({ providers: [p] }, true)
  assert.equal(registry.authenticate(p.token).provider.name, p.name)
  const contents = fs.readFileSync(join(dir, 'config.json'), 'utf8')
  assert.ok(!contents.includes(env.TURNSAFE_API_KEY) && !contents.includes(env.TURNSAFE_UPSTREAM_API_KEY))
  assert.equal(adminSecret(dir), adminSecret(dir))
  const release = acquireWriter(dir)
  assert.throws(() => acquireWriter(dir), /locked/)
  release()
  acquireWriter(dir)()
})
test('deleting the last provider requires an explicit destination choice for existing following keys', t => {
  const { registry, add, edit, get } = setup(t)
  const a = add()
  const token = get(a.keyId)
  edit('provider-delete', { id: a.providerId })
  const b = add('Replacement')
  assert.throws(() => registry.authenticate(token), /active profile/)
  assert.equal(registry.view().activeId, null)
  edit('activate', { id: b.profileId })
  assert.equal(registry.authenticate(token).provider.id, b.providerId)
})
test('onboarding names follow provider renames without changing customized names', t => {
  const { registry, add, edit } = setup(t)
  add()
  const b = add('Original')
  const rename = name => edit('provider', { id: b.providerId, name, baseUrl: 'https://mock.invalid/v1' })
  rename('Changed')
  assert.equal(registry.view().profiles.at(-1).name, 'Changed')
  assert.equal(registry.view().keys.at(-1).name, 'Changed')
  edit('profile', { id: b.profileId, name: 'Custom', providerId: b.providerId })
  rename('Other')
  assert.equal(registry.view().profiles.at(-1).name, 'Custom')
})
test('a failed private write does not publish an in-memory revision or truncate the last valid file', t => {
  const { registry, add, dir } = setup(t)
  add()
  const file = join(dir, 'config.json')
  const before = fs.readFileSync(file, 'utf8')
  const view = registry.view()
  const mock = t.mock.method(fs, 'renameSync', () => {
    throw Error('Failed to rename')
  })
  assert.throws(() => add('New'), /rename/)
  mock.mock.restore()
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.deepEqual(registry.view(), view)
  assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')).length, 0)
})
test('rejects invalid URLs, gateway loops and missing inputs before changing settings', t => {
  const { add, registry } = setup(t)
  for (const baseUrl of [
    'https://user:pass@example.invalid/v1',
    'http://example.invalid/v1',
    'https://mock.invalid/v1/models',
    'https://example.invalid/v1?k=secret',
    'http://localhost:20570/v1',
    'not a URL',
  ]) {
    assert.throws(() => add('Bad', { baseUrl }))
  }
  assert.throws(() => add('Bad', { apiKey: '' }))
  assert.throws(() => add('Bad', { endpoints: [] }))
  assert.equal(registry.revision, 0)
})
test('keyring mode stores encrypted configuration and changes the portal secret without a plaintext fallback', t => {
  const { dir, registry, add } = setup(t)
  const item = add('Private')
  const token = registry.edit('reveal', { revision: registry.revision, id: item.keyId }).token
  const secretServiceItems = new Map()
  const fake = (operation, id, value) => {
    if (operation === 'store') secretServiceItems.set(id, value)
    return secretServiceItems.get(id) || ''
  }
  const old = adminSecret(dir)
  registry.enableKeyring(fake)
  assert.notEqual(registry.protectedAdmin, old)
  assert.equal(fs.existsSync(join(dir, 'portal.key')), false)
  assert.equal(fs.readFileSync(join(dir, 'config.json'), 'utf8').includes('fixture-upstream'), false)
  const opened = openRegistry(dir, { keyring: fake })
  assert.equal(opened.protectedAdmin, registry.protectedAdmin)
  assert.equal(opened.authenticate(token).provider.apiKey, 'mock-Private')
})
test('encrypted backup previews, rejects a wrong passphrase, and restores with the destination encryption policy', t => {
  const { dir, registry, add, edit } = setup(t)
  add('Source')
  edit('profile', { ...registry.view().profiles[0], mode: 'combined', maxInputTokens: 150000 })
  const target = join(dir, 'snapshot.ugbackup')
  registry.backup(target, 'an independent long backup passphrase')
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600)
  assert.throws(() => readBackup(target, 'wrong password'), /protected file/)
  const plain = readBackup(target, 'an independent long backup passphrase')
  const result = registry.restore(plain.config)
  assert.equal(result.providers, 1)
  assert.equal(registry.view().providers[0].name, 'Source')
  edit('profile', { ...registry.view().profiles[0], maxInputTokens: null })
  edit('provider', {
    id: registry.view().providers[0].id,
    name: 'Target',
    baseUrl: 'https://mock.invalid/v1',
    apiKey: 'new-key',
  })
  registry.restore(plain.config, true)
  assert.equal(registry.view().providers[0].name, 'Source')
  assert.equal(openRegistry(dir).view().profiles[0].maxInputTokens, 150000)
})
