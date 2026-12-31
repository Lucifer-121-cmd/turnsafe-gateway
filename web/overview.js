import { $, btn, bytes, clock, duration, esc, icon, modes, num } from './ui.js'
import { clientFormats, upstreamProtocol } from './endpoint-routing.js'

// Totals are per process. Charts and percentiles use the bounded recent request list.
const windows = { '5m': 300000, '1h': 3600000 }
const samples = 60
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const short = n => (n == null ? '—' : n < 10000 ? num(n) : compact.format(n))
const percent = (n, total) => (total ? ((100 * n) / total).toFixed(1) + '%' : '—')
const dollars = n =>
  n == null ? '—' : n > 0 && n < 0.000001 ? '<$0.000001' : '$' + n.toFixed(n >= 1 ? 2 : n >= 0.01 ? 4 : 6)
const sum = values => values.reduce((a, b) => a + b, 0)
const average = values => (values.length ? Math.round(sum(values) / values.length) : null)
function percentile(values, fraction) {
  return values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] : null
}
const isError = row => ['failed', 'interrupted', 'incomplete', 'rejected'].includes(row.outcome)
const retried = row => row.tries > 1 || !!row.failoverFrom || !!row.compacted || !!row.modelFallback
const recovered = row => row.outcome === 'delivered' && retried(row)
const chip = (text, color = '') => `<span class="tag ${color}">${esc(text)}</span>`
const link = (hash, title) => `<a class="text-link" href="#${hash}">${title}${icon('arrow-right')}</a>`
const heading = (title, help, controls = '') => `<div class="card-head">
  <div><h2>${title}</h2><p>${help}</p></div>${controls}</div>`

const series = {
  Traffic: [
    ['Requests', 'aqua', 'requests'],
    ['Delivered', 'mint', 'delivered'],
    ['Errors', 'coral', 'errors'],
  ],
  Tokens: [
    ['Input', 'aqua', 'input'],
    ['Output', 'mint', 'output'],
  ],
  Latency: [
    ['Mean', 'mint', 'mean'],
    ['P95', 'gold', 'p95'],
  ],
  Cost: [['Estimated USD', 'mint', 'cost']],
}
const chartNotes = {
  Traffic: 'Requests by start time',
  Tokens: 'Input and output, including estimates',
  Latency: 'Time to first response',
  Cost: 'Estimated spend on priced requests',
}
const segment = (name, choices) =>
  `<div role="group" aria-label="${name}" class="segment">${choices
    .map(
      (label, index) =>
        `<button type="button" data-series="${name}" aria-pressed="${index === 0}">${label}</button>`,
    )
    .join('')}</div>`

export function trafficCard() {
  return `<section class="panel traffic" id="traffic">
    ${heading(
      'Traffic &amp; latency',
      '<span id="chart-note">Requests by start time</span>',
      `<div class="chart-tools">${segment('Metric', Object.keys(series))}${segment('Period', Object.keys(windows))}</div>`,
    )}
    <div id="legend" class="plot-legend"></div>
    <div class="plot"><div id="plot-art"></div>
      <div class="plot-area" id="inspection">
        <svg aria-hidden="true"><line id="crosshair" y1="0" y2="100%" /></svg>
        <output hidden id="readout" for="bucket"></output>
        <input type="range" id="bucket" aria-label="Inspect chart by time" min="0" max="${samples - 1}" value="${samples - 1}">
      </div>
    </div>
  </section>`
}

export function recoveryCard(full = false) {
  return `<section class="panel recovery-card${full ? ' expanded' : ''}">
    ${heading(
      'Recovery &amp; live events',
      'Recent retries, fallbacks and request outcomes',
      full ? link('activity', 'All requests') : link('recovery', 'View logs'),
    )}
    <div id="outcomes"></div>
    <div id="events" class="terminal" role="region" aria-label="Recent request events, newest first" tabindex="0"></div>
  </section>`
}

