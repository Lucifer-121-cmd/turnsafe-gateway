import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runDemo, startDemo } from '../scripts/demo.mjs'
import { inferenceRequest, inferenceResult } from '../web/ui.js'
import { installMemoryTransport } from './memory.mjs'

// No real HTTP sockets, even when the other verification scripts opt in to TCP.
delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()
const json = { 'content-type': 'application/json' }

async function portal(demo) {
  const headers = { ...json, origin: demo.root, 'x-gateway': '1' }
  const response = await fetch(demo.root + '/portal/unlock', {
    headers, method: 'POST', body: JSON.stringify({ key: demo.link.split('#unlock=')[1] }),
  })
  assert.equal(response.status, 200)
  await response.text()
  headers.cookie = response.headers.get('set-cookie').split(';')[0]
  return async (action, data, status = 200) => {
    const response = await fetch(demo.root + '/portal/' + action, {
      headers, method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
    })
    assert.equal(response.status, status, action)
    return response.json()
  }
}

test('demo uses fresh loopback providers, exercises all three examples and leaves existing data alone', async t => {
  const parent = fs.mkdtempSync(join(tmpdir(), 'turnsafe-demo-test-'))
  const previous = process.env
  process.env = {
    ...previous, GATEWAY_DATA_DIR: parent, GATEWAY_PORT: '20570', TURNSAFE_MAX_INPUT_TOKENS: 'invalid',
    TURNSAFE_UPSTREAM: 'https://ignored.invalid/v1', TURNSAFE_UPSTREAM_API_KEY: 'ignored-test-value',
  }
  fs.writeFileSync(join(parent, 'config.json'), 'SENTINEL')
  t.after(() => {
    process.env = previous
    fs.rmSync(parent, { recursive: true, force: true })
  })
  const demo = await startDemo()
  t.after(demo.stop)
  assert.notEqual(demo.dir, parent)
  assert.ok(demo.link.startsWith(demo.root + '/portal#unlock='))
  assert.match(demo.root, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal((await fetch(demo.root + '/portal')).status, 200)
  assert.equal((await fetch(demo.root + '/portal/config')).status, 401)
  const api = await portal(demo)
  const config = await api('config')
  assert.equal(config.endpoint, demo.root + '/v1')
  assert.equal(config.port, Number(new URL(demo.root).port))
  assert.equal(config.routing.mode, 'failover')
  assert.equal(config.providers.length, 2)
  assert.equal(config.keys.length, 2)
  const urls = config.providers.map(p => p.baseUrl)
  for (const url of urls) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.equal(new Set([...urls, config.endpoint]).size, 3)
  const { totals, activity, routingStats } = await api('metrics')
  assert.deepEqual([totals.delivered, totals.failed, totals.folds, totals.spentUsd], [3, 1, 1, 0])
  assert.deepEqual([routingStats.failovers, routingStats.translations], [1, 1])
  const history = activity.find(row => row.model === 'demo-history').history
  assert.deepEqual([history.original, history.folded, history.forwarded], [120, 40, 80])
  const failure = activity.find(row => row.providerStatus === 503)
  const fallback = activity.find(row => row.failoverFrom === failure.providerId)
  assert.equal(failure.model, 'demo-failover')
  assert.equal(fallback.model, failure.model)
  assert.notEqual(failure.providerId, fallback.providerId)
  assert.equal(fallback.outcome, 'delivered')
  const translated = activity.find(row => row.model === 'demo-translation')
  assert.deepEqual([translated.clientProtocol, translated.upstreamProtocol], ['chat', 'responses'])
  assert.equal(translated.outcome, 'delivered')
  assert.doesNotMatch(JSON.stringify([config, activity]), /ignored-test-value|ignored\.invalid|Reviewed note/)
  await Promise.all([demo.stop(), demo.stop()])
  assert.equal(fs.existsSync(demo.dir), false)
  for (const url of [...urls, demo.root]) await assert.rejects(fetch(url), { code: 'ECONNREFUSED' })
  assert.deepEqual(fs.readdirSync(parent), ['config.json'])
  assert.equal(fs.readFileSync(join(parent, 'config.json'), 'utf8'), 'SENTINEL')
})

test('portal catalog and setup checks stay on the two built-in providers', async t => {
  const demo = await startDemo()
  t.after(demo.stop)
  const api = await portal(demo)
  const { providers, revision, keys } = await api('config')
  for (const provider of providers) {
    const catalog = await api('test', { ...provider, revision })
    assert.equal(catalog.kind, 'catalog')
    assert.ok(catalog.models.includes(provider.model))
  }
  const provider = providers[0]
  for (const action of ['test', 'provider']) {
    for (const change of [{ baseUrl: 'https://outside.invalid/v1' }, { apiKey: 'synthetic-substitution' }]) {
      const refusal = await api(action, { ...provider, ...change, revision }, 400)
      assert.match(refusal.error.message, /local mock providers/)
    }
  }
  assert.deepEqual((await api('config')).providers, providers)
  const { token } = await api('reveal', { id: keys[0].id, revision })
  for (const endpoint of ['responses', 'chat/completions', 'messages', 'google']) {
    const { path, body } = inferenceRequest(endpoint, provider.model, 'Reply with OK.')
    const response = await fetch(demo.root + path, {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + token }, body: JSON.stringify(body),
    })
    const text = await response.text()
    assert.equal(inferenceResult(response.ok, endpoint, text).done, true, endpoint)
  }
})

