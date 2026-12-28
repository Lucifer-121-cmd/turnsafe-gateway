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
import { foldExcessModelTurns } from '../src/session-adapter.cjs'
import { estimateInputTokens, planInputBudget } from '../src/input-budget.cjs'
import pkg from '../package.json' with { type: 'json' }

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
const service = createGateway({ registry, dir, admin, maxInputTokens: '' })
let calls = 0
let finishFold
const limitResponse = JSON.stringify({
  error: {
    code: 'session_turn_limit_exceeded',
    message: 'Session has reached 105 model turns. PRIVATE-ERROR',
  },
})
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
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"status":"completed","usage":{"input_tokens":39619,"output_tokens":342}}')
  } else if (calls === 7) res.writeHead(429, { 'content-type': 'application/json' }).end(limitResponse)
  else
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
  assert.equal(await page.locator('#gateway-version').innerText(), 'v' + pkg.version)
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
  const limitSwitch = page.locator('[name="inputLimitEnabled"]')
  assert.ok(await limitSwitch.isHidden())
  await page.check('[value="combined"]')
  assert.ok(await limitSwitch.isVisible())
  assert.ok(await limitSwitch.isChecked())
  await limitSwitch.uncheck()
  await page.click('#provider-form [type="submit"]')
  await page.waitForSelector('#guide')
  const saved = registry.view().providers[0]
  assert.equal(registry.view().profiles[0].inputLimitEnabled, false)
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
  const downloadButton = page.getByRole('button', { name: 'Download logs', exact: true })
  async function downloadLogs() {
    const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()])
    assert.match(download.suggestedFilename(), /^turnsafe-activity-[\dTZ-]+\.json$/)
    const text = fs.readFileSync(await download.path(), 'utf8')
    for (const value of [
      token,
      admin,
      endpoint,
      'Local fixture',
      'fixture-model',
      'test-upstream',
      'local-browser-test',
      'private',
      'PRIVATE-ERROR',
      'test-file',
      'recent-',
      'OLD-DATA-',
      'PROTECTED-',
    ])
      assert.ok(!text.includes(value), 'Private data in downloaded activity')
    const report = JSON.parse(text)
    assert.equal(report.gatewayVersion, pkg.version)
    assert.equal(report.requestCount, report.requests.length)
    assert.equal(report.requests.length, await page.locator('#recent [data-row]').count())
    return report
  }
  const post = async (input, status = 200) => {
    const res = await fetch(origin + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'local-browser-test', input }),
    })
    assert.equal(res.status, status)
    return res.text()
  }
  const replies = n => Array.from({ length: n }, (_, i) => ({ role: 'assistant', content: 'ok-' + i }))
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
  await page.click('nav a[href="#activity"]')
  await page.selectOption('#result-filter', 'active')
  await page.locator('#recent [data-row]').waitFor()
  const activeLog = await downloadLogs()
  assert.equal(activeLog.requests.length, 1)
  assert.equal(activeLog.requests[0].outcome, 'active')
  assert.equal(activeLog.requests[0].history.original, 189)
  await page.selectOption('#result-filter', '')
  await page.click('nav a[href="#overview"]')
  await page.locator('#recent [data-do="trace"]').first().click()
  assert.equal(await summary.locator('strong').innerText(), '189 → 80 turns')
  assert.equal(await history.evaluate(d => d.open), false)
  await summary.click()
  await history.getByText('204 items converted').waitFor()
  await history.getByText('Pending', { exact: true }).waitFor()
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
  await screenshotHistory('history-folded')
  for (const width of [320, 375, 768, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 812 : 960 })
    await sizeCheck()
    assert.ok(await page.locator('#drawer').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    if (width === 375) await screenshotHistory('history-mobile')
  }
  await summary.press('Space')
  assert.equal(await history.evaluate(d => d.open), false)
  await page.keyboard.press('Escape')

  // Exercise the actual profile editor, local provider and Activity feed together.
  await page.click('nav a[href="#profiles"]')
  await page.click('[data-do="edit-profile"]')
  const style = page.locator('[name="foldStyle"]')
  const policy = page.locator('[name="reasoningPolicy"]')
  const drawer = page.locator('#drawer')
  assert.equal(await style.inputValue(), 'lossless')
  await policy.selectOption('stable')
  await style.selectOption('standalone')
  assert.ok(await policy.isHidden())
  assert.match(await page.locator('#fold-help').innerText(), /encrypted/i)
  assert.match(await page.locator('#fold-help').innerText(), /summar/i)
  await page.locator('#profile-form button').scrollIntoViewIfNeeded()
  if (process.env.GATEWAY_SCREENSHOTS)
    await drawer.screenshot({ path: join(process.env.GATEWAY_SCREENSHOTS, 'standalone-settings.png') })
  await page.click('#profile-form button')
  await page.locator('#confirm').waitFor()
  assert.match(await page.locator('#confirm-info').innerText(), /older encrypted/i)
  await page.click('#accept')
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(registry.view().profiles[0].standaloneFolding, true)
  assert.match(await page.locator('.record').innerText(), /Standalone TurnSafe/)
  await page.click('[data-do="edit-profile"]')
  assert.equal(await style.inputValue(), 'standalone')
  assert.ok(await policy.isHidden())
  await page.keyboard.press('Escape')
  await page.click('nav a[href="#activity"]')
  const resumed = [
    ...tools,
    ...replies(27).flatMap((reply, i) => [
      { type: 'reasoning', encrypted_content: 'recent-' + i, summary: [] },
      reply,
    ]),
  ]
  await post(resumed)
  await page.waitForSelector('#recent [data-row]:nth-child(5)')
  await page.locator('#recent [data-row]').first().locator('.delivered').waitFor()
  await page.locator('#recent [data-do="trace"]').first().click()
  assert.equal(await summary.locator('strong').innerText(), '120 → 40 turns')
  await summary.click()
  const report = await history.innerText()
  assert.match(report, /Standalone TurnSafe/)
  assert.match(report, /80 of 80/)
  assert.match(report, /40 turns \+ 40 reasoning items/)
  assert.match(report, /Tool calls\s+13/)
  assert.match(report, /Reasoning items\s+40/)
  assert.match(report, /40 of 120/)
  assert.doesNotMatch(report, /private|recent-1/)
  await screenshotHistory('standalone-history')
  await page.keyboard.press('Escape')
  assert.equal(await post(resumed, 429), limitResponse)
  assert.equal(calls, 7)
  await page.waitForSelector('#recent [data-row]:nth-child(6)')
  await page.locator('#recent [data-row]').first().locator('.failed').waitFor()
  await page.fill('#query', 'no-matching-calls')
  assert.ok(await downloadButton.isDisabled())
  await page.fill('#query', 'session_turn_limit_exceeded')
  const filtered = await downloadLogs()
  assert.equal(filtered.requestCount, 1)
  assert.equal(filtered.requests[0].reportedTurns, 105)
  assert.equal(filtered.requests[0].providerCode, 'session_turn_limit_exceeded')
  assert.equal(filtered.requests[0].history.forwarded, 40)
  assert.equal(filtered.requests[0].history.standaloneFolding, true)
  await page.fill('#query', '')
  await page.locator('#recent [data-do="trace"]').first().click()
  const warning = await page.locator('#panel .notice.error').innerText()
  assert.match(warning, /105 turns/)
  assert.match(warning, /120 to 40 turns/)
  assert.doesNotMatch(await drawer.innerText(), /PRIVATE-ERROR/)
  if (process.env.GATEWAY_SCREENSHOTS)
    await drawer.screenshot({ path: join(process.env.GATEWAY_SCREENSHOTS, 'standalone-limit.png') })
  await summary.click()
  for (const width of [320, 375, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 812 : 960 })
    await sizeCheck()
    assert.ok(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    if (width === 375) await screenshotHistory('standalone-mobile')
  }
  await page.keyboard.press('Escape')
  await page.click('nav a[href="#profiles"]')
  await page.click('[data-do="edit-profile"]')
  await style.selectOption('lossless')
  assert.ok(await policy.isVisible())
  assert.equal(await policy.inputValue(), 'stable')
  await policy.selectOption('auto')
  const cap = page.locator('[name="maxInputTokens"]')
  assert.equal(await limitSwitch.isChecked(), false)
  assert.ok(await cap.isHidden())
  await limitSwitch.check()
  assert.ok(await cap.isVisible())
  assert.equal(await cap.getAttribute('placeholder'), '230000')
  assert.equal(await cap.inputValue(), '')
  await cap.fill('240001')
  assert.equal(await cap.evaluate(input => input.checkValidity()), false)
  // The estimate includes the message that replaces the oldest quote.
  const oversized = [{ role: 'assistant', content: 'OLD-DATA-'.repeat(2000) }, ...replies(80)]
  const folded = foldExcessModelTurns({ session_id: 'local-browser-test', input: oversized }).body
  const fitted = planInputBudget(folded, estimateInputTokens(folded) - 1)
  assert.equal(fitted.budget.evictedItems, 1)
  const limit = String(fitted.budget.estimatedInputTokens)
  await cap.fill(limit)
  await page.click('#profile-form button')
  await page.click('#accept')
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(registry.view().profiles[0].standaloneFolding, false)
  assert.equal(registry.view().profiles[0].maxInputTokens, Number(limit))
  assert.equal(registry.view().profiles[0].inputLimitEnabled, true)
  await page.click('nav a[href="#activity"]')
  await post(oversized)
  assert.equal(calls, 8)
  await page.waitForSelector('#recent [data-row]:nth-child(7)')
  await page.locator('#recent [data-row]').first().locator('.delivered').waitFor()
  await page.locator('#recent [data-do="trace"]').first().click()
  await page.getByText(/Near the input limit/).waitFor()
  await summary.click()
  const budget = await history.innerText()
  assert.match(budget, /Older items omitted\s+1/)
  assert.match(budget, /Provider-reported input · last attempt\s+12/)
  assert.match(budget, /saved the omitted items locally/)
  assert.doesNotMatch(budget, /OLD-DATA/)
  assert.ok(fs.existsSync(join(dir, 'fold-archive')))
  await screenshotHistory('input-budget')
  for (const width of [320, 375, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 812 : 960 })
    await sizeCheck()
    assert.ok(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  }
  await page.keyboard.press('Escape')
  await page.click('[data-do="hold"]')
  await post([{ role: 'user', content: 'PROTECTED-'.repeat(2000) }], 413)
  assert.equal(calls, 8)
  const frozenLog = await downloadLogs()
  assert.equal(frozenLog.frozen, true)
  assert.equal(frozenLog.requestCount, 7)
  assert.equal(frozenLog.requests[0].history.budget.evictedItems, 1)
  assert.equal(frozenLog.requests[0].history.budget.archiveSaved, true)
  assert.equal(frozenLog.requests[0].reportedInputTokens, 12)
  const retry = frozenLog.requests.find(row => row.tries === 2)
  assert.deepEqual(
    retry.timeline.filter(n => n.event.startsWith('Attempt')).map(n => n.providerStatus),
    [503, 200]
  )
  assert.equal(retry.timeline.find(n => n.event === 'Retry').cause, 'upstream_5xx')
  await page.click('[data-do="hold"]')
  await page.waitForSelector('#recent [data-row]:nth-child(8)')
  await page.locator('#recent [data-row]').first().locator('.failed').waitFor()
  const all = await downloadLogs()
  assert.equal(all.frozen, false)
  assert.equal(all.requestCount, 8)
  assert.equal(all.requests[0].httpStatus, 413)
  assert.equal(all.requests[0].tries, 0)
  assert.equal(all.requests[0].history.budget.blocked, true)
  assert.equal(calls, 8)
  if (process.env.GATEWAY_SCREENSHOTS) await page.locator('#toast').waitFor({ state: 'hidden' })
  await screenshot('activity-download')
  await page.locator('#recent [data-do="trace"]').first().click()
  assert.match(await page.locator('#panel .notice.error').innerText(), /HTTP 413.*Nothing was sent/)
  await page.keyboard.press('Escape')
  await page.click('nav a[href="#profiles"]')
  await page.click('[data-do="edit-profile"]')
  assert.equal(await cap.inputValue(), limit)
  await limitSwitch.uncheck()
  assert.ok(await cap.isHidden())
  assert.ok(await cap.isDisabled())
  await page.click('#profile-form button')
  await page.click('#accept')
  await drawer.waitFor({ state: 'hidden' })
  await page.getByText('Input limit · Off', { exact: true }).waitFor()
  assert.equal(registry.view().profiles[0].maxInputTokens, Number(limit))
  assert.equal(registry.view().profiles[0].inputLimitEnabled, false)
  await page.click('nav a[href="#activity"]')
  await post([{ role: 'user', content: 'PROTECTED-'.repeat(2000) }])
  assert.equal(calls, 9)
  await page.waitForSelector('#recent [data-row]:nth-child(9)')
  await page.locator('#recent [data-row]').first().locator('.delivered').waitFor()
  const uncapped = (await downloadLogs()).requests[0].history.budget
  assert.equal(uncapped.maxInputTokens, null)
  assert.equal(uncapped.blocked, false)
  assert.equal(uncapped.evictedItems, 0)
  await page.locator('#recent [data-do="trace"]').first().click()
  await summary.click()
  assert.match(await history.innerText(), /The local cap is off/)
  await page.keyboard.press('Escape')
  await page.click('nav a[href="#profiles"]')
  await page.click('[data-do="edit-profile"]')
  assert.equal(await limitSwitch.isChecked(), false)
  await limitSwitch.check()
  assert.equal(await cap.inputValue(), limit)
  await cap.fill('')
  await page.click('#profile-form button')
  await page.click('#accept')
  await drawer.waitFor({ state: 'hidden' })
  assert.equal(registry.view().profiles[0].maxInputTokens, null)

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
  assert.ok(await downloadButton.isVisible())
  await downloadLogs()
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
  console.log(
    'Verified JSON downloads for filtered, active, frozen, resumed, retried and locally blocked calls on desktop and mobile.'
  )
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
