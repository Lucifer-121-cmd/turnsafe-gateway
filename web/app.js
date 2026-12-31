import { contextError, validModel } from './codex-model.js'
import { limitsError, effortHelp } from './gateway-settings.js'
import { upstreamProtocol } from './endpoint-routing.js'
import { activityReport } from './activity-log.js'
import { currentBreakdown, breakdownCsv, refreshBreakdown } from './breakdown.js'
import {
  $,
  esc,
  icon,
  btn,
  notice,
  empty,
  providerForm,
  profileForm,
  foldHelp,
  reasoningHelp,
  keyForm,
  activityRows,
  inferenceRequest,
  inferenceResult,
  trace,
  choices,
  routingModes,
  protocolHelp,
  endpointPreview,
  strategyHelp,
  defaultRetention,
  aliasRow,
  fallbackRow,
  rateRow,
  duration,
  bytes,
  modes,
} from './ui.js'
import {
  pages,
  byId,
  selected,
  pageActions,
  overview,
  analytics,
  recovery,
  requestLimits,
  refreshDashboard,
  filters,
  sessionRows,
  providers,
  profiles,
  keys,
  guide,
  clientRoutes,
} from './views.js'

document.querySelectorAll('[data-icon]').forEach(n => (n.outerHTML = icon(n.dataset.icon)))
const drawer = $('drawer'),
  panel = $('panel'),
  confirmation = $('confirm')
let config,
  data,
  source,
  frozen,
  toastTimer,
  activeInference,
  stale = false,
  busy = false,
  loading = false
let view = 'overview',
  visibleActivity = [],
  traceId,
  lastTrace = '',
  lastRender = '',
  requestedRevision = -1
const fmt = value => String(value).padStart(2, '0')
const byKey = id => byId(config.keys, id)
const activeKeys = () => config.keys.filter(k => !k.profileId && !k.revoked).map(k => k.name)
const automaticRouting = () => (config.routing?.mode ?? 'manual') !== 'manual'
function affected(id) {
  const following = automaticRouting()
    ? config.routing.members.some(m => m.profileId === id)
    : config.activeId === id
  return config.keys
    .filter(k => !k.revoked && (k.profileId === id || (!k.profileId && following)))
    .map(k => k.name)
}
function removedDestinations(ids) {
  if (!config.routing?.members.some(m => ids.includes(m.profileId))) return ''
  if (automaticRouting() && config.routing.members.every(m => ids.includes(m.profileId)))
    return ' This removes the last routing destination. Following keys will stop working until you choose an active profile or a new routing group.'
  return ' Affected profiles will leave the routing group.'
}
const names = values => (values.length ? values.join(', ') : 'None')

