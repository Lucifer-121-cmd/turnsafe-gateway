import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecoveryCache, planCompaction } from '../src/recovery.mjs'
import { estimateInputTokens, planInputBudget } from '../src/input-budget.cjs'
import { foldExcessModelTurns } from '../src/session-adapter.cjs'

const message = (role, content) => ({ type: 'message', role, content })
const user = text => message('user', text)
const reply = (text = 'earlier reply '.repeat(80)) => message('assistant', text)
const checkpoint = (value = 'opaque-checkpoint') => ({ type: 'compaction', encrypted_content: value })
const result = (...output) => ({ object: 'response.compaction', output })
const call = id => ({ type: 'function_call', call_id: id, name: 'lookup', arguments: '{}' })
const answer = id => ({ type: 'function_call_output', call_id: id, output: 'complete' })
const reason = { type: 'reasoning', summary: [], encrypted_content: 'opaque-reasoning' }
const bytes = body => Buffer.byteLength(JSON.stringify(body))

function options(input = [user('old'), reply(), user('active')]) {
  return {
    body: { model: 'sample', input },
    profile: { id: 'profile', mode: 'combined', autoCompact: true, foldCache: true },
    provider: { id: 'provider', account: 'account', nativeCompact: true, endpoints: ['responses'] },
    keyId: 'gateway-client', headers: { 'x-session-id': 'thread' },
    cause: 'context', committed: false, attemptsLeft: 2, cache: createRecoveryCache(),
  }
}

test('native recovery requires two opt-ins and a pre-output context error with two attempts left', () => {
  const opts = options()
  assert.ok(planCompaction(opts))
  for (const changes of [
    { cause: 'reasoning' }, { cause: 'compaction' }, { cause: 'timeout' }, { committed: true },
    { attemptsLeft: 1 }, { attemptsLeft: 2.5 }, { attemptsLeft: undefined },
    { profile: { ...opts.profile, autoCompact: false } }, { profile: { ...opts.profile, mode: 'relaydesk' } },
    { provider: { ...opts.provider, nativeCompact: false } }, { provider: { ...opts.provider, protocol: 'chat' } },
    { headers: { 'Idempotency-Key': 'same-operation' } }, { headers: new Headers({ 'idempotency-key': 'k' }) },
  ]) assert.equal(planCompaction({ ...opts, ...changes }), null)
  for (const changes of [
    { model: '' }, { messages: [] }, { input: 'one prompt' }, { previous_response_id: 'previous' },
    { conversation: { id: 'parent' } }, { background: true }, { context_management: null },
    { input: [...opts.body.input, { type: 'compaction_trigger' }] },
    { input: [...opts.body.input, { type: 'item_reference', id: 'ref' }] },
  ]) {
    const changed = { ...opts.body, ...changes }
    assert.equal(planCompaction({ ...opts, body: changed }), null)
    if (!('model' in changes)) assert.equal(planCompaction({ ...opts, originalBody: changed }), null)
  }
})

test('the compact request contains only the selected span, model and instructions', () => {
  const left = [message('system', 'system'), checkpoint('old-checkpoint'), message('developer', 'rules')]
  const prefix = [user('old'), reason, call('a'), call('b'), answer('a'), answer('b'), reply()]
  const right = [user([{ type: 'input_image', file_id: 'latest' }]), reason, call('c'), answer('c')]
  const opts = options([...left, ...prefix, ...right])
  Object.assign(opts.body, {
    instructions: 'keep instructions', tools: [{ type: 'function', name: 'lookup' }], stream: true,
    store: false, max_output_tokens: 45, metadata: { customer: 'private' }, reasoning: { effort: 'low' },
  })
  const before = structuredClone(opts.body)
  const plan = planCompaction(opts)
  assert.deepEqual(plan.request, { model: 'sample', instructions: 'keep instructions', input: prefix })
  assert.equal(plan.prefixItems, prefix.length)
  assert.equal(plan.retainedItems, left.length + right.length)
  const replacement = plan.apply(result(checkpoint()))
  assert.equal(replacement.reused, false)
  assert.deepEqual(replacement.body, { ...before, input: [...left, checkpoint(), ...right] })
  assert.deepEqual(replacement.bytes, Buffer.from(JSON.stringify(replacement.body)))
  assert.equal(replacement.beforeTokens, estimateInputTokens(before))
  assert.equal(replacement.afterTokens, estimateInputTokens(replacement.body))
  assert.deepEqual(opts.body, before)
})

