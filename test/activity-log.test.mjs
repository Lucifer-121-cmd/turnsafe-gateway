import assert from 'node:assert/strict'
import test from 'node:test'
import { activityReport } from '../web/activity-log.js'
import { filters, pageActions } from '../web/views.js'

const meta = { gatewayVersion: '1.3.1-rc.4', snapshotAt: 1234, exportedAt: 5678, frozen: true }
test('provider diagnostic labels survive export without unrecognized strings or raw messages', () => {
  for (const code of ['permission_error', 'authentication_error', 'overloaded_error', 'rate_limit_error', 'unknown-private']) {
    const row = { providerCode: code, timeline: [{ event: 'Attempt 1', providerCode: code, message: 'private' }] }
    const [exported] = activityReport([row], meta).requests
    assert.equal(exported.providerCode, code === 'unknown-private' ? undefined : code)
    assert.equal(exported.timeline[0].providerCode, exported.providerCode)
    assert.doesNotMatch(JSON.stringify(exported), /private/)
  }
})
const sample = {
  id: 'private-request',
  keyId: 'private-key',
  providerId: 'private-id',
  providerName: 'private-name',
  profileId: 'private-profile',
  profileName: 'private-profile-name',
  model: 'private-model',
  path: '/v1/responses',
  mode: 'combined',
  outcome: 'failed',
  status: '429 Too Many Requests',
  providerStatus: 429,
  providerCode: 'session_turn_limit_exceeded',
  reportedTurns: 105,
  tries: 2,
  time: 987,
  history: {
    session: 'private-session',
    original: 120,
    forwarded: 40,
    keepTurns: 80,
    folded: 160,
    standaloneFolding: true,
    reason: 'standalone',
    sessionRequests: 3,
    sessionFolds: 2,
    structured: { replies: 40, reasoning: 40 },
    audit: { textParts: 80, textKept: 80, encryptedOmitted: 80 },
    budget: {
      originalInputTokens: 341951,
      estimatedInputTokens: 227668,
      maxInputTokens: 230000,
      nearLimit: true,
      blocked: false,
      evictedItems: 68,
      archiveSaved: true,
    },
    reasoning: { received: 120, kept: 40, policy: 'summaries', fallbacks: [] },
  },
  timeline: [
    { ms: 0, engine: 'Gateway', event: 'Accepted' },
    {
      ms: 3,
      engine: 'Request coordinator',
      event: 'Attempt 1',
      providerStatus: 503,
      providerCode: 'server_error',
      reportedInputTokens: 0,
      evictedItems: 68,
    },
    { ms: 7, engine: 'RelayDesk', event: 'upstream 5xx', cause: 'upstream_5xx', delay: 100 },
    {
      ms: 107,
      engine: 'Request coordinator',
      event: 'Attempt 2',
      providerStatus: 429,
      providerCode: 'session_turn_limit_exceeded',
      reportedTurns: 105,
    },
  ],
}

test('Activity has a separate download button and retains the original full JSONL export', () => {
  const config = { providers: [], profiles: [] }
  assert.match(
    pageActions('activity', config),
    /<button [^>]*data-do="download-logs"[^>]*disabled>.*Download logs/
  )
  assert.match(filters(config), /href="\/portal\/activity.log" download/)
  assert.doesNotMatch(pageActions('overview', config), /download-logs/)
})

test('download preserves per-attempt evidence, reported zero, fold counts and budget details', () => {
  const snapshot = structuredClone(sample)
  const report = JSON.parse(JSON.stringify(activityReport([sample], meta)))
  assert.deepEqual(sample, snapshot)
  assert.equal(report.requestCount, 1)
  assert.equal(report.gatewayVersion, meta.gatewayVersion)
  assert.equal(report.snapshotAt, new Date(1234).toISOString())
  assert.equal(report.frozen, true)
  const [row] = report.requests
  assert.deepEqual(row.history.budget, sample.history.budget)
  assert.deepEqual(row.history.audit, sample.history.audit)
  assert.equal(row.history.reasoning.kept, 40)
  assert.equal(row.history.forwarded, 40)
  assert.equal(row.providerCode, 'session_turn_limit_exceeded')
  assert.equal(row.httpStatus, 429)
  assert.equal(row.reportedTurns, 105)
  assert.equal(row.timeline[1].reportedInputTokens, 0)
  assert.equal(row.timeline[1].providerStatus, 503)
  assert.equal(row.timeline[2].cause, 'upstream_5xx')
  assert.equal(row.timeline[2].delay, 100)
  assert.equal(row.timeline[3].reportedTurns, 105)
  assert.ok(!Object.hasOwn(row.timeline[3], 'reportedInputTokens'))
})

test('identifiers repeat only within the same file and active RelayDesk calls need no history', () => {
  const other = {
    providerId: 'private-second',
    model: 'private-model',
    profileId: 'private-other',
    mode: 'relaydesk',
    status: 'Streaming',
    outcome: 'active',
    timeline: [],
  }
  const report = activityReport([sample, other, sample], meta)
  const [a, b, c] = report.requests
  assert.equal(a.provider, 'provider-1')
  assert.equal(b.provider, 'provider-2')
  assert.equal(b.model, a.model)
  assert.equal(c.history.session, a.history.session)
  assert.equal(c.profile, a.profile)
  assert.notEqual(a.profile, b.profile)
  assert.equal(b.history, undefined)
  assert.equal(b.status, 'Streaming')
  assert.equal(activityReport([other], meta).requests[0].provider, 'provider-1')
  assert.equal(activityReport([], meta).requestCount, 0)
  assert.doesNotMatch(JSON.stringify(report), /private-/)
})

test('the downloadable file excludes free text, identifiers, stored data and future nested fields', () => {
  const row = structuredClone(sample)
  const secret = 'private-secret-text'
  Object.assign(row, {
    status: '400 ' + secret,
    providerCode: secret,
    terminalEvent: secret,
    lastFailureCause: secret,
    limitSource: secret,
    requestBytes: secret,
    preparedBytes: secret,
    maxBodyBytes: secret,
    mode: secret,
    outcome: secret,
    path: '/v1/responses?' + secret,
    apiKey: secret,
    input: secret,
    headers: { authorization: secret },
    providerReport: { context: secret, removed: 2, raw: secret },
    usage: { input: 42, source: 'provider', usd: 2, prompt: secret },
  })
  Object.assign(row.history, { reason: secret, raw: secret })
  Object.assign(row.history.budget, { archivePath: secret, estimatedInputTokens: secret })
  Object.assign(row.history.reasoning, {
    policy: secret,
    encrypted_content: secret,
    fallbacks: ['reasoning-item', secret],
  })
  row.timeline.push(
    { event: secret, engine: secret, ms: 5 },
    { event: 'Attempt 3', cause: secret, providerCode: secret, detail: secret }
  )
  const text = JSON.stringify(activityReport([row], { ...meta, config: secret, query: secret }))
  assert.doesNotMatch(text, /private-|authorization|apiKey|archivePath|encrypted_content|usd|prompt|headers/)
  const [safe] = JSON.parse(text).requests
  assert.equal(safe.httpStatus, 400)
  assert.deepEqual(safe.usage, { source: 'provider', input: 42 })
  assert.deepEqual(safe.providerReport, { removed: 2 })
  assert.deepEqual(safe.history.reasoning.fallbacks, ['reasoning-item'])
})
