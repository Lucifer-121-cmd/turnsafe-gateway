// Compare the HTTP bodies observed by a disposable recording provider. Only
// pass trusted local source directories, as this loads their JS. The third
// directory enables optional calibration with an unpacked gpt-tokenizer.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { estimateInputTokens } from '../src/input-budget.cjs'

const [reference, patched, tokenizer] = process.argv.slice(2)
if (!reference) throw Error('Pass the original standalone source directory, then optionally a patched one.')
const require = createRequire(import.meta.url)
const load = dir => require(resolve(dir, 'src/proxy.cjs')).createProxy
const originalProxy = load(reference)
const patchedProxy = patched && load(patched)
const counters =
  tokenizer &&
  ['o200k_base', 'cl100k_base'].map(
    name => require(resolve(tokenizer, 'cjs/encoding', name + '.js')).countTokens
  )
const root = fs.mkdtempSync(join(tmpdir(), 'turnsafe-compare-'))
const closers = []
const host = '127.0.0.1'
const nonce = () => randomBytes(24).toString('hex')
const json = { 'content-type': 'application/json' }
const seen = []
const digest = text => createHash('sha256').update(text).digest('hex')
const modes = ['turnsafe', 'combined']
async function listen(server, stop) {
  server.listen(0, host)
  await once(server, 'listening')
  closers.push(
    stop ??
      (() =>
        new Promise(resolve => {
          server.close(resolve)
          server.closeAllConnections()
        }))
  )
  return 'http://' + host + ':' + server.address().port
}
const record = http.createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  const raw = Buffer.concat(parts).toString('utf8')
  seen.push({ path: req.url, raw })
  const chat = req.url === '/v1/chat/completions'
  const response = chat
    ? { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 37 } }
    : { id: 'fixture', output: [], usage: { input_tokens: 37 } }
  if (!JSON.parse(raw).stream) return res.writeHead(200, json).end(JSON.stringify(response))
  const event = chat
    ? { choices: [{ delta: { content: 'ok' } }], usage: response.usage }
    : { type: 'response.completed', response }
  res
    .writeHead(200, { 'content-type': 'text/event-stream' })
    .end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n')
})
function client(url, auth, dir, gateway) {
  return {
    dir,
    async send(body, status = 200) {
      const path = body.messages ? '/v1/chat/completions' : '/v1/responses'
      seen.length = 0
      const response = await fetch(url + path, {
        method: 'POST',
        headers: { ...json, ...auth },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      })
      const text = await response.text()
      assert.equal(response.status, status, text.slice(0, 200))
      assert.equal(seen.length, status === 200 ? 1 : 0)
      if (status !== 200) return JSON.parse(text).error.code
      assert.equal(seen[0].path, path)
      if (gateway) {
        const row = gateway.snapshot().activity[0]
        assert.equal(row.history.standaloneFolding, true)
        const budget = row.history.budget
        assert.equal(budget.maxInputTokens, 230000)
        assert.equal(budget.estimatedInputTokens, estimateInputTokens(JSON.parse(seen[0].raw)))
        assert.equal(budget.nearLimit, budget.estimatedInputTokens >= 195500)
        assert.ok(budget.estimatedInputTokens <= 230000)
        assert.equal(row.reportedInputTokens, 37)
      }
      return seen[0].raw
    },
  }
}
async function standalone(upstream, keepTurns, create) {
  const dir = fs.mkdtempSync(join(root, 'standalone-'))
  const token = nonce()
  const server = create({
    token,
    upstreamApiKey: nonce(),
    upstream: new URL(upstream + '/v1/'),
    dataDir: dir,
    stateFile: join(dir, 'state.json'),
    logLevel: 'silent',
    maxBodyBytes: 64 * 1024 * 1024,
    maxErrorBytes: 4096,
    keepTurns,
    modelFoldChunk: 70,
    foldStyle: 'lossless',
    maxUserTurns: 0,
    rotateAfterRequests: 95,
    maxSessionRetries: 2,
    maxTransientRetries: 0,
    connectTimeoutMs: 5000,
    idleTimeoutMs: 10000,
    totalTimeoutMs: 15000,
  })
  return client(await listen(server), { 'x-turnsafe-key': token }, dir)
}
async function unified(upstream, keepTurns, mode) {
  const dir = fs.mkdtempSync(join(root, 'unified-'))
  const registry = openRegistry(dir)
  const edit = (op, data) => registry.edit(op, { ...data, revision: registry.revision })
  const { keyId } = edit('provider', { name: 'Loopback', baseUrl: upstream + '/v1', apiKey: nonce(), mode })
  edit('profile', {
    ...registry.view().profiles[0],
    keepTurns,
    foldStyle: 'lossless',
    standaloneFolding: true,
    inputLimitEnabled: true,
  })
  const { token } = edit('reveal', { id: keyId })
  // Read the saved policy back from disk to test a restart before resuming.
  const gateway = createGateway({
    registry: openRegistry(dir),
    dir,
    admin: nonce(),
    maxInputTokens: '',
    retry: { heartbeatMs: 0 },
  })
  return client(
    await listen(gateway.server, () => gateway.close()),
    { authorization: 'Bearer ' + token },
    dir,
    gateway
  )
}