test('single-prompt tool runs preserve the active user and the latest complete transaction', () => {
  const lead = [user('do the task')]
  const prefix = [reason, call('a'), answer('a'), reply()]
  const tail = [reason, call('b'), call('c'), answer('c'), answer('b')]
  const plan = planCompaction(options([...lead, ...prefix, ...tail]))
  assert.deepEqual(plan.request.input, prefix)
  assert.deepEqual(plan.apply(result(checkpoint())).body.input, [...lead, checkpoint(), ...tail])
  assert.equal(planCompaction(options([...lead, ...tail])), null)
})

test('an ambiguous, incomplete or linked history never yields a partial tool transaction', () => {
  for (const tail of [
    [call('a')], [answer('a')], [call('a'), answer('b')], [call('a'), answer('a'), answer('a')],
    [call('a'), call('a'), answer('a')], [call('a'), { ...answer('a'), type: 'custom_tool_call_output' }],
    [{ ...call('a'), status: 'in_progress' }, answer('a')], [{ type: 'future_tool' }],
    [{ ...reply(), tool_calls: [] }], [message('tool', 'unknown output')],
  ]) assert.equal(planCompaction(options([user('old'), reply(), ...tail, user('active')])), null)
  assert.equal(planCompaction(options([reply(), reply()])), null)
  const transaction = [call('a'), user('active'), call('b'), answer('a'), answer('b')]
  const plan = planCompaction(options([user('old'), reply(), ...transaction]))
  assert.deepEqual(plan.apply(result(checkpoint())).body.input, [checkpoint(), ...transaction])
})

test('protected state and instructions stay in place even inside overlapping tool transactions', () => {
  for (const state of [
    message('developer', 'rules'), message('system', 'policy'), checkpoint('earlier'),
    { type: 'configuration_update', reasoning: { effort: 'high' } }, { type: 'additional_tools', tools: [] },
  ]) {
    const left = [user('first'), call('a'), call('b'), state, answer('b'), answer('a')]
    const prefix = [user('second'), reply()]
    const tail = ['active']
    const plan = planCompaction(options([...left, ...prefix, ...tail]))
    assert.deepEqual(plan.request.input, prefix)
    assert.deepEqual(plan.apply(result(checkpoint())).body.input, [...left, checkpoint(), ...tail])
  }
})

test('reject malformed, incomplete, unrelated, or unsafe provider windows', () => {
  const plan = planCompaction(options([user('old'), reply(), user('active'), call('kept'), answer('kept')]))
  for (const invalid of [
    null, {}, [], { output: {} }, result(), result(reply('summary')), result(checkpoint(' ')),
    { ...result(checkpoint()), object: 'response' }, { ...result(checkpoint()), status: 'incomplete' },
    { ...result(checkpoint()), error: { message: 'failed' } }, result({ ...checkpoint(), status: 'failed' }),
    result({ ...checkpoint(), role: 'system' }), result(message('system', 'new'), checkpoint()),
    result(message('developer', 'new'), checkpoint()), result({ type: 'item_reference', id: 'x' }, checkpoint()),
    result({ type: 'configuration_update' }, checkpoint()), result({ type: 'unknown' }, checkpoint()),
    result(call('new'), checkpoint()), result(answer('new'), checkpoint()),
    result(call('kept'), answer('kept'), checkpoint()), result(checkpoint('too big'.repeat(1000))),
  ]) assert.equal(plan.apply(invalid), null)
  const output = [user('old'), checkpoint('ok')]
  assert.deepEqual(plan.apply(result(...output)).body.input, [...output, user('active'), call('kept'), answer('kept')])
})

