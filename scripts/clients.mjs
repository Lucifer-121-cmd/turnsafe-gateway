// Optional direct client smoke test. Both upstream and gateway are temporary
// loopback fixtures. No user HOME, account, project, client key or session is used.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { newToken } from '../src/storage.mjs'

const requested = process.argv.slice(2)
const longHistory = requested.includes('--history')
const largeResume = requested.includes('--large-resume')
const resume = largeResume || requested.includes('--resume')
const targets = resume ? [] : longHistory ? ['codex'] : requested.length ? requested : ['codex', 'claude']
assert.ok(!(longHistory || resume) || requested.length === 1, 'Use one fixture option at a time.')
assert.ok(targets.every(name => ['codex', 'claude'].includes(name)), 'Choose codex, claude, or both.')
const run = promisify(execFile)
const dir = fs.mkdtempSync(join(tmpdir(), 'gateway-direct-'))
const work = join(dir, 'empty-workspace')
const home = join(dir, 'empty-home')
const codexHome = join(home, '.codex')
const claudeHome = join(home, '.claude')
const data = join(dir, 'gateway')
for (const folder of [work, home, codexHome, claudeHome, data]) fs.mkdirSync(folder, { mode: 0o700 })
const apiKey = newToken()
const registry = openRegistry(data)
const admin = newToken()
const gateway = createGateway({ registry, dir: data, admin, maxInputTokens: 230000, codexHome })
const message = 'LOCAL_FIXTURE_' + randomUUID().replaceAll('-', '').slice(0, 12)
// In the optional long test the installed CLI repeatedly reads one tiny,
// generated image. The mock never asks the client to run shell commands.
const rounds = 120
const imagePath = join(work, 'fixture.png')
if (longHistory) fs.writeFileSync(imagePath, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
// A direct mock response can seed an old chat without copying any real
// conversation or touching the user's session files. The first gateway
// request on resume must carry the history above the old 32 MiB boundary.
const opaque = largeResume ? 'A'.repeat(320 * 1024) : ''
const seedTurns = 148
const historySamples = []
const hits = []
const mock = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const url = req.url.split('?')[0]
  if (req.method === 'GET' && url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"gateway-fixture"}]}')
    return
  }
  if (!['/v1/messages', '/v1/responses', '/v1/chat/completions'].includes(url)) {
    res.writeHead(404).end()
    return
  }
  const body = JSON.parse(Buffer.concat(chunks))
  const tools = [body.tools, ...(Array.isArray(body.input) ?
    body.input.filter(row => row.type === 'additional_tools').map(row => row.tools) : [])]
  hits.push({ url, model: body.model, stream: body.stream,
    ...(largeResume && {
      opaque: body.input.filter(item => item.type === 'reasoning' && item.encrypted_content === opaque).length,
      oldest: body.input.some(item => Array.isArray(item.content) &&
        item.content.some(part => part.text?.includes('synthetic reply 0'))),
    }),
    spawnOff: !JSON.stringify(tools).includes('spawn_agent'),
    hasReply: resume && body.input.some(item => Array.isArray(item.content) &&
      item.content.some(part => part.text?.includes(message))),
    auth: req.headers.authorization === 'Bearer ' + apiKey || req.headers['x-api-key'] === apiKey })
  const frame = data => (data.type ? 'event: ' + data.type + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n'
  const id = 'resp_fixture_' + hits.length
  const model = body.model
  const usage = { input_tokens: 27, output_tokens: 6 }
  const events = []
  let json
  if (longHistory) {
    const items = Array.isArray(body.input) ? body.input : []
    const calls = items.filter(i => i.type === 'function_call')
    const results = items.filter(i => i.type === 'function_call_output')
    const media = items.flatMap(i => Array.isArray(i.content) ? i.content : Array.isArray(i.output) ? i.output : [])
      .filter(part => part.type === 'input_image' && part.image_url?.startsWith('data:image/'))
    const quoted = items.filter(i => i.role === 'user' && Array.isArray(i.content) &&
      i.content.some(part => part.text?.includes('[earlier tool call: view_image')))
    historySamples.push({ calls: calls.length, outputs: results.length, media: media.length, quoted: quoted.length,
      paired: calls.every((item, i) => item.call_id === results[i]?.call_id) })
  }
  if (longHistory && hits.length <= rounds) {
    const n = hits.length
    if (!body.tools?.some(tool => tool.type === 'function' && tool.name === 'view_image')) {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"This local test requires view_image."}}')
      return
    }
    const item = { id: 'fc_local_' + n, type: 'function_call', call_id: 'call_local_' + n, name: 'view_image',
      arguments: JSON.stringify({ path: imagePath }), status: 'completed' }
    json = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model,
      status: 'completed', output: [item], usage: { ...usage, total_tokens: 33 } }
    const fields = { output_index: 0, item_id: item.id }
    events.push({ type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', ...fields, delta: item.arguments },
      { type: 'response.function_call_arguments.done', ...fields, name: item.name, arguments: item.arguments },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: json })
    events.forEach((event, index) => { event.sequence_number = index })
  } else if (url.endsWith('/messages')) {
    const part = { type: 'text', text: message }
    json = { id, type: 'message', role: 'assistant', model, content: [part], stop_reason: 'end_turn', stop_sequence: null, usage }
    events.push({ type: 'message_start', message: { ...json, content: [], stop_reason: null, usage: { input_tokens: 27, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: message } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
      { type: 'message_stop' })
  } else if (url.endsWith('/responses')) {
    const part = { type: 'output_text', text: message, annotations: [], logprobs: [] }
    const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [part] }
    json = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model,
      status: 'completed', output: [item], usage: { ...usage, total_tokens: 33 } }
    const prefix = []
    if (largeResume && hits.length === 1) {
      for (let n = 0; n < seedTurns; n++) {
        prefix.push({ type: 'reasoning', id: 'rs_fixture_' + n, summary: [], encrypted_content: opaque })
        if (n + 1 < seedTurns) prefix.push({ ...item, id: 'msg_' + n, phase: 'commentary',
          content: [{ ...part, text: 'synthetic reply ' + n }] })
      }
    }
    const spec = { output_index: prefix.length, item_id: item.id, content_index: 0 }
    events.push({ type: 'response.created', response: { ...json, status: 'in_progress', output: [], usage: null } },
      ...prefix.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.output_item.added', output_index: prefix.length, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.content_part.added', ...spec, part: { ...part, text: '' } },
      { type: 'response.output_text.delta', ...spec, delta: message },
      { type: 'response.output_text.done', ...spec, text: message },
      { type: 'response.content_part.done', ...spec, part },
      { type: 'response.output_item.done', output_index: prefix.length, item },
      { type: 'response.completed', response: json })
    events.forEach((event, index) => { event.sequence_number = index })
  } else {
    const head = { id, model, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000) }
    const usage = { prompt_tokens: 27, completion_tokens: 6, total_tokens: 33 }
    const value = { role: 'assistant', content: message }
    json = { ...head, object: 'chat.completion', choices: [{ index: 0, message: value, finish_reason: 'stop' }], usage }
    events.push({ ...head, choices: [{ index: 0, delta: value, finish_reason: null }] },
      { ...head, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })
  }
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(frame).join('') + (url.endsWith('/completions') ? 'data: [DONE]\n\n' : ''))
  } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json))
})
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
const edit = (op, body) => registry.edit(op, { revision: registry.revision, ...body })
try {
  const origin = await listen(gateway.server)
  const provider = await listen(mock)
  const headers = { origin, 'content-type': 'application/json', 'x-gateway': '1' }
  async function portal(action, input) {
    const response = await fetch(origin + '/portal/' + action, { method: 'POST', headers,
      body: JSON.stringify(input), redirect: 'error', signal: AbortSignal.timeout(5000) })
    const data = await response.json()
    assert.equal(response.status, 200, data.error?.message || action)
    if (response.headers.has('set-cookie')) headers.cookie = response.headers.get('set-cookie').split(';')[0]
    return data
  }
  await portal('unlock', { key: admin })
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost', DO_NOT_TRACK: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    ANTHROPIC_BASE_URL: origin, TERM: 'dumb', NO_COLOR: '1', CI: '1',
  }
  fs.writeFileSync(join(codexHome, 'config.toml'), [
    'model = "previous-model"', 'model_provider = "loopback"', 'model_context_window = 16384',
    'model_auto_compact_token_limit = 12000', 'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false', '[model_providers.loopback]', 'name = "Gateway fixture"',
    'base_url = "' + origin + '/v1"', 'wire_api = "responses"', 'env_key = "FIXTURE_KEY"',
    'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false', '',
  ].join('\n'), { mode: 0o600 })
  if (resume) {
    // Start a disposable chat on a direct custom provider. Apply the gateway
    // and resume by ID with the same provider name. Do not invoke any tools.
    const file = join(codexHome, 'config.toml')
    fs.writeFileSync(file, [
      'model = "gpt-6.3-astra"', 'model_provider = "custom"', 'check_for_update_on_startup = false',
      '[analytics]', 'enabled = false', '[agents]', 'max_threads = 7', '[features]', 'multi_agent_v2 = true',
      '[model_providers.custom]', 'name = "Fixture before applying"', 'base_url = "' + provider + '/v1"',
      'experimental_bearer_token = "' + apiKey + '"', 'wire_api = "responses"', 'requires_openai_auth = false',
      'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0', '',
    ].join('\n'))
    const { keyId, profileId, providerId } = edit('provider', {
      name: 'Temporary Codex', model: 'gpt-6.3-astra', baseUrl: provider + '/v1', apiKey, protocol: 'responses', mode: 'combined',
      modelMap: { 'gpt-6.3-astra': 'gateway-fixture' }, maxAttempts: 1,
    })
    async function prompt(id) {
      const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--web-search', 'disabled',
        '--color', 'never', '--json', ...(id ? ['resume', id] : ['--no-read-memories']),
        'A local check. Reply briefly without tools.']
      const pending = run('codex', args, { cwd: work, env, timeout: largeResume ? 90000 : 25000 })
      pending.child.stdin.end()
      const { stdout } = await pending.catch(error => {
        const detail = String(error.stderr + '\n' + error.stdout).replaceAll(apiKey, '[redacted]')
          .replaceAll(/[a-f0-9]{48}/g, '[redacted]').slice(-900)
        throw Error('Isolated Codex resume failed. Exit ' + error.code + ' · ' + detail)
      })
      const events = stdout.trim().split('\n').map(line => JSON.parse(line))
      assert.ok(stdout.includes(message), 'CLI missed the local fixture reply.')
      const thread = events.find(event => event.type === 'thread.started')?.thread_id
      assert.ok(thread && (!id || id === thread), 'Expected the same resumed thread.')
      assert.ok(hits.at(-1).auth, 'Mock provider key was not used.')
      return thread
    }
    const configure = async count => {
      edit('profile', { id: profileId, providerId, name: 'Temporary Codex', codexSubagents: count })
      const params = { revision: registry.revision, keyId }
      const preview = await portal('codex-preview', params)
      assert.equal(preview.limit, count)
      const result = await portal('codex-apply', { ...params, receipt: preview.receipt })
      assert.ok(result.applied && result.backup)
      const saved = fs.readFileSync(file, 'utf8')
      assert.ok(saved.includes('model_provider = "custom"') && !saved.includes(apiKey))
    }
    const id = await prompt()
    assert.equal(hits.at(-1).spawnOff, false)
    await configure(0)
    await prompt(id)
    if (largeResume) {
      const [row] = gateway.snapshot().activity
      console.log('Large resume through Codex ·', row?.requestBytes, 'bytes,', row?.history?.original,
        'turns,', row?.history?.forwarded, 'native,', hits.at(-1).opaque, 'synthetic reasoning items.')
      assert.ok(row.requestBytes > 32 * 1024 * 1024)
      assert.equal(row.outcome, 'delivered')
      assert.equal(row.tries, 1)
      assert.equal(row.history.original, seedTurns)
      assert.equal(row.history.forwarded, 76)
      assert.ok(row.history.budget.estimatedInputTokens > 230000)
      assert.equal(row.history.budget.maxInputTokens, null)
      assert.equal(row.history.budget.evictedItems, 0)
      assert.equal(hits.at(-1).opaque, seedTurns)
      assert.ok(hits.at(-1).oldest)
      assert.equal(fs.existsSync(join(data, 'fold-archive')), false)
    }
    assert.ok(hits.at(-1).hasReply && hits.at(-1).model === 'gateway-fixture')
    console.log('Existing custom chat resumed by ID via the gateway with its prior reply.',
      hits.at(-1).spawnOff ? 'Spawn declaration absent.' : 'The old tool declaration was retained on resume.')
    await prompt()
    assert.equal(hits.at(-1).spawnOff, true)
    await configure(1)
    await prompt()
    assert.equal(hits.at(-1).spawnOff, false)
    assert.equal(gateway.snapshot().totals.delivered, 3)
    console.log('New Codex chats checked at Off and one child. No subagent spawned.')
  }
  for (const client of targets) for (const path of (longHistory ? ['direct'] : ['direct', 'fixed', 'single'])) {
    const translated = path !== 'direct'
    const direct = client === 'codex'
    const protocol = translated ? (direct ? 'chat' : 'responses') : (direct ? 'responses' : 'anthropic')
    const pre = hits.length
    const { keyId } = edit('provider', {
      name: 'Synthetic ' + client + ' ' + protocol, baseUrl: provider + '/v1', apiKey, protocol, mode: 'combined',
      ...(path === 'single' && { protocol: 'native', translateAll: true,
        endpoints: [direct ? 'chat/completions' : 'responses'] }),
      model: direct ? 'gpt-5.4' : 'claude-sonnet-4-6', maxAttempts: 1, modelMap: direct ? { 'gpt-5.4': 'gateway-fixture' } : {},
      ...(longHistory && { foldStrategy: 'windowed', keepTurns: 80, retainTurns: 56, foldCache: true }),
    })
    const { token } = edit('reveal', { id: keyId })
    if (direct) {
      const selection = { keyId, revision: registry.revision }
      const preview = await portal('codex-preview', selection)
      assert.ok(preview.changed && preview.limit === 0)
      const result = await portal('codex-apply', { ...selection, receipt: preview.receipt })
      assert.ok(result.applied && result.backup)
      assert.ok(!JSON.stringify([preview, result]).includes(token))
      const config = fs.readFileSync(join(codexHome, 'config.toml'), 'utf8')
      assert.ok(config.includes('model_provider = "custom"') && config.includes(token) && !config.includes(apiKey))
      assert.ok(config.includes('model = "gpt-5.4"') && config.includes('model_context_window = 1000000'))
      assert.ok(config.includes('model_auto_compact_token_limit = 950000'))
    }
    const prompt = longHistory ? 'Read the generated fixture.png using view_image for the local history check. Do not run commands.'
      : 'Respond with a single word. Do not use tools.'
    const args = direct ? ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
      ...(path === 'single' ? [] : ['--web-search', 'disabled']), '--no-read-memories', '--color', 'never', prompt]
      : ['--bare', '--print', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--model', 'claude-sonnet-4-6', prompt]
    const opts = { cwd: work, timeout: longHistory ? 180000 : 35000, maxBuffer: 1024 * 1024,
      env: { ...env, ...(direct ? {} : { ANTHROPIC_API_KEY: token }) } }
    const version = (await run(client, ['--version'], opts)).stdout.trim()
    let result
    try {
      const pending = run(client, args, opts)
      pending.child.stdin.end()
      result = await pending
    } catch (error) {
      const diagnostic = String(error.stderr || error.stdout || error.code || 'unknown error')
        .replaceAll(token, '[redacted]').replaceAll(apiKey, '[redacted]').slice(-1000)
      throw new Error(client + ' local fixture failed. ' + diagnostic.slice(-340))
    }
    assert.ok(result.stdout.includes(message), 'Client must receive the unique mock reply.')
    const sent = hits.slice(pre)
    assert.ok(sent.length && sent.every(h => h.auth && h.url === ({ responses: '/v1/responses', anthropic: '/v1/messages', chat: '/v1/chat/completions' })[protocol]))
    if (direct) {
      assert.equal(sent.at(-1).model, 'gateway-fixture')
      assert.ok(sent.every(h => h.spawnOff), 'Codex exposed spawn tools while disabled.')
    }
    const row = gateway.snapshot().activity.find(r => r.keyId === keyId && r.outcome === 'delivered')
    assert.equal(!!row?.translated, translated)
    assert.equal(row?.mode, 'combined')
    assert.equal(row?.usage?.source, 'provider')
    assert.equal(row?.usage?.input, 27)
    assert.equal(row?.usage?.output, 6)
    if (longHistory) {
      assert.equal(sent.length, rounds + 1)
      const { activity, totals } = gateway.snapshot()
      assert.equal(totals.delivered, rounds + 1)
      assert.equal(totals.folds, rounds - 80)
      assert.equal(totals.retries, 0)
      assert.equal(totals.failed, 0)
      for (const [n, sample] of historySamples.entries()) {
        const quoted = n <= 80 ? 0 : n <= 105 ? 25 : 50
        assert.deepEqual(sample, { calls: n - quoted, outputs: n - quoted, media: n, quoted, paired: true },
          'Unexpected tool records at step ' + n)
        const h = activity[rounds - n].history
        assert.equal(h.original, n)
        assert.equal(h.forwarded, n - quoted)
        assert.equal(h.budget.evictedItems, 0)
      }
      console.log('Local tool history passed · 120 image reads, 121 requests, 40 folded requests, 50 quoted pairs and 70 native pairs on the final request.')
    } else assert.equal(row?.history?.original, 0)
    console.log(version, 'passed', path, sent.at(-1).url, sent.at(-1).stream ? 'SSE' : 'JSON', '· synthetic reply and usage confirmed')
  }
} finally {
  await gateway.close()
  mock.closeAllConnections()
  mock.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