function message(el, text = '', error = false) {
  el.textContent = text
  el.hidden = !text
  el.classList.toggle('error', error)
}
function toast(text, error = false) {
  const box = $('toast')
  ;(drawer.open ? drawer : document.body).append(box)
  message(box, text, error)
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => message(box), 4300)
}
async function copy(value) {
  try {
    await navigator.clipboard.writeText(value)
    toast('Copied to clipboard')
  } catch {
    toast('Clipboard unavailable. Select the value to copy it manually.', true)
  }
}
function menu(open) {
  $('side').classList.toggle('open', open)
  $('menu').setAttribute('aria-expanded', String(open))
  $('shade').hidden = !open
  $('main').inert = open
  if (open) $('close-menu').focus()
}
function close() {
  // Navigation or a portal lock can remove the drawer even during a test.
  activeInference?.abort()
  if (drawer.open) drawer.close()
  traceId = null
  lastTrace = ''
  panel.replaceChildren()
  if (drawer.contains($('toast'))) {
    document.body.append($('toast'))
    message($('toast'))
  }
}
function show(title, html) {
  traceId = null
  $('drawer-title').textContent = title
  panel.innerHTML = html
  if (!drawer.open) drawer.showModal()
  drawer.scrollTop = 0
  panel.querySelector('input:not([readonly]),select')?.focus({ preventScroll: true })
}
function ask(title, detail, action, danger = false) {
  return new Promise(resolve => {
    $('confirm-title').textContent = title
    $('confirm-info').textContent = detail
    $('accept').textContent = action
    $('accept').classList.toggle('destructive', danger)
    confirmation.returnValue = 'cancel'
    confirmation.addEventListener('close', () => resolve(confirmation.returnValue === 'yes'), { once: true })
    confirmation.showModal()
  })
}
function lock(reason = '') {
  source?.close()
  source = null
  close()
  if (confirmation.open) confirmation.close('cancel')
  menu(false)
  config = data = frozen = null
  visibleActivity = []
  lastRender = ''
  requestedRevision = -1
  $('content').replaceChildren()
  $('header-active').replaceChildren()
  $('header-routing').replaceChildren()
  $('confirm-info').textContent = ''
  $('confirm-title').textContent = ''
  message($('toast'))
  $('admin').value = ''
  $('shell').hidden = true
  $('login').hidden = false
  message($('login-error'), reason, !!reason)
}
async function api(action, input) {
  const r = await fetch('/portal/' + action, {
    method: input ? 'POST' : 'GET',
    headers: input ? { 'content-type': 'application/json', 'x-gateway': '1' } : {},
    body: input && JSON.stringify(input),
    signal: AbortSignal.timeout(16000),
    redirect: 'error',
  })
  const result = await r.json()
  if (!r.ok) {
    if (r.status === 401 && action !== 'unlock')
      lock('Your portal is locked. Use the private link to reopen it.')
    if (r.status === 409) markStale()
    throw Error(result.error?.message || 'Operation failed.')
  }
  return result
}
function markStale() {
  stale = true
  for (const area of [$('warning'), drawer.open && panel.querySelector('[data-result]')]) {
    if (!area) continue
    message(area, 'Settings changed in another window. ', true)
    const reload = document.createElement('button')
    reload.className = 'text-link'
    reload.type = 'button'
    reload.dataset.do = 'reload'
    reload.textContent = 'Review latest settings'
    area.append(reload)
  }
}
function isConnected() {
  return source?.readyState === EventSource.OPEN
}
function updateStatus() {
  if (!config) return
  const running = data?.running ?? config.running
  $('state').textContent = running ? 'Online' : 'Paused'
  $('state').classList.toggle('ok', running)
  $('live').textContent = isConnected() ? 'Live' : 'Reconnecting'
  $('live').classList.toggle('ok', isConnected())
  const pause = $('pause')
  const verb = running ? 'Pause' : 'Resume'
  if (pause.textContent !== verb || !pause.querySelector('svg')) {
    pause.innerHTML = icon(running ? 'player-pause' : 'player-play') + verb
    pause.title = verb + ' forwarding'
    pause.setAttribute('aria-label', pause.title)
  }
  $('endpoint').textContent = config.endpoint.replace(/^https?:\/\//, '')
  $('provider-count').textContent = config.providers.length
  $('inflight').hidden = !data?.inflight
  $('inflight').textContent = data?.inflight || ''
  if (!stale)
    message(
      $('warning'),
      !running
        ? 'Forwarding paused. Active calls can finish and settings remain available.'
        : source && !isConnected()
          ? data
            ? 'Showing the last snapshot while the live feed reconnects.'
            : 'Connecting to live activity…'
          : ''
    )
}
function tick() {
  if (!data || !isConnected()) return
  const secs = Math.max(0, Math.floor((Date.now() - data.startedAt) / 1000))
  $('uptime').textContent =
    'Up ' + [Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60].map(fmt).join(':')
  if (!frozen)
    document
      .querySelectorAll('[data-start]')
      .forEach(n => (n.textContent = duration(Date.now() - Number(n.dataset.start))))
}
const allRows = m => [...m.queue, ...m.activity]
function matches(row) {
  const q = $('query').value.trim().toLowerCase()
  const minutes = Number($('time-filter').value)
  return (
    (!q ||
      [row.model, row.path, row.providerName, row.profileName, row.status, row.providerCode, row.id]
        .join(' ')
        .toLowerCase()
        .includes(q)) &&
    (!minutes || row.time >= (frozen?.now ?? Date.now()) - minutes * 60000) &&
    [
      ['provider-filter', 'providerId'],
      ['profile-filter', 'profileId'],
      ['mode-filter', 'mode'],
      ['result-filter', 'outcome'],
    ].every(([id, key]) => !$(id).value || $(id).value === row[key])
  )
}
function drawRows() {
  if (!$('recent')) return
  const rows = allRows(frozen || data)
  const shown = view === 'overview' ? rows.slice(0, 6) : rows.filter(matches)
  if (view === 'activity') {
    visibleActivity = shown
    $('page-actions').querySelector('[data-do="download-logs"]').disabled = !shown.length
    $('log-count').textContent = shown.length + (shown.length === 1 ? ' request' : ' requests') + ' shown'
  }
  const markup = activityRows(shown)
  if (markup !== lastRender) {
    lastRender = markup
    const wrap = $('recent').querySelector('.table-wrap')
    const left = wrap?.scrollLeft || 0
    const top = wrap?.scrollTop || 0
    const focused = $('recent').contains(document.activeElement) ? document.activeElement.dataset.id : null
    $('recent').innerHTML = markup
    const next = $('recent').querySelector('.table-wrap')
    if (next) {
      next.scrollTop = top
      next.scrollLeft = left
    }
    if (focused) $('recent').querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true })
  }
}
function updateTrace(row, initial = false) {
  const markup = trace(row, (frozen || data)?.sessions, config)
  if (initial) {
    show('Request details', markup)
    traceId = row.id
  } else if (markup !== lastTrace) {
    const expanded = panel.querySelector('.history-details')?.open
    const focused = panel.querySelector('.history-details summary') === document.activeElement
    const top = drawer.scrollTop
    panel.innerHTML = markup
    const history = panel.querySelector('.history-details')
    if (expanded && history) history.open = true
    if (focused) history?.querySelector('summary').focus({ preventScroll: true })
    drawer.scrollTop = top
  }
  lastTrace = markup
}
function drawMetrics() {
  if (!config) return
  updateStatus()
  if (!data) return
  if ($('active-buffer-used')) $('active-buffer-used').textContent = bytes(data.capacity?.buffered)
  refreshDashboard(config, data, view)
  if ($('session-rows')) $('session-rows').innerHTML = sessionRows(config, data.sessions)
  if (!frozen) drawRows()
  if (traceId && drawer.open) {
    const row = byId(allRows(frozen || data), traceId)
    if (row) updateTrace(row)
  }
  tick()
}
const routingHelp = {
  manual: 'Following keys use the active profile. The gateway saves your group for later.',
  failover: 'Try the first available profile. The order below determines which profile comes next.',
  'round-robin': 'Rotate through the selected profiles in order.',
  weighted:
    'Share calls in proportion to each profile’s weight. A weight of 2 receives twice the share of 1.',
  'least-latency': 'Sample each available provider, then prefer the fastest recent responses.',
}
function editRouting(mode = config.routing?.mode ?? 'manual') {
  const { members = [], sticky = true, stickyTtlSec = 1800 } = config.routing ?? {}
  const saved = new Map(members.map(m => [m.profileId, m.weight]))
  const ordered = [...new Set([...saved.keys(), ...config.profiles.filter(p => !p.readOnly).map(p => p.id)])]
  const rows = ordered
    .map(id => {
      const { profile, provider } = selected(config, id)
      if (!profile || profile.readOnly || !provider) return ''
      return `<div class="stack route-member" data-member>
      <div class="options"><label><input type="checkbox" name="member" value="${esc(id)}" ${saved.has(id) ? 'checked' : ''}>
        <span>${esc(profile.name)} · ${esc(provider.name)}${provider.enabled ? '' : ' · disabled'}
          <small>${esc(provider.baseUrl)}</small></span></label></div>
      <div class="line" data-member-settings>
        <label class="grow" data-weight>Weight<input type="number" name="weight" required min="1" max="100" value="${esc(saved.get(id) ?? 1)}" aria-label="Weight for ${esc(profile.name)}"></label>
        <div class="buttons">
          <button type="button" class="btn subtle" data-do="route-up" aria-label="Move ${esc(profile.name)} up">↑ Up</button>
          <button type="button" class="btn subtle" data-do="route-down" aria-label="Move ${esc(profile.name)} down">↓ Down</button>
        </div>
      </div></div>`
    })
    .join('')
  show(
    'Edit routing',
    `<form id="routing-form" class="stack" data-rev="${config.revision}">
    <label>Routing mode<select name="mode" aria-label="Routing mode" aria-describedby="routing-help">${choices(routingModes, mode)}</select>
      <small id="routing-help"></small></label>
    <div data-automatic class="stack">
      <div><strong>Routing profiles</strong><small>Choose destinations in priority order. Following keys may send conversation history to any selected provider. Pinned keys stay on their assigned profile.</small></div>
      <div class="stack" role="group" aria-label="Routing profiles" data-members>${rows || '<p>Create a saved profile to use automatic routing.</p>'}</div>
      <div class="options"><label><input type="checkbox" name="sticky" aria-describedby="affinity-help" ${sticky ? 'checked' : ''}>Prefer the same profile for each session</label>
        <small id="affinity-help">A matching session ID gives the last successful profile priority while it remains available. A pinned key always stays on its assigned profile.</small></div>
      <label data-ttl>Session affinity (seconds)<input type="number" required name="stickyTtlSec" min="1" max="86400" value="${esc(stickyTtlSec)}"></label>
    </div>
    ${notice}<button type="submit" class="btn primary">Save routing</button>
  </form>`
  )
  updateRouting($('routing-form'))
}
function updateRouting(form) {
  const mode = form.elements.mode.value
  const manual = mode === 'manual'
  $('routing-help').textContent = routingHelp[mode]
  form.querySelector('[data-automatic]').hidden = manual
  form.querySelector('[data-ttl]').hidden = !form.elements.sticky.checked
  form.elements.stickyTtlSec.disabled = manual || !form.elements.sticky.checked
  const chosen = [...form.querySelectorAll('[name="member"]:checked')]
  for (const row of form.querySelectorAll('[data-member]')) {
    const index = chosen.indexOf(row.querySelector('[name="member"]'))
    row.querySelector('[data-member-settings]').hidden = index < 0
    row.querySelector('[data-weight]').hidden = mode !== 'weighted'
    row.querySelector('[name="weight"]').disabled = mode !== 'weighted' || index < 0
    row.querySelector('[data-do="route-up"]').disabled = index <= 0
    row.querySelector('[data-do="route-down"]').disabled = index === chosen.length - 1
  }
  if (!stale) formStatus(form, '')
}
function moveMember(button, down) {
  const form = button.form
  const rows = [...form.querySelectorAll('[name="member"]:checked')].map(n => n.closest('[data-member]'))
  const current = button.closest('[data-member]')
  const other = rows[rows.indexOf(current) + (down ? 1 : -1)]
  if (!other) return
  if (down) other.after(current)
  else other.before(current)
  updateRouting(form)
  current.querySelector('[name="member"]').focus()
}
async function saveRouting(form) {
  const mode = form.elements.mode.value
  const automatic = mode !== 'manual'
  const current = config.routing ?? {}
  const members = automatic
    ? [...form.querySelectorAll('[name="member"]:checked')].map(input => {
        const prior = current.members?.find(m => m.profileId === input.value)
        const weight = input.closest('[data-member]').querySelector('[name="weight"]')
        return {
          profileId: input.value,
          weight: weight.disabled ? (prior?.weight ?? 1) : weight.valueAsNumber,
        }
      })
    : (current.members ?? [])
  const targets = automatic ? members.map(m => selected(config, m.profileId)) : [selected(config)]
  if (automatic && !targets.some(t => t.provider?.enabled))
    throw Error('Select at least one profile with an enabled provider.')
  const destinations = targets
    .map(({ provider, profile }) =>
      provider
        ? profile.name + ' · ' + provider.baseUrl + (provider.enabled ? '' : ' (disabled)')
        : 'No active profile. Following keys will stop working until you choose one.'
    )
    .join('\n')
  const detail = `Following keys — ${names(activeKeys())}. Their requests may include conversation history. Pinned keys stay on their assigned profile.\n\n${destinations}`
  if (!(await ask('Use ' + routingModes[mode] + ' routing?', detail + codexWarning(), 'Save routing'))) return
  await mutate(
    'routing',
    {
      mode,
      members,
      sticky: automatic ? form.elements.sticky.checked : (current.sticky ?? true),
      stickyTtlSec: form.elements.stickyTtlSec.disabled
        ? (current.stickyTtlSec ?? 1800)
        : form.elements.stickyTtlSec.valueAsNumber,
    },
    'Routing saved',
    Number(form.dataset.rev)
  )
}
function renderRoutes() {
  const route = $('header-routing')
  const active = $('header-active')
  const mode = config.routing?.mode ?? 'manual'
  route.innerHTML = choices(routingModes, mode)
  route.disabled = !config.profiles.some(p => !p.readOnly)
  active.replaceChildren()
  if (!config.activeId) active.add(new Option('Select profile', ''))
  for (const p of config.profiles) {
    const provider = byId(config.providers, p.providerId)
    const option = new Option(p.name + (provider?.enabled ? '' : ' · disabled'), p.id)
    option.disabled = !provider?.enabled
    active.add(option)
  }
  active.value = config.activeId ?? ''
  active.disabled =
    mode !== 'manual' || !config.profiles.some(p => byId(config.providers, p.providerId)?.enabled)
  active.parentElement.title =
    mode === 'manual'
      ? 'Following keys use this profile'
      : 'Automatic routing takes precedence over the active profile'
}
function render() {
  if (!config) return
  if (config.gatewayVersion && $('gateway-version'))
    $('gateway-version').textContent = 'v' + config.gatewayVersion
  view = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'overview'
  document.title = pages[view] + ' · TurnSafe Gateway'
  $('page-title').textContent = pages[view]
  renderRoutes()
  $('page-actions').innerHTML = pageActions(view, config)
  document.querySelectorAll('nav a').forEach(n => {
    if (n.hash === '#' + view) n.setAttribute('aria-current', 'page')
    else n.removeAttribute('aria-current')
  })
  lastRender = ''
  frozen = null
  visibleActivity = []
  const content = {
    overview: () => overview(config),
    analytics: () => analytics(config),
    recovery: () => recovery(config),
    limits: () => requestLimits(config),
    activity: () => filters(config),
    sessions: () =>
      '<section class="panel flush" id="session-rows"></section><p class="footnote">Turns shows the total → unchanged count in the latest request. Each request with folding counts once, even if it includes earlier turns again. Incremental requests may include only part of the history.</p>',
    providers: () => providers(config, config.checks),
    profiles: () => profiles(config),
    keys: () => keys(config),
  }
  $('content').innerHTML = content[view]()
  if ($('limits-form')) updateLimits($('limits-form'))
  drawMetrics()
}
async function refresh(revision) {
  if (loading || !config || revision <= config.revision) return
  if (busy || drawer.open || confirmation.open || $('provider-form')) {
    markStale()
    return
  }
  loading = true
  const before = config.revision
  try {
    const next = await api('config')
    if (config && !busy && !drawer.open && config.revision === before && next.revision > before) {
      config = next
      render()
    } else if (config && next.revision > config.revision) markStale()
  } catch {
    markStale()
  } finally {
    loading = false
  }
}
function connectLive() {
  source?.close()
  source = new EventSource('/portal/events')
  source.onopen = updateStatus
  source.onmessage = e => {
    const incoming = JSON.parse(e.data)
    if (!config || incoming.revision < config.revision) return
    data = incoming
    if (incoming.revision > config.revision) {
      if (busy) requestedRevision = incoming.revision
      else refresh(incoming.revision)
    }
    if (
      incoming.revision === config.revision &&
      (JSON.stringify(incoming.checks) !== JSON.stringify(config.checks) ||
        JSON.stringify(incoming.lastDeliveries) !== JSON.stringify(config.lastDeliveries) ||
        JSON.stringify(incoming.usage) !== JSON.stringify(config.usage) ||
        JSON.stringify(incoming.providerHealth) !== JSON.stringify(config.providerHealth))
    ) {
      config.checks = incoming.checks
      config.lastDeliveries = incoming.lastDeliveries
      config.usage = incoming.usage
      config.providerHealth = incoming.providerHealth
      if (view === 'providers' && !drawer.open) render()
    }
    drawMetrics()
  }
  source.onerror = () => {
    updateStatus()
    if (source?.readyState === EventSource.CLOSED) {
      api('config')
        .then(() => {
          if (config && source?.readyState === EventSource.CLOSED)
            setTimeout(() => {
              if (config) connectLive()
            }, 2500)
        })
        .catch(() => {
          if (config) message($('warning'), 'Live feed disconnected. Reload to reconnect.')
        })
    }
  }
}
async function start(key) {
  if (key) await api('unlock', { key })
  config = await api('config')
  stale = false
  $('login').hidden = true
  $('shell').hidden = false
  render()
  // Management stays usable even if no live snapshot has arrived.
  connectLive()
  const current = await api('metrics').catch(() => null)
  if (config && current && (!data || current.now >= data.now)) {
    data = current
    drawMetrics()
  }
}
async function mutate(action, values, ok, revision = config.revision) {
  const result = await api(action, { ...values, revision })
  config = result.config
  stale = false
  if (data) {
    data.running = config.running
    data.checks = config.checks
  }
  close()
  render()
  if (ok) toast(ok)
  return result
}
function updateLimits(form) {
  const body = form.elements.maxBodyMiB.valueAsNumber
  const buffer = form.elements.maxBufferMiB.valueAsNumber
  const issue = limitsError(body, buffer)
  const dirty = body !== config.requestLimits.maxBodyMiB || buffer !== config.requestLimits.maxBufferMiB
  if (dirty) form.dataset.dirty = 'true'; else delete form.dataset.dirty
  message($('limits-hint'), issue || (body > 256 ? 'Large buffers can increase memory pressure.' : ''), !!issue)
  form.querySelector('[type="submit"]').disabled = !!issue || !dirty
  form.querySelector('[type="reset"]').disabled = !dirty
}
async function saveLimits(form) {
  const body = form.elements.maxBodyMiB.valueAsNumber
  const buffer = form.elements.maxBufferMiB.valueAsNumber
  const issue = limitsError(body, buffer)
  if (issue) throw Error(issue)
  await mutate('request-limits', { maxBodyMiB: body, maxBufferMiB: buffer }, 'Limits saved', Number(form.dataset.rev))
}
function providerInput(form) {
  const f = new FormData(form)
  const aliases = f.getAll('modelAlias').map(s => s.trim())
  const targets = f.getAll('modelTarget').map(s => s.trim())
  const fallbackModels = f.getAll('fallbackModel').map(s => s.trim())
  if (new Set(aliases).size !== aliases.length) throw Error('Use a different name for each model alias.')
  if (new Set(fallbackModels).size !== fallbackModels.length)
    throw Error('Each fallback model must be unique.')
  if (!f.has('endpoint')) {
    form.querySelector('[name="endpoint"]').closest('details').open = true
    throw Error('Enable Responses or Chat Completions in Supported endpoints.')
  }
  const rates = [...form.querySelectorAll('.rate-row')].map(row => {
    const model = row.querySelector('[name="rateModel"]').value.trim()
    const input = row.querySelector('[name="inputRate"]')
    const output = row.querySelector('[name="outputRate"]')
    if (!model || (input.value === '') !== (output.value === '')) {
      row.closest('details').open = true
      throw Error('Each price row needs a model ID. Enter both prices or leave both blank for context only.')
    }
    return {
      model,
      inputRate: input.value === '' ? null : input.valueAsNumber,
      outputRate: output.value === '' ? null : output.valueAsNumber,
      context: Number(row.querySelector('[name="context"]').value || 0),
    }
  })
  return {
    id: form.dataset.id || undefined,
    name: f.get('name').trim(),
    baseUrl: f.get('baseUrl').trim(),
    apiKey: f.get('apiKey').trim(),
    model: (f.get('model') || f.get('manualModel') || '').trim(),
    clientKeyMode: f.get('clientKeyMode') || null,
    codexContextWindow: form.elements.codexContextWindow.valueAsNumber,
    codexAutoCompact: form.elements.codexAutoCompact.valueAsNumber,
    protocol: f.get('protocol'),
    translateAll: f.has('translateAll'),
    reasoningEffort: f.get('reasoningEffort'),
    modelMap: Object.fromEntries(aliases.map((alias, i) => [alias, targets[i]])),
    fallbackModels,
    endpoints: f.getAll('endpoint'),
    ...(config.reasoningControls && { nativeCompact: f.has('nativeCompact') }),
    extraRoutes: f.has('extraRoutes'),
    mode: f.get('mode') || undefined,
    ...(form.elements.inputLimitEnabled &&
      f.get('mode') !== 'relaydesk' && {
        inputLimitEnabled: f.has('inputLimitEnabled'),
      }),
    breakerThreshold: Number(f.get('breakerThreshold') || 5),
    breakerCooldownSec: Number(f.get('breakerCooldownSec') || 30),
    rates,
    revision: Number(form.dataset.rev),
  }
}
function formStatus(form, text, error = false) {
  message(form.querySelector('[data-result]'), text, error)
}
function updateHistory(form) {
  const { mode, foldStrategy, keepTurns, retainTurns, foldStyle } = form.elements
  const relay = mode.value === 'relaydesk'
  const standalone = foldStyle.value === 'standalone'
  const strategy = standalone ? 'classic' : foldStrategy.value
  foldStrategy.disabled = standalone
  if (standalone) foldStrategy.value = 'classic'
  $('strategy-help').textContent = standalone
    ? 'Standalone TurnSafe uses Classic folding.'
    : strategyHelp[strategy]
  form.querySelector('[data-keep]').hidden = strategy === 'maximal'
  keepTurns.disabled = relay || strategy === 'maximal'
  form.querySelector('[data-retain]').hidden = strategy !== 'windowed'
  retainTurns.disabled = relay || strategy !== 'windowed'
  if (keepTurns.valueAsNumber >= 4 && keepTurns.valueAsNumber <= 10000) {
    const previous = Number(retainTurns.max)
    retainTurns.max = keepTurns.value
    if (
      previous !== keepTurns.valueAsNumber &&
      !retainTurns.dataset.edited &&
      retainTurns.valueAsNumber === defaultRetention(previous)
    )
      retainTurns.value = defaultRetention(keepTurns.valueAsNumber)
    else if (retainTurns.valueAsNumber > keepTurns.valueAsNumber) retainTurns.value = keepTurns.value
  }
  form.querySelector('[data-history]').hidden = relay
  const toggle = form.elements.inputLimitEnabled
  if (toggle) toggle.disabled = relay
  if (form.elements.maxInputTokens) {
    const off = toggle?.checked === false
    form.elements.maxInputTokens.disabled = relay || off
    form.querySelector('[data-limit-value]').hidden = off
  }
  const style = form.elements.foldStyle.value
  $('fold-help').textContent = foldHelp[style]
  const settings = form.querySelector('[data-responses-settings]')
  if (!settings) return
  const provider = byId(config.providers, form.elements.providerId.value)
  const target = upstreamProtocol(provider, 'responses')
  settings.hidden = !target
  settings.querySelector('[data-reasoning-policy]').hidden = style !== 'lossless'
  const native = target === 'responses'
  settings.querySelector('[data-translation-note]').hidden = native
  settings.querySelector('.native-settings').hidden = !native
  const policy = form.elements.reasoningPolicy.value
  $('reasoning-help').textContent = !native
    ? policy === 'summaries'
      ? 'Quote available summaries for older items during local folding.'
      : 'The policy applies during local folding, before translation.'
    : strategy !== 'classic' && ['stable', 'auto'].includes(policy)
      ? 'Keep encrypted items intact during local folding. The folding strategy sets the boundary for older history.'
      : reasoningHelp[policy]
  form.elements.compactThreshold.disabled = settings.hidden || relay || !native
  form.elements.autoCompact.disabled = form.elements.compactThreshold.disabled || !provider?.nativeCompact
  $('auto-compact-help').textContent = form.elements.autoCompact.disabled
    ? 'Enable /v1/responses/compact for a provider using the Native or Responses protocol.'
    : form.elements.maxAttempts.valueAsNumber < 3
      ? 'Recovery needs at least 3 total attempts. Increase Total attempts to allow a compaction call and a retry. Both may incur charges.'
      : 'After a context error on a Responses request, send eligible older history for compaction and retry. This requires two remaining attempts and may incur additional charges.'
}
function connectKey(id) {
  show('Client setup', guide(config, id))
}
function changeGuide(control) {
  if (busy || !config) return
  const key = $('guide-key').value
  const client = $('guide-client')?.value
  const format = $('guide-format')?.value
  const appId = $('guide-harness')?.value
  // Replace the old selection entirely, including any revealed key and test
  // result. Keep keyboard focus on the control being changed.
  panel.innerHTML = guide(config, key, client, format, appId)
  if (stale) markStale()
  $(control.id)?.focus({ preventScroll: true })
}
function codexWarning() {
  return config.codexIntegration
    ? '\n\nCodex keeps its current model, context and subagent settings. Review Client setup → Codex before using a different route.'
    : ''
}