export function dashboard(config) {
  const active = config.profiles.find(p => p.id === config.activeId)
  const auto = config.routing?.mode && config.routing.mode !== 'manual'
  const members = auto
    ? config.routing.members.map(m => config.profiles.find(p => p.id === m.profileId)).filter(Boolean)
    : active
      ? [active]
      : []
  const translation = members.some(m => {
    const p = config.providers.find(p => p.id === m.providerId)
    return p?.enabled && Object.values(clientFormats).some(({ protocol }) => {
      const target = upstreamProtocol(p, protocol)
      return target && target !== protocol
    })
  })
  const mode = new Set(members.map(m => modes[m.mode]))
  const label = !members.length ? 'No route' : mode.size === 1 ? [...mode][0] : 'Mixed modes'
  return `<div class="dashboard">
    <div class="dash-title hero"><h2 class="eyebrow">Gateway overview</h2>
      <div class="buttons">
        <a href="#profiles" class="tag">${icon('layers')}${esc(label)}</a>
        <a href="#limits" class="tag">${icon('database')}Request limits</a>
        <button type="button" class="tag" data-do="routing">${icon('branch')}${auto ? members.length + ' in pool' : 'Manual routing'}</button>
        <a href="#providers" class="tag translate">Translation ${translation ? 'available' : 'off'}</a>
        ${btn('guide', 'Setup', 'plug-connected')}
      </div>
    </div>
    <div id="kpis" class="kpis"><p>Waiting for the gateway snapshot…</p></div>
    <div class="board-pair main-pair">
      ${trafficCard()}
      <section class="panel pool">
        ${heading(
          'Upstream provider pool',
          'Health, routing and cooldowns',
          `<div class="buttons">${chip(config.providers.length + (config.providers.length === 1 ? ' provider' : ' providers'))}${btn('reset-health', 'Reset all')}</div>`,
        )}
        <div id="provider-pool" class="pool-wrap" tabindex="0" role="region" aria-label="Provider health"></div>
        <div class="capacity" id="capacity"></div>
      </section>
    </div>
    <div class="board-pair lower-pair">
      <section class="panel pipeline">
        ${heading('Context &amp; pipeline', 'History folding and request transforms', link('sessions', 'Sessions'))}
        <div id="context"></div>
      </section>
      ${recoveryCard()}
    </div>
  </div>`
}

// Keep focused controls and scroll offsets intact across frequent live updates.
const previous = new WeakMap()
function update(id, markup) {
  const node = $(id)
  if (!node || previous.get(node) === markup) return
  previous.set(node, markup)
  const focus = node.contains(document.activeElement) && document.activeElement.dataset.id
  const scroll = node.scrollTop
  node.innerHTML = markup
  if (scroll) node.scrollTop = scroll
  if (focus)
    Array.from(node.querySelectorAll('[data-id]'))
      .find(el => el.dataset.id === focus)
      ?.focus({ preventScroll: true })
}

function timeline(rows, now, period) {
  const width = windows[period] / samples
  const bins = Array.from({ length: samples }, (_, i) => ({
    time: now - (samples - i) * width,
    requests: 0,
    delivered: 0,
    errors: 0,
    failovers: 0,
    input: 0,
    output: 0,
    tokens: 0,
    cost: 0,
    priced: 0,
    timed: [],
    counted: 0,
  }))
  for (const row of rows) {
    const i = Math.min(samples - 1, Math.floor((row.time - bins[0].time) / width))
    const bin = bins[i]
    if (!bin) continue
    bin.requests++
    if (row.outcome === 'delivered') bin.delivered++
    if (isError(row)) bin.errors++
    if (row.failoverFrom) bin.failovers++
    if (Number.isFinite(row.firstMs)) bin.timed.push(row.firstMs)
    if (row.usage) {
      bin.counted++
      bin.input += row.usage.input ?? 0
      bin.output += row.usage.output ?? 0
      bin.tokens = bin.input + bin.output
      if (Number.isFinite(row.usage.usd)) {
        bin.priced++
        bin.cost += row.usage.usd
      }
    }
  }
  for (const bin of bins) {
    bin.mean = average(bin.timed)
    bin.p95 = percentile(bin.timed, 0.95)
    if (bin.requests && !bin.priced) bin.cost = null
    if (bin.requests && !bin.counted) bin.input = bin.output = bin.tokens = null
  }
  return bins
}

