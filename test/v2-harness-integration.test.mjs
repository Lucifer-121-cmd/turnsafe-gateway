import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { newToken } from '../src/storage.mjs'
import { installMemoryTransport } from './memory.mjs'
import { harnessIntegration } from '../src/harness-integration.mjs'
import { guide } from '../web/views.js'

installMemoryTransport()

async function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-harness-test-'))
  const home = join(dir, 'gateway-home')
  fs.mkdirSync(home, { mode: 0o700 })
  const registry = openRegistry(join(dir, 'gateway-data'))
  const provider = registry.edit('provider', {
    revision: registry.revision,
    name: 'Fixture Provider',
    baseUrl: 'https://upstream.invalid/v1',
    apiKey: 'UPSTREAM_SECRET_NEVER_RETURN_THIS',
    model: 'fixture-model',
    protocol: 'native',
    endpoints: ['responses', 'chat/completions'],
    translateAll: true,
  })
  const key = registry.edit('reveal', { id: provider.keyId, revision: registry.revision }).token
  const install = harnessIntegration(home, registry, () => 'http://127.0.0.1:20571/v1')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const request = appId => ({ appId, keyId: provider.keyId, revision: registry.revision })
  return { dir, home, registry, provider, key, install, request }
}

test('Claude Code writes a local endpoint and key while preserving other settings, with a backup and guarded undo', async t => {
  const { home, key, install, request } = await fixture(t)
  const file = join(home, '.claude', 'settings.json')
  fs.mkdirSync(join(home, '.claude'), { mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['Read'] }, env: { KEEP_ME: 'yes' } }), { mode: 0o600 })
  const preview = install.run('harness-preview', request('claude'), 'portal-session')
  assert.equal(preview.file, file)
  assert.equal(preview.base, 'http://127.0.0.1:20571')
  assert.ok(!JSON.stringify(preview).includes(key))
  const applied = install.run('harness-apply', { ...request('claude'), receipt: preview.receipt }, 'portal-session')
  assert.ok(applied.backup)
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(config.permissions.allow[0], 'Read')
  assert.equal(config.env.KEEP_ME, 'yes')
  assert.equal(config.env.ANTHROPIC_API_KEY, key)
  assert.equal(config.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:20571')
  assert.equal(config.env.ANTHROPIC_MODEL, 'fixture-model')
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /UPSTREAM_SECRET/)
  const current = fs.readFileSync(file, 'utf8').replace('"Read"', '"Read", "Write"')
  fs.writeFileSync(file, current)
  assert.throws(() => install.run('harness-undo', { receipt: applied.undo }, 'portal-session'), /changed after TurnSafe applied it/)
})

test('Gemini CLI preserves unrelated dotenv values and updates only the managed client entries', async t => {
  const { home, key, install, request } = await fixture(t)
  const file = join(home, '.gemini', '.env')
  fs.mkdirSync(join(home, '.gemini'), { mode: 0o700 })
  fs.writeFileSync(file, '# keep comment\nOTHER_SETTING=keep\nGEMINI_API_KEY="old"\n', { mode: 0o600 })
  const preview = install.run('harness-preview', request('gemini'), 'ticket')
  install.run('harness-apply', { ...request('gemini'), receipt: preview.receipt }, 'ticket')
  const saved = fs.readFileSync(file, 'utf8')
  assert.match(saved, /# keep comment/)
  assert.match(saved, /OTHER_SETTING=keep/)
  assert.equal((saved.match(/^GEMINI_API_KEY=/gm) ?? []).length, 1)
  assert.ok(saved.includes('GEMINI_API_KEY="' + key + '"'))
  assert.match(saved, /GOOGLE_GEMINI_BASE_URL="http:\/\/127\.0\.0\.1:20571"/)
  assert.match(saved, /GEMINI_MODEL="fixture-model"/)
})

test('OpenCode accepts JSONC comments, routes through Chat Completions, and does not return the gateway key', async t => {
  const { home, key, install, request } = await fixture(t)
  const dir = join(home, '.config', 'opencode')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'opencode.jsonc')
  fs.writeFileSync(file, '{\n  // preserve this setting semantically\n  "theme": "dark",\n}\n', { mode: 0o600 })
  const preview = install.run('harness-preview', request('opencode'), 'ticket')
  assert.equal(preview.file, file)
  assert.equal(preview.base, 'http://127.0.0.1:20571/v1')
  assert.ok(!JSON.stringify(preview).includes(key))
  install.run('harness-apply', { ...request('opencode'), receipt: preview.receipt }, 'ticket')
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(config.theme, 'dark')
  assert.equal(config.model, 'turnsafe/fixture-model')
  assert.equal(config.provider.turnsafe.options.apiKey, key)
  assert.equal(config.provider.turnsafe.options.baseURL, 'http://127.0.0.1:20571/v1')
})

