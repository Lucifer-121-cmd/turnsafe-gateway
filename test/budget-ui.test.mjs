import test from 'node:test'
import assert from 'node:assert/strict'
import { inferenceRequest, inferenceResult, profileForm, providerForm, trace } from '../web/ui.js'
import { profiles } from '../web/views.js'

const profile = {
  id: 'one',
  name: 'Default',
  providerId: 'demo',
  mode: 'turnsafe',
  maxAttempts: 3,
  timeoutSec: 900,
  keepTurns: 80,
  foldStyle: 'lossless',
  maxInputTokens: null,
}
const config = {
  revision: 7,
  providers: [{ id: 'demo', name: 'Demo', endpoints: ['chat/completions'] }],
  profiles: [profile],
  tokenBudgetSupported: true,
  defaultMaxInputTokens: 120000,
}

test('the optional TurnSafe limit distinguishes an inherited value from an explicit one', () => {
  const inherited = profileForm(config, profile)
  const field = inherited.match(/<input name="maxInputTokens"[^>]*>/)[0]
  assert.match(inherited, /data-history.*name="maxInputTokens"/s)
  assert.match(field, /value=""/)
  assert.match(field, /type="number" min="1" max="240000" step="1"/)
  assert.match(field, /placeholder="120000"/)
  assert.doesNotMatch(field, /required/)
  assert.match(profileForm({ ...config, defaultMaxInputTokens: undefined }), /placeholder="230000"/)
  assert.ok(profiles(config).includes((120000).toLocaleString() + ' tokens (gateway default)'))
  const custom = { ...profile, mode: 'combined', maxInputTokens: 240000 }
  assert.match(profileForm(config, custom), /name="maxInputTokens" value="240000"/)
  const list = profiles({ ...config, profiles: [custom] })
  assert.ok(list.includes((240000).toLocaleString() + ' tokens'))
  assert.doesNotMatch(list, /gateway default/)
})

test('legacy servers and RelayDesk profiles keep their original summaries', () => {
  const legacy = { ...config, tokenBudgetSupported: undefined }
  assert.doesNotMatch(profileForm(legacy, profile), /maxInputTokens/)
  assert.doesNotMatch(profiles(legacy), /Input limit/)
  assert.doesNotMatch(profiles({ ...config, profiles: [{ ...profile, mode: 'relaydesk' }] }), /Input limit/)
})

test('a profile can disable the token cap without losing its saved amount or turn window', () => {
  const limited = { ...config, inputLimitToggleSupported: true }
  const off = { ...profile, inputLimitEnabled: false, maxInputTokens: 220000 }
  const form = profileForm(limited, off)
  assert.match(form, /name="inputLimitEnabled"/)
  assert.doesNotMatch(form, /name="inputLimitEnabled"[^>]*checked/)
  assert.match(form, /name="maxInputTokens" value="220000"/)
  assert.match(profileForm(limited, profile), /name="inputLimitEnabled"[^>]*checked/)
  assert.doesNotMatch(profileForm(config, profile), /name="inputLimitEnabled"/)
  const list = profiles({ ...limited, profiles: [off] })
  assert.match(list, /Fold after 80 turns/)
  assert.match(list, /Input limit · Off/)
  assert.doesNotMatch(list, /gateway default|220,?000/)
})

test('new providers and new profiles leave the local input limit off and preserve text by default', () => {
  const form = profileForm({ ...config, inputLimitToggleSupported: true, reasoningControls: true })
  const onboarding = providerForm(1, null, true, true, true, true)
  for (const html of [form, onboarding]) {
    assert.match(html, /name="inputLimitEnabled"/)
    assert.doesNotMatch(html, /name="inputLimitEnabled"[^>]*checked/)
  }
  assert.match(form, /value="stable" selected/)
  assert.match(form, /value="lossless" selected/)
  assert.match(form, /value="classic" selected/)
  assert.doesNotMatch(form, /name="(?:foldCache|autoCompact)"[^>]*checked/)
  assert.match(onboarding, /Preserve text and Stable reasoning/)
})

