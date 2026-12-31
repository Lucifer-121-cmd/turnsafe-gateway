import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { installMemoryTransport } from './memory.mjs'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { mergeCodex } from '../src/codex-config.mjs'
import { guide } from '../web/views.js'
import { newToken } from '../src/storage.mjs'

installMemoryTransport()
const opts = { base: 'http://127.0.0.1:28671/v1', token: 'local-test-only', limit: 0, model: 'model-one' }
const original = [
  '# Codex preferences 🦆',
  "model_provider = 'custom' # keep old chats",
  'model = "model-one"',
  'model_context_window = 1000000',
  'model_auto_compact_token_limit = 950000',
  'model_reasoning_effort = "xhigh"',
  'developer_instructions = """',
  '[model_providers.custom]',
  'max_threads = 100',
  '"""',
  '[model_providers.turnsafe]',
  'name = "unrelated"',
  '[model_providers."custom"]',
  'name = "before"',
  'base_url = "https://unrelated.invalid/v1"',
  'env_key = "PREVIOUS_ENV"',
  '[model_providers.custom.http_headers]',
  'old = "private-data"',
  '[agents] # regular comment',
  'max_threads = 7 # keep existing alias',
  '[agents.explorer]',
  'description = "Explore"',
  '[features]',
  'multi_agent_v2 = true',
  'memories = true',
  '[projects."/project"]',
  'trust_level = "trusted"',
  '',
].join('\r\n')