const many = (count, fn) => Array.from({ length: count }, (_, i) => fn(i)).flat()
const user = content => ({ role: 'user', content })
const reply = (i, chat = false) => ({
  role: 'assistant',
  content: [{ type: chat ? 'text' : 'output_text', text: 'reply-' + i }],
})
const reason = i => ({
  type: 'reasoning',
  summary: [{ type: 'summary_text', text: 'summary-' + i }],
  encrypted_content: 'opaque-' + i,
})
const pair = (i, id = 'c' + i, output = 'result-' + i) => [
  { type: 'function_call', name: 'lookup', arguments: JSON.stringify({ i }), call_id: id },
  { type: 'function_call_output', call_id: id, output },
]
const schema = { name: 'lookup', parameters: { type: 'object', properties: { i: { type: 'number' } } } }
function body(key, items, chat = false, stream = false) {
  const rules = [
    { role: 'system', content: 'Keep citations' },
    { role: 'developer', content: 'Use original numbers' },
  ]
  const content = [...rules, user('Start'), ...items, user('Continue')]
  const base = { model: 'fixture', prompt_cache_key: key, stream }
  return chat
    ? { ...base, tools: [{ type: 'function', function: schema }], messages: content }
    : { ...base, instructions: 'Research this', tools: [{ type: 'function', ...schema }], input: content }
}
function shape(raw) {
  const request = JSON.parse(raw)
  const list = request.input ?? request.messages
  const count = type => list.filter(item => item.type === type).length
  const replies = list.filter(item => item.role === 'assistant')
  return {
    turns:
      replies.length +
      count('function_call') +
      replies.reduce((n, item) => n + (item.tool_calls?.length ?? 0), 0),
    reasoning: count('reasoning'),
    lists: count('mcp_list_tools'),
  }
}
function recover(dir, raw, expected) {
  const archive = join(dir, 'fold-archive')
  const owners = fs.readdirSync(archive)
  assert.equal(owners.length, 1)
  const folder = join(archive, owners[0])
  const manifests = fs.readdirSync(folder).filter(v => v.endsWith('.json'))
  assert.equal(manifests.length, 1)
  const read = file => {
    const src = fs.readFileSync(join(folder, file), 'utf8')
    assert.ok(file.endsWith(digest(src) + '.json'))
    return JSON.parse(src)
  }
  const manifest = read(manifests[0])
  const records = manifest.chunks.flatMap(hash => read('chunks/' + hash + '.json'))
  assert.equal(records.length, manifest.count)
  assert.ok(records.length > 0 && records.length % 2 === 0)
  const sent = JSON.parse(raw)
  const notice = sent.input.splice(3, 1)[0]
  assert.ok(notice.content[0].text.includes('archived ' + records.length + ' older folded items'))
  assert.deepEqual(
    records.map(r => r.index),
    many(records.length, i => i + 3)
  )
  // Check the cut is minimal by trying to keep one additional complete
  // pair, including the corresponding notice in the estimate.
  const less = structuredClone(sent)
  const count = records.length - 2
  notice.content[0].text = notice.content[0].text.replace('archived ' + records.length, 'archived ' + count)
  less.input.splice(3, 0, ...(count ? [notice] : []), ...records.slice(-2).map(r => r.item))
  assert.ok(estimateInputTokens(less) > 230000)
  sent.input.splice(3, 0, ...records.map(r => r.item))
  assert.equal(
    digest(JSON.stringify(sent)),
    digest(expected),
    'Full reconstruction must match the original standalone body'
  )
  return records.length
}