test('the foreground demo exits on Ctrl+C, closes all listeners and removes its temporary registry', async t => {
  const signals = new EventEmitter()
  const directories = t.mock.method(fs, 'mkdtempSync')
  const lines = []
  await runDemo({ signals, write(line) {
    lines.push(line)
    if (line.includes('#unlock=')) queueMicrotask(() => signals.emit('SIGINT'))
  } })
  const link = lines.at(-1)
  assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/portal#unlock=[a-f0-9]{48}$/)
  assert.match(lines.join(' '), /15 minutes/)
  assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0)
  assert.equal(directories.mock.callCount(), 1)
  assert.equal(fs.existsSync(directories.mock.calls[0].result), false)
  await assert.rejects(fetch(new URL(link).origin), { code: 'ECONNREFUSED' })
})

test('failed seeding closes all three listeners and removes the temporary data', async t => {
  const directories = t.mock.method(fs, 'mkdtempSync')
  const listen = t.mock.method(http.Server.prototype, 'listen')
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 503 }))
  await assert.rejects(startDemo(), /HTTP 503/)
  assert.equal(fs.existsSync(directories.mock.calls[0].result), false)
  assert.equal(listen.mock.callCount(), 3)
  globalThis.fetch.mock.restore()
  for (const { this: server } of listen.mock.calls) {
    await assert.rejects(fetch('http://127.0.0.1:' + server.address().port), { code: 'ECONNREFUSED' })
  }
})

test('the idle demo expires automatically after 15 minutes', async t => {
  const realTimer = setTimeout
  let expire
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 15 * 60 * 1000) expire ??= callback
    return realTimer(callback, ms, ...args)
  })
  const signals = new EventEmitter()
  let root
  await runDemo({ signals, write(line) {
    if (!line.includes('#unlock=')) return
    root = new URL(line).origin
    assert.equal(typeof expire, 'function')
    queueMicrotask(expire)
  } })
  assert.ok(root)
  await assert.rejects(fetch(root), { code: 'ECONNREFUSED' })
  assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0)
})

test('a termination signal during startup cancels seeding without printing the portal link', async t => {
  const signals = new EventEmitter()
  const directories = t.mock.method(fs, 'mkdtempSync')
  const printed = []
  const pending = runDemo({ signals, write: line => printed.push(line) })
  signals.emit('SIGTERM')
  await pending
  assert.deepEqual(printed, [])
  assert.equal(fs.existsSync(directories.mock.calls[0].result), false)
  assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0)
})

test('the foreground demo keeps loopback direct when Node uses environment proxies', async t => {
  const signals = new EventEmitter()
  const options = http.globalAgent.options
  const previous = options.proxyEnv
  const configure = http.setGlobalProxyFromEnv
  const proxy = { HTTP_PROXY: 'http://mock.invalid:8080', NO_PROXY: 'example.invalid' }
  let restored = false
  options.proxyEnv = proxy
  http.setGlobalProxyFromEnv = settings => {
    assert.equal(settings.NO_PROXY, 'example.invalid,127.0.0.1')
    assert.equal(settings.no_proxy, settings.NO_PROXY)
    return () => { restored = true }
  }
  t.after(() => {
    options.proxyEnv = previous
    http.setGlobalProxyFromEnv = configure
  })
  await runDemo({ signals, write(line) {
    if (line.includes('#unlock=')) signals.emit('SIGTERM')
  } })
  assert.equal(restored, true)
  assert.equal(proxy.NO_PROXY, 'example.invalid')
})