const request = {
  mode: 'combined',
  timeline: [],
  durationMs: 10,
  usage: { source: 'provider', input: 700, output: 10 },
}
const history = { original: 6, forwarded: 4, folded: 2, keepTurns: 4, reason: 'lossless' }
test('history diagnostics identify window targets, cache reuse and maximal protection without exposing content', () => {
  const shared = {
    ...history,
    original: 15,
    forwarded: 8,
    folded: 7,
    keepTurns: 10,
    retainTurns: 7,
    foldCache: true,
    cacheHit: true,
    cachedItems: 4,
    privateText: 'PRIVATE_SUMMARY',
    reasoning: { policy: 'stable' },
  }
  const windowed = trace({
    ...request,
    history: { ...shared, foldStrategy: 'windowed', effectiveKeepTurns: 8 },
  })
  assert.match(windowed, /Folding strategy<\/dt><dd>Windowed/)
  assert.match(windowed, /Retain after overflow<\/dt><dd>7 turns/)
  assert.match(windowed, /Recent target for this request<\/dt><dd>8 turns/)
  assert.match(windowed, /4 items reused/)
  const maximal = trace({ ...request, history: { ...shared, foldStrategy: 'maximal', protectedGroups: 2 } })
  assert.match(maximal, /Folding strategy<\/dt><dd>Maximal/)
  assert.match(maximal, /Protected groups<\/dt><dd>2/)
  assert.doesNotMatch(maximal, /at least four|Retain after overflow|Start folding after/)
  for (const html of [maximal, windowed])
    assert.doesNotMatch(html, /PRIVATE_SUMMARY|Rolling window|Stable mode folds|Equivalent in windows/)
})

test('request details show verified protocol and recovery metadata with revision-aware provider labels', () => {
  const row = {
    ...request,
    revision: config.revision,
    translated: true,
    clientProtocol: 'chat',
    upstreamProtocol: 'google',
    failoverFrom: 'demo',
    reasoningEffort: 'high',
    modelFallback: true,
    model: 'model-2',
    compacted: true,
    checkpointReused: true,
    compactionInput: 920,
    compactionOutput: 320,
  }
  const html = trace(row, [], config)
  assert.match(html, /OpenAI Chat Completions → Google Generate Content/)
  assert.match(html, /Provider failover<\/dt><dd>From Demo/)
  assert.match(html, /Requested reasoning effort<\/dt><dd>High/)
  assert.doesNotMatch(html, /Provider-reported reasoning effort/)
  assert.match(html, /Fallback model<\/dt><dd>model-2/)
  assert.match(html, /Reused provider checkpoint/)
  assert.match(html, /920 → 320 tokens/)
  const earlier = trace(
    { ...row, revision: 1, clientProtocol: 'PRIVATE', reasoningEffort: 'PRIVATE' },
    [],
    config
  )
  assert.doesNotMatch(earlier, /PRIVATE|From Demo/)
})

test('provider and profile settings restore translation rules and optional recovery controls', () => {
  const provider = {
    ...config.providers[0],
    protocol: 'anthropic',
    reasoningEffort: 'high',
    modelMap: { 'office "alias"': '<target>' },
    fallbackModels: ['<alternate>'],
    apiKey: 'PRIVATE_CREDENTIAL',
  }
  const html = providerForm(1, provider, false, true)
  assert.match(html, /value="anthropic" selected/)
  assert.match(html, /value="high" selected/)
  assert.match(html, /name="modelAlias" value="office &quot;alias&quot;"/)
  assert.match(html, /name="modelTarget" value="&lt;target&gt;"/)
  assert.match(html, /name="fallbackModel" value="&lt;alternate&gt;"/)
  assert.match(html, /an idempotency key stay on the original model/)
  assert.match(html, /aria-label="Reasoning effort" aria-describedby="effort-help"/)
  assert.match(html, /<label for="upstream-key">Provider API key<\/label>/)
  assert.match(html, /id="upstream-key" name="apiKey" type="password"/)
  assert.doesNotMatch(html, /<target>|<alternate>|PRIVATE_CREDENTIAL/)
  const form = profileForm(
    { ...config, reasoningControls: true },
    {
      ...profile,
      foldStrategy: 'windowed',
      retainTurns: 36,
      autoCompact: true,
      foldCache: true,
    }
  )
  assert.match(form, /value="windowed" selected/)
  assert.match(form, /name="retainTurns" value="36"/)
  for (const key of ['foldCache', 'autoCompact']) assert.ok(form.includes('name="' + key + '" checked'))
  assert.match(form, /encrypted content and its key on this computer/)
  assert.match(form, /provider checkpoints in memory/)
  assert.match(form, /data-translation-note[^>]*>Translating Responses.*removes encrypted reasoning/)
  for (const markup of [html, form]) {
    for (const [, id] of markup.matchAll(/aria-describedby="([^"]+)"/g))
      assert.equal(markup.split('id="' + id + '"').length, 2, 'Missing or duplicate help for ' + id)
  }
})