test('enforce byte and estimated token limits on both the compact request and the full retry', () => {
  const opts = options([user('old'), reply(), user('最新消息'.repeat(200))])
  const initial = planCompaction(opts)
  const retry = initial.apply(result(checkpoint()))
  assert.ok(retry.bytes.length > bytes(initial.request))
  assert.ok(retry.afterTokens > estimateInputTokens(initial.request))
  assert.equal(planCompaction({ ...opts, maxBodyBytes: bytes(initial.request) - 1 }), null)
  assert.equal(planCompaction({ ...opts, maxInputTokens: estimateInputTokens(initial.request) - 1 }), null)
  assert.equal(planCompaction({ ...opts, maxBodyBytes: retry.bytes.length - 1 }).apply(result(checkpoint())), null)
  assert.equal(planCompaction({ ...opts, maxInputTokens: retry.afterTokens - 1 }).apply(result(checkpoint())), null)
  opts.profile.maxInputTokens = retry.afterTokens
  const tight = planCompaction({ ...opts, maxInputTokens: 1, maxBodyBytes: retry.bytes.length })
  assert.deepEqual(tight.apply(result(checkpoint())).bytes, retry.bytes)
  opts.profile.maxInputTokens = 1
  opts.profile.inputLimitEnabled = false
  assert.ok(planCompaction(opts).apply(result(checkpoint())))
  const dense = planCompaction(options([user('old'), reply(' '.repeat(1000)), user('latest')]))
  assert.equal(dense.apply(result(checkpoint('中'.repeat(200)))), null)
})

test('an eviction marker cannot restore the archived item even when the original would fit', () => {
  const opts = options([user('start'), reply('archived-only '.repeat(100)), ...Array.from({ length: 4 }, () => reply()), user('active')])
  const originalBody = opts.body
  const cap = estimateInputTokens(originalBody)
  const folded = foldExcessModelTurns(originalBody, 4).body
  const fitted = planInputBudget(folded, cap)
  assert.equal(fitted.records.length, 1)
  assert.equal(fitted.body.input.length, originalBody.input.length)
  const plan = planCompaction({ ...opts, originalBody, body: fitted.body, maxInputTokens: cap })
  assert.doesNotMatch(JSON.stringify(plan.request), /archived-only/)
  const retry = plan.apply(result(checkpoint()))
  assert.doesNotMatch(retry.bytes.toString(), /archived-only/)
  assert.equal(retry.body.input.at(-1), originalBody.input.at(-1))
})

test('cache entries require explicit opt-in and a successful retry, with isolated copies on each read', () => {
  const opts = options()
  const plan = planCompaction(opts)
  const output = [user('old'), checkpoint()]
  const retry = plan.apply(result(...output))
  assert.equal(plan.cached(), null)
  assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
  retry.remember()
  assert.equal(opts.cache.stats().entries, 1)
  output[1].encrypted_content = 'changed-after-write'
  const read = planCompaction(opts).cached()
  assert.equal(read.reused, true)
  assert.deepEqual(read.bytes, retry.bytes)
  read.body.input[1].encrypted_content = 'changed-after-read'
  assert.deepEqual(plan.cached().bytes, retry.bytes)
  const other = options()
  other.body.input[2] = user('new final prompt')
  other.cache = opts.cache
  assert.deepEqual(planCompaction(other).cached().body.input.at(-1), user('new final prompt'))
  assert.deepEqual(Object.keys(opts.cache.stats()), ['entries', 'bytes'])
  assert.doesNotMatch(JSON.stringify(opts.cache), /opaque|thread|old/)
  for (const flag of [false, undefined]) {
    other.profile.foldCache = flag
    assert.equal(planCompaction(other).cached(), null)
    planCompaction(other).apply(result(checkpoint('different'))).remember()
    assert.deepEqual(plan.cached().bytes, retry.bytes)
  }
  opts.cache.clear()
  assert.equal(plan.cached(), null)
  assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
})

