// Optional browser smoke test. Supply a local Playwright and Chromium.
// The test uses only a private temporary config and a local provider fixture.
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createGateway } from '../src/server.mjs'
import { openRegistry } from '../src/registry.mjs'
import { newToken } from '../src/storage.mjs'

const require = createRequire(import.meta.url)
let chromium
try {
  ;({ chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright'))
} catch {
  throw Error('Set PLAYWRIGHT_PATH to an installed playwright or playwright-core package.')
}
const dir = fs.mkdtempSync(join(tmpdir(), 'gateway-browser-'))
const admin = newToken()
const registry = openRegistry(dir)
const service = createGateway({ registry, dir, admin })
let calls = 0
let finishFold
const mock = http.createServer((req, res) => {
  req.resume()
  if (req.url.endsWith('/models'))
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"fixture-model"}]}')
  else if (++calls === 1)
    res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"server_error"}}')
  else if (calls === 3)
    res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"code":"client_not_allowed"}}')
  else if (calls === 5) {
    finishFold = () =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          status: 'completed',
          reasoning: { effort: 'medium' },
          usage: {
            input_tokens: 39619,
            output_tokens: 342,
            output_tokens_details: { reasoning_tokens: 280 },
          },
        })
      )
  } else
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":4}}}\n\n'
      )
})
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
let browser
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined })
  const origin = await listen(service.server)
  const endpoint = await listen(mock)
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const sizeCheck = async () => {
    await page.evaluate(() => document.fonts.ready)
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Page overflows viewport'
    )
  }
  const screenshot = async name => {
    if (process.env.GATEWAY_SCREENSHOTS) {
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.waitForFunction(() => document.querySelector('#shade').hidden)
      fs.mkdirSync(process.env.GATEWAY_SCREENSHOTS, { recursive: true })
      await page.screenshot({ path: join(process.env.GATEWAY_SCREENSHOTS, name + '.png'), fullPage: true })
    }
  }
  await page.goto(origin + '/portal#unlock=' + admin)
  await page.waitForSelector('#provider-form')
  assert.equal(await page.title(), 'Overview · TurnSafe Gateway')
  assert.match(await page.locator('#side .brand').innerText(), /TurnSafe Gateway/)
  await sizeCheck()
  await screenshot('setup')
  await page.fill('[name="name"]', 'Local fixture')
  await page.fill('[name="baseUrl"]', endpoint + '/v1')
  await page.fill('[name="apiKey"]', 'test-upstream')
  await page.click('[data-do="test-provider"]')
  await page.getByText(/Catalog verified/).waitFor()
  await page.fill('[name="model"]', 'fixture-model')
  await page.click('.rate-settings summary')
  await page.click('[data-do="add-rate"]')
  await page.fill('[name="rateModel"]', 'fixture-model')
  await page.fill('[name="inputRate"]', '1')
  await page.fill('[name="outputRate"]', '2')
  await page.fill('[name="context"]', '16000')
  await page.fill('[name="breakerThreshold"]', '4')
  await page.fill('[name="breakerCooldownSec"]', '45')
  await sizeCheck()
  await page.check('[value="combined"]')
  await page.click('#provider-form [type="submit"]')
  await page.waitForSelector('#guide')
  const saved = registry.view().providers[0]
  assert.equal(saved.breakerThreshold, 4)
  assert.equal(saved.breakerCooldownSec, 45)
  assert.deepEqual(saved.rates, [{ model: 'fixture-model', inputRate: 1, outputRate: 2, context: 16000 }])
  await page.click('#guide details summary')
  await page.click('#inference-form button')
  await page.click('#accept')
  await page.getByText(/Test request completed/).waitFor()
  await page.keyboard.press('Escape')
  await page.waitForSelector('#recent [data-row]')
  assert.equal(calls, 2)
  await page.locator('#recent .delivered').waitFor()
  assert.equal(await page.locator('#recent [data-row]').count(), 1)
  assert.match(await page.locator('#recent').innerText(), /×2/)
  assert.match(await page.locator('#reliability').innerText(), /p50 .*p95 /)
  assert.match(await page.locator('#reliability').innerText(), /attempt\(s\) had no usage report/)
  assert.equal(await page.locator('#metrics > div').count(), 5)
  await sizeCheck()
  await screenshot('overview')
  await page.click('#recent [data-do="trace"]')
  await page.locator('.timeline').waitFor()
  assert.match(await page.locator('.timeline').innerText(), /RelayDesk/)
  assert.match(await page.locator('.timeline').innerText(), /TurnSafe/)
  assert.match(await page.locator('#panel').innerText(), /Provider counts and estimates/)
  await page.keyboard.press('Escape')
  await page.click('.hero [data-do="guide"]')
  await page.click('#guide details summary')
  await page.click('#inference-form button')
  await page.click('#accept')
  await page.getByText(/HTTP 403.*client_not_allowed/).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#recent .failed').waitFor()
  assert.equal(calls, 3)
  await page.locator('#recent [data-do="trace"]').first().click()
  await page.getByText('client_not_allowed', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  // All history samples run against the isolated local provider above.
  const token = registry.edit('reveal', { id: registry.view().keys[0].id, revision: registry.revision }).token
  const post = async input => {
    const res = await fetch(origin + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'local-browser-test', input, reasoning: { effort: 'xhigh' } }),
    })
    assert.equal(res.status, 200)
    await res.text()
  }
  const replies = n => Array.from({ length: n }, (_, i) => ({ role: 'assistant', content: 'ok-' + i }))
  const effort = page.locator('#drawer .effort')
  const history = page.locator('.history-details')
  const summary = history.locator('summary')
  const screenshotHistory = async name => {
    if (!process.env.GATEWAY_SCREENSHOTS) return
    const path = join(process.env.GATEWAY_SCREENSHOTS, name + '.png')
    await page.evaluate(() => {
      const drawer = document.querySelector('#drawer')
      drawer.scrollTop += document.querySelector('.history-details').getBoundingClientRect().top - 142
    })
    await page.locator('#drawer').screenshot({ path })
  }
  await post(replies(7))
  await page.waitForFunction(() => document.querySelectorAll('#recent [data-row]').length === 3)
  await page.locator('#recent [data-do="trace"]').first().click()
  assert.equal(await summary.locator('strong').innerText(), '7 → 7 turns')
  assert.equal(await history.evaluate(d => d.open), false)
  assert.equal(
    await history.evaluate(d => d.previousElementSibling.lastElementChild.firstElementChild.textContent),
    'Estimated cost'
  )
  await effort.getByText('Unverified', { exact: true }).waitFor()
  assert.match(await effort.innerText(), /Not reported/)
  await screenshotHistory('history-collapsed')
  await summary.focus()
  await page.keyboard.press('Enter')
  await history.getByText('No folding needed').waitFor()
  await screenshotHistory('history-seven')
  await page.keyboard.press('Escape')
  const tools = Array.from({ length: 93 }, (_, i) => [
    { type: 'reasoning', encrypted_content: 'private', summary: i < 22 ? [{ text: 'brief' }] : [] },
    { type: 'function_call', call_id: 'f' + i, name: 'test', arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'f' + i,
      output: [
        { type: 'output_text', text: 'ok' },
        { type: 'output_text', text: 'done' },
        ...(i < 22 ? [{ type: 'output_text', text: 'test' }] : []),
        ...(i < 3 ? [{ type: 'input_image', file_id: 'test-file' }] : []),
      ],
    },
  ]).flat()
  const pending = post([
    ...tools,
    ...Array.from({ length: 9 }, (_, i) => ({
      type: 'reasoning',
      encrypted_content: i < 7 ? 'private' : undefined,
      summary: [{ text: 'brief' }],
    })),
    ...replies(16),
    ...replies(80).flatMap((reply, i) =>
      i < 56 ? [{ type: 'reasoning', encrypted_content: 'recent-' + i, summary: [] }, reply] : [reply]
    ),
  ])
  await page.waitForFunction(() => document.querySelectorAll('#recent [data-row]').length === 4)
  await page.locator('#recent [data-do="trace"]').first().click()
  assert.equal(await summary.locator('strong').innerText(), '189 → 80 turns')
  assert.equal(await history.evaluate(d => d.open), false)
  await summary.click()
  await history.getByText('204 items converted').waitFor()
  await history.getByText('Pending', { exact: true }).waitFor()
  await effort.locator('.pending').waitFor()
  assert.match(await effort.innerText(), /xhigh/)
  await summary.focus()
  finishFold()
  await pending
  await page.locator('#panel').getByText('Estimated cost').waitFor()
  assert.ok(await history.evaluate(d => d.open))
  assert.ok(await summary.evaluate(el => el === document.activeElement))
  assert.match(await history.innerText(), /1 of 2/)
  assert.match(await history.innerText(), /317 of 317/)
  assert.match(await history.innerText(), /156 of 156/)
  assert.match(await history.innerText(), /From older history\s+100/)
  assert.match(await history.innerText(), /Older items with a summary\s+29/)
  assert.match(await history.innerText(), /Summaries quoted as text\s+2/)
  assert.match(await history.innerText(), /Removed by provider\s+Unknown/)
  assert.doesNotMatch(await history.innerText(), /private|recent-1/)
  assert.match(await page.locator('.timeline').innerText(), /Folded 109 turns · 80 unchanged/)
  await effort.locator('.mismatch').waitFor()
  assert.match(await effort.innerText(), /xhigh.*medium.*280.*342.*81[.]9%/s)
  await screenshotHistory('history-folded')
  for (const width of [320, 375, 768, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 812 : 960 })
    await sizeCheck()
    assert.ok(await page.locator('#drawer').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    if (width === 375) await screenshotHistory('history-mobile')
    if (process.env.GATEWAY_SCREENSHOTS && [375, 1440].includes(width)) {
      await effort.screenshot({ path: join(process.env.GATEWAY_SCREENSHOTS, 'effort-' + width + '.png') })
    }
  }
  await summary.press('Space')
  assert.equal(await history.evaluate(d => d.open), false)
  await page.keyboard.press('Escape')
  await page.click('nav a[href="#providers"]')
  await page.click('[data-do="edit-provider"]')
  assert.equal(await page.inputValue('[name="apiKey"]'), '')
  assert.equal(await page.inputValue('[name="context"]'), '16000')
  await page.getByText('Supported endpoints', { exact: true }).click()
  const compact = page.locator('[name="nativeCompact"]')
  assert.equal(await compact.isChecked(), false)
  await page.uncheck('[name="endpoint"][value="responses"]')
  assert.ok(await compact.isDisabled())
  await page.check('[name="endpoint"][value="responses"]')
  await compact.check()
  await page.click('.rate-settings summary')
  await page.click('[data-do="remove-rate"]')
  await page.fill('[name="name"]', 'Updated fixture')
  await page.fill('[name="baseUrl"]', endpoint + '/other')
  await page.fill('[name="apiKey"]', 'updated-key')
  await page.click('#provider-form [type="submit"]')
  await page.click('#accept')
  await page.getByText('Updated fixture', { exact: true }).waitFor()
  assert.equal(registry.view().providers[0].baseUrl, endpoint + '/other')
  assert.deepEqual(registry.view().providers[0].rates, [])
  assert.equal(registry.view().providers[0].nativeCompact, true)
  await page.click('nav a[href="#profiles"]')
  await page.click('[data-do="edit-profile"]')
  await page.fill('[name="concurrency"]', '2')
  await page.fill('[name="dailyUsd"]', '1.25')
  await page.fill('[name="outputReserve"]', '128')
  assert.equal(await page.inputValue('[name="reasoningPolicy"]'), 'auto')
  assert.equal(await page.inputValue('[name="compactThreshold"]'), '0')
  await page.selectOption('[name="foldStyle"]', 'compact')
  assert.ok(await page.locator('[name="reasoningPolicy"]').isHidden())
  await page.selectOption('[name="foldStyle"]', 'lossless')
  await page.selectOption('[name="reasoningPolicy"]', 'summaries')
  assert.match(await page.locator('#reasoning-help').innerText(), /Recent items stay intact/)
  await page.selectOption('[name="reasoningPolicy"]', 'stable')
  assert.match(await page.locator('#reasoning-help').innerText(), /eight/)
  await page.click('.native-settings summary')
  await page.fill('[name="compactThreshold"]', '999')
  await page.click('#profile-form button')
  await page
    .locator('#profile-form [data-result]')
    .getByText(/at least 1,000/)
    .waitFor()
  assert.equal(registry.view().profiles[0].compactThreshold, 0)
  await page.fill('[name="compactThreshold"]', '120000')
  if (process.env.GATEWAY_SCREENSHOTS) {
    await page.locator('#profile-form button').scrollIntoViewIfNeeded()
    await page
      .locator('#drawer')
      .screenshot({ path: join(process.env.GATEWAY_SCREENSHOTS, 'reasoning-settings.png') })
  }
  await page.click('#profile-form button')
  await page.click('#accept')
  await page.locator('#drawer').waitFor({ state: 'hidden' })
  const profile = registry.view().profiles[0]
  assert.deepEqual([profile.concurrency, profile.dailyUsd, profile.outputReserve], [2, 1.25, 128])
  assert.deepEqual([profile.reasoningPolicy, profile.compactThreshold], ['stable', 120000])
  await page.setViewportSize({ width: 375, height: 812 })
  await page.click('[data-do="edit-profile"]')
  assert.equal(await page.inputValue('[name="reasoningPolicy"]'), 'stable')
  assert.ok(await page.locator('[name="compactThreshold"]').isVisible())
  assert.ok(await page.locator('#drawer').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await page.keyboard.press('Escape')
  await sizeCheck()
  await page.click('#menu')
  await page.click('nav a[href="#activity"]')
  await page.waitForSelector('[data-do="trace"]')
  await sizeCheck()
  await screenshot('mobile-activity')
  await page.click('[data-do="trace"]')
  await page.waitForSelector('.timeline')
  await page.keyboard.press('Escape')
  await page.click('#menu')
  await page.click('nav a[href="#overview"]')
  await page.waitForSelector('#metrics')
  await sizeCheck()
  await screenshot('mobile-overview')
  for (const width of [320, 414, 720, 768, 900, 920, 1024, 1280, 1600]) {
    await page.setViewportSize({ width, height: 900 })
    await sizeCheck()
  }
  assert.deepEqual(errors, [])
  console.log('Browser smoke test passed.')
} finally {
  await browser?.close()
  if (service.server.listening) await service.close()
  if (mock.listening) {
    mock.closeAllConnections()
    mock.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
}
