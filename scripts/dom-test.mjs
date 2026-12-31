// Optional DOM integration suite. Use a locally installed jsdom, separate
// from the dependency-free app. All requests run against in-memory servers.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { installMemoryTransport } from '../test/memory.mjs'

let JSDOM
try {
  ;({ JSDOM } = createRequire(import.meta.url)(process.env.JSDOM_PATH || 'jsdom'))
} catch {
  throw Error('Set JSDOM_PATH to a local jsdom installation to run the optional DOM checks.')
}
delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()
const localFetch = globalThis.fetch
const dir = fs.mkdtempSync(join(tmpdir(), 'gateway-dom-'))
const registry = openRegistry(dir)
const admin = 'portal-secret-fixture-'.repeat(2)
const app = createGateway({ registry, dir, admin, graceMs: 200, maxInputTokens: '' })
const attempts = []
const upstream = http.createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  attempts.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(parts).toString() })
  if (req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"demo-model"}]}')
  } else {
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed"}\n\n'
      )
  }
})
async function listen(s) {
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  return 'http://127.0.0.1:' + s.address().port
}
const base = await listen(upstream)
const root = await listen(app.server)
const html = await (await localFetch(root + '/portal')).text()
const dom = new JSDOM(html, { url: root + '/portal#unlock=' + admin, pretendToBeVisual: true })
const { window } = dom
const nativeInterval = globalThis.setInterval
const d = window.document
let cookie = '',
  stream,
  clipboard = '',
  offline = true