test('uses custom, updates exactly the intended TOML fields and disables all spawn overrides', () => {
  const out = mergeCodex(original, { ...opts, model: 'new-default' })
  assert.equal(out.replacesCustom, true)
  assert.equal(out.addModel, false)
  assert.ok(out.next.startsWith(original.slice(0, original.indexOf('[model_providers."custom"]')).replace('"model-one"', '"new-default"')))
  assert.match(out.next, /\[model_providers\.custom\]\r\nname = "TurnSafe Gateway"/)
  assert.match(out.next, /base_url = "http:\/\/127\.0\.0\.1:28671\/v1"/)
  assert.match(out.next, /experimental_bearer_token = "local-test-only"/)
  assert.match(out.next, /\[agents\] # regular comment\r\nenabled = false\r\nmax_threads = 7 # keep existing alias/)
  assert.ok(out.next.includes('[agents.explorer]\r\ndescription = "Explore"'))
  assert.ok(out.next.endsWith(original.slice(original.indexOf('memories = true'))))
  assert.match(out.next, /multi_agent_v2 = false/)
  assert.doesNotMatch(out.next, /PREVIOUS_ENV|private-data|unrelated\.invalid|(?<!\r)\n/)
  assert.equal(mergeCodex(out.next, { ...opts, model: 'new-default' }).next, out.next)
})

test('switches the top-level selector without renaming old providers and updates the legacy limit in place', () => {
  const source = original.replace("model_provider = 'custom'", 'model_provider = "turnsafe"')
  const { next } = mergeCodex(source, { ...opts, limit: 1 })
  assert.match(next, /model_provider = "custom" # keep old chats/)
  assert.match(next, /enabled = true/)
  assert.match(next, /max_threads = 1 # keep existing alias/)
  assert.doesNotMatch(next, /max_concurrent_threads_per_session/)
  assert.ok(next.includes('[model_providers.turnsafe]\r\nname = "unrelated"'))
})

test('supports empty files, dotted settings, comments, empty tables and a final header with no line break', () => {
  for (const example of ['', '# top', '[agents]', '[features] # hello', '[agents]\n[model_providers.custom]\n',
    'features.memories = false\nagents.max_threads = 2\n', '[agents.worker]\ndescription = "worker"\n',
    '[model_providers.custom]\n[agents]\n[features]\n', '[model_providers.custom]\nname = "a" # prior\n']) {
    for (const limit of [0, 1, 7]) {
      const args = { ...opts, model: 'new-model', limit }
      const { next } = mergeCodex(example, args)
      assert.ok(next.includes('model_provider = "custom"'))
      assert.ok(next.includes('model = "new-model"'))
      assert.ok(next.includes('enabled = ' + !!limit))
      if (limit) assert.match(next, new RegExp('(max_threads|max_concurrent_threads_per_session) = ' + limit))
      else assert.match(next, /multi_agent_v2 = false/)
      assert.equal(mergeCodex(next, args).next, next, example)
    }
  }
})

test('Codex replaces only top-level model settings and leaves unrelated profiles and comments intact', () => {
  const settings = { ...opts, model: 'org/"test"', codexContextWindow: 250000, codexAutoCompact: 230000 }
  const source = [
    'model = "old" # current model', 'model_context_window = 1000000 # size',
    'model_auto_compact_token_limit = 950000 # compact', '[profiles.extra]', 'model = "extra"',
    'model_context_window = 8192', 'model_auto_compact_token_limit = 7000', '',
  ].join('\n')
  const { next } = mergeCodex(source, settings)
  assert.ok(next.includes('model = ' + JSON.stringify(settings.model) + ' # current model'))
  assert.ok(next.includes('model_context_window = 250000 # size'))
  assert.ok(next.includes('model_auto_compact_token_limit = 230000 # compact'))
  assert.ok(next.includes(source.slice(source.indexOf('[profiles.extra]'))))
  assert.equal(mergeCodex(next, settings).next, next)
  for (const field of ['model = "other"', 'model_context_window = 1024', 'model_auto_compact_token_limit = 900']) {
    assert.throws(() => mergeCodex('profile="work"\n[profiles.work]\n' + field, settings), /overrides/)
  }
  assert.throws(() => mergeCodex('profile="work"\nprofiles = {work={model="other"}}', settings), /ordinary TOML/)
  assert.throws(() => mergeCodex('', { ...settings, model: 'm\n[other]' }), /Select a model/)
})

test('malformed or ambiguous layouts stop before editing and do not echo input text', () => {
  for (const text of ['bad = "SENSITIVE', 'model = 1\nmodel=2', '[agents]\nmax_threads=7\nmax_concurrent_threads_per_session=4',
    'agents = {enabled = true}', '[[model_providers.custom]]', 'model_providers = { custom = {} }',
    'profile="work"\n[profiles.work]\nmodel_provider="other"', 'profile="work"\n[profiles.work.features]\nmulti_agent_v2=true']) {
    assert.throws(() => mergeCodex(text, opts), err => err.status === 422 && !err.message.includes('SENSITIVE'))
  }
})

async function fixture(t, { embedded = false } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-codex-test-'))
  const admin = newToken()
  const registry = openRegistry(dir)
  const home = join(dir, 'test-home')
  const file = join(home, 'config.toml')
  const app = createGateway({ dir, registry, admin, codexHome: embedded ? undefined : home })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const root = 'http://127.0.0.1:' + app.server.address().port
  t.after(async () => {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const edit = (action, data) => registry.edit(action, { ...data, revision: registry.revision })
  const add = (name, more = {}) => edit('provider', {
    name, apiKey: 'UPSTREAM-PRIVATE', baseUrl: 'https://fixture.invalid/v1', model: 'model-A', ...more,
  })
  const first = add('North')
  const headers = { origin: root, 'content-type': 'application/json', 'x-gateway': '1' }
  async function send(action, args, expected = 200, overrides) {
    const res = await fetch(root + '/portal/' + action, {
      method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify(args),
    })
    if (res.headers.has('set-cookie')) headers.cookie = res.headers.get('set-cookie').split(';')[0]
    const data = await res.json()
    assert.equal(res.status, expected, data.error?.message || action)
    assert.doesNotMatch(JSON.stringify(data), /UPSTREAM-PRIVATE|private-data|PREVIOUS_ENV/)
    return data
  }
  const authorize = () => send('unlock', { key: admin })
  await authorize()
  const params = (keyId = first.keyId) => ({ keyId, revision: registry.revision })
  const preview = (p = params(), status) => send('codex-preview', p, status)
  const apply = (receipt, p = params(), status) => send('codex-apply', { ...p, receipt }, status)
  const seed = () => {
    fs.mkdirSync(home, { mode: 0o700 })
    fs.writeFileSync(file, original, { mode: 0o600 })
  }
  return { dir, file, home, app, registry, first, edit, add, send, params, authorize, preview, apply, seed }
}

test('portal preview is read-only, and apply uses the listener and selected managed key without disclosing it', async t => {
  const { dir, file, home, app, edit, first, params, preview, apply } = await fixture(t)
  const key = edit('reveal', { id: first.keyId }).token
  const fake = { ...params(), file: join(dir, 'other.toml'), base: 'https://example.invalid', token: 'bad', limit: 77 }
  const plan = await preview(fake)
  assert.equal(plan.base, app.endpoint())
  assert.equal(plan.limit, 0)
  assert.equal(plan.exists, false)
  assert.equal(plan.addsModel, 'model-A')
  assert.deepEqual([plan.model, plan.codexContextWindow, plan.codexAutoCompact], ['model-A', 1000000, 950000])
  assert.ok(!fs.existsSync(home))
  assert.ok(!JSON.stringify(plan).includes(key))
  const result = await apply(plan.receipt, fake)
  assert.equal(result.backup, null)
  assert.ok(!JSON.stringify(result).includes(key))
  assert.ok(!fs.existsSync(fake.file))
  const updated = fs.readFileSync(file, 'utf8')
  assert.ok(updated.includes('model = "model-A"'))
  assert.ok(updated.includes('model_context_window = 1000000'))
  assert.ok(updated.includes('model_auto_compact_token_limit = 950000'))
  assert.ok(updated.includes('experimental_bearer_token = "' + key + '"'))
  assert.ok(updated.includes('base_url = "' + app.endpoint() + '"'))
  assert.doesNotMatch(updated, /UPSTREAM-PRIVATE|example\.invalid|env_key/)
  assert.equal((await preview()).changed, false)
  assert.deepEqual(fs.readdirSync(home), ['config.toml'])
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('the unified harness target selector routes Codex through the harness operations', async t => {
  const { file, send, params, app } = await fixture(t)
  const request = { ...params(), appId: 'codex' }
  const plan = await send('harness-preview', request)
  assert.equal(plan.appId, 'codex')
  assert.equal(plan.app, 'Codex')
  assert.equal(plan.base, app.endpoint())
  const result = await send('harness-apply', { ...request, receipt: plan.receipt })
  assert.equal(result.applied, true)
  assert.ok(fs.existsSync(file))
})

test('private exact backup, one-time undo, and no replay', async t => {
  const { home, file, send, preview, apply, seed } = await fixture(t)
  seed()
  const plan = await preview()
  assert.equal(plan.replacesCustom, true)
  assert.deepEqual(fs.readdirSync(home), ['config.toml'])
  const { backup, undo } = await apply(plan.receipt)
  const old = join(home, backup)
  const applied = fs.readFileSync(file)
  assert.equal(fs.readFileSync(old, 'utf8'), original)
  if (process.platform !== 'win32') assert.equal(fs.statSync(old).mode & 0o777, 0o600)
  await apply(plan.receipt, undefined, 412)
  const restored = await send('codex-undo', { receipt: undo })
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(fs.readFileSync(join(home, restored.backup)), applied)
  await send('codex-undo', { receipt: undo }, 412)
})

test('external edits, mismatched sessions, changed settings and tampered backups invalidate confirmation', async t => {
  const { home, file, edit, send, params, authorize, preview, apply, seed } = await fixture(t)
  seed()
  await apply('no-preview', undefined, 412)
  const stale = await preview()
  await authorize()
  await apply(stale.receipt, undefined, 412)
  const previous = params()
  const first = await preview()
  edit('running', { running: true })
  await apply(first.receipt, previous, 409)
  const second = await preview()
  fs.appendFileSync(file, '# new edit\n')
  await apply(second.receipt, undefined, 412)
  assert.equal(fs.readFileSync(file, 'utf8'), original + '# new edit\n')
  assert.deepEqual(fs.readdirSync(home), ['config.toml'])
  const { backup, undo } = await apply((await preview()).receipt)
  const applied = fs.readFileSync(file, 'utf8')
  fs.appendFileSync(join(home, backup), '# changed')
  await send('codex-undo', { receipt: undo }, 412)
  assert.equal(fs.readFileSync(file, 'utf8'), applied)
  fs.writeFileSync(file, original)
  const final = await apply((await preview()).receipt)
  const latest = fs.readFileSync(file, 'utf8')
  fs.appendFileSync(file, '# local changes')
  await send('codex-undo', { receipt: final.undo }, 412)
  assert.equal(fs.readFileSync(file, 'utf8'), latest + '# local changes')
})

test('applying Codex settings follows the active provider, honors pinned keys and excludes ambiguous pools', async t => {
  const { file, app, edit, first, add, params, preview, apply } = await fixture(t)
  const b = add('South', { model: 'model-B', codexContextWindow: 500000, codexAutoCompact: 425000 })
  const c = add('Ignored', { model: 'other', endpoints: ['chat/completions'] })
  const plan = await preview()
  assert.equal(plan.model, 'model-A')
  edit('activate', { id: b.profileId })
  await apply(plan.receipt, params(), 412)
  assert.equal(fs.existsSync(file), false)
  assert.equal((await preview()).model, 'model-B')
  edit('routing', { mode: 'weighted', members: [first, b, c].map(r => ({ profileId: r.profileId, weight: 1 })) })
  const error = await preview(params(), 422)
  assert.match(error.error.message, /different models/)
  const mixed = guide(app.settings(), first.keyId, 'responses')
  assert.match(mixed, /different models/)
  assert.doesNotMatch(mixed, /codex-apply|copy-codex/)
  const pinned = await preview(params(b.keyId))
  assert.deepEqual([pinned.model, pinned.codexContextWindow, pinned.codexAutoCompact], ['model-B', 500000, 425000])
  await apply(pinned.receipt, { ...params(b.keyId), model: 'ignored', codexContextWindow: 10, codexAutoCompact: 5 })
  const ini = fs.readFileSync(file, 'utf8')
  assert.match(ini, /model = "model-B"/)
  assert.match(ini, /model_context_window = 500000/)
  assert.match(ini, /model_auto_compact_token_limit = 425000/)
  edit('provider', { id: first.providerId, name: 'North', baseUrl: 'https://fixture.invalid/v1',
    model: 'model-B', codexContextWindow: 900000, codexAutoCompact: 400000 })
  const pool = await preview()
  assert.deepEqual([pool.model, pool.codexContextWindow, pool.codexAutoCompact], ['model-B', 500000, 400000])
  const panel = guide(app.settings(), first.keyId, 'responses')
  assert.match(panel, /model_context_window = 500000/)
  assert.match(panel, /model_auto_compact_token_limit = 400000/)
  assert.match(panel, /lowest value/)
  edit('provider-enabled', { id: b.providerId, enabled: false })
  assert.equal((await preview()).codexContextWindow, 900000)
})

test('a legacy provider without a model still loads but cannot overwrite Codex', async t => {
  const { file, app, add, params, preview } = await fixture(t)
  const provider = add('Legacy', { model: '' })
  const result = await preview(params(provider.keyId), 422)
  assert.match(result.error.message, /Select a model/)
  assert.equal(fs.existsSync(file), false)
  const html = guide(app.settings(), provider.keyId, 'responses')
  assert.match(html, /Edit model settings/)
  assert.doesNotMatch(html, /codex-apply|copy-codex/)
})

test('profile, key and routing eligibility determine agent preferences, with strictest eligible pool limit', async t => {
  const { dir, edit, first, add, preview, params, apply, app, registry } = await fixture(t)
  const b = add('B', { codexSubagents: 2 })
  const c = add('C', { codexSubagents: 0, endpoints: ['chat/completions'] })
  const change = codexSubagents => edit('profile', { id: first.profileId, providerId: first.providerId, name: 'North', codexSubagents })
  for (const invalid of [-1, 1.1, null, '2', false]) assert.throws(() => change(invalid), /Codex subagents/)
  assert.equal((await preview()).limit, 0)
  change(7)
  assert.equal((await preview()).limit, 7)
  assert.equal((await preview(params(b.keyId))).limit, 2)
  await preview(params(c.keyId), 400)
  edit('routing', { mode: 'round-robin', members: [first, b, c].map(r => ({ profileId: r.profileId, weight: 1 })) })
  assert.equal((await preview()).limit, 2)
  const config = app.settings()
  assert.match(guide(config, first.keyId), /lowest limit/)
  assert.match(guide(config, first.keyId), /max_concurrent_threads_per_session = 2/)
  assert.match(guide(config, b.keyId), /id="codex-limit"[^>]*value="2"/)
  assert.doesNotMatch(guide(config, c.keyId), /codex-apply/)
  edit('provider-enabled', { id: b.providerId, enabled: false })
  assert.equal((await preview()).limit, 7)
  const saved = openRegistry(dir, { readOnly: true }).view()
  assert.equal(saved.profiles[0].codexSubagents, 7)
  const plan = await preview()
  await apply(plan.receipt, params(b.keyId), 412)
  change(0)
  assert.equal((await preview()).limit, 0)
  edit('revoke', { id: first.keyId })
  await preview(params(), 400)
  assert.equal(registry.view().keys[0].revoked, true)
})

test('portal sign-in and same-origin checks guard preview and writes, and disabled integrations refuse them', async t => {
  const { send, params, file } = await fixture(t)
  await send('codex-preview', params(), 401, { cookie: '' })
  await send('codex-preview', params(), 403, { origin: '' })
  await send('codex-apply', params(), 403, { origin: 'https://unrelated.invalid' })
  assert.ok(!fs.existsSync(file))
  const embedded = await fixture(t, { embedded: true })
  await embedded.preview(embedded.params(), 403)
  assert.doesNotMatch(guide(embedded.app.settings()), /codex-apply/)
})

test('invalid config is refused while links and writable directories follow CC Switch behavior', async t => {
  const { home, file, dir, preview, apply, seed } = await fixture(t)
  seed()
  fs.writeFileSync(file, 'bad = "private-data')
  await preview(undefined, 422)
  assert.equal(fs.readFileSync(file, 'utf8'), 'bad = "private-data')
  if (process.platform === 'win32') return
  const other = join(dir, 'another-file')
  fs.writeFileSync(file, original)
  fs.renameSync(file, other)
  fs.symlinkSync(other, file)
  const symlinkPlan = await preview()
  assert.equal(symlinkPlan.exists, true)
  await apply(symlinkPlan.receipt)
  assert.equal(fs.realpathSync(file), fs.realpathSync(other))
  assert.match(fs.readFileSync(other, 'utf8'), /TurnSafe Gateway/)
  fs.unlinkSync(file)
  fs.linkSync(other, file)
  fs.writeFileSync(other, fs.readFileSync(other, 'utf8').replace('model = "model-A"', 'model = "external-model"'))
  const hardLinkPlan = await preview()
  assert.equal(hardLinkPlan.exists, true)
  assert.equal(hardLinkPlan.changed, true)
  fs.chmodSync(home, 0o777)
  const writableDirectoryPlan = await preview()
  assert.equal(writableDirectoryPlan.exists, true)
})
