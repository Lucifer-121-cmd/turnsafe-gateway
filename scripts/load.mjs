// Separate HTTPS loopback load test. OpenSSL creates one temporary fixture
// certificate. The trust change applies only to the child Node process.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { createGateway } from '../src/server.mjs'
import { openRegistry } from '../src/registry.mjs'
import { newToken } from '../src/storage.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

// Each pair uses the same history shape. A turn has one reasoning item and
// either one assistant reply or a call with its result. Every fourth turn calls a tool.
function history(id, turns) {
  const input = []
  for (let n = 0; n < turns; n++) {
    input.push(
      { role: 'user', content: 'u' + n },
      {
        type: 'reasoning',
        encrypted_content: id + '-opaque-' + n,
        summary: n % 2 ? [] : [{ type: 'summary_text', text: id + '-summary-' + n }],
      }
    )
    if (n % 4 === 3)
      input.push(
        { type: 'function_call', call_id: 'c' + n, name: 'example', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c' + n, output: 'result ' + n }
      )
    else input.push({ role: 'assistant', content: n ? 'a' + n : id + '-old-marker' })
  }
  input.push({ role: 'user', content: 'continue' })
  return input
}

// Exercise one JSON and one streaming retry per eight request pairs.
const retryOnce = i => i % 8 === 0 || i % 8 === 5
const turnCount = i => 110 + (i % 37)

async function run(dir) {
  const seen = new Map()
  const json = { 'content-type': 'application/json' }
  const upstream = https.createServer(
    { key: fs.readFileSync(join(dir, 'fixture.key')), cert: fs.readFileSync(join(dir, 'fixture.crt')) },
    async (req, res) => {
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      const raw = Buffer.concat(parts)
      const body = JSON.parse(raw)
      const id = body.session_id
      const [style, index] = id.split('-')
      const standalone = style === 'standalone'
      const turns = turnCount(Number(index))
      const kept = standalone ? 40 : 80
      assert.equal(req.headers.authorization, 'Bearer isolated-https-fixture')
      assert.equal(req.url, '/api/v1/responses')
      assert.equal(body.input.filter(item => item.role === 'assistant').length, kept * 0.75)
      assert.equal(body.input.filter(item => item.type === 'function_call').length, kept / 4)
      assert.equal(body.input.filter(item => item.type === 'function_call_output').length, kept / 4)
      const original = history(id, turns)
      const reasoning = original.filter(item => item.type === 'reasoning')
      assert.deepEqual(
        body.input.filter(item => item.type === 'reasoning'),
        standalone ? reasoning.slice(-kept) : reasoning
      )
      // The complete recent suffix, including tool result IDs, must survive unchanged.
      const recent = original.indexOf(reasoning.at(-kept))
      assert.deepEqual(body.input.slice(recent), original.slice(recent))
      if (standalone) assert.doesNotMatch(JSON.stringify(body.input.slice(0, recent)), /-opaque-/)
      assert.ok(raw.includes(id + '-summary-0'))
      assert.ok(raw.includes(id + '-old-marker'))
      const row = seen.get(id) ?? { count: 0, raw }
      assert.ok(row.raw.equals(raw), 'Replay changed the prepared payload')
      row.count++
      seen.set(id, row)
      if (row.count === 1 && retryOnce(Number(index)))
        return res.writeHead(503, json).end('{"error":{"code":"server_error"}}')
      await wait(3)
      const text = 'ok-' + id
      const result = {
        id: 'resp_' + id,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 101, output_tokens: 4 },
      }
      if (!body.stream) return res.writeHead(200, json).end(JSON.stringify(result))
      const data = value => 'data: ' + JSON.stringify(value) + '\n\n'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(data({ type: 'response.output_text.delta', delta: text }))
      res.end(data({ type: 'response.completed', response: result }))
    }
  )
  let service
  try {
    const port = await listen(upstream)
    const registry = openRegistry(join(dir, 'data'))
    const added = registry.edit('provider', {
      revision: 0,
      name: 'Local TLS fixture',
      baseUrl: 'https://127.0.0.1:' + port + '/api/v1',
      apiKey: 'isolated-https-fixture',
      reasoningPolicy: 'auto',
      mode: 'combined',
    })
    const standalone = registry.edit('profile', {
      revision: registry.revision,
      providerId: added.providerId,
      name: 'Standalone TurnSafe',
      mode: 'combined',
      standaloneFolding: true,
    })
    const pin = (name, profileId) => {
      const { keyId } = registry.edit('key', { name, profileId, revision: registry.revision })
      return registry.edit('reveal', { id: keyId, revision: registry.revision }).token
    }
    const tokens = { auto: pin('Auto', added.profileId), standalone: pin('Standalone', standalone.profileId) }
    service = createGateway({
      registry,
      dir: join(dir, 'data'),
      admin: newToken(),
      maxInputTokens: '',
      retry: { baseDelayMs: 4, maxDelayMs: 4, heartbeatMs: 0 },
      graceMs: 1500,
    })
    await listen(service.server)
    const address = service.endpoint() + '/responses'
    const request = async (style, i) => {
      const id = style + '-' + i
      const input = history(id, turnCount(i))
      const r = await fetch(address, {
        method: 'POST',
        headers: { ...json, authorization: 'Bearer ' + tokens[style] },
        body: JSON.stringify({ model: 'test', input, session_id: id, stream: !!(i % 2) }),
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      })
      assert.equal(r.status, 200)
      const body = await r.text()
      assert.ok(body.includes('ok-' + id + '"'))
      if (i % 2) assert.match(body, /response.completed/)
      assert.equal(seen.get(id).count, retryOnce(i) ? 2 : 1)
    }
    const count = 288,
      concurrency = 8
    for (let i = 0; i < count / 2; i += concurrency / 2) {
      const pairs = Array.from({ length: concurrency / 2 }, (_, j) => i + j)
      await Promise.all(pairs.flatMap(n => [request('auto', n), request('standalone', n)]))
    }
    for (const [style, token] of Object.entries(tokens)) {
      const result = await fetch(new URL('/stats', address), {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      })
      assert.equal(result.status, 200)
      const { totals, activity } = await result.json()
      assert.equal(totals.delivered, count / 2)
      assert.equal(totals.folds, count / 2)
      assert.equal(totals.retries, 36)
      assert.ok(
        activity.length > 0 &&
          activity.every(row => row.history.standaloneFolding === (style === 'standalone'))
      )
    }
    const m = service.snapshot()
    assert.equal(m.inflight, 0)
    assert.equal(m.totals.requests, count)
    assert.equal(m.totals.attempts, 360)
    assert.equal(m.totals.retries, 72)
    assert.equal(m.totals.delivered, count)
    assert.equal(m.totals.folds, count)
    assert.equal(m.activity.length, 250)
    assert.equal(m.sessions.length, 100)
    assert.equal(seen.size, count)
    for (const row of m.activity) {
      const h = row.history
      const useStandalone = row.profileId === standalone.profileId
      assert.ok(row.usage && row.tries <= 2)
      assert.equal(h.standaloneFolding, useStandalone)
      assert.equal(h.forwarded, useStandalone ? 40 : 80)
      assert.equal(h.reasoning.received, h.original)
      assert.equal(h.reasoning.kept, useStandalone ? 40 : h.original)
      assert.equal(h.reasoning.olderKept, useStandalone ? 0 : h.original - 80)
    }
    assert.doesNotMatch(JSON.stringify(m), /-old-marker|-summary-|-opaque-/)
    console.log(
      'Local TLS passed. 144 Auto and 144 Standalone deliveries across 8 concurrent clients, 72 retries, 288 history folds and no outstanding calls.'
    )
  } finally {
    await service?.close()
    upstream.closeAllConnections()
    upstream.close()
  }
}

if (process.argv[2] === '--fixture') await run(process.argv[3])
else {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ug-tls-'))
  const cert = join(dir, 'fixture.crt')
  try {
    const setup = spawnSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'fixture.key'),
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { timeout: 20000 }
    )
    if (setup.status !== 0) throw Error('A local OpenSSL installation with req -addext is required.')
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture', dir], {
      timeout: 60000,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: cert,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        NODE_TLS_REJECT_UNAUTHORIZED: '1',
      },
    })
    if (result.status !== 0) throw result.error ?? Error('Local TLS load check failed.')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