test('checkpoint reuse requires matching account, client, explicit session, prefix and controls', () => {
  function scoped() {
    const opts = options([message('developer', 'pinned'), user('old'), reply(), user('active')])
    opts.body.instructions = 'rules'
    opts.body.prompt_cache_key = 'shared'
    opts.headers['openai-project'] = 'project'
    opts.headers['openai-organization'] = 'organization'
    return opts
  }
  const opts = scoped()
  planCompaction(opts).apply(result(checkpoint())).remember()
  assert.ok(planCompaction(opts).cached())
  for (const change of [
    o => { o.provider.id = 'other' }, o => { o.provider.account = 'other' }, o => { o.profile.id = 'other' },
    o => { o.keyId = 'other' }, o => { o.headers['x-session-id'] = 'other' },
    o => { o.headers['openai-project'] = 'other' }, o => { o.headers['openai-organization'] = 'other' },
    o => { o.body.prompt_cache_key = 'other' }, o => { o.body.model = 'other' },
    o => { o.body.instructions = 'changed' }, o => { o.body.input[0].content = 'changed' },
    o => { o.body.input[1].content = 'changed' }, o => { o.body.input[2].content += 'changed' },
    o => { o.body.tools = [{ type: 'function', name: 'search' }] },
  ]) {
    const other = scoped()
    other.cache = opts.cache
    change(other)
    assert.equal(planCompaction(other).cached(), null, String(change))
  }
  for (const invalid of [undefined, '', '  ', 'constructor', 'x'.repeat(4097)]) {
    const other = options()
    other.headers['x-session-id'] = invalid
    const plan = planCompaction(other)
    plan.apply(result(checkpoint())).remember()
    assert.equal(plan.cached(), null)
    assert.equal(other.cache.stats().entries, 0)
  }
})

test('bounded checkpoint memory expires, evicts, and ignores entries above the per-cache limit', () => {
  let now = 10
  const opts = options()
  const output = [checkpoint('密文')]
  const size = bytes(output)
  opts.cache = createRecoveryCache({ ttlMs: 10, maxEntries: 2, maxBytes: size * 2, now: () => now })
  const save = keyId => {
    const plan = planCompaction({ ...opts, keyId })
    plan.apply(result(...output)).remember()
    return plan
  }
  const first = save('first')
  const second = save('second')
  const third = save('third')
  assert.deepEqual(opts.cache.stats(), { entries: 2, bytes: size * 2 })
  assert.equal(first.cached(), null)
  assert.ok(second.cached())
  now = 19
  assert.ok(third.cached())
  now = 20
  assert.equal(third.cached(), null)
  assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
  save('third')
  now = 1
  assert.equal(third.cached(), null)
  for (const limits of [{ maxBytes: size - 1 }, { ttlMs: 0 }, { maxEntries: 0 }]) {
    opts.cache = createRecoveryCache(limits)
    assert.equal(save('first').cached(), null)
    assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
  }
  for (const limits of [{ maxBytes: -1 }, { ttlMs: 0.5 }, { maxEntries: NaN }])
    assert.throws(() => createRecoveryCache(limits), RangeError)
})

test('provider capability, client controls and transport protections remain mandatory', () => {
  const opts = options()
  for (const provider of [
    { ...opts.provider, endpoints: ['chat/completions'] },
    { ...opts.provider, protocol: 'anthropic' },
    { ...opts.provider, protocol: 'google' },
    { ...opts.provider, nativeCompact: 'true' },
  ]) assert.equal(planCompaction({ ...opts, provider }), null)
  assert.equal(planCompaction({ ...opts, body: { ...opts.body, instructions: [{ type: 'message' }] } }), null)
  const context_management = [{ type: 'compaction', compact_threshold: 2000 }]
  const managed = { ...opts.body, context_management }
  assert.equal(planCompaction({ ...opts, body: managed }), null)
  const injected = planCompaction({ ...opts, body: managed, originalBody: opts.body })
  assert.equal(injected.apply(result(checkpoint())).body.context_management, context_management)
  assert.equal(Object.hasOwn(injected.request, 'context_management'), false)
})

