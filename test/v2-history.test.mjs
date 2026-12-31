import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { historyStore } from '../src/history.mjs'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { estimateInputTokens, foldedGroup, planInputBudget } from '../src/input-budget.cjs'

const assistant = content => ({ role: 'assistant', content })
const user = content => ({ role: 'user', content })
const replies = count => Array.from({ length: count }, (_, i) => assistant('private reply ' + i))
const call = id => ({ type: 'function_call', call_id: id, name: 'read', arguments: '{}' })
const result = id => ({ type: 'function_call_output', call_id: id, output: 'private output ' + id })
const reasoning = { type: 'reasoning', encrypted_content: 'private cipher', summary: [{ text: 'brief' }] }
const defaults = {
  profile: { id: 'route-a', foldStyle: 'lossless', keepTurns: 8, retainTurns: 5, foldStrategy: 'windowed' },
  provider: { id: 'upstream-a', account: 'account-a' },
  headers: {}, keyId: 'key-a', model: 'model-a',
}
function setup(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'turnsafe-history-v2-'))
  const root = join(dir, 'fold-cache')
  const warnings = []
  const stores = []
  function open() {
    const store = historyStore(dir, { ...options, warn: message => warnings.push(message) })
    stores.push(store)
    return store
  }
  const store = open()
  t.after(() => {
    for (const current of stores) current.flush()
    rmSync(dir, { force: true, recursive: true })
  })
  function request(input, profile = {}, extra = {}, current = store) {
    const reports = []
    const state = current.begin({
      ...defaults,
      profile: { ...defaults.profile, ...profile },
      body: { session_id: 'private session', input },
      ...extra,
      call: { history: record => reports.push(record) },
    })
    return { state, prepared: state.prepared, report: reports[0], reports }
  }
  const files = () => readdirSync(root).filter(path => path.endsWith('.cache')).map(path => join(root, path))
  return { dir, root, files, warnings, store, open, request }
}

test('windowed retains a deterministic native window, resets only after overflow and leaves classic intact', t => {
  const { request } = setup(t)
  const history = replies(19)
  for (const policy of ['auto', 'stable', 'summaries']) {
    for (const [total, native] of [[8, 8], [9, 5], [10, 6], [12, 8], [13, 5], [19, 7]]) {
      const input = history.slice(0, total)
      const { report, prepared } = request(input, { reasoningPolicy: policy })
      assert.equal(report.forwarded, native)
      assert.equal(report.folded, total - native)
      assert.equal(report.retainTurns, 5)
      assert.equal(report.foldStrategy, 'windowed')
      assert.deepEqual(prepared.input.slice(-native), input.slice(-native))
    }
  }
  const first = request(history.slice(0, 9))
  const later = request(history.slice(0, 12))
  assert.deepEqual(first.prepared.input, later.prepared.input.slice(0, 9))
  assert.equal(request(history.slice(0, 9), { retainTurns: -1 }).report.forwarded, 4)
  assert.equal(request(history.slice(0, 9), { foldStrategy: undefined }).report.forwarded, 8)
  assert.equal(request(history, { foldStrategy: undefined }).report.foldStrategy, 'classic')
  assert.equal(request(replies(81), { keepTurns: 80, retainTurns: undefined }).report.forwarded, 56)
})

