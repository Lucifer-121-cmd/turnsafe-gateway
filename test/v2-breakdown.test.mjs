import test from 'node:test'
import assert from 'node:assert/strict'
import { breakdown, breakdownPanel, breakdownTable, breakdownCsv } from '../web/breakdown.js'

const now = 2 * 86400000
const row = (outcome, ms, extra) => ({ outcome, time: now, durationMs: ms, firstMs: ms / 2,
  tries: 1, providerId: 'p', providerName: '<Alpha>', model: 'model-a', ...extra })
const data = { now, activity: [
  row('delivered', 100, { tries: 3, history: { folded: 5 } }),
  row('delivered', 0, { failoverFrom: 'q' }),
  row('incomplete', 700), row('interrupted', 700), row('cancelled', 800), row('failed', 900),
  row('rejected', 1000, { tries: 0 }), row('active', 1100),
  row('delivered', 200, { providerId: 'q', providerName: 'Other', time: now - 300001 }),
  row('failed', 300, { providerId: 'q', providerName: 'Other', time: now - 86400001, model: '' }),
] }

test('recent provider rows keep separate outcomes and measure completed delivery timings only', () => {
  const [a, b] = breakdown(data)
  assert.deepEqual(a, { name: '<Alpha>', total: 7, delivered: 2, errors: 3, incomplete: 1, cancelled: 1,
    folds: 1, retries: 2, failovers: 1, p50: 0, p95: 100, averageFirst: 25 })
  assert.equal(b.total, 2)
  assert.equal(b.p50, 200)
  assert.match(breakdownTable([a, b], 'provider'), /&lt;Alpha&gt;/)
  assert.doesNotMatch(breakdownTable([a, b], 'provider'), /<Alpha>/)
})

test('breakdown respects start time, selected provider and grouping independent of the active queue', () => {
  assert.equal(breakdown(data, { minutes: '5' }).length, 1)
  assert.equal(breakdown(data, { minutes: '60', provider: 'q' })[0].total, 1)
  assert.equal(breakdown(data, { minutes: '1440', group: 'model' })[0].total, 8)
  const models = breakdown(data, { group: 'model' })
  assert.equal(models.length, 2)
  assert.equal(models[1].name, 'No model')
  assert.equal(models[1].p95, null)
  assert.equal(models[1].averageFirst, null)
  assert.deepEqual(breakdown(data, { provider: 'missing' }), [])
  assert.match(breakdownTable([], 'model'), /No finished requests/)
  assert.match(breakdownPanel([{ id: 'fake', name: '<sample>' }]), /&lt;sample&gt;/)
})

test('CSV uses only generated labels and numeric fields, including zeroes and missing timing data', () => {
  const entries = breakdown(data)
  entries[0].name = '=PRIVATE()\r\n,other'
  entries[0].p95 = '+PRIVATE()'
  entries[1].p50 = null
  const csv = breakdownCsv(entries, 'provider')
  assert.doesNotMatch(csv, /PRIVATE|Alpha|Other|model-a|undefined|NaN/)
  assert.equal(csv.trim().split('\r\n').length, 3)
  assert.match(csv, /provider-1,7,2,1,3,1,1,2,1,25,0,\r\n/)
  assert.match(csv, /provider-2,2,1,0,1,0,0,0,0,100,,200/)
  assert.ok(breakdownCsv(entries, 'model').startsWith('model,total,delivered,'))
})