// Draw in normalized coordinates so the grid and pointer share the same scale.
function line(values, color, scale, fill = false) {
  const points = values.map((value, i) =>
    value == null
      ? null
      : [Number(((100 * i) / (samples - 1)).toFixed(3)), Number((100 - (100 * value) / scale).toFixed(3))],
  )
  const paths = []
  for (let i = 0; i < points.length; i++) {
    if (!points[i]) continue
    const start = i
    while (points[i + 1]) i++
    const d = 'M' + points.slice(start, i + 1).join('L')
    if (fill && i > start) paths.push(`<path class="area" d="${d}V100H${points[start][0]}Z"/>`)
    paths.push(`<path class="curve" d="${d}${i === start ? 'h.01' : ''}"/>`)
  }
  return `<g class="${color}">${paths.join('')}</g>`
}

function kpis(data, bins) {
  const { totals: t, activity, inflight, routingStats: routing = {} } = data
  const times = activity.map(row => row.firstMs).filter(Number.isFinite)
  const inputs = (t.inputTokens ?? 0) + (t.estimatedInputTokens ?? 0)
  const rpm = activity.concat(data.queue).filter(row => row.time >= data.now - 60000).length
  const capped =
    activity.length >= 250 && activity.at(-1).time + (activity.at(-1).durationMs ?? 0) >= data.now - 60000
  const spend =
    t.unpricedRequests && !t.spentUsd
      ? 'Unpriced'
      : dollars(t.spentUsd) + (t.unpricedRequests ? ' priced' : ' est.')
  const metric = (title, value, detail, tag, field, color, help) => {
    const values = bins.map(b => b[field])
    return `<article class="panel kpi ${color}" title="${help}">
      <div class="kpi-head"><h3>${title}</h3>${chip(tag)}</div>
      <strong>${esc(value)}</strong><p>${esc(detail)}</p>
      <svg class="spark" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        ${line(values, color, Math.max(1, ...values))}</svg>
    </article>`
  }
  return (
    metric(
      'Throughput',
      short(t.requests),
      `${capped ? '≥ ' : ''}${rpm} RPM · ${percent(t.delivered, t.requests - inflight)} delivered`,
      short(inflight) + ' active',
      'requests',
      'gold',
      'Requests since startup and starts in the past minute. Trend over five minutes.',
    ) +
    metric(
      'Latency · Avg / P95',
      duration(average(times)) + ' / ' + duration(percentile(times, 0.95)),
      times.length ? 'Median ' + duration(percentile(times, 0.5)) : 'Awaiting first response',
      times.length + ' timed',
      'mean',
      'gold',
      'Time to first response from recent completed calls. Trend over five minutes.',
    ) +
    metric(
      'Token usage',
      short(inputs + (t.outputTokens ?? 0)),
      short(inputs) + ' in · ' + short(t.outputTokens) + ' out',
      spend,
      'tokens',
      'mint',
      'Input and output since startup, including estimates. Trend over five minutes.',
    ) +
    metric(
      'Failovers',
      short(routing.failovers),
      short(t.retries) + ' retries · ' + short(t.rejected) + ' rejected',
      short(t.failed + t.incomplete + t.interrupted + t.rejected) + ' errors',
      'failovers',
      'coral',
      'Failovers and failures since startup. Trend over five minutes.',
    )
  )
}

const chartValue = (n, metric) =>
  n == null ? '—' : metric === 'Latency' ? duration(n) : metric === 'Cost' ? dollars(n) : num(n)