test('client setup uses local Messages and Google routes and recognizes complete responses only', () => {
  const user = 'Reply with OK.'
  assert.deepEqual(inferenceRequest('messages', 'demo', user), {
    path: '/v1/messages',
    body: { model: 'demo', messages: [{ role: 'user', content: user }], max_tokens: 128 },
  })
  assert.deepEqual(inferenceRequest('google', 'demo-1.2', user), {
    path: '/v1beta/models/demo-1.2:generateContent',
    body: { contents: [{ role: 'user', parts: [{ text: user }] }] },
  })
  for (const model of ['.', '..', 'models/demo', 'demo?parameters'])
    assert.throws(() => inferenceRequest('google', model, user), /Google model ID/)
  const check = (endpoint, json) => inferenceResult(true, endpoint, JSON.stringify(json)).done
  assert.equal(check('messages', { type: 'message', content: [], stop_reason: 'end_turn' }), true)
  assert.equal(check('messages', { type: 'message', content: [], stop_reason: 'max_tokens' }), false)
  assert.equal(check('google', { candidates: [{ finishReason: 'STOP' }] }), true)
  assert.equal(check('google', { candidates: [{ finishReason: 'SAFETY' }] }), false)
})

const budget = {
  originalInputTokens: 612,
  estimatedInputTokens: 425,
  maxInputTokens: 500,
  evictedItems: 1,
  nearLimit: true,
  blocked: false,
}

test('the effort requested by a client or gateway stays distinct from the provider report', () => {
  const report = { effort: 'low', message: 'PRIVATE_REASONING' }
  const html = trace({ ...request, reasoningEffort: 'high', providerReport: report })
  assert.match(html, /Requested reasoning effort<\/dt><dd>High/)
  assert.match(html, /Provider-reported reasoning effort<\/dt><dd>Low/)
  assert.doesNotMatch(html, /PRIVATE_REASONING/)
  const only = trace({ ...request, providerReport: report })
  assert.match(only, /Provider-reported reasoning effort<\/dt><dd>Low/)
  assert.doesNotMatch(only, /Requested reasoning effort/)
  for (const effort of ['inherit', 'unknown', 'PRIVATE', null, undefined]) {
    const none = trace({ ...request, reasoningEffort: effort, providerReport: { effort } })
    assert.doesNotMatch(none, /reasoning effort|PRIVATE/)
  }
  const chat = trace({ ...request, history, providerReport: { effort: 'minimal', removed: 0 } })
  assert.match(chat, /Provider-reported reasoning effort<\/dt><dd>Minimal/)
  assert.match(chat, /Reasoning items removed by provider<\/dt><dd>0/)
})

test('translated history describes the local fold and encrypted omissions at different stages', () => {
  const html = trace({
    ...request,
    translated: true,
    clientProtocol: 'responses',
    upstreamProtocol: 'chat',
    tries: 1,
    history: {
      ...history,
      budget: { ...budget, encryptedInputTokens: 41 },
      reasoning: {
        policy: 'stable',
        received: 5,
        kept: 0,
        translated: true,
        fallbacks: ['reasoning-budget'],
      },
      structured: { replies: 4, toolCalls: 1, toolResults: 1, reasoning: 3 },
    },
    timeline: [{ engine: 'TurnSafe', event: 'lossless', original: 6, forwarded: 4, items: 2, ms: 1 }],
  })
  assert.match(html, /OpenAI Responses → OpenAI Chat Completions/)
  assert.match(html, /local folding before protocol translation/)
  assert.match(html, /Structured items before translation/)
  assert.match(html, /Encrypted reasoning before translation<\/dt><dd>41/)
  assert.match(html, /Encrypted items received<\/dt><dd>5/)
  assert.match(html, /Encrypted items after translation<\/dt><dd>0/)
  assert.match(html, /Translated input estimate<\/dt><dd>425/)
  assert.doesNotMatch(
    html,
    /Kept intact by TurnSafe|Omitted by TurnSafe|Removed by provider|stayed intact|4 unchanged/
  )
})

test('provider compaction labels local counts, checkpoint estimates and actual last attempt separately', () => {
  const html = trace({
    ...request,
    compacted: true,
    compactionInput: 425,
    compactionOutput: 105,
    reportedInputTokens: 108,
    tries: 3,
    history: {
      ...history,
      budget: {
        ...budget,
        estimatedInputTokens: 105,
        nearLimit: false,
        encryptedInputTokens: 24,
        evictedItems: 0,
      },
      reasoning: { received: 4, kept: 4, policy: 'stable', checkpoints: 2 },
    },
    timeline: [
      { engine: 'Gateway', event: 'Attempt 1', estimatedInputTokens: 425, ms: 1 },
      { engine: 'Gateway', event: 'Requesting provider compaction', cause: 'native_compact', ms: 2 },
      {
        engine: 'Gateway',
        event: 'Attempt 2',
        compactPrefix: true,
        estimatedInputTokens: 290,
        reportedInputTokens: 289,
        ms: 3,
      },
      { engine: 'TurnSafe', event: 'Provider compacted history', ms: 4 },
      { engine: 'Gateway', event: 'Attempt 3', estimatedInputTokens: 105, reportedInputTokens: 108, ms: 5 },
    ],
  })
  assert.match(html, /local folding before provider compaction/)
  assert.match(html, /Kept before provider compaction<\/dt><dd>4 of 4/)
  assert.match(html, /retained inside it is unknown/)
  assert.match(html, /Retry estimate with checkpoint<\/dt><dd>105/)
  assert.match(html, /Provider-reported input · last attempt<\/dt><dd>108/)
  assert.match(html, /Before provider compaction<\/dt><dd>425/)
  assert.match(html, /Attempt 2 · Provider compaction · 290 estimated input tokens · 289 reported/)
  assert.match(html, /Attempt 3 · 105 estimated input tokens · 108 reported/)
  assert.doesNotMatch(html, /Kept intact by TurnSafe|Removed by provider|Attempt [23] · 425/)
})

