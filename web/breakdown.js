import { $, duration, esc, num, options } from './ui.js'

// The server retains at most 250 finished destination rows. Do not extrapolate
// these samples into historical totals, or mix incomplete calls with successes.
const ranges = new Map([['5', 'Last 5 minutes'], ['60', 'Last hour'], ['1440', 'Last 24 hours'], ['0', 'All recent']])
const labels = { provider: 'Provider', model: 'Model' }
const validMs = value => Number.isFinite(value) && value >= 0
const quantile = (sorted, p) => sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null

export function breakdown({ activity, now }, { group = 'provider', provider = '', minutes = '0' } = {}) {
  const start = ranges.has(minutes) && minutes !== '0' ? now - Number(minutes) * 60000 : -Infinity
  const groups = new Map()
  for (const row of activity) {
    if (row.outcome === 'active' || row.time < start || (provider && row.providerId !== provider)) continue
    const model = group === 'model'
    const key = model ? row.model : row.providerId
    if (!groups.has(key)) {
      const name = model ? row.model || 'No model' : row.providerName || 'Unknown provider'
      groups.set(key, { name, total: 0, delivered: 0, incomplete: 0, errors: 0, cancelled: 0, retries: 0,
        times: [], first: [], folds: 0, failovers: 0 })
    }
    const counts = groups.get(key)
    counts.total++
    if (row.outcome === 'delivered') {
      counts.delivered++
      if (validMs(row.durationMs)) counts.times.push(row.durationMs)
      if (validMs(row.firstMs)) counts.first.push(row.firstMs)
    } else if (row.outcome === 'incomplete') counts.incomplete++
    else if (row.outcome === 'cancelled') counts.cancelled++
    else counts.errors++
    if (row.history?.folded) counts.folds++
    if (row.failoverFrom) counts.failovers++
    counts.retries += Math.max(0, (row.tries ?? 0) - 1)
  }
  return [...groups.values()].map(({ times, first, ...entry }) => {
    times.sort((a, b) => a - b)
    return { ...entry, p50: quantile(times, 0.5), p95: quantile(times, 0.95),
      averageFirst: first.length ? Math.round(first.reduce((a, b) => a + b, 0) / first.length) : null }
  }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

const columns = [
  ['total', 'Requests'], ['delivered', 'Delivered'], ['incomplete', 'Incomplete'], ['errors', 'Errors'],
  ['cancelled', 'Cancelled'], ['folds', 'Folds'], ['retries', 'Retries'], ['failovers', 'Failovers'],
  ['averageFirst', 'Avg first'], ['p50', 'P50'], ['p95', 'P95'],
]
// Only generated labels and validated numeric values reach this export. Even
// a provider or model name that looks like a formula never enters a cell.
export function breakdownCsv(rows, group) {
  const kind = group === 'model' ? 'model' : 'provider'
  return [[kind, ...columns.map(([key]) => ['p50', 'p95', 'averageFirst'].includes(key) ? key + 'Ms' : key)],
    ...rows.map((row, index) => [kind + '-' + (index + 1), ...columns.map(([key]) => validMs(row[key]) ? row[key] : '')]),
  ].map(cells => cells.join(',')).join('\r\n') + '\r\n'
}

export function breakdownPanel(providers) {
  return `<section class="panel flush breakdown" aria-labelledby="breakdown-title">
    <div class="card-head">
      <div><h2 id="breakdown-title">Request breakdown</h2><p id="breakdown-note">Waiting for activity</p></div>
      <div class="buttons">
        <select aria-label="Group requests by" id="breakdown-group"><option value="provider">By provider</option><option value="model">By model</option></select>
        <select aria-label="Breakdown provider" id="breakdown-provider"><option value="">All providers</option>${options(providers)}</select>
        <select aria-label="Breakdown period" id="breakdown-period">${options([...ranges].map(([id, name]) => ({ id, name })), '0')}</select>
        <button class="btn" data-do="download-csv" aria-describedby="breakdown-scope" disabled>Export CSV</button>
      </div>
    </div>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Request breakdown results" id="breakdown-results"></div>
    <p class="footnote" id="breakdown-scope">Up to 250 finished requests by start time. A failover adds a row for each destination. P50 and P95 measure total delivery time. Avg first measures time to first response. Timings use successful deliveries only. CSV replaces names with labels in table order.</p>
  </section>`
}
export function breakdownTable(rows, group) {
  if (!rows.length) return '<p class="breakdown-empty">No finished requests match these filters.</p>'
  const label = group === 'model' ? labels.model : labels.provider
  const render = (key, value) => ['p50', 'p95', 'averageFirst'].includes(key) ? duration(value) : num(value)
  return `<table><thead><tr><th scope="col">${label}</th>${columns.map(([, title]) => `<th scope="col">${title}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(row => `<tr><th scope="row" title="${esc(row.name)}">${esc(row.name)}</th>${columns.map(([key]) =>
      `<td class="${key === 'errors' && row.errors ? 'has-error' : ''}">${render(key, row[key])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
}
export function currentBreakdown(data) {
  const group = $('breakdown-group').value
  const rows = breakdown(data, { group, provider: $('breakdown-provider').value, minutes: $('breakdown-period').value })
  return { group, rows }
}
const previous = new WeakMap()
export function refreshBreakdown(data) {
  const target = $('breakdown-results')
  if (!target) return
  const { group, rows } = currentBreakdown(data)
  const count = rows.reduce((sum, row) => sum + row.total, 0)
  const limited = data.activity.length >= 250 && data.totals.requests > data.activity.length + data.queue.length
  $('breakdown-note').textContent = num(count) + ' finished' + (limited ? ' · Partial history' : '')
  target.closest('section').querySelector('[data-do="download-csv"]').disabled = !count
  const html = breakdownTable(rows, group)
  if (previous.get(target) === html) return
  const { scrollTop, scrollLeft } = target
  target.innerHTML = html
  previous.set(target, html)
  target.scrollTop = scrollTop
  target.scrollLeft = scrollLeft
}