test('Pi adds a local provider without modifying auth.json or the selected client defaults', async t => {
  const { home, key, install, request } = await fixture(t)
  const dir = join(home, '.pi', 'agent')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(dir, 'auth.json'), '{"openai":{"type":"oauth"}}', { mode: 0o600 })
  fs.writeFileSync(join(dir, 'models.json'), '{"providers":{"other":{"baseUrl":"https://other.invalid/v1"}}}\n', { mode: 0o600 })
  const preview = install.run('harness-preview', request('pi'), 'ticket')
  install.run('harness-apply', { ...request('pi'), receipt: preview.receipt }, 'ticket')
  const config = JSON.parse(fs.readFileSync(join(dir, 'models.json'), 'utf8'))
  assert.equal(config.providers.other.baseUrl, 'https://other.invalid/v1')
  assert.equal(config.providers.turnsafe.apiKey, key)
  assert.equal(config.providers.turnsafe.models[0].id, 'fixture-model')
  assert.equal(fs.readFileSync(join(dir, 'auth.json'), 'utf8'), '{"openai":{"type":"oauth"}}')
})

test('WorkBuddy and CodeBuddy append one local Chat Completions model and retain existing entries', async t => {
  const { home, key, install, request } = await fixture(t)
  for (const [app, folder] of [['workbuddy', '.workbuddy'], ['codebuddy', '.codebuddy']]) {
    const dir = join(home, folder)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'models.json')
    fs.writeFileSync(file, '{"models":[{"id":"existing","url":"https://existing.invalid/v1/chat/completions"}],"availableModels":["existing"]}\n', { mode: 0o600 })
    const preview = install.run('harness-preview', request(app), 'ticket-' + app)
    install.run('harness-apply', { ...request(app), receipt: preview.receipt }, 'ticket-' + app)
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(config.models[0].id, 'existing')
    assert.equal(config.models[1].url, 'http://127.0.0.1:20571/v1/chat/completions')
    assert.equal(config.models[1].apiKey, key)
    assert.ok(config.availableModels.includes('turnsafe-fixture-model'))
  }
})

test('Copilot CLI installs a compatible provider and model while preserving its other catalog entries', async t => {
  const { home, key, install, request } = await fixture(t)
  const dir = join(home, '.copilot')
  fs.mkdirSync(dir, { mode: 0o700 })
  const file = join(dir, 'providers.json')
  fs.writeFileSync(file, '{"providers":[{"name":"existing","type":"openai","wireApi":"completions","baseUrl":"https://existing.invalid/v1"}],"models":[{"id":"existing/model","provider":"existing","modelId":"model"}]}\n', { mode: 0o600 })
  const preview = install.run('harness-preview', request('copilot'), 'ticket')
  install.run('harness-apply', { ...request('copilot'), receipt: preview.receipt }, 'ticket')
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(config.providers[0].name, 'existing')
  assert.equal(config.providers[1].baseUrl, 'http://127.0.0.1:20571/v1')
  assert.equal(config.providers[1].apiKey, key)
  assert.equal(config.models[1].provider, 'turnsafe-gateway')
  assert.equal(config.models[1].modelId, 'fixture-model')
})

test('Grok Build receives a Responses model in TOML and retains its other tables', async t => {
  const { home, key, install, request } = await fixture(t)
  const dir = join(home, '.grok')
  fs.mkdirSync(dir, { mode: 0o700 })
  const file = join(dir, 'config.toml')
  fs.writeFileSync(file, '# existing MCP config\n[mcp_servers.echo]\ncommand = "echo"\n', { mode: 0o600 })
  const preview = install.run('harness-preview', request('grokbuild'), 'ticket')
  assert.equal(preview.base, 'http://127.0.0.1:20571/v1')
  install.run('harness-apply', { ...request('grokbuild'), receipt: preview.receipt }, 'ticket')
  const saved = fs.readFileSync(file, 'utf8')
  assert.match(saved, /\[mcp_servers\.echo\]\ncommand = "echo"/)
  assert.match(saved, /\["models"\]\ndefault = "turnsafe"/)
  assert.match(saved, /\["model"\."turnsafe"\]/)
  assert.ok(saved.includes('api_key = ' + JSON.stringify(key)))
  assert.match(saved, /api_backend = "responses"/)
  const again = install.run('harness-preview', request('grokbuild'), 'ticket-2')
  assert.equal(again.changed, false)
})