function updateCodexLimit(field) {
  const dirty = field.value !== field.dataset.saved
  $('codex-save').hidden = !dirty
  const apply = panel.querySelector('[data-do="codex-apply"], [data-do="harness-apply"]')
  const copy = panel.querySelector('[data-do="copy-codex"]')
  if (apply) apply.disabled = dirty
  if (copy) copy.disabled = dirty
}

async function saveCodexLimit(id) {
  const field = $('codex-limit')
  if (!field.checkValidity()) throw Error('Enter a whole number of subagents. Use 0 to disable spawning.')
  const profile = byId(config.profiles, id)
  const key = $('guide-key').value
  const appId = $('guide-harness')?.value
  const updated = await api('profile', {
    revision: Number($('guide').dataset.rev), id, name: profile.name, providerId: profile.providerId,
    codexSubagents: field.valueAsNumber,
  })
  config = updated.config
  render()
  panel.innerHTML = guide(config, key, 'responses', undefined, appId)
  toast('Limit saved to the profile. Apply it to Codex when ready.')
}

function showCodexResult(text, undo) {
  const result = $('codex-result')
  result.textContent = text
  if (undo) result.insertAdjacentHTML('beforeend', btn('codex-undo', 'Undo changes', 'refresh', undo, 'subtle'))
  result.hidden = false
  result.scrollIntoView?.({ block: 'nearest' })
}