async function checkLimit(target, chat) {
  for (const n of [195499, 195500, 230000, 230001]) {
    const payload = body('threshold-' + n, [], chat)
    const prompt = (payload.input ?? payload.messages).at(-1)
    prompt.content = ''
    const extra = n - estimateInputTokens(payload)
    prompt.content = '1 '.repeat(Math.floor(extra / 2)) + (extra % 2 ? '1' : '')
    assert.equal(estimateInputTokens(payload), n)
    if (n > 230000) assert.equal(await target.send(payload, 413), 'input_token_limit_exceeded')
    else assert.equal(digest(await target.send(payload)), digest(JSON.stringify(payload)))
  }
  const labels = body('labels', [], chat)
  const prompt = (labels.input ?? labels.messages).at(-1)
  prompt.content = 'zep zeta '.repeat(75000)
  assert.equal(await target.send(labels, 413), 'input_token_limit_exceeded')
}

async function verify(upstream, keep) {
  const baseline = await standalone(upstream, keep, originalProxy)
  const targets = []
  for (const mode of modes) targets.push(await unified(upstream, keep, mode))
  if (patchedProxy) targets.push(await standalone(upstream, keep, patchedProxy))
  let exact = 0
  async function compare(payload, turns, reasoning = 0, lists = 0) {
    const reference = await baseline.send(payload)
    assert.deepEqual(shape(reference), { turns, reasoning, lists }, payload.prompt_cache_key)
    for (const target of targets) {
      const observed = await target.send(payload)
      assert.equal(
        digest(observed),
        digest(reference),
        'Body mismatch on ' + payload.prompt_cache_key + ' at ' + keep
      )
      exact++
    }
    if (shape(JSON.stringify(payload)).turns <= keep) assert.equal(reference, JSON.stringify(payload))
  }
  const counts = new Set([
    0,
    1,
    4,
    keep - 1,
    keep,
    keep + 1,
    79,
    80,
    81,
    99,
    100,
    101,
    105,
    106,
    120,
    123,
    146,
    189,
    200,
    400,
  ])
  for (const n of counts) {
    const expected = Math.min(keep, n)
    for (const chat of [false, true]) {
      await compare(
        body(
          'resume-' + chat + '-' + n,
          many(n, i => [user('Question ' + i), reply(i, chat)]),
          chat,
          n % 2 === 1
        ),
        expected
      )
    }
    await compare(
      body(
        'tools-' + n,
        many(n, i => pair(i)),
        false,
        n % 2 === 0
      ),
      expected
    )
    const native = n > keep ? keep / 2 : n
    await compare(
      body(
        'reason-' + n,
        many(n, i => [reason(i), reply(i)])
      ),
      native,
      native
    )
    await compare(
      body(
        'opaque-' + n,
        many(n, i => [{ ...reason(i), summary: [] }, ...pair(i)]),
        false,
        true
      ),
      native,
      native
    )
    await compare(
      body(
        'list-' + n,
        many(n, i => [{ type: 'mcp_list_tools', tools: [] }, ...pair(i)])
      ),
      native,
      0,
      native
    )
  }
  for (const n of [0, keep, keep + 1, 105, 160, 240]) {
    await compare(
      body(
        'same-chat',
        many(n, i => [user('Question ' + i), reply(i)])
      ),
      Math.min(keep, n)
    )
  }
  await compare(
    body(
      'only-users',
      many(120, i => user('Question ' + i))
    ),
    0
  )
  await compare(
    body(
      'reused',
      many(105, i => pair(i, i === 104 ? 'c0' : 'c' + i))
    ),
    keep
  )
  await compare(
    body(
      'sequential',
      many(105, i => pair(i, 'same'))
    ),
    keep
  )
  if (keep === 80) {
    for (const [total, native] of [
      [123, 37],
      [146, 31],
      [207, 32],
    ]) {
      const archive = many(total - native, i => [reason('old-' + i), ...pair(i)])
      const recent = [...many(80 - native, i => reason('latest-' + i)), ...many(native, i => reply(i))]
      await compare(body('distribution-' + total, [...archive, ...recent], false, true), native, 80 - native)
    }
  }
  console.log(
    'Budget',
    keep,
    'passed',
    exact,
    'exact HTTP body comparisons across',
    targets.length,
    'targets'
  )
  // Verify improved fidelity separately, including matching tool call IDs
  // when a Responses call also has a distinct item ID.
  const distinct = body(
    'item-and-call-id',
    many(105, i => {
      const [call, result] = pair(i)
      return [{ ...call, id: 'fc-' + i }, result]
    })
  )
  const original = await baseline.send(distinct)
  for (const target of targets) {
    const raw = await target.send(distinct)
    assert.deepEqual(shape(raw), shape(original))
    const { input } = JSON.parse(raw)
    for (let i = 0; i < 105 - keep; i++) {
      const start = 3 + 2 * i
      assert.ok(input[start].content[0].text.endsWith('lookup (c' + i + ')]\n' + JSON.stringify({ i })))
      assert.ok(input[start + 1].content[0].text.endsWith('(c' + i + ')]\nresult-' + i))
    }
    assert.deepEqual(input.slice(3 + (105 - keep) * 2), distinct.input.slice(3 + (105 - keep) * 2))
  }
  const strings = body(
    'strings',
    many(105, i => ({ role: 'assistant', content: 'answer-' + i + '!' })),
    true
  )
  const nested = body(
    'nested',
    many(35, i => [
      {
        role: 'assistant',
        content: null,
        tool_calls: [0, 1].map(j => ({
          id: 'c' + i + '-' + j,
          type: 'function',
          function: { name: 'lookup', arguments: '{}' },
        })),
      },
      ...[1, 0].map(j => ({
        role: 'tool',
        tool_call_id: 'c' + i + '-' + j,
        content: 'output-' + i + '-' + j,
      })),
    ]),
    true,
    true
  )
  for (const payload of [strings, nested]) {
    const expected = shape(await baseline.send(payload))
    for (const target of targets) {
      const raw = await target.send(payload)
      assert.deepEqual(shape(raw), expected)
      if (payload === strings) {
        for (let i = 0; i < 105; i++) assert.ok(raw.includes('answer-' + i + '!'))
      } else {
        const calls = new Set()
        for (const item of JSON.parse(raw).messages) {
          for (const call of item.tool_calls ?? []) calls.add(call.id)
          if (item.role === 'tool') assert.ok(calls.delete(item.tool_call_id))
        }
        assert.equal(calls.size, 0)
      }
    }
  }
  const large = body(
    'oversized',
    [
      ...many(100, i => pair(i, 'large' + i, 'verbatim-' + i + ' ' + '1 2 3 4 5 6 7 8 9 0 '.repeat(160))),
      ...many(keep / 2, i => [reason('kept-' + i), reply(i)]),
    ],
    false,
    true
  )
  const before = await baseline.send(large)
  const cost = raw => estimateInputTokens(JSON.parse(raw))
  assert.ok(cost(before) > 250000)
  let sent, omitted
  for (const target of targets) {
    await checkLimit(target, false)
    await checkLimit(target, true)
    const raw = await target.send(large)
    assert.ok(cost(raw) <= 230000 && cost(raw) >= 195500)
    assert.deepEqual(shape(raw), shape(before))
    const count = recover(target.dir, raw, before)
    if (sent) assert.equal(digest(sent), digest(raw))
    sent = raw
    omitted = count
    const blocked = body('protected', [])
    blocked.tools[0].description = '1 2 3 4 '.repeat(35000)
    assert.equal(await target.send(blocked, 413), 'input_token_limit_exceeded')
  }
  if (counters) {
    const actual = counters.map(count => count(sent))
    assert.ok(actual.every(n => n <= 230000))
    console.log('Offline o200k_base and cl100k_base counts of the final body', ...actual)
  }
  console.log(
    'Budget',
    keep,
    'also passed text and nested tool checks. Estimated',
    cost(before),
    '→',
    cost(sent),
    'with',
    omitted,
    'items recovered byte-for-byte. Protected overflow blocked locally.'
  )
}
try {
  const upstream = await listen(record)
  for (const keep of [80, 60]) await verify(upstream, keep)
} finally {
  for (const stop of closers.reverse()) await stop()
  fs.rmSync(root, { recursive: true, force: true })
}