test('maximal keeps instructions, latest user and tool transaction, unfinished calls and opaque state', t => {
  const { request } = setup(t)
  const rules = [{ role: 'system', content: 'rules' }, { role: 'developer', content: 'dev' }]
  const checkpoint = { type: 'compaction', encrypted_content: 'opaque' }
  const extension = { type: 'provider_state', secret: 'opaque extension' }
  const tail = [call('a'), call('b'), result('a'), result('b'), user('current')]
  const input = [...rules, reasoning, assistant('old'), checkpoint, call('pending'), extension, ...tail]
  for (const policy of ['auto', 'stable']) {
    const { report, prepared } = request(input, { foldStrategy: 'maximal', reasoningPolicy: policy })
    assert.equal(report.folded, 1)
    assert.equal(report.forwarded, 3)
    assert.equal(report.original, 4)
    assert.equal(report.effectiveKeepTurns, 2)
    assert.equal(report.protectedGroups, 7)
    assert.equal(report.reasoning.olderKept, 1)
    for (const [i, item] of input.entries()) if (i !== 3) assert.equal(prepared.input[i], item)
    assert.equal(prepared.input[3].role, 'user')
    assert.doesNotMatch(JSON.stringify(report), /private|opaque|pending|current/)
  }
  const chat = [assistant('old'), user('active'),
    { role: 'assistant', tool_calls: [{ id: 'tool', function: { name: 'test', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tool', content: 'recent' }]
  const { prepared } = request(null, { foldStrategy: 'maximal' }, { body: { messages: chat } })
  assert.equal(prepared.messages[0].role, 'user')
  assert.deepEqual(prepared.messages.slice(1), chat.slice(1))
})

test('maximal leaves a lone transaction untouched and skips managed or incremental input', t => {
  const { request, root } = setup(t)
  for (const body of [
    { input: [call('last'), result('last'), user('active')] },
    { input: replies(10), previous_response_id: 'opaque' },
    { input: replies(10), conversation: 'opaque' },
    { input: [...replies(10), { type: 'compaction_trigger' }] },
  ]) {
    const { prepared, report } = request([], { foldStrategy: 'maximal', foldCache: true }, { body })
    assert.equal(prepared, body)
    assert.equal(report.cacheHit, false)
    assert.equal(report.folded, 0)
  }
  assert.equal(existsSync(root), false)
})

test('lossless carries replayable attachments in the target protocol with no metadata in quotes', () => {
  const inline = { filename: 'note.txt', file_data: 'data:text/plain;base64,YQ==' }
  const audio = { type: 'input_audio', input_audio: { data: 'YQ==', format: 'wav' } }
  const content = [
    { type: 'input_file', ...inline, metadata: 'do-not-quote' },
    { type: 'file', file: { file_id: 'reference' } },
    { type: 'input_image', image_url: 'data:image/png;base64,YQ==', detail: 'low' },
    audio,
  ]
  for (const field of ['input', 'messages']) {
    for (const style of ['lossless', 'standalone']) {
      const body = { [field]: [assistant(content), ...replies(4)] }
      const { body: prepared, audit } = foldExcessModelTurns(body, 4, 70, style)
      assert.equal(audit.mediaKept, 4)
      const parts = prepared[field][0].content.slice(1)
      assert.deepEqual(parts[0], field === 'input' ? { type: 'input_file', ...inline } : { type: 'file', file: inline })
      assert.deepEqual(parts[1], field === 'input' ? { type: 'input_file', file_id: 'reference' } : content[1])
      assert.equal(parts[2].detail ?? parts[2].image_url.detail, 'low')
      assert.deepEqual(parts[3], audio)
      assert.doesNotMatch(JSON.stringify(prepared), /do-not-quote/)
      assert.doesNotMatch(JSON.stringify(audit), /YQ==|note.txt/)
    }
  }
})

const cached = { foldCache: true }

test('cache is opt-in, private across restart, extends only an exact prefix, and clears independently', t => {
  const { dir, root, files, request, store, open } = setup(t)
  const input = [user('private prompt'), reasoning, ...replies(9), user('current')]
  const original = structuredClone(input)
  assert.equal(request(input).report.foldCache, false)
  assert.equal(store.foldCacheStats().entries, 0)
  assert.equal(existsSync(root), false)
  const first = request(input, cached)
  assert.equal(first.report.cacheHit, false)
  assert.equal(first.report.cachedItems, 0)
  const stats = store.foldCacheStats()
  assert.equal(stats.entries, 1)
  assert.ok(stats.bytes > 0 && stats.bytes <= stats.maxBytes)
  assert.equal(stats.maxEntries, 64)
  assert.equal(stats.maxBytes, 32 * 1024 * 1024)
  assert.equal(stats.ttlMs, 86400000)
  const [file] = files()
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private|current|brief/)
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(root).mode & 0o777, 0o700)
    for (const path of [file, join(root, '.key')]) assert.equal(lstatSync(path).mode & 0o777, 0o600)
  }
  store.flush()
  const restart = open()
  const next = request(input, cached, {}, restart)
  assert.equal(next.report.cacheHit, true)
  assert.equal(next.report.cachedItems, 4)
  assert.equal(next.prepared.input[1], reasoning)
  assert.deepEqual(next.prepared, first.prepared)
  assert.deepEqual(next.report.audit, first.report.audit)
  const longer = [...input.slice(0, -1), ...replies(4), user('new user')]
  const extended = request(longer, cached, {}, restart)
  assert.equal(extended.report.cachedItems, 4)
  const uncached = request(longer, {}, {}, restart)
  assert.deepEqual(extended.prepared, uncached.prepared)
  assert.deepEqual(extended.report.audit, uncached.report.audit)
  const branch = structuredClone(longer)
  branch[2].content = 'edited reply'
  const changed = request(branch, cached, {}, restart)
  assert.equal(changed.report.cacheHit, false)
  assert.match(JSON.stringify(changed.prepared), /edited reply/)
  assert.deepEqual(input, original)
  assert.equal(restart.clearFoldCache().entries, 0)
  assert.deepEqual(files(), [])
  assert.equal(existsSync(join(root, '.key')), false)
  assert.equal(existsSync(join(dir, 'sessions.json')), true)
  assert.equal(request(input, cached, {}, restart).report.cacheHit, false)
})

test('cache scopes separate accounts, providers, routes, keys, sessions, models, endpoint and policy', t => {
  const { request } = setup(t)
  const input = [user('first'), ...replies(9), user('last')]
  assert.equal(request(input, cached).report.cacheHit, false)
  for (const extra of [
    { provider: { ...defaults.provider, id: 'upstream-b' } },
    { provider: { ...defaults.provider, account: 'account-b' } },
    { keyId: 'key-b' }, { model: 'model-b' },
    { body: { input, session_id: 'session-b' } },
    { body: { messages: input, session_id: 'private session' } },
  ]) assert.equal(request(input, cached, extra).report.cacheHit, false)
  for (const policy of [
    { id: 'route-b' }, { reasoningPolicy: 'stable' }, { foldStyle: 'compact' },
    { standaloneFolding: true }, { foldStrategy: 'classic' }, { retainTurns: 6 },
    { inputLimitEnabled: false }, { maxInputTokens: 10000 },
  ]) assert.equal(request(input, { ...cached, ...policy }).report.cacheHit, false)
  assert.equal(request(input, cached).report.cacheHit, true)
})

test('cache hits preserve grouped eviction and corrections for the selected window', t => {
  const { request } = setup(t)
  const input = [call('a'), call('b'), result('b'), { ...result('a'), output: 'data '.repeat(500) },
    reasoning, ...replies(7), user('current')]
  for (const options of [cached, { ...cached, foldStrategy: 'maximal' }]) {
    const initial = request(input, options)
    const hit = request(input, options)
    assert.equal(hit.report.cacheHit, true)
    assert.deepEqual(hit.prepared, initial.prepared)
    const [first, ...rest] = hit.prepared.input.slice(0, 4)
    assert.ok(foldedGroup(first))
    for (const item of rest) assert.equal(foldedGroup(item), foldedGroup(first))
    const target = estimateInputTokens(hit.prepared) - 1
    const trimmed = planInputBudget(hit.prepared, target)
    assert.deepEqual(trimmed.records.map(record => record.index), [0, 1, 2, 3])
    assert.ok(trimmed.body.input.includes(reasoning))
    const corrected = JSON.parse(hit.state.correct(Buffer.from(JSON.stringify(hit.prepared)), 'reasoning', 4))
    assert.equal(corrected.input[4].role, 'user')
    assert.deepEqual(corrected.input.slice(5), hit.prepared.input.slice(5))
    assert.equal(hit.reports.at(-1).cacheHit, false)
    assert.equal(hit.reports.at(-1).forwarded, initial.report.forwarded)
    assert.deepEqual(request(input, options).prepared, initial.prepared)
  }
})

test('compact and standalone reuse exact prefixes without changing counts or archive boundaries', t => {
  const { request } = setup(t)
  const input = [user('first'), reasoning, ...replies(3), { role: 'developer', content: 'stay' }, ...replies(8), user('active')]
  for (const profile of [{ foldStyle: 'compact' }, { standaloneFolding: true }]) {
    const expected = request(input, profile)
    const options = { ...profile, ...cached }
    assert.equal(request(input, options).report.cacheHit, false)
    const hit = request(input, options)
    assert.equal(hit.report.cacheHit, true)
    assert.deepEqual(hit.prepared, expected.prepared)
    assert.deepEqual(hit.report.audit, expected.report.audit)
    assert.equal(hit.report.folded, expected.report.folded)
    assert.ok(hit.prepared.input.includes(input[5]))
  }
})

test('cache misses on tampering or expiry, and respects entry and byte caps', t => {
  const { request, files, store, warnings } = setup(t, {
    foldCacheOptions: { maxEntries: 2, maxBytes: 7000, maxEntryBytes: 3000, ttlMs: 60000 },
  })
  const input = replies(9)
  request(input, cached)
  const [file] = files()
  writeFileSync(file, 'corrupt')
  const repaired = request(input, cached)
  assert.equal(repaired.report.cacheHit, false)
  assert.deepEqual(repaired.prepared, request(input).prepared)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /private|[.]cache|account/)
  assert.equal(request(input, cached).report.cacheHit, true)
  utimesSync(file, new Date(0), new Date(0))
  assert.equal(request(input, cached).report.cacheHit, false)
  for (let i = 0; i < 5; i++) request(input, cached, { keyId: 'id-' + i })
  const stats = store.foldCacheStats()
  assert.equal(stats.entries, 2)
  assert.ok(stats.bytes <= 7000)
  assert.equal(stats.ttlMs, 60000)
  store.clearFoldCache()
  request([assistant('X'.repeat(5000)), ...input], cached)
  assert.equal(store.foldCacheStats().entries, 0)
})

test('unsafe cache directory cannot redirect reads, writes or clearing', { skip: process.platform === 'win32' }, t => {
  const { dir, request, root, warnings, store } = setup(t)
  const outside = join(dir, 'other')
  mkdirSync(outside, { mode: 0o700 })
  symlinkSync(outside, root)
  const normal = request(replies(9))
  const attempted = request(replies(9), cached)
  assert.deepEqual(attempted.prepared, normal.prepared)
  assert.equal(attempted.report.cacheHit, false)
  assert.equal(warnings.length, 1)
  assert.throws(() => store.clearFoldCache(), /Could not clear/)
  assert.deepEqual(readdirSync(outside), [])
  rmSync(root)
  mkdirSync(root, { mode: 0o700 })
  chmodSync(root, 0o755)
  request(replies(9), cached)
  assert.deepEqual(readdirSync(root), [])
})

test('a new user prompt anchors the new request and releases only completed earlier work', t => {
  const { request } = setup(t)
  const earlier = user('earlier task')
  const history = [earlier, assistant('draft'), call('done'), result('done')]
  const options = { foldStrategy: 'maximal', foldStyle: 'compact', foldCache: true }
  assert.equal(request(history, options).prepared.input[0], earlier)
  const current = user('new task')
  const input = [...history, current]
  const { prepared, report } = request(input, options)
  assert.equal(report.cacheHit, false)
  assert.deepEqual(prepared.input.slice(-3), [history[2], history[3], current])
  assert.equal(prepared.input.at(-1), current)
  assert.match(JSON.stringify(prepared.input[0]), /earlier task/)
  assert.doesNotMatch(JSON.stringify(prepared.input[0]), /new task/)
  const repeat = request(input, options)
  assert.equal(repeat.report.cacheHit, true)
  assert.equal(repeat.prepared.input.at(-1), current)
})

test('maximal protects the latest transaction’s reasoning on the first fold and every correction', t => {
  const { request } = setup(t)
  const latest = { ...reasoning, encrypted_content: 'latest cipher' }
  const input = [reasoning, assistant('old'), user('new task'), latest, call('new'), result('new')]
  const options = { foldStrategy: 'maximal', foldCache: true }
  request(input, options)
  const { state, report } = request(input, options)
  const prior = state.prepared
  const bytes = Buffer.from(JSON.stringify(prior))
  assert.equal(report.cacheHit, true)
  assert.equal(report.reasoning.olderKept, 1)
  assert.equal(state.correct(bytes, 'reasoning', 3), undefined)
  assert.equal(state.prepared, prior)
  assert.equal(state.correct(bytes, 'reasoning', 0, () => false), undefined)
  assert.equal(state.prepared, prior)
  const changed = state.correct(bytes, 'reasoning')
  assert.ok(changed)
  assert.notEqual(state.prepared, prior)
  assert.deepEqual(state.prepared, JSON.parse(changed))
  assert.ok(foldedGroup(state.prepared.input[0]))
  for (let i = 2; i < input.length; i++) assert.equal(state.prepared.input[i], input[i])
  const summaries = request(input, { ...options, reasoningPolicy: 'summaries' })
  assert.equal(summaries.prepared.input[3], latest)
})

test('correction after archive selects the indexed occurrence and keeps live grouping and target', async t => {
  const { request } = setup(t)
  const input = [call('a'), { ...result('a'), output: 'old '.repeat(4000) }, reasoning,
    call('b'), result('b'), reasoning, assistant('other'), ...replies(6), user('now')]
  const options = { reasoningPolicy: 'stable', maxInputTokens: 3000, foldCache: true }
  request(input, options)
  const { state, report, reports } = request(input, options)
  assert.equal(report.cacheHit, true)
  assert.equal(report.budget.evictedItems, 2)
  assert.equal(report.effectiveKeepTurns, 5)
  await state.saveArchive()
  const initial = state.prepared
  const bytes = Buffer.from(JSON.stringify(initial))
  assert.equal(initial.input[1], reasoning)
  assert.equal(initial.input[4], reasoning)
  assert.equal(state.correct(bytes, 'reasoning', 0), undefined)
  assert.equal(state.correct(bytes, 'reasoning', -1), undefined)
  const changed = state.correct(bytes, 'reasoning', 4)
  assert.ok(changed)
  assert.deepEqual(state.prepared, JSON.parse(changed))
  assert.equal(state.prepared.input[1], reasoning)
  assert.equal(state.prepared.input[4].role, 'user')
  assert.ok(foldedGroup(state.prepared.input[2]))
  assert.equal(foldedGroup(state.prepared.input[2]), foldedGroup(state.prepared.input[3]))
  assert.equal(reports.at(-1).effectiveKeepTurns, 5)
  assert.equal(reports.at(-1).forwarded, 5)
})

test('nested reasoning and agent state stay native through quoted, compact and cached folds', t => {
  const { request } = setup(t)
  const protectedItems = [
    call('nested'), { ...result('nested'), output: { response: { output: [reasoning] } } },
    { type: 'agent_message', content: [{ type: 'output_text', text: 'agent message' }] },
    { type: 'context_compaction', data: 'provider state' },
    assistant([{ type: 'unknown', content: { encrypted_content: 'nested cipher' } }]),
    assistant([{ type: 'encrypted_content', data: 'nested cipher' }]),
    assistant([{ type: 'signed_thinking', data: 'nested cipher' }]),
    assistant([{ type: 'unknown', thought_signature: 'nested cipher' }]),
    { ...assistant('earlier reply'), metadata: { nested: [{ type: 'redacted_thinking', data: 'opaque' }] } },
  ]
  const input = [...protectedItems, ...replies(11), user('latest')]
  for (const foldStrategy of ['classic', 'windowed', 'maximal']) {
    for (const foldStyle of ['lossless', 'compact']) {
      const options = { foldStrategy, foldStyle, foldCache: true }
      request(input, options)
      const { prepared, report } = request(input, options)
      assert.equal(report.cacheHit, true)
      for (const [i, item] of protectedItems.entries()) assert.equal(prepared.input[i], item)
      const quotes = prepared.input.filter(item => foldedGroup(item))
      assert.doesNotMatch(JSON.stringify(quotes), /cipher|agent message|opaque|provider state/)
      assert.doesNotMatch(JSON.stringify(report), /cipher|agent message|opaque|provider state/)
    }
  }
})

test('new strategies leave pending, mismatched or unsupported transactions and media native', t => {
  const { request } = setup(t)
  const prefix = [
    { type: 'tool_search_call', call_id: 'pending' },
    call('mismatch'), { ...result('mismatch'), type: 'custom_tool_call_output' },
    { type: 'future_call', call_id: 'new' }, { type: 'future_call_output', call_id: 'new', result: { value: 'opaque' } },
    { type: 'image_generation_call', result: 'image data' },
    assistant([{ type: 'input_video', data: 'video bytes' }]),
    { ...assistant('queued'), status: 'queued' },
  ]
  const input = [...prefix, ...replies(12), user('active')]
  for (const foldStrategy of ['windowed', 'maximal']) {
    const { prepared, report } = request(input, { foldStrategy })
    assert.ok(report.folded > 0)
    for (const [i, item] of prefix.entries()) assert.equal(prepared.input[i], item)
  }
})

test('single-part tool screenshots and files retain structured media without serializing bytes as text', t => {
  const { request } = setup(t)
  const url = 'data:image/png;base64,YQ=='
  const input = [
    { type: 'computer_call', call_id: 'view', action: { type: 'screenshot' } },
    { type: 'computer_call_output', call_id: 'view', output: { type: 'computer_screenshot', image_url: url } },
    call('file'), { ...result('file'), output: { type: 'input_file', file_id: 'file-1' } },
    ...replies(7),
  ]
  const { prepared, report } = request(input)
  assert.equal(report.audit.mediaKept, 2)
  assert.deepEqual(prepared.input[1].content.at(-1), { type: 'input_image', image_url: url })
  assert.deepEqual(prepared.input[3].content.at(-1), { type: 'input_file', file_id: 'file-1' })
  for (const index of [1, 3]) assert.doesNotMatch(prepared.input[index].content[0].text, /YQ==|file-1/)
})

test('a shared prompt cache key cannot mix explicit session IDs or header hints', t => {
  const { request } = setup(t)
  const input = replies(9)
  const body = { input, prompt_cache_key: 'shared', session_id: 'thread-a' }
  const ask = (body, headers = {}) => request(input, cached, { body, headers }).report.cacheHit
  assert.equal(ask(body), false)
  assert.equal(ask(body), true)
  assert.equal(ask({ ...body, session_id: 'thread-b' }), false)
  assert.equal(ask(body, { 'x-session-id': 'thread-c' }), false)
  assert.equal(ask(body, { 'x-session-id': 'thread-c' }), true)
  assert.equal(ask(body, { 'x-session-id': 'thread-d' }), false)
})

test('below-threshold windows skip grouping and cache work and use the registry retention calculation', t => {
  const { request, root } = setup(t)
  const input = [...replies(10), ...Array.from({ length: 2048 }, () => reasoning), user('active')]
  const { report, prepared } = request(input, { ...cached, keepTurns: 90, retainTurns: undefined })
  assert.equal(report.retainTurns, 63)
  assert.equal(prepared.input, input)
  assert.equal(existsSync(root), false)
  assert.equal(report.folded, 0)
  assert.equal(report.cacheHit, false)
})

test('an unsafe cache entry prevents new writes from exceeding the storage bound', { skip: process.platform === 'win32' }, t => {
  const { root, request, files, warnings } = setup(t, { foldCacheOptions: { maxEntries: 1 } })
  const input = replies(9)
  const expected = request(input, cached).prepared
  const [initial] = files()
  const unsafe = join(root, 'f'.repeat(64) + '.cache')
  symlinkSync(initial, unsafe)
  for (let i = 0; i < 3; i++) {
    const { prepared, report } = request(input, cached, { keyId: 'test-' + i })
    assert.equal(report.cacheHit, false)
    assert.deepEqual(prepared, expected)
  }
  assert.equal(warnings.length, 1)
  assert.deepEqual(files().sort(), [initial, unsafe].sort())
  assert.equal(lstatSync(unsafe).isSymbolicLink(), true)
})

test('corrections leave idempotent requests untouched with mixed-case and Headers inputs', t => {
  const { request } = setup(t)
  for (const headers of [{ 'Idempotency-Key': 'one' }, new Headers({ 'Idempotency-Key': 'two' })]) {
    const { state, prepared } = request([reasoning, ...replies(9)], cached, { headers })
    assert.equal(state.correct(Buffer.from(JSON.stringify(prepared)), 'reasoning'), undefined)
    assert.equal(state.prepared, prepared)
  }
})