test('dashboard exposes harness configuration controls for an SSH-forwarded server instance', () => {
  const config = {
    revision: 1, endpoint: 'http://127.0.0.1:20571/v1', running: true,
    codexIntegration: true, codexModelSettings: true, harnessIntegrationSupported: true,
    harnessApps: [
      { id: 'codex', name: 'Codex', protocol: 'responses' },
      { id: 'claude', name: 'Claude Code', protocol: 'anthropic' },
      { id: 'gemini', name: 'Gemini CLI', protocol: 'google' },
      { id: 'opencode', name: 'OpenCode', protocol: 'chat' },
      { id: 'pi', name: 'Pi', protocol: 'chat' },
      { id: 'workbuddy', name: 'WorkBuddy', protocol: 'chat' },
      { id: 'codebuddy', name: 'CodeBuddy CLI', protocol: 'chat' },
      { id: 'copilot', name: 'GitHub Copilot CLI', protocol: 'chat' },
      { id: 'grokbuild', name: 'Grok Build', protocol: 'responses' },
    ],
    keys: [{ id: 'k', name: 'shared', profileId: null }], routing: { mode: 'manual', members: [] },
    activeId: 'p', profiles: [{ id: 'p', name: 'Main', providerId: 'v', mode: 'combined' }],
    providers: [{ id: 'v', enabled: true, protocol: 'native', endpoints: ['responses', 'chat/completions'],
      baseUrl: 'https://provider.invalid/v1', model: 'fixture-model', translateAll: true }],
  }
  const html = guide(config, 'k', undefined, undefined, 'claude')
  assert.match(html, /id="guide-harness"/)
  assert.match(html, /Codex · OpenAI Responses/)
  assert.match(html, /id="harness-result"/)
  assert.match(html, /data-do="harness-apply"/)
  assert.match(html, /machine running the gateway/)
  assert.doesNotMatch(html, /UPSTREAM_SECRET/)
  const codexHtml = guide(config, 'k', undefined, undefined, 'codex')
  assert.match(codexHtml, /Apply to Codex/)
  assert.doesNotMatch(codexHtml, /data-do="codex-apply"/)
})

