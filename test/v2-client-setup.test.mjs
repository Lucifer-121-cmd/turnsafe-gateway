import test from 'node:test'
import assert from 'node:assert/strict'
import { clientRoutes, guide } from '../web/views.js'
import { providerForm } from '../web/ui.js'
import { supportsPath } from '../src/routing.mjs'

const origin = 'http://127.0.0.1:37193'
const fixture = () => ({
  revision: 6,
  endpoint: origin + '/v1',
  activeId: 'main',
  running: true,
  keys: [
    { id: 'auto', name: 'Following', profileId: null, token: 'PRIVATE_TOKEN' },
    { id: 'fixed', name: 'Pinned', profileId: 'other' },
    { id: 'revoked', name: 'PRIVATE_REVOKED', revoked: true },
    { id: 'env', name: 'PRIVATE_ENV', readOnly: true },
  ],
  routing: {
    mode: 'manual',
    members: [{ profileId: 'main' }, { profileId: 'other' }, { profileId: 'disabled' }],
  },
  profiles: [
    { name: 'Primary', id: 'main', providerId: 'a', mode: 'combined' },
    { name: 'Alternate <label>', id: 'other', providerId: 'b', mode: 'relaydesk' },
    { name: 'Disabled', id: 'disabled', providerId: 'c', mode: 'turnsafe' },
  ],
  providers: [
    {
      id: 'a',
      enabled: true,
      protocol: 'native',
      endpoints: ['responses'],
      baseUrl: 'https://first.invalid/v1',
      model: 'primary',
      apiKey: 'PRIVATE_CREDENTIAL',
    },
    {
      id: 'b',
      enabled: true,
      protocol: 'anthropic',
      endpoints: ['chat/completions'],
      baseUrl: 'https://second.invalid/v1',
      model: 'alternate',
    },
    {
      id: 'c',
      enabled: false,
      protocol: 'google',
      endpoints: ['responses'],
      baseUrl: 'https://disabled.invalid/v1',
      model: 'disabled',
    },
  ],
})
const selectValues = (html, id) =>
  [
    ...html
      .split('<select id="' + id + '">')[1]
      .split('</select>')[0]
      .matchAll(/<option value="([^"]+)"/g),
  ].map(([, value]) => value)
const url = html => html.match(/id="client-url" readonly value="([^"]+)"/)[1]
const snippet = html => html.match(/<code id="codex-config">([^<]+)<\/code>/)[1].replaceAll('&quot;', '"')

test('new provider setup defaults to a shared gateway key and offers a pinned-key choice', () => {
  const html = providerForm(3, null, false, true, true, true)
  assert.match(html, /name="clientKeyMode"[\s\S]*value="shared" selected/)
  assert.match(html, /value="pinned">Create a provider-specific key/)
  assert.match(html, /follows the active provider in Manual mode and the routing pool in automatic modes/)
  assert.doesNotMatch(providerForm(3, fixture().providers[0], false, true), /name="clientKeyMode"/)
})

test('Codex uses the live port, selected model and token settings without credentials or unescaped markup', () => {
  const config = fixture()
  config.providers[0].model = 'selected-model'
  config.profiles[0].name = 'bad"<img src=x>'
  const html = guide(config, 'auto')
  assert.equal(url(html), origin + '/v1')
  assert.deepEqual(selectValues(html, 'guide-client'), ['responses', 'switch', 'http'])
  assert.deepEqual(selectValues(html, 'guide-key'), ['auto', 'fixed'])
  assert.match(html, /data-do="copy-codex"/)
  assert.match(html, /Claude Code and Google require an explicit provider protocol/)
  assert.doesNotMatch(html, /PRIVATE_|<img|<script>|second.invalid|disabled.invalid|\/v1\/messages|\/v1beta/)
  assert.equal(
    snippet(html),
    [
      'model_provider = "custom"',
      'model = "selected-model"',
      'model_context_window = 1000000',
      'model_auto_compact_token_limit = 950000',
      '',
      '[model_providers.custom]',
      'name = "TurnSafe Gateway"',
      'base_url = "' + origin + '/v1"',
      'env_key = "TURNSAFE_CLIENT_KEY"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'supports_websockets = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '',
      '[agents]',
      'enabled = false',
      '',
      '[features]',
      'multi_agent_v2 = false',
    ].join('\n'),
  )
  for (const endpoint of [
    'https://outside.invalid/v1',
    'http://PRIVATE_CREDENTIAL@127.0.0.1/v1',
    'invalid',
  ]) {
    const invalid = guide({ ...config, endpoint }, 'auto')
    assert.match(invalid, /local gateway address is unavailable/)
    assert.doesNotMatch(invalid, /codex-config|copy-client-url|PRIVATE_CREDENTIAL|outside.invalid/)
  }
})

test('Claude Code and Google use an origin and the whole versioned path only on compatible profiles', () => {
  const config = fixture()
  const html = guide(config, 'fixed')
  assert.equal(url(html), origin)
  assert.deepEqual(selectValues(html, 'guide-client'), ['messages', 'google', 'switch', 'http'])
  assert.match(html, /ANTHROPIC_BASE_URL/)
  assert.match(html, /ANTHROPIC_API_KEY/)
  assert.match(html, /\/v1\/messages/)
  assert.match(html, /Codex requires Responses/)
  assert.match(html, /name="endpoint" value="messages"/)
  assert.match(html, /value="alternate"/)
  assert.doesNotMatch(
    html,
    /ANTHROPIC_AUTH_TOKEN|PRIVATE_|first.invalid|\/v1\/responses|codex-config|Protocol translation/,
  )
  const google = guide(config, 'fixed', 'google')
  assert.equal(url(google), origin)
  assert.match(google, /x-goog-api-key/)
  assert.match(google, /\/v1beta\/models\/&lt;model&gt;:generateContent/)
  assert.match(google, /:streamGenerateContent\?alt=sse/)
  assert.match(google, /Protocol translation/)
  assert.doesNotMatch(google, /\/v1\/v1beta|ANTHROPIC_API_KEY|PRIVATE_/)
})

