import test from 'node:test'
import assert from 'node:assert/strict'
import { profileForm, providerForm, trace } from '../web/ui.js'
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
  assert.match(providerForm(1, null, true, true, true, true), /name="inputLimitEnabled"[^>]*checked/)
})

const request = {
  mode: 'combined',
  timeline: [],
  durationMs: 10,
  usage: { source: 'provider', input: 700, output: 10 },
}
const history = { original: 6, forwarded: 4, folded: 2, keepTurns: 4, reason: 'lossless' }
const budget = {
  originalInputTokens: 612,
  estimatedInputTokens: 425,
  maxInputTokens: 500,
  evictedItems: 1,
  nearLimit: true,
  blocked: false,
}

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