function plot(data, rows, recentBins) {
  const panel = $('traffic')
  const selected = name => panel.querySelector(`[data-series="${name}"][aria-pressed="true"]`).textContent
  const metric = selected('Metric')
  const period = selected('Period')
  const bins = period === '5m' ? recentBins : timeline(rows, data.now, period)
  const fields = series[metric]
  const oldest = data.activity.at(-1)
  const capped = data.activity.length >= 250 && oldest.time + (oldest.durationMs ?? 0) >= bins[0].time
  const values = fields.map(([, , key]) => bins.map(b => b[key]))
  const max = Math.max(...values.flat())
  const step = max ? 10 ** Math.floor(Math.log10(max / 4)) : 1
  const unit = !max
    ? metric === 'Cost'
      ? 0.01
      : 1
    : Math.max(metric === 'Cost' ? 0 : 1, Math.ceil(max / 4 / step) * step)
  const scale = 4 * unit
  const hasData = bins.some(bin => bin.requests && fields.some(([, , key]) => bin[key] != null))
  const label = n =>
    metric === 'Cost' ? '$' + Number(n.toPrecision(3)) : metric === 'Latency' ? duration(n) : short(n)
  const note =
    metric === 'Cost'
      ? 'No priced usage in this period'
      : metric === 'Latency'
        ? 'No response timings in this period'
        : metric === 'Tokens'
          ? 'No token counts in this period'
          : 'No requests in this period'
  $('chart-note').textContent = chartNotes[metric] + (period === '5m' ? ' · 5s intervals' : ' · 1m intervals')
  update(
    'legend',
    fields.map(([name, color]) => chip(name, color)).join('') +
      (capped ? '<small>Partial history · 250 finished calls</small>' : ''),
  )
  update(
    'plot-art',
    `<div class="y-axis">${[4, 3, 2, 1, 0].map(i => `<span>${label(i * unit)}</span>`).join('')}</div>
    <div class="plot-area grid-lines">
      <svg role="img" aria-label="${metric} in the last ${period}" viewBox="0 0 100 100" preserveAspectRatio="none">
        <defs><linearGradient id="shade-plot" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
        <path class="grid" d="M0 0H100 M0 25H100 M0 50H100 M0 75H100 M0 100H100 M0 0V100 M25 0V100 M50 0V100 M75 0V100 M100 0V100"/>
        ${hasData ? fields.map(([, color], i) => line(values[i], color, scale, i === 0)).join('') : ''}
      </svg>
      ${hasData ? '' : `<p>${note}</p>`}
    </div>
    <div class="x-axis"><span>−${period}</span><span>${period === '5m' ? '−2m 30s' : '−30m'}</span><span>Now</span></div>`,
  )
  const range = $('bucket'),
    output = $('readout'),
    cursor = $('crosshair')
  const inspect = () => {
    const i = Number(range.value)
    const bin = bins[i]
    const x = (100 * i) / (samples - 1) + '%'
    cursor.setAttribute('x1', x)
    cursor.setAttribute('x2', x)
    const text = [
      clock(bin.time),
      ...fields.map(([name, , key]) => name + ' ' + chartValue(bin[key], metric)),
    ].join(' · ')
    output.textContent = text
    range.setAttribute('aria-valuetext', text)
    output.hidden = false
    output.classList.toggle('left', i > samples / 2)
  }
  const clear = () => {
    output.hidden = true
  }
  range.disabled = !hasData
  range.oninput = range.onfocus = inspect
  range.onblur = range.onpointerleave = clear
  range.onpointermove = e => {
    if (range.disabled || e.pointerType === 'touch') return
    range.value = Math.round(((samples - 1) * e.offsetX) / range.clientWidth)
    inspect()
  }
  if (!hasData) clear()
  else if (!output.hidden) inspect()
  panel.onclick = e => {
    const button = e.target.closest('[data-series]')
    if (!button) return
    for (const option of button.parentElement.children) option.setAttribute('aria-pressed', option === button)
    plot(data, rows, recentBins)
  }
}

