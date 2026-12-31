#!/usr/bin/env node
// A disposable gateway with two loopback-only Responses providers. No client
// settings or existing gateway data are consulted, even for the seeded traffic.
import fs from 'node:fs'
import http from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openRegistry } from '../src/registry.mjs'
import { createGateway } from '../src/server.mjs'
import { check, newToken } from '../src/storage.mjs'

const models = ['demo-history', 'demo-failover', 'demo-translation']
const json = { 'content-type': 'application/json' }
const reply = (res, status, data) => res.writeHead(status, json).end(JSON.stringify(data))
const host = '127.0.0.1'
const lifetime = 15 * 60 * 1000

// When Node was launched with environment proxy support, both fetch and
// http.request must reach the loopback listener directly. Scope the override
// to this standalone process and restore its dispatchers on shutdown.
function directLoopback() {
  const proxy = http.globalAgent.options.proxyEnv
  if (!proxy) return
  if (!http.setGlobalProxyFromEnv)
    throw Error('Start this local demo without Node environment proxy mode.')
  const bypass = [proxy.no_proxy || proxy.NO_PROXY, host].filter(Boolean).join(',')
  return http.setGlobalProxyFromEnv({ ...proxy, NO_PROXY: bypass, no_proxy: bypass })
}

async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return 'http://' + host + ':' + server.address().port
}

function mockProvider(name, primary) {
  let busy = primary
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/v1/models')
        return reply(res, 200, { object: 'list', data: models.map(id => ({ id, object: 'model' })) })
      if (req.method !== 'POST' || req.url !== '/v1/responses') return reply(res, 404, { error: 'Unknown mock route.' })
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024 * 1024) return reply(res, 413, { error: 'Demo requests are limited to 1 MiB.' })
        chunks.push(chunk)
      }
      const { input, model, stream } = JSON.parse(Buffer.concat(chunks))
      if (busy && model === 'demo-failover') {
        busy = false
        return reply(res, 503, {
          error: { code: 'server_error', message: 'Simulated temporary outage.' },
          usage: { input_tokens: 0, output_tokens: 0 },
        })
      }
      const turns = Array.isArray(input) ? input.filter(item => item?.role === 'assistant').length : 0
      const text = turns ? name + ' received ' + turns + ' assistant turns.' : 'OK from ' + name
      const response = {
        id: 'resp_' + newToken().slice(0, 12), object: 'response', status: 'completed', model,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: turns ? 1620 : 12, output_tokens: 6 },
      }
      if (!stream) return reply(res, 200, response)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
        { type: 'response.completed', response },
      ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    } catch {
      if (!res.headersSent) reply(res, 400, { error: 'Invalid demo request.' })
      else res.destroy()
    }
  })
}

function configure(registry, providers) {
  const edit = (action, data) => registry.edit(action, { ...data, revision: registry.revision })
  const routes = providers.map(({ name, baseUrl }) => edit('provider', {
    name, baseUrl, protocol: 'responses', apiKey: newToken(), mode: 'combined',
    model: models[0], keepTurns: 80, maxAttempts: 2,
    rates: models.map(model => ({ model, inputRate: 0, outputRate: 0, context: 32000 })),
  }))
  edit('routing', {
    mode: 'failover', members: routes.map(({ profileId }) => ({ profileId, weight: 1 })),
  })
  // Portal saves and catalog probes both pass through draft(). Keep the demo
  // tied to the original synthetic credentials and its own two exact roots.
  const draft = registry.draft
  registry.draft = input => {
    const index = routes.findIndex(route => route.providerId === input.id)
    check(
      index >= 0 && !input.apiKey && input.baseUrl === providers[index].baseUrl,
      'The demo uses its two local mock providers only. Leave the provider URL and key unchanged.'
    )
    return draft(input)
  }
  return edit('reveal', { id: routes[0].keyId }).token
}