test('local retry blocks and provider compaction do not erase earlier attempts', () => {
  const blocked = trace({
    ...request,
    tries: 1,
    history: { ...history, budget: { ...budget, blocked: true } },
  })
  assert.match(blocked, /TurnSafe stopped this retry before sending it/)
  assert.doesNotMatch(blocked, /Nothing was sent to the provider/)
  const reused = trace({
    ...request,
    tries: 2,
    compacted: true,
    checkpointReused: true,
    compactionInput: 910,
    compactionOutput: 11,
    history: { ...history, original: 4, folded: 0, reason: 'unchanged', reasoning: { received: 1, kept: 1 } },
  })
  assert.match(reused, /No local folding needed/)
  assert.match(reused, /Reused provider checkpoint/)
  assert.match(reused, /910 → 11 tokens/)
  assert.doesNotMatch(reused, /original format|Kept intact by TurnSafe/)
})

test('History shows estimates, actual last-attempt input, and pre-eviction text checks separately', () => {
  const html = trace({
    ...request,
    tries: 2,
    reportedInputTokens: 414,
    history: {
      ...history,
      budget: { ...budget, content: 'PRIVATE_MESSAGE' },
      audit: { textParts: 2, textKept: 2, replies: 2 },
    },
  })
  assert.match(html, /Near the input limit.*85%.*request-facts/)
  assert.match(html, /<details class="history-details">/)
  assert.match(html, /history-body.*Input token budget.*history-counts/s)
  assert.ok(html.includes('Original input estimate</dt><dd>612'))
  assert.ok(html.includes('Prepared input estimate</dt><dd>425'))
  assert.ok(html.includes('Maximum input tokens</dt><dd>500'))
  assert.ok(html.includes('Provider-reported input · last attempt</dt><dd>414'))
  assert.ok(html.includes('Tokens across attempts</dt><dd>700 input'))
  assert.ok(html.includes('Older items omitted</dt><dd>1'))
  assert.match(html, /saved the omitted items locally/)
  assert.match(html, /Exact text matches before eviction/)
  assert.doesNotMatch(html, /PRIVATE_MESSAGE|Text parts kept exactly/)
})

test('a local block explains HTTP 413 without implying any delivery or storage', () => {
  const html = trace({
    ...request,
    usage: undefined,
    history: { ...history, budget: { ...budget, estimatedInputTokens: 501, evictedItems: 0, blocked: true } },
  })
  assert.match(html, /notice error.*HTTP 413.*Nothing was sent to the provider/)
  assert.match(html, /Input token limit exceeded/)
  assert.doesNotMatch(html, /Near the input limit|saved the omitted|last attempt|Older history folded/)
})

test('setup discloses plaintext storage and a failed save never claims archived history', () => {
  assert.match(providerForm(1, null, true, true, true), /private plaintext/)
  assert.match(profileForm(config, profile), /private plaintext/)
  const html = trace({
    ...request,
    history: { ...history, budget: { ...budget, archiveSaved: false, archiveFailed: true } },
  })
  assert.match(html, /HTTP 507.*could not save/)
  assert.match(html, /Archive unavailable/)
  assert.doesNotMatch(html, /saved the omitted items|Older items omitted|Near the input limit/)
})

test('missing provider input stays unknown and old rows do not acquire a new budget', () => {
  const h = {
    ...history,
    budget: { ...budget, estimatedInputTokens: 424, nearLimit: false, evictedItems: 0 },
  }
  const html = trace({ ...request, history: h })
  assert.doesNotMatch(html, /Near the input limit|last attempt|saved the omitted/)
  assert.ok(trace({ ...request, history: h, reportedInputTokens: 0 }).includes('last attempt</dt><dd>0'))
  assert.doesNotMatch(
    trace({ ...request, history: h, reportedInputTokens: 'PRIVATE' }),
    /PRIVATE|last attempt/
  )
  assert.doesNotMatch(trace({ ...request, history }, [], config), /Input token budget/)
  assert.doesNotMatch(trace({ ...request, mode: 'relaydesk' }), /Input token budget/)
})