function providerPool(config, data) {
  const health = new Map((data.providerHealth ?? config.providerHealth ?? []).map(p => [p.providerId, p]))
  const speed = new Map((data.routingStats?.providers ?? []).map(p => [p.providerId, p]))
  const auto = config.routing?.mode && config.routing.mode !== 'manual'
  const pool = new Set(auto ? config.routing.members.map(m => m.profileId) : [config.activeId])
  const participating = new Set(config.profiles.filter(p => pool.has(p.id)).map(p => p.providerId))
  const rows = config.providers.map(provider => {
    const h = health.get(provider.id)
    const routing = speed.get(provider.id)
    const state = !provider.enabled
      ? ['Disabled', 'neutral']
      : h?.state === 'open'
        ? ['Cooldown', 'gold']
        : h?.state === 'half-open'
          ? ['Probing', 'gold']
          : h?.recentFailures
            ? ['Degraded', 'gold']
            : h?.lastStatus === 429
              ? ['Limited', 'gold']
              : Number(h?.lastStatus) >= 400
                ? ['Error', 'coral']
                : h?.requests
                  ? ['Healthy', 'mint']
                  : ['Idle', 'neutral']
    const latency = duration(routing?.latencyMs ?? h?.p50Ms)
    const button =
      h?.state === 'open' || h?.state === 'half-open' || h?.recentFailures
        ? `<button type="button" class="btn reset" data-do="reset-health" data-id="${esc(provider.id)}" aria-label="Reset health for ${esc(provider.name)}">Reset</button>`
        : provider.enabled && participating.has(provider.id)
          ? chip(auto ? 'In pool' : 'Active', 'mint')
          : '<a href="#providers" class="pool-edit">Manage</a>'
    const help =
      h?.state === 'open' && h.retryAt
        ? 'Retry after ' + clock(h.retryAt)
        : h?.requests
          ? h.successes + ' successful · ' + h.rateLimited + ' rate limited'
          : 'No requests measured yet'
    return `<tr><td title="${esc(provider.name)}"><a href="#providers">${esc(provider.name)}</a></td>
      <td title="${esc(help)}">${chip(...state)}</td>
      <td title="${routing ? 'Smoothed latency over ' + routing.samples + ' samples' : 'Median latency'}">${short(h?.requests ?? 0)} · ${latency}</td>
      <td>${button}</td></tr>`
  })
  return `<table><thead><tr><th>Provider</th><th>State</th><th>Req / lat</th><th>Route</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
}

const meter = (title, value, max, suffix, color = 'mint', format = short) => `<div class="meter ${color}">
  <span>${title}</span><div><progress aria-label="${title}" max="${max || 1}" value="${max ? value : 0}"></progress>
  <span>${max ? format(value) + ' / ' + format(max) : format(value)} ${suffix}</span></div></div>`
function capacity(config, data) {
  const c = { ...config.limits, ...data.capacity }
  const cache = data.foldCacheStats
  const queued = c.queue?.queued ?? 0
  return (
    meter('Concurrency', c.inflight ?? data.inflight, c.maxInflight, 'active') +
    (queued ? meter('Provider queue', queued, c.maxInflight, 'waiting', 'gold') : '') +
    (Number.isFinite(c.buffered) ? meter('Buffer', c.buffered, c.maxBuffered, '', 'aqua', bytes) : '') +
    (cache ? meter('Fold cache', cache.entries, cache.maxEntries, 'entries') : '')
  )
}

function distribution(rows, fallback) {
  const total = sum(rows.map(([, , n]) => n))
  let offset = 0
  const parts = rows.map(([, color, n]) => {
    const x = offset
    offset += n
    return `<rect class="${color}" x="${x}" width="${n}" height="1"/>`
  })
  return `<svg class="distribution" viewBox="0 0 ${total || 1} 1" preserveAspectRatio="none" aria-hidden="true">${parts.join('')}</svg>
    <div class="distribution-key">${
      total
        ? rows
            .map(
              ([name, color, n]) =>
                `<span class="${color}">${name} ${short(n)} (${Math.round((n * 100) / total)}%)</span>`,
            )
            .join('')
        : fallback
    }</div>`
}
function pipeline(data) {
  const { totals: t, activity, routingStats: r = {} } = data
  const original = sum(activity.map(row => row.history?.original ?? 0))
  const kept = sum(activity.map(row => row.history?.forwarded ?? 0))
  const foldedTurns = Math.max(0, original - kept)
  const counters = [
    ['Folds', t.folds],
    ['Compactions', r.compactions],
    ['Corrections', t.corrections],
    ['Cache hits', r.cacheHits],
    ['Model fallbacks', r.modelFallbacks],
    ['Retries', t.retries],
    ['Translated', r.translations],
    ['Sticky sessions', r.stickySessions],
  ]
  return `<div class="turns">${distribution(
    [
      ['Retained', 'mint', kept],
      ['Folded', 'aqua', foldedTurns],
    ],
    'No history in recent requests',
  )}</div>
    <dl class="counters">${counters.map(([name, value]) => `<div><dt>${name}</dt><dd>${short(value)}</dd></div>`).join('')}</dl>
    <p class="scope-note">Turn counts include repeated history across ${num(activity.length)} recent completed requests. Counters cover this run.</p>`
}
function outcomes(data) {
  const count = predicate => data.activity.filter(predicate).length
  const rerouted = count(row => row.failoverFrom)
  const compactions = count(row => row.compacted)
  const fallbacks = count(row => row.modelFallback)
  const retriedCount = count(retried)
  return `<div class="outcome-counts"><span>Retried <b>${retriedCount}</b></span><span>Failovers <b>${rerouted}</b></span><span>Compacted <b>${compactions}</b></span><span>Model fallback <b>${fallbacks}</b></span></div>
    ${distribution(
      [
        ['Recovered', 'mint', count(recovered)],
        ['Errors', 'coral', count(row => retried(row) && isError(row))],
        ['Cancelled', 'gold', count(row => retried(row) && row.outcome === 'cancelled')],
      ],
      'No retries among recent completed requests',
    )}`
}
function events(rows, full) {
  if (!rows.length) return `<div class="waiting">${icon('terminal')}Waiting for requests</div>`
  return rows
    .map(row => ({ row, time: row.time + (row.timeline?.at(-1)?.ms ?? row.durationMs ?? 0) }))
    .sort((a, b) => b.time - a.time)
    .slice(0, full ? rows.length : 20)
    .map(({ row, time }) => {
      const color = isError(row)
        ? 'coral'
        : row.outcome === 'active'
          ? 'aqua'
          : row.outcome === 'delivered'
            ? 'mint'
            : 'neutral'
      const text = [
        row.providerName,
        row.model || row.path,
        row.tries > 1 ? '×' + row.tries : '',
        row.failoverFrom ? 'failover' : '',
        row.compacted ? 'compacted' : '',
        row.modelFallback ? 'model fallback' : '',
        row.translated ? 'translated' : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return `<button type="button" class="event ${color}" data-do="trace" data-id="${esc(row.id)}" title="${esc(text)}">
        <time>${clock(time)}</time><strong>${esc(row.status)}</strong><span>${esc(text)}</span>${icon('chevron-right')}</button>`
    })
    .join('')
}

export function refreshOverview(config, data, view) {
  const rows = data.queue.concat(data.activity)
  if ($('traffic')) {
    const bins = timeline(rows, data.now, '5m')
    if ($('kpis')) update('kpis', kpis(data, bins))
    plot(data, rows, bins)
  }
  if ($('provider-pool')) {
    update('provider-pool', providerPool(config, data))
    update('capacity', capacity(config, data))
    update('context', pipeline(data))
  }
  if ($('events')) {
    update('outcomes', outcomes(data))
    update('events', events(rows, view === 'recovery'))
  }
  if ($('cache-stats')) {
    const cache = data.foldCacheStats ?? config.foldCacheStats
    const lifetime =
      cache?.ttlMs && cache.ttlMs % 3600000 === 0
        ? num(cache.ttlMs / 3600000) + ' h'
        : num((cache?.ttlMs ?? 0) / 60000) + ' min'
    update(
      'cache-stats',
      cache
        ? `${meter('Fold cache', cache.entries, cache.maxEntries, 'entries')}
      <p>${bytes(cache.bytes)} of ${bytes(cache.maxBytes)} used · expires after ${lifetime}</p>`
        : '<p>Cache statistics unavailable</p>',
    )
  }
}