test('authenticated portal applies through the live listener using the gateway host home directory', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-harness-portal-'))
  const home = join(dir, 'remote-home')
  fs.mkdirSync(home, { mode: 0o700 })
  const registry = openRegistry(join(dir, 'data'))
  const admin = newToken()
  const provider = registry.edit('provider', {
    revision: registry.revision, name: 'Remote provider', baseUrl: 'https://upstream.invalid/v1',
    apiKey: 'REMOTE_UPSTREAM_SECRET', model: 'remote-model', endpoints: ['responses', 'chat/completions'], translateAll: true,
  })
  const app = createGateway({ dir: join(dir, 'data'), registry, admin, harnessHome: home })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const root = 'http://127.0.0.1:' + app.server.address().port
  const headers = { origin: root, 'content-type': 'application/json', 'x-gateway': '1' }
  t.after(async () => {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const post = async (action, body) => {
    const response = await fetch(root + '/portal/' + action, { method: 'POST', headers, body: JSON.stringify(body) })
    const result = await response.json()
    assert.equal(response.status, 200, result.error?.message || action)
    if (response.headers.has('set-cookie')) headers.cookie = response.headers.get('set-cookie').split(';')[0]
    return result
  }
  const config = await fetch(root + '/portal/config', { headers: { cookie: '' } })
  assert.equal(config.status, 401)
  await post('unlock', { key: admin })
  const settings = await fetch(root + '/portal/config', { headers })
  assert.equal(settings.status, 200)
  assert.ok((await settings.json()).harnessApps.some(appInfo => appInfo.id === 'claude'))
  const request = { appId: 'claude', keyId: provider.keyId, revision: registry.revision }
  const preview = await post('harness-preview', request)
  assert.equal(preview.app, 'Claude Code')
  await post('harness-apply', { ...request, receipt: preview.receipt })
  assert.ok(fs.existsSync(join(home, '.claude', 'settings.json')))
})

test('installs every remaining CC Switch harness adapter and can reapply a changed model', async t => {
  const { home, install, request } = await fixture(t)
  const apps = ['claude-desktop', 'openclaw', 'hermes', 'mcode', 'kimi', 'dsh', 'agy', 'omp', 'zcode', 'qoder', 'stepcode']
  for (const app of apps) {
    const preview = install.run('harness-preview', request(app), 'all-' + app)
    assert.equal(preview.appId, app)
    assert.ok(preview.changed, app)
    assert.ok(preview.files.length >= 1, app)
    install.run('harness-apply', { ...request(app), receipt: preview.receipt }, 'all-' + app)
  }

  assert.match(fs.readFileSync(join(home, '.config', 'Claude-3p', 'configLibrary', '00000000-0000-4000-8000-000000157210.json'), 'utf8'), /inferenceGatewayBaseUrl/)
  assert.match(fs.readFileSync(join(home, '.openclaw', 'openclaw.json'), 'utf8'), /turnsafe/)
  assert.match(fs.readFileSync(join(home, '.hermes', 'config.yaml'), 'utf8'), /TurnSafe Gateway/)
  assert.match(fs.readFileSync(join(home, '.minimax', 'config.yaml'), 'utf8'), /turnsafe-gateway/)
  assert.match(fs.readFileSync(join(home, '.kimi-code', 'config.toml'), 'utf8'), /\[providers\.turnsafe\]/)
  assert.match(fs.readFileSync(join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8'), /llm-pi-ai/)
  assert.match(fs.readFileSync(join(home, '.gemini', 'config', 'config.json'), 'utf8'), /"wireProtocol": "genai"/)
  assert.match(fs.readFileSync(join(home, '.omp', 'agent', 'models.yml'), 'utf8'), /turnsafe/)
  assert.match(fs.readFileSync(join(home, '.zcode', 'v2', 'provider_config.json'), 'utf8'), /turnsafe-gateway/)
  assert.match(fs.readFileSync(join(home, '.qoder', 'settings.json'), 'utf8'), /turnsafe-gateway/)
  assert.match(fs.readFileSync(join(home, '.stepcode', 'models.json'), 'utf8'), /turnsafe/)
  assert.match(fs.readFileSync(join(home, '.stepcode', 'config.toml'), 'utf8'), /defaultProvider = "turnsafe"/)

  const again = install.run('harness-preview', request('kimi'), 'reapply-kimi')
  assert.equal(again.changed, false)
  const appPreview = install.run('harness-preview', request('copilot'), 'reapply-existing')
  install.run('harness-apply', { ...request('copilot'), receipt: appPreview.receipt }, 'reapply-existing')
})

test('honors harness-specific server environment paths, including exact config-file overrides', async t => {
  const { dir, install, request } = await fixture(t)
  const vars = {
    CLAUDE_CONFIG_DIR: join(dir, 'claude-profile'),
    GROK_HOME: join(dir, 'grok-home'),
    OPENCLAW_STATE_DIR: join(dir, 'openclaw-state'),
    OPENCLAW_CONFIG_PATH: join(dir, 'explicit', 'openclaw.json'),
    COPILOT_HOME: join(dir, 'copilot-home'),
    COPILOT_PROVIDERS_CONFIG: join(dir, 'explicit', 'providers.json'),
    DSH_HOME: join(dir, 'dsh-home'),
    QODER_CONFIG_DIR: join(dir, 'qoder-home'),
    PI_CODING_AGENT_DIR: join(dir, 'pi-agent'),
    STEP_CODING_AGENT_DIR: join(dir, 'step-agent'),
  }
  const previous = new Map(Object.keys(vars).map(name => [name, process.env[name]]))
  for (const [name, value] of Object.entries(vars)) process.env[name] = value
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  assert.equal(install.run('harness-preview', request('claude'), 'env-claude').file, join(vars.CLAUDE_CONFIG_DIR, 'settings.json'))
  assert.equal(install.run('harness-preview', request('grokbuild'), 'env-grok').file, join(vars.GROK_HOME, 'config.toml'))
  assert.equal(install.run('harness-preview', request('openclaw'), 'env-openclaw').file, vars.OPENCLAW_CONFIG_PATH)
  assert.equal(install.run('harness-preview', request('copilot'), 'env-copilot').file, vars.COPILOT_PROVIDERS_CONFIG)
  assert.equal(install.run('harness-preview', request('dsh'), 'env-dsh').file, join(vars.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'))
  assert.equal(install.run('harness-preview', request('qoder'), 'env-qoder').file, join(vars.QODER_CONFIG_DIR, 'settings.json'))
  assert.equal(install.run('harness-preview', request('pi'), 'env-pi').file, join(vars.PI_CODING_AGENT_DIR, 'models.json'))
  assert.equal(install.run('harness-preview', request('stepcode'), 'env-step').file, join(dir, 'models.json'))
})