async function seed(root, token, signal) {
  async function send(path, payload) {
    const result = await fetch(root + '/v1/' + path, {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + token },
      body: JSON.stringify(payload), redirect: 'error', signal,
    })
    if (!result.ok) {
      await result.body?.cancel()
      throw Error('The local demo request failed with HTTP ' + result.status + '.')
    }
    return result.json()
  }
  const input = Array.from({ length: 120 }, (_, index) => [
    { role: 'user', content: 'Review note ' + (index + 1) },
    { role: 'assistant', content: 'Reviewed note ' + (index + 1) },
  ]).flat()
  input.push({ role: 'user', content: 'Count the remaining assistant turns.' })
  const folded = await send('responses', { model: models[0], input, session_id: 'demo-long-review' })
  const failover = await send('responses', { model: models[1], input: 'Check availability.' })
  const translated = await send('chat/completions', {
    model: models[2], messages: [{ role: 'user', content: 'Check protocol translation.' }],
  })
  check(folded.output?.[0]?.content?.[0]?.text === 'Demo North received 80 assistant turns.', 'Demo folding failed.')
  check(failover.output?.[0]?.content?.[0]?.text === 'OK from Demo South', 'Demo failover failed.')
  check(translated.choices?.[0]?.message?.content === 'OK from Demo North', 'Demo translation failed.')
}

// Start returns only after all three example requests have been verified.
export async function startDemo({ signal } = {}) {
  signal?.throwIfAborted()
  const dir = fs.mkdtempSync(join(tmpdir(), 'turnsafe-demo-'))
  const providers = []
  let gateway, stopping
  function stop() {
    return stopping ??= (async () => {
      try {
        await gateway?.close()
      } finally {
        await Promise.all(providers.map(({ server }) => new Promise(resolve => {
          server.close(resolve)
          server.closeAllConnections()
        })))
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })()
  }
  try {
    const registry = openRegistry(dir)
    const admin = newToken()
    gateway = createGateway({
      registry, dir, admin, graceMs: 1000, maxInputTokens: 230000,
      retry: { heartbeatMs: 0, baseDelayMs: 1, maxDelayMs: 2, maxBodyBytes: 1024 * 1024 },
    })
    const root = await listen(gateway.server)
    registry.savePort(gateway.server.address().port)
    for (const name of ['Demo North', 'Demo South']) {
      const server = mockProvider(name, !providers.length)
      const item = { name, server }
      providers.push(item)
      item.baseUrl = (await listen(server)) + '/v1'
    }
    signal?.throwIfAborted()
    const token = configure(registry, providers)
    const timeout = AbortSignal.timeout(10000)
    await seed(root, token, signal ? AbortSignal.any([timeout, signal]) : timeout)
    return { dir, root, link: root + '/portal#unlock=' + admin, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export async function runDemo({ signals = process, write = console.log } = {}) {
  const end = new AbortController()
  const finish = () => end.abort()
  signals.once('SIGINT', finish)
  signals.once('SIGTERM', finish)
  const timer = setTimeout(finish, lifetime)
  let demo, restore
  try {
    restore = directLoopback()
    demo = await startDemo({ signal: end.signal })
    if (end.signal.aborted) return
    write('TurnSafe Gateway demo · synthetic local traffic only · no provider charges')
    write('Open Activity to see three examples across four rows, including one simulated error.')
    write('Token counts are simulated. Provider URLs and credentials are fixed for this demo.')
    write('  demo-history       120 assistant turns · 40 quoted · 80 kept native')
    write('  demo-failover      Demo North returned 503 · Demo South delivered the reply')
    write('  demo-translation   Chat Completions to Responses and back')
    write('The private portal closes after 15 minutes. Press Ctrl+C to stop and erase demo data early.')
    write('Keep this link private. Use synthetic prompts only.')
    write(demo.link)
    if (!end.signal.aborted) await once(end.signal, 'abort')
  } catch (error) {
    if (!end.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
    signals.removeListener('SIGINT', finish)
    signals.removeListener('SIGTERM', finish)
    try {
      await demo?.stop()
    } finally {
      restore?.()
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await runDemo()
  } catch (error) {
    console.error('TurnSafe demo could not start.', error.code || error.message)
    process.exitCode = 1
  }
}