async function applyCodex() {
  const key = byKey($('guide-key').value)
  const request = { keyId: key.id, revision: Number($('guide').dataset.rev) }
  if (!config.codexModelSettings) throw Error('Restart the gateway and refresh the dashboard to apply model settings.')
  const preview = await api('codex-preview', request)
  const restart = 'Restart Codex to load the settings. Resumed chats can retain previous tools.' +
    (preview.limit ? '' : ' For a provider that forbids subagents, start a new chat after restart.')
  if (!preview.changed) {
    if ($('codex-result').querySelector('[data-do="codex-undo"]')) return toast('Already configured.')
    return showCodexResult('Already configured. ' + restart)
  }
  const detail = [
    preview.file,
    '',
    (preview.replacesCustom ? 'Replace the entire existing custom provider' : 'Select the custom provider') +
      ' and connect to ' + preview.base + '.',
    'Save the local key “' + key.name + '” as plaintext in this file. The upstream key stays in TurnSafe.',
    preview.limit ? 'Allow up to ' + preview.limit + (preview.limit === 1 ? ' child agent' : ' child agents') + ' per chat.' : 'Turn off subagent spawning for new chats.',
    'Model · ' + preview.model,
    'Context window · ' + preview.codexContextWindow.toLocaleString() + ' tokens',
    'Auto-compact at · ' + preview.codexAutoCompact.toLocaleString() + ' tokens',
    '',
    preview.exists ? 'Save a private backup beside the original first.' : 'Create the new configuration file.',
    'These defaults apply across Codex after restart. Existing chats stay on disk and may retain earlier tools.',
  ].join('\n')
  if (!(await ask('Update Codex settings?', detail, 'Apply to Codex'))) return
  assertFresh()
  const result = await api('codex-apply', { ...request, receipt: preview.receipt })
  showCodexResult('Applied. ' + restart +
    (result.backup ? ' Backup saved beside config.toml as ' + result.backup + '. Undo is available here for 10 minutes.' : ''), result.undo)
}

async function undoCodex(receipt) {
  if (!(await ask('Restore Codex settings?', 'Restore the file from before this update. This also restores its previous provider and credentials. Your gateway profiles stay unchanged.', 'Restore settings'))) return
  const result = await api('codex-undo', { receipt })
  showCodexResult('Restored the previous settings. Restart Codex. The replaced file was backed up as ' + result.backup + '.')
}

function showHarnessResult(text, undo) {
  const result = $('harness-result')
  result.textContent = text
  if (undo) result.insertAdjacentHTML('beforeend', btn('harness-undo', 'Undo changes', 'refresh', undo, 'subtle'))
  result.hidden = false
  result.scrollIntoView?.({ block: 'nearest' })
}

async function applyHarness() {
  const appId = $('guide-harness')?.value
  if (!appId) throw Error('Choose a harness first.')
  const key = byKey($('guide-key').value)
  const request = { appId, keyId: key.id, revision: Number($('guide').dataset.rev) }
  const preview = await api('harness-preview', request)
  if (!preview.changed) return showHarnessResult('Already configured for ' + preview.app + '.')
  const detail = [
    preview.file,
    '',
    'Connect ' + preview.app + ' to ' + preview.base + '.',
    'Use model ' + preview.model + '.',
    'Store the selected local gateway key “' + key.name + '” in the harness config. The upstream provider key remains in TurnSafe.',
    'Existing data fields are retained. JSON formatting and comments may be normalized.',
    '',
    preview.exists ? 'Save a private backup beside the current file first.' : 'Create the new configuration file.',
    'This changes the gateway account’s config on the server. An SSH-forwarded dashboard writes on that server.',
  ].join('\n')
  if (!(await ask('Apply harness settings?', detail, 'Apply settings'))) return
  assertFresh()
  const result = await api('harness-apply', { ...request, receipt: preview.receipt })
  showHarnessResult('Applied to ' + preview.app + '.' +
    (result.backup ? ' Backup saved as ' + result.backup + '. Undo is available here for 10 minutes.' : ''), result.undo)
}