test('an in-flight write never restores a cleared checkpoint, and an expired hit cannot extend its TTL', () => {
  let now = 0
  const opts = options()
  opts.cache = createRecoveryCache({ ttlMs: 5, now: () => now })
  const plan = planCompaction(opts)
  const pending = plan.apply(result(checkpoint()))
  opts.cache.clear()
  pending.remember()
  assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
  const fresh = planCompaction(opts)
  fresh.apply(result(checkpoint())).remember()
  now = 4
  fresh.cached().remember()
  now = 5
  assert.equal(fresh.cached(), null)
})

test('store references to exact echoes only and skip caching rewritten windows or unknown checkpoint data', () => {
  const opts = options([user('private text '.repeat(100)), reply(), user('active')])
  const plan = planCompaction(opts)
  plan.apply(result(opts.body.input[0], checkpoint())).remember()
  assert.equal(opts.cache.stats().bytes, bytes([0, checkpoint()]))
  assert.deepEqual(plan.cached().body.input[0], opts.body.input[0])
  for (const output of [[user('normalized'), checkpoint()], [{ ...checkpoint(), extra: 'provider metadata' }]]) {
    opts.cache.clear()
    const next = planCompaction(opts)
    next.apply(result(...output)).remember()
    assert.equal(next.cached(), null)
    assert.deepEqual(opts.cache.stats(), { entries: 0, bytes: 0 })
  }
})

test('a cache hit must still fit the current tail and respect current caps', () => {
  const opts = options()
  planCompaction(opts).apply(result(checkpoint())).remember()
  const enlarged = options([user('old'), reply(), user('tail'.repeat(1000))])
  enlarged.cache = opts.cache
  const hit = planCompaction(enlarged).cached()
  assert.ok(hit.reused)
  assert.equal(planCompaction({ ...enlarged, maxBodyBytes: hit.bytes.length - 1 }).cached(), null)
  assert.equal(planCompaction({ ...enlarged, maxInputTokens: hit.afterTokens - 1 }).cached(), null)
})

test('compact native tool transactions with extension-specific output types as indivisible units', () => {
  for (const [type, output] of [
    ['custom_tool_call', 'custom_tool_call_output'], ['shell_call', 'shell_call_output'],
    ['local_shell_call', 'local_shell_call_output'], ['apply_patch_call', 'apply_patch_call_output'],
    ['computer_call', 'computer_call_output'], ['tool_search_call', 'tool_search_output'],
  ]) {
    const pair = [{ ...call('a'), type }, { ...answer('a'), type: output }]
    const prefix = [user('old'), reason, ...pair, reply()]
    const opts = options([...prefix, user('active')])
    const plan = planCompaction(opts)
    assert.deepEqual(plan.request.input, prefix)
    assert.deepEqual(plan.apply(result(checkpoint())).body.input, [checkpoint(), user('active')])
  }
})

test('the last real user remains untouched when a local archive notice follows the active prompt', () => {
  const active = user('active')
  const originalBody = { model: 'sample', input: [active, reply(), reply('archived-only'), reply('latest')] }
  const prepared = [active, reply(), user('archive notice'), reply('latest')]
  for (const input of [prepared, structuredClone(prepared)]) {
    const plan = planCompaction({ ...options(input), originalBody })
    assert.equal(plan.request.input.some(item => item.content === 'active'), false)
    assert.doesNotMatch(JSON.stringify(plan.request), /archived-only/)
    const retry = plan.apply(result(checkpoint()))
    assert.equal(retry.body.input[0], input[0])
  }
  assert.equal(planCompaction({ ...options(prepared.slice(1)), originalBody }), null)
})

test('shell results can refer to the item identifier without detaching the call', () => {
  const shell = { type: 'local_shell_call', call_id: 'command', id: 'item' }
  const output = { type: 'local_shell_call_output', id: 'item', output: 'done' }
  const prefix = [user('old'), reason, shell, output, reply()]
  assert.deepEqual(planCompaction(options([...prefix, user('active')])).request.input, prefix)
  const duplicate = { ...output, id: 'command' }
  assert.equal(planCompaction(options([...prefix, duplicate, user('active')])), null)
})
