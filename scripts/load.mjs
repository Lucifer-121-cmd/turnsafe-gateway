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
      assert.equal(req.headers.authorization, 'Bearer isolated-https-fixture')
      assert.equal(req.url, '/api/v1/responses')
      assert.equal(body.input.filter(item => item.role === 'assistant').length, 80)
      assert.deepEqual(
        body.input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content),
        [id + '-opaque-old', id + '-opaque-new']
      )
      assert.ok(raw.includes(id + '-old-marker'))
      const row = seen.get(id) ?? { count: 0, raw }
      assert.ok(row.raw.equals(raw), 'Replay changed the prepared payload')
      row.count++
      seen.set(id, row)
      if (row.count === 1 && Number(id.split('-')[1]) % 4 === 0)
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
      mode: 'combined',
    })
    const { token } = registry.edit('reveal', { id: added.keyId, revision: registry.revision })
    service = createGateway({
      registry,
      dir: join(dir, 'data'),
      admin: newToken(),
      retry: { baseDelayMs: 4, maxDelayMs: 4, heartbeatMs: 0 },
      graceMs: 1500,
    })
    await listen(service.server)
    const address = service.endpoint() + '/responses'
    const request = async i => {
      const id = 'load-' + i
      const input = Array.from({ length: 110 + (i % 37) }, (_, n) => [
        { role: 'user', content: 'u' + n },
        ...(n === 0 || n === 100
          ? [{ type: 'reasoning', encrypted_content: id + (n ? '-opaque-new' : '-opaque-old'), summary: [] }]
          : []),
        { role: 'assistant', content: n ? 'a' + n : id + '-old-marker' },
      ]).flat()
      const r = await fetch(address, {
        method: 'POST',
        headers: { ...json, authorization: 'Bearer ' + token },
        body: JSON.stringify({ model: 'test', input, session_id: id, stream: !!(i % 2) }),
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      })
      assert.equal(r.status, 200)
      const body = await r.text()
      assert.ok(body.includes('ok-' + id + '"'))
      if (i % 2) assert.match(body, /response.completed/)
      assert.equal(seen.get(id).count, i % 4 === 0 ? 2 : 1)
    }
    const count = 288,
      concurrency = 8
    for (let i = 0; i < count; i += concurrency)
      await Promise.all(Array.from({ length: concurrency }, (_, j) => request(i + j)))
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
    assert.ok(m.activity.every(r => r.history.forwarded === 80 && r.usage && r.tries <= 2))
    assert.ok(!JSON.stringify(m).includes('-old-marker'))
    assert.ok(m.activity.every(r => r.history.reasoning.kept === 2 && r.history.reasoning.olderKept === 1))
    assert.ok(!JSON.stringify(m).includes('-opaque-'))
    console.log(
      'Local TLS passed. 288 deliveries across 8 concurrent clients, 72 retries, 288 history folds and no outstanding calls.'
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