async function undoHarness(receipt) {
  if (!(await ask('Restore harness settings?', 'Restore the previous configuration file from its TurnSafe backup. Any edits made since applying will be preserved and block this undo.', 'Restore settings'))) return
  const result = await api('harness-undo', { receipt })
  showHarnessResult('Restored the previous harness settings.' + (result.backup ? ' The replaced file was backed up as ' + result.backup + '.' : ''))
}

async function reveal(id, revision) {
  return (await api('reveal', { id, revision })).token
}
function assertFresh() {
  if (stale) throw Error('Settings changed in another window. Reload and review the current selection.')
}
async function saveProvider(form) {
  if (!config.codexModelSettings) throw Error('Restart the gateway and refresh the dashboard before saving model settings.')
  const fields = providerInput(form)
  if (!validModel(fields.model)) throw Error('Fetch models and choose a valid model before saving.')
  const issue = contextError(fields.codexContextWindow, fields.codexAutoCompact)
  if (issue) throw Error(issue)
  const old = byId(config.providers, fields.id)
  const returnKey = form.dataset.returnKey
  const modelChanged = old && ['model', 'codexContextWindow', 'codexAutoCompact'].some(k => old[k] !== fields[k])
  if (old) {
    const changed = old.baseUrl !== fields.baseUrl.replace(/\/+$/, '')
    if (changed && !fields.apiKey) throw Error('Re-enter the provider key for a new URL.')
    const affected = config.profiles.filter(p => p.providerId === old.id)
    const losesRecovery = old.nativeCompact && !fields.nativeCompact && affected.some(p => p.autoCompact)
    if (changed || fields.apiKey || losesRecovery) {
      const names = affected.map(p => p.name)
      if (
        !(await ask(
          'Update ' + old.name + '?',
          old.baseUrl +
            ' → ' +
            fields.baseUrl +
            '. Future calls will use the new connection. Session counters start fresh when the account changes. Profiles affected — ' +
            (names.join(', ') || 'none') +
            '.' +
            (losesRecovery ? ' This change turns off automatic context recovery for these profiles.' : ''),
          'Save changes'
        ))
      )
        return
    }
  }
  formStatus(form, 'Saving…')
  const result = await mutate('provider', fields, old ? 'Changes saved' : '', fields.revision)
  if (result.keyId) {
    connectKey(result.keyId)
    toast(result.keyReused ? 'Provider saved · shared gateway key reused' : 'Provider and local key saved')
  } else if ((returnKey || modelChanged) && config.codexIntegration && upstreamProtocol(fields, 'responses')) {
    const eligible = key => clientRoutes(config, key, 'responses').some(r => r.provider.id === old.id)
    const key = config.keys.find(k => k.id === returnKey && eligible(k)) ||
      config.keys.find(k => !k.profileId && eligible(k)) || config.keys.find(eligible)
    if (key) {
      show('Client setup', guide(config, key.id, 'responses'))
      toast('Provider saved. Review the settings before applying to Codex.')
    } else toast('Provider saved. Activate the profile or create a pinned key to connect Codex.')
  }
}
async function saveProfile(form) {
  const f = new FormData(form)
  const fields = { ...Object.fromEntries(f), id: form.dataset.id || undefined }
  if (config.standaloneFoldingSupported) {
    fields.standaloneFolding = fields.foldStyle === 'standalone'
    if (fields.standaloneFolding) fields.foldStyle = 'lossless'
  }
  for (const key of ['maxAttempts', 'timeoutSec', 'keepTurns', 'retainTurns', 'concurrency', 'codexSubagents', 'outputReserve'])
    if (fields[key] != null) fields[key] = Number(fields[key])
  if (fields.standaloneFolding) fields.foldStrategy = 'classic'
  if (fields.mode !== 'relaydesk') {
    fields.foldCache = f.has('foldCache')
    if (form.elements.autoCompact) fields.autoCompact = f.has('autoCompact')
  } else {
    delete fields.foldCache
    delete fields.autoCompact
  }
  fields.dailyUsd = Number(fields.dailyUsd)
  if (form.elements.inputLimitEnabled && fields.mode !== 'relaydesk')
    fields.inputLimitEnabled = f.has('inputLimitEnabled')
  if (fields.maxInputTokens != null)
    fields.maxInputTokens = fields.maxInputTokens === '' ? null : Number(fields.maxInputTokens)
  if (fields.compactThreshold != null) fields.compactThreshold = Number(fields.compactThreshold)
  if (fields.compactThreshold > 0 && fields.compactThreshold < 1000) {
    form.querySelector('.native-settings').open = true
    form.elements.compactThreshold.setAttribute('aria-invalid', 'true')
    return formStatus(form, 'Enter 0 or a threshold of at least 1,000 tokens.', true)
  }
  const p = byId(config.profiles, fields.id)
  if (p) {
    const { provider } = selected(config, p.id)
    const next = byId(config.providers, fields.providerId)
    const info =
      provider.baseUrl +
      ' → ' +
      next.baseUrl +
      '. Mode — ' +
      modes[fields.mode] +
      '. Affected keys — ' +
      names(affected(p.id)) +
      '. The next request can include conversation history.' +
      (fields.inputLimitEnabled === false && p.inputLimitEnabled !== false
        ? ' This profile will keep folding turns without enforcing a local input token limit.'
        : '') +
      (fields.mode !== 'relaydesk' && fields.standaloneFolding && !p.standaloneFolding
        ? ' Standalone TurnSafe quotes older summaries and omits older encrypted items from the request.'
        : '') +
      (fields.foldCache && !p.foldCache
        ? ' The gateway will keep an encrypted local copy of folded history.'
        : '') +
      (fields.autoCompact && !p.autoCompact
        ? ' Context recovery may send older history to the provider and incur additional charges.'
        : '') +
      (p.providerId !== fields.providerId ? removedDestinations([p.id]) : '')
    if (!(await ask('Update ' + p.name + '?', info + (fields.codexSubagents !== p.codexSubagents ? codexWarning() : ''), 'Save profile'))) return
  }
  await mutate('profile', fields, 'Profile saved', Number(form.dataset.rev))
}
async function activate(id) {
  const { provider, profile } = selected(config, id)
  const before = selected(config).provider
  const detail = automaticRouting()
    ? `Use ${provider.baseUrl} for Manual routing. Automatic routing will continue until you switch back to Manual.`
    : `${before?.baseUrl || 'No active provider'} → ${provider.baseUrl}. Mode — ${modes[profile.mode]}. Following keys — ${names(activeKeys())}. The next call may include prior conversation history. Running calls keep their original destination.`
  if (await ask('Activate ' + profile.name + '?', detail + codexWarning(), 'Activate profile'))
    await mutate('activate', { id }, 'Active profile updated')
}
function switcher() {
  const rows = config.profiles.filter(p => byId(config.providers, p.providerId)?.enabled)
  show(
    'Select active profile',
    rows.length
      ? `<div class="stack"><p>This switches keys that follow the active profile. Pinned keys stay on their selected profile.</p>
    ${rows
      .map(
        p => `<button class="choice" data-do="activate" data-id="${p.id}" ${config.activeId === p.id ? 'disabled' : ''}>
      <span><strong>${esc(p.name)}</strong><small>${esc(byId(config.providers, p.providerId).baseUrl)} · ${modes[p.mode]}</small></span>
      ${icon(config.activeId === p.id ? 'check' : 'chevron-right')}</button>`
      )
      .join('')}</div>`
      : empty(
          'No available profiles',
          'Enable a provider and create its profile.',
          'server',
          btn('manage-profiles', 'Manage profiles', 'arrow-right')
        )
  )
}
// Keep the catalog local to the open editor. Model aliases may change after
// discovery. Only aliases targeting a listed model belong in the picker.
const catalogs = new WeakMap()
function updateModelAliases(form, selected = form.elements.model.value) {
  const models = catalogs.get(form)
  if (!models) return
  const select = form.elements.model
  select.querySelector('optgroup')?.remove()
  const aliases = new Set()
  for (const row of form.querySelectorAll('[data-alias]')) {
    const alias = row.querySelector('[name="modelAlias"]').value.trim()
    const target = row.querySelector('[name="modelTarget"]').value.trim()
    if (validModel(alias) && !models.has(alias) && models.has(target)) aliases.add(alias)
  }
  if (aliases.size) {
    const group = document.createElement('optgroup')
    group.label = 'Model aliases'
    for (const id of aliases) group.append(new Option(id, id))
    select.append(group)
  }
  select.value = models.has(selected) || aliases.has(selected) ? selected : ''
}