const thrown = []
window.addEventListener('error', e => thrown.push(e.error))
window.scrollTo = () => {}
window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true
}
window.HTMLDialogElement.prototype.close = function (value) {
  this.returnValue = value
  this.open = false
  this.dispatchEvent(new window.Event('close'))
}
d.addEventListener('submit', e => {
  if (e.target.method === 'dialog') {
    e.preventDefault()
    e.target.closest('dialog').close(e.submitter.value)
  }
})
Object.assign(window.navigator, {
  clipboard: {
    writeText: async value => {
      clipboard = value
    },
  },
})
class FakeEventSource {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSED = 2
  readyState = 0
  constructor() {
    stream = this
  }
  send() {
    this.readyState = 1
    this.onmessage({ data: JSON.stringify(app.snapshot()) })
  }
  close() {
    this.readyState = 2
  }
}
for (const k of ['window', 'document', 'location', 'history', 'FormData', 'Option', 'navigator']) {
  Object.defineProperty(globalThis, k, { value: window[k], configurable: true })
}
Object.assign(globalThis, {
  EventSource: FakeEventSource,
  matchMedia: () => ({ addEventListener() {} }),
  setInterval: (...args) => nativeInterval(...args).unref(),
  fetch: async (url, options = {}) => {
    if (!String(url).startsWith('/')) return localFetch(url, options)
    if (url === '/portal/metrics' && offline) throw Error('simulated feed delay')
    const r = await localFetch(root + url, {
      ...options,
      headers: { origin: root, ...options.headers, ...(url.startsWith('/portal/') ? { cookie } : {}) },
    })
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0]
    return r
  },
})
const q = sel => d.querySelector(sel)
function get(sel) {
  assert.ok(q(sel), 'Element missing ' + sel)
  return q(sel)
}
const click = sel => get(sel).click()
const set = (sel, value) => {
  const input = get(sel)
  input.value = value
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  input.dispatchEvent(new window.Event('change', { bubbles: true }))
}
async function until(predicate, description) {
  for (let i = 0; i < 150; i++) {
    if (thrown.length) throw thrown.shift()
    if (predicate()) {
      await wait(2)
      return
    }
    await wait(4)
  }
  throw Error(
    `UI timeout · ${description} · ${q('#toast')?.textContent} · ${q('[data-result]')?.textContent} · ${q('#login-error')?.textContent}`
  )
}
const checkDialog = async () => {
  await until(() => get('#confirm').open, 'confirmation')
  click('#accept')
}
async function page(name) {
  window.location.hash = name
  await until(() => get('nav a[aria-current]').hash === '#' + name, 'nav ' + name)
}
function fill(name, root, secret) {
  set('[name="name"]', name)
  set('[name="baseUrl"]', root)
  set('[name="apiKey"]', secret)
}
try {
  await import('../web/app.js')
  await until(() => q('#provider-form'), 'first-run form')
  assert.equal(location.hash, '')
  assert.equal(get('#shell').hidden, false)
  fill('First', base + '/v1', 'fixture-one')
  async function chooseModel() {
    click('[data-do="fetch-models"]')
    await until(() => get('#catalog-status').textContent.includes('Catalog verified'), 'catalog')
    set('#provider-model', 'demo-model')
  }
  await chooseModel()
  assert.equal(registry.view().providers.length, 0)
  click('[name="mode"][value="combined"]')
  click('#provider-form [type="submit"]')
  await until(() => q('#guide'), 'saved without live metrics')
  const defaults = registry.view().profiles[0]
  assert.equal(defaults.mode, 'combined')
  assert.equal(defaults.inputLimitEnabled, false)
  assert.equal(defaults.reasoningPolicy, 'stable')
  assert.equal(defaults.foldStyle, 'lossless')
  assert.equal(defaults.foldStrategy, 'classic')
  assert.equal(registry.routing.mode, 'manual')
  assert.ok(!get('#local-key').value)
  click('[data-do="reveal"]')
  await until(() => get('#local-key').value.length === 48, 'key revealed')
  const first = get('#local-key').value
  click('[data-do="copy-key"]')
  await until(() => clipboard === first, 'key copied')
  click('#inference-form button')
  await checkDialog()
  await until(() => get('[data-result]').textContent.includes('completed'), 'inference')
  assert.equal(attempts.at(-1).url, '/v1/responses')
  assert.ok(!attempts.at(-1).body.includes(first))
  // Hold a stream open after a heartbeat. Fire only the dashboard deadline
  // on demand so the timeout and cancellation paths are deterministic.
  const realFetch = globalThis.fetch
  const realSetTimeout = globalThis.setTimeout
  const waitLimitSec = defaults.timeoutSec + 10
  const cancelTest = '[data-do="cancel-inference"]'
  const result = () => get('#guide [data-result]').textContent
  let expire, testSignal
  try {
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms !== waitLimitSec * 1000) return realSetTimeout(callback, ms, ...args)
      expire = callback
      return realSetTimeout(callback, ms, ...args).unref()
    }
    globalThis.fetch = async (url, options) => {
      if (url !== '/v1/responses') return realFetch(url, options)
      const { signal } = options
      testSignal = signal
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': waiting\n\n'))
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        },
      }))
    }
    for (const reason of ['TimeoutError', 'AbortError']) {
      expire = testSignal = undefined
      assert.equal(get(cancelTest).hidden, true)
      click('#inference-form button')
      await checkDialog()
      await until(() => !get(cancelTest).hidden, 'cancel control shown')
      assert.ok(result().includes(defaults.timeoutSec + ' seconds'))
      assert.equal(get('#guide-controls').inert, true)
      assert.ok(!get('#guide-controls').contains(get(cancelTest)))
      assert.equal(testSignal.aborted, false)
      assert.equal(typeof expire, 'function')
      if (reason === 'TimeoutError') expire()
      else click(cancelTest)
      await until(() => get(cancelTest).hidden, 'test finished')
      assert.equal(testSignal.reason.name, reason)
      if (reason === 'TimeoutError') {
        assert.ok(result().includes('stopped waiting after ' + waitLimitSec + ' seconds'))
        assert.match(result(), /Completion is unconfirmed/)
      } else assert.match(result(), /Test cancelled in the dashboard/)
      assert.match(result(), /Check Activity before retrying/)
      assert.equal(get('#guide-controls').inert, false)
      assert.equal(get('#inference-form button').disabled, false)
      assert.equal(get('#close').disabled, false)
    }
    // The local heartbeat starts HTTP 200, but the result is still a failure.
    globalThis.fetch = async (url, options) => url === '/v1/responses'
      ? new Response(': waiting\n\nevent: error\ndata: {"error":{"code":"timeout"}}\n\n')
      : realFetch(url, options)
    click('#inference-form button')
    await checkDialog()
    await until(() => result().includes('timed out'), 'timeout after heartbeat')
    assert.doesNotMatch(result(), /HTTP 200|completed/)
  } finally {
    globalThis.fetch = realFetch
    globalThis.setTimeout = realSetTimeout
  }
  console.log('Verified dashboard deadline, cancellation during a stream and restored setup controls')
  offline = false
  stream.send()
  click('#close')
  assert.ok(!q('#local-key'))
  assert.ok(get('#recent').textContent.includes('demo-model'))
  console.log('Verified first run, draft testing, save during feed outage, local key controls and inference')
  await page('providers')
  // An unrelated management window changes the stored revision during editing.
  click('[data-do="edit-provider"]')
  await wait(1)
  set('[name="name"]', 'Discard me')
  registry.edit('running', { revision: registry.revision, running: true })
  stream.send()
  await until(() => q('#drawer [data-do="reload"]'), 'stale revision warning')
  click('#drawer [data-do="reload"]')
  await checkDialog()
  await until(() => !get('#drawer').open, 'discard changed settings')
  assert.equal(registry.view().providers[0].name, 'First')
  click('[data-do="edit-provider"]')
  await wait(1)
  assert.equal(get('[name="apiKey"]').value, '')
  fill('Renamed', base + '/alternate', '')
  assert.ok(get('[name="apiKey"]').required)
  set('[name="apiKey"]', 'fixture-two')
  await chooseModel()
  click('#provider-form [type="submit"]')
  await checkDialog()
  await until(() => !get('#drawer').open, 'save edit')
  assert.equal(registry.authenticate(first).provider.name, 'Renamed')
  assert.equal(registry.authenticate(first).provider.apiKey, 'fixture-two')
  assert.equal(registry.authenticate(first).provider.baseUrl, base + '/alternate')
  assert.ok(!d.body.textContent.includes('fixture-two'))
  click('#page-actions [data-do="add-provider"]')
  await wait(1)
  fill('Second', base + '/v1', 'fixture-three')
  await chooseModel()
  click('#provider-form [type="submit"]')
  await until(() => q('#guide'), 'second provider')
  click('#close')
  await page('profiles')
  click('[data-do="activate"]')
  await checkDialog()
  await until(() => registry.authenticate(first).provider.name === 'Second', 'activate')
  assert.equal(registry.authenticate(first).profile.mode, 'relaydesk')
  click('.record:nth-child(2) [data-do="edit-profile"]')
  await wait(1)
  click('[name="mode"][value="turnsafe"]')
  assert.equal(get('[data-history]').hidden, false)
  assert.equal(get('[name="reasoningPolicy"]').value, 'stable')
  assert.equal(get('[name="inputLimitEnabled"]').checked, false)
  assert.equal(get('[name="autoCompact"]').disabled, true)
  set('[name="foldStrategy"]', 'windowed')
  set('[name="keepTurns"]', '65')
  assert.equal(get('[name="retainTurns"]').value, '45')
  set('[name="foldStyle"]', 'standalone')
  assert.equal(get('[data-reasoning-policy]').hidden, true)
  assert.equal(get('[name="foldStrategy"]').value, 'classic')
  assert.equal(get('[name="foldStrategy"]').disabled, true)
  assert.match(get('#fold-help').textContent, /Reasoning items/)
  click('#profile-form button')
  await checkDialog()
  await until(() => registry.authenticate(first).profile.mode === 'turnsafe', 'mode change')
  assert.equal(registry.authenticate(first).profile.keepTurns, 65)
  assert.equal(registry.authenticate(first).profile.standaloneFolding, true)
  console.log('Verified editable provider name, URL and key, profile activation and mode change')
  await localFetch(root + '/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + first, 'content-type': 'application/json' },
    body: JSON.stringify({ input: 'New request', stream: true }),
  }).then(r => r.text())
  stream.send()
  await page('keys')
  click('[data-do="add-key"]')
  await wait(1)
  set('[name="name"]', 'Harness')
  set('[name="profileId"]', registry.view().profiles[0].id)
  click('#key-form button')
  await until(() => q('#guide'), 'new key')
  click('#close')
  click('.record:last-child [data-do="rotate"]')
  await checkDialog()
  await until(() => q('#guide'), 'rotate key')
  click('#close')
  click('.record:last-child [data-do="revoke"]')
  await checkDialog()
  await until(() => registry.view().keys.at(-1).revoked, 'revoke')
  await page('activity')
  stream.send()
  click('[data-do="trace"]')
  assert.ok(get('.timeline').textContent.includes('TurnSafe'))
  assert.equal(get('.history-details').open, false)
  assert.equal(get('.history-details summary strong').textContent, '0 → 0 turns')
  click('.history-details summary')
  assert.match(get('.history-body').textContent, /65 turns/)
  assert.match(get('.history-body').textContent, /Standalone TurnSafe/)
  assert.match(get('.history-body').textContent, /No folding needed/)
  stream.send()
  assert.equal(get('.history-details').open, true)
  click('.history-details summary')
  assert.equal(get('.history-details').open, false)
  click('#close')
  set('#query', 'no-such-model')
  assert.ok(get('#recent').textContent.includes('No requests'))
  await page('sessions')
  assert.ok(get('#session-rows').textContent.includes('Second'))
  assert.ok(!get('#session-rows').textContent.includes('Renamed'))
  await page('providers')
  const [one, two] = registry.view().profiles
  set('#header-routing', 'round-robin')
  await until(() => q('#routing-form'), 'routing editor')
  assert.equal(get('#routing-form [name="mode"]').value, 'round-robin')
  click('[data-member]:first-child [name="member"]')
  click('[data-member]:last-child [name="member"]')
  assert.ok(get('[data-weight]').hidden)
  click('[name="sticky"]')
  assert.ok(get('[name="stickyTtlSec"]').disabled)
  click('#routing-form [type="submit"]')
  await checkDialog()
  await until(() => !get('#drawer').open, 'saved routing')
  assert.deepEqual(registry.routing, {
    mode: 'round-robin', sticky: false, stickyTtlSec: 1800,
    members: [{ profileId: one.id, weight: 1 }, { profileId: two.id, weight: 1 }],
  })
  assert.ok(get('#header-active').disabled)
  assert.equal(registry.authenticate(first).profile.id, one.id)
  set('#header-routing', 'least-latency')
  await until(() => q('#routing-form'), 'change routing mode')
  assert.match(get('#routing-help').textContent, /fastest/)
  click('#close')
  assert.equal(registry.routing.mode, 'round-robin')
  assert.equal(get('#header-routing').value, 'round-robin')
  await page('analytics')
  stream.send()
  assert.ok(get('#engines').textContent.trim().length)
  await page('recovery')
  stream.send()
  assert.ok(get('#events [data-do="trace"]'))
  console.log('Verified routing persistence, cancellation, affinity settings, analytics and recovery')
  click('#pause')
  await checkDialog()
  await until(() => !registry.running, 'pause')
  click('#pause')
  await until(() => registry.running, 'resume')
  click('[data-do="lock"]')
  await until(() => !get('#login').hidden, 'lock')
  assert.ok(get('#shell').hidden)
  assert.deepEqual(thrown, [])
  console.log('Verified pinned keys, rotation, revocation, activity, session counts, pause, resume and lock')
} finally {
  window.close()
  await app.close()
  upstream.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