test('mixed pools advertise only eligible profiles per format and pinned keys ignore the pool', () => {
  const config = fixture()
  config.routing.mode = 'weighted'
  config.activeId = null
  const html = guide(config, 'auto', 'messages')
  assert.match(
    html,
    /Only 1 of 2 enabled profiles accept Messages\. Eligible profiles — Alternate &lt;label&gt;/,
  )
  assert.match(html, /pinned key for provider-managed history/)
  assert.match(html, /name="model" required maxlength="160" value="alternate"/)
  assert.doesNotMatch(html, /disabled.invalid|PRIVATE_|<label>\s*·/)
  const pinned = guide(config, 'fixed', 'responses')
  assert.equal(url(pinned), origin)
  assert.doesNotMatch(pinned, /first.invalid|Only 1 of 2|codex-config/)
  const cc = guide(config, 'auto', 'switch', 'responses')
  assert.deepEqual(selectValues(cc, 'guide-format'), ['responses', 'chat/completions', 'messages', 'google'])
  assert.equal(url(cc), origin + '/v1')
  assert.match(cc, /Only 1 of 2 enabled profiles accept Responses\. Eligible profiles — Primary/)
  assert.match(cc, /\/v1\/responses/)
  assert.equal(url(guide(config, 'auto', 'switch', 'messages')), origin)
  config.providers[1].endpoints.push('responses')
  const overlap = guide(config, 'auto', 'responses')
  assert.doesNotMatch(overlap, /Only 1 of 2/)
  assert.match(overlap, /name="model" required maxlength="160" value=""/)
})

test('unsupported, inactive, disabled, revoked and paused routes never offer an invalid test', () => {
  const config = fixture()
  config.providers[0].endpoints = ['chat/completions']
  const chat = guide(config, 'auto', 'messages')
  assert.match(chat, /HTTP client/)
  assert.match(chat, /\/v1\/chat\/completions/)
  assert.doesNotMatch(chat, /\/v1\/messages|\/v1\/responses|codex-config/)
  assert.deepEqual(selectValues(chat, 'guide-format'), ['chat/completions'])
  const paused = guide({ ...config, running: false }, 'auto')
  assert.match(paused, /Resume forwarding/)
  assert.doesNotMatch(paused, /inference-form/)
  for (const activeId of [null, 'disabled']) {
    const html = guide({ ...config, activeId }, 'auto')
    assert.match(html, /No enabled provider/)
    assert.doesNotMatch(html, /inference-form|copy-client-url|guide-client/)
  }
  for (const key of config.keys.slice(2)) assert.deepEqual(clientRoutes(config, key, 'responses'), [])
  assert.doesNotMatch(guide({ ...config, keys: config.keys.slice(2) }), /inference-form|guide-key/)
})

test('client setup matches routing endpoint eligibility for every protocol and checkbox combination', () => {
  const config = fixture()
  for (const protocol of ['native', 'chat', 'responses', 'anthropic', 'google']) {
    for (const endpoints of [['responses'], ['chat/completions'], ['responses', 'chat/completions']]) {
      const provider = { ...config.providers[0], protocol, endpoints, extraRoutes: true }
      config.providers[0] = provider
      for (const [endpoint, path] of Object.entries({
        responses: '/v1/responses',
        'chat/completions': '/v1/chat/completions',
        messages: '/v1/messages',
        google: '/v1beta/models/demo:generateContent',
      })) {
        const eligible = clientRoutes(config, config.keys[0], endpoint)
        assert.equal(!!eligible.length, supportsPath(provider, path), protocol + ' ' + path)
        const converted = { ...provider, translateAll: true }
        const updated = { ...config, providers: [converted] }
        assert.equal(supportsPath(converted, path), true, protocol + ' ' + path)
        assert.equal(clientRoutes(updated, config.keys[0], endpoint).length, 1)
        assert.equal(clientRoutes(updated, config.keys[0], 'unknown').length, 0)
      }
    }
  }
})

test('setup previews Codex conversion and keeps the two Native routes direct when both are available', () => {
  const config = { ...fixture(), codexIntegration: true }
  const [provider] = config.providers
  provider.translateAll = true
  provider.endpoints = ['chat/completions']
  const codex = guide(config, 'auto', 'responses')
  assert.match(codex, /Protocol translation · Responses → OpenAI Chat Completions/)
  assert.match(codex, /Optional hosted web search/)
  assert.match(codex, /data-do="codex-apply"/)
  assert.equal(url(codex), origin + '/v1')
  assert.doesNotMatch(codex, /PRIVATE_/)
  const chat = guide(config, 'auto', 'http', 'chat/completions')
  assert.doesNotMatch(chat, /Protocol translation/)
  assert.deepEqual(selectValues(chat, 'guide-format'), ['responses', 'chat/completions', 'messages', 'google'])
  provider.endpoints.push('responses')
  assert.doesNotMatch(guide(config, 'auto', 'responses'), /Protocol translation/)
  assert.doesNotMatch(guide(config, 'auto', 'http', 'chat/completions'), /Protocol translation/)
  assert.match(guide(config, 'auto', 'google'), /Google → OpenAI Responses/)
  assert.match(guide(config, 'auto', 'messages'), /Messages → OpenAI Responses/)
})
