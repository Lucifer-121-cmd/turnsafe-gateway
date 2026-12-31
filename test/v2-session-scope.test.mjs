import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { historyStore } from '../src/history.mjs'
import { createRecoveryCache, planCompaction } from '../src/recovery.mjs'
import { synthesizeSessionKey } from '../src/session-adapter.cjs'

const route = {
  provider: { id: 'provider', account: 'account', protocol: 'responses', nativeCompact: true },
  profile: { id: 'profile', mode: 'combined', autoCompact: true, foldCache: true, keepTurns: 80, foldStyle: 'lossless' },
  keyId: 'client',
}
const input = [
  { role: 'user', content: 'PRIVATE-PROMPT' },
  { role: 'assistant', content: 'PRIVATE-ANSWER '.repeat(100) },
  { role: 'user', content: 'PRIVATE-ACTIVE' },
]
const shared = { prompt_cache_key: 'PRIVATE-SHARED' }
const first = '0123456789abcdef'
const second = 'fedcba9876543210'
const identify = [
  id => ({ body: { ...shared, session_id: id } }),
  id => ({ body: { ...shared, conversation_id: id } }),
  id => ({ body: { ...shared, metadata: { user_id: 'PRIVATE-client-sess-' + id } } }),
  id => ({ body: shared, headers: { 'x-session-id': id } }),
  id => ({ body: shared, headers: new Headers({ 'session-id': id }) }),
  id => ({ body: { ...shared, session_id: 'common', conversation_id: id } }),
]
const fingerprint = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
const scope = fingerprint([route.provider.id, route.provider.account, route.profile.id])
const legacy = value => fingerprint([scope, route.keyId, value])

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'turnsafe-session-scope-'))
  let history = historyStore(dir)
  t.after(() => {
    history.flush()
    rmSync(dir, { recursive: true, force: true })
  })
  function send({ body, headers }, success = true, compaction = false) {
    let report
    history.begin({ ...route, body: { model: 'model', input, ...body }, headers, compaction,
      call: { history: value => { report = value } },
    }).finish(success)
    return report
  }
  function restart() {
    history.flush()
    history = historyStore(dir)
    return readFileSync(join(dir, 'sessions.json'), 'utf8')
  }
  return { send, restart, rows: () => history.snapshot([route]) }
}

function recovery(cache, { body, headers }, prepared) {
  const originalBody = { model: 'model', input, ...body }
  return planCompaction({
    ...route, cache, headers, originalBody, body: prepared ?? originalBody,
    cause: 'context', committed: false, attemptsLeft: 2,
  })
}
function remember(plan, value = 'PRIVATE-CHECKPOINT') {
  plan.apply({ output: [{ type: 'compaction', encrypted_content: value }] }).remember()
}

test('shared prompt-cache prefixes keep counters, error counts and persisted rows separate by explicit IDs', t => {
  const { send, restart, rows } = fixture(t)
  const lone = send({ body: shared })
  const sessions = new Set([lone.session])
  for (const hints of identify) {
    const a = send(hints(first), false)
    const b = send(hints(second))
    assert.equal(a.sessionRequests, 1)
    assert.equal(b.sessionRequests, 1)
    assert.equal(send(hints(first)).sessionRequests, 2)
    assert.equal(rows().find(row => row.id === a.session).errors, 1)
    assert.equal(rows().find(row => row.id === b.session).errors, 0)
    sessions.add(a.session)
    sessions.add(b.session)
  }
  assert.equal(sessions.size, 1 + identify.length * 2)
  assert.equal(rows().length, sessions.size)
  const stored = restart()
  assert.doesNotMatch(stored, /PRIVATE-|0123456789abcdef|fedcba9876543210/)
  assert.equal(send({ body: shared }).sessionRequests, 2)
  for (const hints of identify) {
    assert.equal(send(hints(first)).sessionRequests, 3)
    assert.equal(send(hints(second)).sessionRequests, 2)
  }
})

test('one identifier, repeated copies and synthetic diagnostics retain the legacy fingerprint', t => {
  const { send, restart } = fixture(t)
  const id = 'PRIVATE-SINGLE'
  for (const [i, hints] of [
    { body: { session_id: id } },
    { body: { prompt_cache_key: id, conversation_id: id } },
    { headers: { 'x-session-id': id } },
    { body: { conversation_id: id }, headers: new Headers({ 'session-id': id }) },
  ].entries()) {
    const report = send(hints)
    assert.equal(report.session, legacy(id).slice(0, 12))
    assert.equal(report.sessionRequests, i + 1)
  }
  const synth = synthesizeSessionKey({ input })
  assert.equal(send({}).session, legacy(synth).slice(0, 12))
  assert.equal(send({ body: shared }, true, true).session, null)
  const stored = JSON.parse(restart())
  assert.deepEqual(stored.sessions.map(row => row.id), [legacy(id), legacy(synth)])
  assert.equal(send({ headers: { 'session-id': id } }).sessionRequests, 5)
  assert.equal(send({}).sessionRequests, 2)
})

test('checkpoint reuse requires the same explicit session, conversation, metadata and header hints', () => {
  for (const hints of identify) {
    for (const prepared of [undefined, { model: 'model', input, ...shared }]) {
      const cache = createRecoveryCache()
      remember(recovery(cache, hints(first), prepared), 'checkpoint-a')
      assert.equal(recovery(cache, hints(second), prepared).cached(), null)
      assert.equal(recovery(cache, { body: shared }, prepared).cached(), null)
      remember(recovery(cache, hints(second), prepared), 'checkpoint-b')
      assert.equal(recovery(cache, hints(first), prepared).cached().body.input[0].encrypted_content, 'checkpoint-a')
      assert.equal(recovery(cache, hints(second), prepared).cached().body.input[0].encrypted_content, 'checkpoint-b')
      assert.equal(cache.stats().entries, 2)
    }
  }
})

test('invalid secondary IDs never fall back to shared counters, a synthesized ID or checkpoint reuse', t => {
  const { send, rows } = fixture(t)
  const cache = createRecoveryCache()
  for (const invalid of ['constructor', '__proto__', 'x'.repeat(4097)]) {
    for (const hints of [
      { body: { ...shared, session_id: invalid } },
      { body: { ...shared, conversation_id: invalid } },
      { body: shared, headers: { 'x-session-id': invalid } },
    ]) {
      assert.equal(send(hints).session, null)
      const plan = recovery(cache, hints)
      remember(plan)
      assert.equal(plan.cached(), null)
    }
  }
  remember(recovery(cache, {}))
  assert.equal(cache.stats().entries, 0)
  assert.deepEqual(rows(), [])
})