function modelOptions(form, models, selected, placeholder) {
  catalogs.delete(form)
  const select = form.elements.model
  select.replaceChildren(new Option(placeholder, ''), ...models.map(id => new Option(id, id)))
  select.value = models.includes(selected) ? selected : ''
  const manual = form.elements.manualModel
  manual.disabled = true
  manual.required = false
  manual.value = ''
  manual.closest('label').hidden = true
  select.disabled = false
  select.hidden = false
  form.querySelector('datalist').replaceChildren(...models.map(id => new Option(id, id)))
}

function clearCatalog(form, old) {
  const same = old && old.baseUrl === form.elements.baseUrl.value.trim().replace(/\/+$/, '') &&
    !form.elements.apiKey.value.trim() && old.protocol === form.elements.protocol.value
  const saved = same && old.model
  modelOptions(form, saved ? [saved] : [], saved, saved ? 'Choose a model' : 'Fetch models to choose')
  message(form.querySelector('#catalog-status'), saved
    ? 'Saved selection. Fetch models to change it.' : 'Fetch models for this connection, then choose a model.')
}

async function fetchModels(form) {
  // Discovery needs only connection details. The model and token fields
  // are validated on Save, after the user has a list to choose from.
  const fields = form.elements
  const status = form.querySelector('#catalog-status')
  if (!fields.baseUrl.checkValidity() || !fields.apiKey.checkValidity())
    return message(status, 'Enter the API base URL and provider key first.', true)
  const input = {
    id: form.dataset.id || undefined, revision: Number(form.dataset.rev),
    name: fields.namedItem('name').value.trim() || 'Provider draft',
    baseUrl: fields.baseUrl.value.trim(), apiKey: fields.apiKey.value.trim(),
    protocol: fields.protocol.value, model: '',
  }
  message(status, 'Fetching models…')
  const previous = fields.model.value || fields.manualModel.value.trim()
  let result
  try {
    result = await api('test', input)
  } catch (error) {
    if (!stale) message(status, error.message, true)
    return
  }
  const models = result.models || []
  const details = (result.status ? 'HTTP ' + result.status + ' · ' : '') + result.message
  if (result.kind === 'catalog') {
    modelOptions(form, models, previous, 'Choose a model')
    catalogs.set(form, new Set(models))
    updateModelAliases(form, previous)
    const missing = previous && !fields.model.value
    message(status, details + (missing ? ' The previous model is unavailable. Choose another.' : ''), missing)
  } else if (['unsupported', 'large'].includes(result.kind)) {
    modelOptions(form, [], '', '')
    fields.model.disabled = fields.model.hidden = true
    const manual = fields.manualModel
    manual.disabled = manual.closest('label').hidden = false
    manual.required = true
    manual.value = previous
    message(status, details)
  } else message(status, details, true)
}

async function providerCheck(p) {
  toast('Checking ' + p.name + '…')
  const result = await api('test', { ...p, revision: config.revision })
  const failed = !['catalog', 'unsupported'].includes(result.kind)
  toast((result.status ? 'HTTP ' + result.status + ' · ' : '') + result.message, failed)
  if (config && view === 'providers') {
    config.checks[p.id] = { kind: result.kind, time: Date.now() }
    render()
  }
}
async function checkProviders() {
  const { revision, providers } = config
  const enabled = providers.filter(p => p.enabled)
  if (!enabled.length) return toast('Enable a provider before checking its catalog.')
  if (
    !(await ask(
      'Check enabled providers?',
      'Request the model catalog from each enabled provider. No inference requests will be sent. Destinations — ' +
        enabled.map(p => p.baseUrl).join(', '),
      'Test providers'
    ))
  )
    return
  let verified = 0,
    unavailable = 0
  for (const [index, p] of enabled.entries()) {
    if (!config || config.revision !== revision || requestedRevision > revision) return
    toast(`Checking ${index + 1} of ${enabled.length} · ${p.name}`)
    try {
      const result = await api('test', { ...p, revision })
      if (!config) return
      config.checks[p.id] = { kind: result.kind, status: result.status, time: Date.now() }
      if (result.kind === 'catalog') verified++
      else if (result.kind === 'unsupported') unavailable++
    } catch (error) {
      if (stale || !config) throw error
      config.checks[p.id] = { kind: 'failed', time: Date.now() }
    }
  }
  if (view === 'providers') render()
  const failed = enabled.length - verified - unavailable
  toast(`Model catalogs · ${verified} verified · ${unavailable} unsupported · ${failed} failed`, !!failed)
}
async function resetRuntime(action, provider) {
  const clearing = action === 'clear-fold-cache'
  const title = clearing
    ? 'Clear folded history cache?'
    : 'Reset health for ' + (provider?.name || 'all providers') + '?'
  const detail = clearing
    ? 'Delete encrypted history prefixes and in-memory compaction checkpoints for all profiles. Input-limit archives stay on disk.'
    : 'Clear recent failures, cooldowns, routing latency and session affinity. Requests can reach these providers again immediately.'
  if (!(await ask(title, detail, clearing ? 'Clear cache' : 'Reset health', clearing))) return
  await mutate(
    action,
    provider ? { providerId: provider.id } : {},
    clearing ? 'Cache cleared' : 'Provider health reset'
  )
  const current = await api('metrics').catch(() => null)
  if (config && current && (!data || current.now >= data.now)) data = current
  drawMetrics()
}
async function testInference(form) {
  const box = $('guide')
  const revision = Number(box.dataset.rev)
  const f = new FormData(form)
  const endpoint = f.get('endpoint')
  const model = f.get('model').trim()
  const text = 'Reply with OK.'
  const request = inferenceRequest(endpoint, model, text)
  const key = byKey(form.dataset.id)
  const eligible = clientRoutes(config, key, endpoint)
  if (!eligible.length) throw Error('Select an endpoint supported by this key’s route.')
  const destinations = eligible.map(r => r.profile.name + ' · ' + r.provider.baseUrl).join('\n')
  const detail = `Send “Reply with OK.” using ${model} to ${request.path}? This may incur provider charges.\n\nPossible destinations\n${destinations}`
  if (!(await ask('Send a live request?', detail, 'Send request'))) return
  if (!form.isConnected) return
  const token = await reveal(key.id, revision)
  if (!form.isConnected) return
  // Routing picks the first profile at dispatch time. Attempts share one
  // deadline, so allow the longest eligible timeout plus time for the reply.
  const profileTimeoutSec = Math.max(...eligible.map(({ profile }) => profile.timeoutSec))
  const waitLimitSec = profileTimeoutSec + 10
  const controller = new AbortController()
  activeInference = controller
  const cancel = box.querySelector('[data-do="cancel-inference"]')
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Dashboard wait limit reached', 'TimeoutError'))
  }, waitLimitSec * 1000)
  try {
    cancel.hidden = false
    form.setAttribute('aria-busy', 'true')
    formStatus(box, 'Waiting for the provider… This route allows up to ' + profileTimeoutSec + ' seconds.')
    cancel.focus()
    const { status, check } = await readInference(request, endpoint, token, revision, controller.signal)
    controller.signal.throwIfAborted()
    // A streaming heartbeat can start HTTP 200 before the upstream replies.
    const prefix = check.done || status >= 400 ? 'HTTP ' + status + ' · ' : ''
    formStatus(box, prefix + check.message, !check.done)
  } catch (error) {
    if (!controller.signal.aborted) throw error
    if (controller.signal.reason?.name === 'TimeoutError') {
      formStatus(box, 'The dashboard stopped waiting after ' + waitLimitSec +
        ' seconds. Completion is unconfirmed. Check Activity before retrying.', true)
    } else {
      formStatus(box, 'Test cancelled in the dashboard. The provider may have received it. Check Activity before retrying.', true)
    }
  } finally {
    clearTimeout(timer)
    activeInference = undefined
    cancel.hidden = true
    form.removeAttribute('aria-busy')
  }
}
async function readInference(request, endpoint, token, revision, signal) {
  const response = await fetch(request.path, {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'x-gateway-revision': String(revision),
    },
    body: JSON.stringify(request.body),
  })
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  let result = ''
  if (reader) {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      result += part.value
      if (result.length > 512000) {
        await reader.cancel()
        throw Error('Large response. Check Activity for details.')
      }
    }
  }
  return { status: response.status, check: inferenceResult(response.ok, endpoint, result, response.status) }
}
async function remove(kind, id) {
  const record = byId(config[kind + 's'], id)
  const spec =
    kind === 'provider'
      ? record.baseUrl + '. Its profiles and pinned keys will also be deleted.'
      : kind === 'profile'
        ? selected(config, id).provider.baseUrl +
          '. Its pinned keys will also be deleted. Affected keys — ' +
          names(affected(id)) +
          '.'
        : 'Clients using this key will stop working.'
  const removed =
    kind === 'provider'
      ? config.profiles.filter(p => p.providerId === id).map(p => p.id)
      : kind === 'profile'
        ? [id]
        : []
  if (
    await ask(
      'Delete ' + record.name + '?',
      spec + removedDestinations(removed) + ' This cannot be undone.',
      'Delete',
      true
    )
  ) {
    await mutate(kind + '-delete', { id }, 'Deleted ' + record.name)
  }
}
async function changeKey(action, id) {
  const k = byKey(id)
  const { provider } = selected(config, k.profileId ?? config.activeId)
  const operation = action === 'rotate' ? (k.revoked ? 'Regenerate' : 'Rotate') : 'Revoke'
  const detail =
    (!k.profileId && automaticRouting()
      ? routingModes[config.routing.mode] + ' routing'
      : provider?.baseUrl || 'No active provider') +
    (k.revoked
      ? '. This generates a new client key.'
      : '. The current key will stop working for new requests.')
  if (!(await ask(operation + ' ' + k.name + '?', detail, operation, action === 'revoke'))) return
  const result = await mutate(action, { id }, action === 'rotate' ? 'New key generated' : 'Key revoked')
  if (result.keyId) connectKey(id)
}
function downloadLogs() {
  if (!visibleActivity.length) return toast('No matching requests to download.')
  const report = activityReport(visibleActivity, {
    gatewayVersion: config.gatewayVersion,
    snapshotAt: (frozen || data).now,
    frozen: !!frozen,
    exportedAt: Date.now(),
  })
  download('turnsafe-activity-' + report.exportedAt.replace(/[:.]/g, '-') + '.json',
    JSON.stringify(report, null, 2) + '\n', 'application/json')
}
function download(filename, contents, type) {
  const link = document.createElement('a')
  link.download = filename
  link.href = URL.createObjectURL(new Blob([contents], { type }))
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    // Give the browser time to start reading the file before releasing it.
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
}

async function action(button) {
  const { do: op, id } = button.dataset
  const p = byId(config.providers, id)
  if (op === 'collapse') {
    const collapsed = $('shell').classList.toggle('collapsed')
    button.setAttribute('aria-expanded', String(!collapsed))
    button.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar')
    return
  }
  if (op === 'reload') {
    if (
      ($('provider-form') || drawer.open) &&
      !(await ask(
        'Reload the latest settings?',
        'Unsaved edits will be discarded. The saved provider and keys will stay unchanged.',
        'Reload'
      ))
    )
      return
    const next = await api('config')
    close()
    stale = false
    config = next
    render()
    return
  }
  if (op === 'copy-base') return copy(config.endpoint)
  if (op === 'download-logs') return downloadLogs()
  if (op === 'download-csv' && data && view === 'analytics') {
    const { rows, group } = currentBreakdown(data)
    if (!rows.length) return toast('No matching requests to download.')
    const stamp = new Date(data.now).toISOString().replace(/[:.]/g, '-')
    return download('turnsafe-breakdown-' + stamp + '.csv', breakdownCsv(rows, group), 'text/csv;charset=utf-8')
  }
  if (op === 'trace') {
    const row = byId(allRows(frozen || data), id)
    if (!row) throw Error('This request has left the recent activity window.')
    updateTrace(row, true)
    return
  }
  if (op === 'hold') {
    if (!data) return toast('Waiting for live activity…')
    frozen = frozen ? null : data
    button.innerHTML = icon(frozen ? 'player-play' : 'player-pause') + (frozen ? 'Resume' : 'Freeze')
    drawRows()
    return
  }
  if (op === 'lock') {
    await api('lock', {})
    lock()
    return
  }
  if (op === 'show-secret') {
    const el = button.previousElementSibling
    el.type = el.type === 'password' ? 'text' : 'password'
    button.innerHTML = icon(el.type === 'text' ? 'eye-off' : 'eye')
    button.setAttribute('aria-label', (el.type === 'text' ? 'Hide' : 'Show') + ' provider key')
    return
  }
  const row = /^(add|remove)-(rate|alias|fallback)$/.exec(op)
  if (row) {
    const [, operation, kind] = row
    const details = button.closest('details')
    const rows = details.querySelector(`[data-${kind}-rows]`)
    if (operation === 'remove') {
      button.parentElement.remove()
      if (kind === 'alias') updateModelAliases(details.closest('form'))
      details.querySelector(`[data-do="add-${kind}"]`).focus()
    } else {
      if (rows.children.length >= 256) throw Error('You can add up to 256 entries.')
      rows.insertAdjacentHTML('beforeend', { rate: rateRow, alias: aliasRow, fallback: fallbackRow }[kind]())
      rows.lastElementChild.querySelector('input').focus()
    }
    return
  }
  assertFresh()
  if (op.startsWith('delete-')) return remove(op.slice(7), id)
  switch (op) {
    case 'limits-preset': {
      const form = button.form
      form.elements.maxBodyMiB.value = button.dataset.body
      form.elements.maxBufferMiB.value = button.dataset.buffer
      updateLimits(form)
      return
    }
    case 'copy-client-url':
      return copy($('client-url').value)
    case 'codex-save':
      return saveCodexLimit(id)
    case 'codex-apply':
      return applyCodex()
    case 'codex-undo':
      return undoCodex(id)
    case 'harness-apply':
      return applyHarness()
    case 'harness-undo':
      return undoHarness(id)
    case 'copy-codex':
      return copy($('codex-config').textContent)
    case 'routing':
    case 'edit-routing':
      return editRouting()
    case 'probe-all':
      return checkProviders()
    case 'clear-fold-cache':
    case 'reset-health':
      return resetRuntime(op, p)
    case 'add-provider': {
      if ($('provider-form') && !drawer.open) {
        $('provider-form').elements.name.focus()
        return
      }
      return show(
        'Add provider',
        providerForm(
          config.revision,
          null,
          false,
          config.reasoningControls,
          config.tokenBudgetSupported,
          config.inputLimitToggleSupported
        )
      )
    }
    case 'edit-provider': {
      const keyId = $('guide-key')?.value
      show('Edit provider', providerForm(config.revision, p, false, config.reasoningControls))
      if (keyId) $('provider-form').dataset.returnKey = keyId
      return
    }
    case 'fetch-models':
      return fetchModels(button.closest('form'))
    case 'probe':
      return providerCheck(p)
    case 'toggle-provider': {
      const info =
        p.baseUrl + '. This applies to every profile for this provider. Current requests can finish.'
      const verb = p.enabled ? 'Disable' : 'Enable'
      if (await ask(verb + ' ' + p.name + '?', info, verb, p.enabled))
        await mutate('provider-enabled', { id, enabled: !p.enabled }, verb + 'd ' + p.name)
      break
    }
    case 'manage-profiles':
      close()
      location.hash = 'profiles'
      break
    case 'edit-profile':
    case 'add-profile':
      show(id ? 'Edit profile' : 'New profile', profileForm(config, byId(config.profiles, id)))
      updateHistory($('profile-form'))
      break
    case 'activate':
      return activate(id)
    case 'switch':
      return switcher()
    case 'add-key':
      return show('Create client key', keyForm(config))
    case 'guide':
      return connectKey(id)
    case 'rotate':
    case 'revoke':
      return changeKey(op, id)
    case 'copy-key':
    case 'reveal': {
      const field = $('local-key')
      if (op === 'reveal' && field.value) {
        field.value = ''
        field.type = 'password'
        button.innerHTML = icon('eye') + 'Reveal'
        return
      }
      const value = await reveal(id, Number($('guide').dataset.rev))
      if (op === 'copy-key') return copy(value)
      field.value = value
      field.type = 'text'
      button.innerHTML = icon('eye-off') + 'Hide'
      break
    }
    case 'pause': {
      const running = !config.running
      if (
        !running &&
        !(await ask(
          'Pause forwarding?',
          'New requests will receive HTTP 503. Active calls can finish.',
          'Pause'
        ))
      )
        return
      await mutate('running', { running }, running ? 'Gateway resumed' : 'Forwarding paused')
      break
    }
  }
}
async function perform(fn, target) {
  if (busy) return
  busy = true
  const area = drawer.open ? panel : target.closest('form')
  // Keep the result and Cancel test accessible while freezing the confirmed route.
  const controls = target.id === 'inference-form' ? $('guide-controls') : area
  const focus = document.activeElement
  const unlock = target.id === 'unlock-form'
  const editingRows = /^(add|remove)-(rate|alias|fallback)$/.test(target.dataset.do)
  const btn = editingRows
    ? null
    : target.matches('button')
      ? target
      : target.querySelector('button:not([type="button"])')
  if (btn) btn.disabled = true
  if (controls && !editingRows) controls.inert = true
  if (drawer.open) $('close').disabled = true
  try {
    await fn()
  } catch (error) {
    const msg =
      error.name === 'TimeoutError' ? 'Request timed out. Check Activity before trying again.' : error.message
    if (unlock) lock(msg)
    else if (stale) markStale()
    else if (area?.isConnected && area.querySelector('[data-result]')) formStatus(area, msg, true)
    else toast(msg, true)
  } finally {
    if (btn) btn.disabled = false
    if (controls && !editingRows) controls.inert = false
    $('close').disabled = false
    busy = false
    if (area?.isConnected && area.querySelector('[aria-invalid="true"]'))
      area.querySelector('[aria-invalid="true"]').focus()
    else if (focus?.isConnected && document.activeElement === document.body)
      focus.focus({ preventScroll: true })
    if (config && requestedRevision > config.revision) refresh(requestedRevision)
    requestedRevision = -1
  }
}
document.addEventListener('submit', e => {
  const form = e.target
  if (form.method === 'dialog') return
  e.preventDefault()
  perform(async () => {
    if (form.id === 'unlock-form') {
      const key = $('admin').value.trim()
      $('admin').value = ''
      return start(key)
    }
    assertFresh()
    if (form.id === 'routing-form') return saveRouting(form)
    if (form.id === 'limits-form') return saveLimits(form)
    if (form.id === 'provider-form') return saveProvider(form)
    if (form.id === 'profile-form') return saveProfile(form)
    if (form.id === 'inference-form') return testInference(form)
    if (form.id === 'key-form') {
      const f = new FormData(form)
      const result = await mutate(
        'key',
        { name: f.get('name'), profileId: f.get('profileId') || null },
        '',
        Number(form.dataset.rev)
      )
      connectKey(result.keyId)
      toast('Client key generated')
    }
  }, form)
})
document.addEventListener('click', e => {
  if (e.target.closest('nav a')) menu(false)
  const button = e.target.closest('[data-do]') || e.target.closest('[data-row]')?.querySelector('[data-do]')
  if (button?.dataset.do === 'cancel-inference') {
    activeInference?.abort()
    return
  }
  if (!button || !config || button.disabled) return
  menu(false)
  if (button.dataset.do === 'route-up' || button.dataset.do === 'route-down') {
    if (!busy) moveMember(button, button.dataset.do === 'route-down')
    return
  }
  perform(() => action(button), button)
})
document.addEventListener('reset', e => {
  if (e.target.id !== 'limits-form') return
  e.preventDefault()
  for (const input of e.target.querySelectorAll('input')) input.value = input.defaultValue
  updateLimits(e.target)
})
document.addEventListener('input', e => {
  if (e.target.form?.id === 'limits-form') return updateLimits(e.target.form)
  if (e.target.id === 'codex-limit') updateCodexLimit(e.target)
  if (e.target.form?.id === 'profile-form') {
    if (!stale) formStatus(e.target.form, '')
    if (e.target.name === 'retainTurns') e.target.dataset.edited = 'true'
    if (e.target.name === 'compactThreshold') e.target.removeAttribute('aria-invalid')
  }
  const form = e.target.closest('#provider-form')
  if (form) {
    if (!stale) formStatus(form, '')
    const old = byId(config.providers, form.dataset.id)
    if (['baseUrl', 'apiKey', 'protocol'].includes(e.target.name)) clearCatalog(form, old)
    if (['modelAlias', 'modelTarget'].includes(e.target.name)) updateModelAliases(form)
    if (['codexContextWindow', 'codexAutoCompact'].includes(e.target.name)) {
      const { codexContextWindow, codexAutoCompact } = form.elements
      codexAutoCompact.setCustomValidity(contextError(codexContextWindow.valueAsNumber, codexAutoCompact.valueAsNumber))
    }
    if (old) {
      const change = old.baseUrl !== form.elements.baseUrl.value.trim().replace(/\/+$/, '')
      form.elements.apiKey.required = change
      form.querySelector('[data-key-note]').textContent = change
        ? 'The API root changed. Enter the key for the new destination.'
        : 'Enter a new key to replace the saved one. Leave blank to keep it.'
    }
  }
  if (e.target.closest('.filters') && data) drawRows()
})
document.addEventListener('change', e => {
  if (e.target.closest('.breakdown') && data) return refreshBreakdown(data)
  if (e.target.id === 'header-routing' || e.target.id === 'header-active') {
    const { value, id } = e.target
    renderRoutes()
    if (value)
      perform(() => {
        assertFresh()
        if (id === 'header-routing') return editRouting(value)
        return activate(value)
      }, e.target)
    return
  }
  if (e.target.form?.id === 'routing-form') updateRouting(e.target.form)
  if (['guide-key', 'guide-client', 'guide-format', 'guide-harness'].includes(e.target.id)) return changeGuide(e.target)
  if (
    e.target.form?.id === 'profile-form' &&
    [
      'mode',
      'providerId',
      'maxAttempts',
      'keepTurns',
      'foldStrategy',
      'foldStyle',
      'reasoningPolicy',
      'inputLimitEnabled',
    ].includes(e.target.name)
  )
    updateHistory(e.target.form)
  if (e.target.form?.id === 'provider-form' && e.target.name === 'mode') {
    const limit = e.target.form.querySelector('[data-limit-toggle]')
    if (limit) limit.hidden = e.target.value === 'relaydesk'
  }
  if (e.target.form?.id === 'provider-form' && ['protocol', 'endpoint', 'translateAll'].includes(e.target.name)) {
    const form = e.target.form
    const protocol = form.elements.protocol.value
    const translateAll = form.elements.translateAll.checked
    const selection = form.querySelector('[data-endpoint-selection]')
    selection.hidden = translateAll && protocol !== 'native'
    // A fixed destination hides these controls. Preserve the original permissions
    // when toggling back, even if the draft had both boxes cleared.
    if (selection.hidden && !selection.querySelector(':checked'))
      for (const input of selection.querySelectorAll('input')) input.checked = input.defaultChecked
    const endpoints = [...selection.querySelectorAll('input:checked')].map(input => input.value)
    const route = { protocol, endpoints, translateAll }
    $('protocol-help').textContent = protocolHelp[protocol]
    form.querySelector('[data-endpoint-label]').textContent =
      translateAll ? 'Available provider endpoints' : 'Allowed OpenAI client endpoints'
    $('endpoint-preview').hidden = !translateAll
    $('endpoint-preview').innerHTML = endpointPreview(route)
    form.querySelector('[data-conversion-warning]').hidden =
      !translateAll || upstreamProtocol(route, 'responses') === 'responses'
    form.querySelector('[data-translated-clients]').hidden = !translateAll && protocol === 'native'
    const compact = form.elements.nativeCompact
    if (compact) compact.disabled = upstreamProtocol(route, 'responses') !== 'responses'
  }
})
$('menu').onclick = () => menu(true)
$('close-menu').onclick = $('shade').onclick = () => menu(false)
$('close').onclick = close
drawer.addEventListener('cancel', e => {
  e.preventDefault()
  if (!busy) close()
})
drawer.addEventListener('click', e => {
  if (e.target === drawer && !busy && e.clientX < drawer.getBoundingClientRect().left) close()
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('shade').hidden) menu(false)
})
matchMedia('(max-width:900px)').addEventListener('change', () => menu(false))
window.addEventListener('hashchange', () => {
  close()
  render()
  window.scrollTo(0, 0)
})
setInterval(tick, 1000)
const fragment = new URLSearchParams(location.hash.slice(1))
const key = fragment.get('unlock')
if (key) history.replaceState(null, '', location.pathname)
start(key).catch(error => lock(key ? error.message : ''))
