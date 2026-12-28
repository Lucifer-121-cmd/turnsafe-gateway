import { activityReport } from './activity-log.js'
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
  inferenceResult,
  trace,
  chart,
  duration,
  modes,
} from './ui.js'
import {
  pages,
  byId,
  selected,
  pageActions,
  overview,
  metricSummary,
  engineSummary,
  reliability,
  filters,
  sessionRows,
  providers,
  profiles,
  keys,
  guide,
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
const affected = id =>
  config.keys
    .filter(k => !k.revoked && (k.profileId === id || (!k.profileId && config.activeId === id)))
    .map(k => k.name)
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
  $('pause').innerHTML =
    icon(running ? 'player-pause' : 'player-play') + (running ? 'Pause forwarding' : 'Resume forwarding')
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
  if ($('metrics')) {
    $('metrics').innerHTML = metricSummary(data, config)
    $('engines').innerHTML = engineSummary(data.totals)
    if (view === 'overview' && $('reliability')) $('reliability').innerHTML = reliability(config)
    const bars = chart(data.activity)
    if (bars !== $('chart').dataset.current) {
      $('chart').dataset.current = bars
      $('chart').innerHTML = bars
    }
  }
  if ($('session-rows')) $('session-rows').innerHTML = sessionRows(config, data.sessions)
  if (!frozen) drawRows()
  if (traceId && drawer.open) {
    const row = byId(allRows(data), traceId)
    if (row) updateTrace(row)
  }
  tick()
}
function render() {
  if (!config) return
  if (config.gatewayVersion && $('gateway-version'))
    $('gateway-version').textContent = 'v' + config.gatewayVersion
  view = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'overview'
  document.title = pages[view] + ' · TurnSafe Gateway'
  $('page-title').textContent = pages[view]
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
    activity: () => filters(config),
    sessions: () =>
      '<section class="panel flush" id="session-rows"></section><p class="footnote">Turns shows the total → unchanged count in the latest request. Each request with folding counts once, even if it includes earlier turns again. Incremental requests may include only part of the history.</p>',
    providers: () => providers(config, config.checks),
    profiles: () => profiles(config),
    keys: () => keys(config),
  }
  $('content').innerHTML = content[view]()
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
function providerInput(form) {
  const f = new FormData(form)
  return {
    id: form.dataset.id || undefined,
    name: f.get('name').trim(),
    baseUrl: f.get('baseUrl').trim(),
    apiKey: f.get('apiKey').trim(),
    model: f.get('model').trim(),
    endpoints: f.getAll('endpoint'),
    ...(config.reasoningControls && { nativeCompact: f.has('nativeCompact') }),
    extraRoutes: f.has('extraRoutes'),
    mode: f.get('mode') || undefined,
    ...(form.elements.inputLimitEnabled && f.get('mode') !== 'relaydesk' && {
      inputLimitEnabled: f.has('inputLimitEnabled'),
    }),
    breakerThreshold: Number(f.get('breakerThreshold') || 5),
    breakerCooldownSec: Number(f.get('breakerCooldownSec') || 30),
    rates: [...form.querySelectorAll('.rate-row')]
      .map(row => ({
        model: row.querySelector('[name="rateModel"]').value.trim(),
        inputRate:
          row.querySelector('[name="inputRate"]').value === ''
            ? null
            : Number(row.querySelector('[name="inputRate"]').value),
        outputRate:
          row.querySelector('[name="outputRate"]').value === ''
            ? null
            : Number(row.querySelector('[name="outputRate"]').value),
        context: Number(row.querySelector('[name="context"]').value || 0),
      }))
      .filter(row => row.model),
    revision: Number(form.dataset.rev),
  }
}
function formStatus(form, text, error = false) {
  message(form.querySelector('[data-result]'), text, error)
}
function updateHistory(form) {
  const relay = form.elements.mode.value === 'relaydesk'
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
  settings.hidden = !provider?.endpoints.includes('responses')
  settings.querySelector('[data-reasoning-policy]').hidden = style !== 'lossless'
  $('reasoning-help').textContent = reasoningHelp[form.elements.reasoningPolicy.value]
  form.elements.compactThreshold.disabled = settings.hidden || relay
}
function connectKey(id) {
  show('Client setup', guide(config, id))
}
async function reveal(id, revision) {
  return (await api('reveal', { id, revision })).token
}
function assertFresh() {
  if (stale) throw Error('Settings changed in another window. Reload and review the current selection.')
}
async function saveProvider(form) {
  const fields = providerInput(form)
  const old = byId(config.providers, fields.id)
  if (old) {
    const changed = old.baseUrl !== fields.baseUrl.replace(/\/+$/, '')
    if (changed && !fields.apiKey) throw Error('Re-enter the provider key for a new URL.')
    if (changed || fields.apiKey) {
      const names = config.profiles.filter(p => p.providerId === old.id).map(p => p.name)
      if (
        !(await ask(
          'Update ' + old.name + '?',
          old.baseUrl +
            ' → ' +
            fields.baseUrl +
            '. Future calls will use the new connection. Session counters start fresh when the account changes. Profiles affected — ' +
            (names.join(', ') || 'none') +
            '.',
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
    toast('Provider and local key saved')
  }
}
async function saveProfile(form) {
  const f = new FormData(form)
  const fields = { ...Object.fromEntries(f), id: form.dataset.id || undefined }
  if (config.standaloneFoldingSupported) {
    fields.standaloneFolding = fields.foldStyle === 'standalone'
    if (fields.standaloneFolding) fields.foldStyle = 'lossless'
  }
  for (const key of ['maxAttempts', 'timeoutSec', 'keepTurns', 'concurrency', 'outputReserve'])
    fields[key] = Number(fields[key])
  fields.dailyUsd = Number(fields.dailyUsd)
  if (form.elements.inputLimitEnabled && fields.mode !== 'relaydesk')
    fields.inputLimitEnabled = f.has('inputLimitEnabled')
  if (fields.maxInputTokens != null)
    fields.maxInputTokens = fields.maxInputTokens === '' ? null : Number(fields.maxInputTokens)
  if (fields.compactThreshold != null) fields.compactThreshold = Number(fields.compactThreshold)
  if (fields.compactThreshold > 0 && fields.compactThreshold < 1000) {
    form.querySelector('.native-settings').open = true
    form.elements.compactThreshold.focus()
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
        : '')
    if (!(await ask('Update ' + p.name + '?', info, 'Save profile'))) return
  }
  await mutate('profile', fields, 'Profile saved', Number(form.dataset.rev))
}
async function activate(id) {
  const { provider, profile } = selected(config, id)
  const before = selected(config).provider
  const detail = `${before?.baseUrl || 'No active provider'} → ${provider.baseUrl}. Mode — ${modes[profile.mode]}. Following keys — ${names(activeKeys())}. The next call may include prior conversation history. Running calls keep their original destination.`
  if (await ask('Activate ' + profile.name + '?', detail, 'Activate profile'))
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
async function providerCheck(form, p) {
  const input = form ? providerInput(form) : { ...p, revision: config.revision }
  if (form && !form.reportValidity()) return
  if (form) formStatus(form, 'Checking the model catalog…')
  else toast('Checking ' + p.name + '…')
  const result = await api('test', input)
  const details = (result.status ? 'HTTP ' + result.status + ' · ' : '') + result.message
  const failed = !['catalog', 'unsupported'].includes(result.kind)
  if (form) {
    formStatus(form, details, failed)
    form.querySelector('datalist').replaceChildren(...(result.models || []).map(id => new Option(id, id)))
  } else {
    toast(details, failed)
    if (config && view === 'providers') {
      config.checks[p.id] = { kind: result.kind, time: Date.now() }
      render()
    }
  }
}
async function testInference(form) {
  const box = $('guide')
  const revision = Number(box.dataset.rev)
  const f = new FormData(form)
  const endpoint = f.get('endpoint')
  const model = f.get('model').trim()
  const key = byKey(form.dataset.id)
  const { provider, profile } = selected(config, key.profileId ?? config.activeId)
  const detail = `Send “Reply with OK.” to ${provider.baseUrl} using ${model} and the ${profile.name} profile? This may incur provider charges.`
  if (!(await ask('Send a live request?', detail, 'Send request'))) return
  const token = await reveal(key.id, revision)
  formStatus(box, 'Waiting for the provider…')
  const text = 'Reply with OK.'
  const body = endpoint === 'responses' ? { input: text } : { messages: [{ role: 'user', content: text }] }
  const response = await fetch('/v1/' + endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    redirect: 'error',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'x-gateway-revision': String(revision),
    },
    body: JSON.stringify({ ...body, model, stream: true }),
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
  const check = inferenceResult(response.ok, endpoint, result)
  formStatus(box, 'HTTP ' + response.status + ' · ' + check.message, !check.done)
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
  if (await ask('Delete ' + record.name + '?', spec + ' This cannot be undone.', 'Delete', true)) {
    await mutate(kind + '-delete', { id }, 'Deleted ' + record.name)
  }
}
async function changeKey(action, id) {
  const k = byKey(id)
  const { provider } = selected(config, k.profileId ?? config.activeId)
  const operation = action === 'rotate' ? (k.revoked ? 'Regenerate' : 'Rotate') : 'Revoke'
  const detail =
    (provider?.baseUrl || 'No active provider') +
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
  const link = document.createElement('a')
  link.download = 'turnsafe-activity-' + report.exportedAt.replace(/[:.]/g, '-') + '.json'
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' })
  )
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
  if (op === 'add-rate') {
    const rows = button.closest('details').querySelector('[data-rate-rows]')
    const node = document.createElement('div')
    node.className = 'rate-row'
    node.innerHTML =
      '<input name="rateModel" aria-label="Priced model ID" maxlength="160" placeholder="Exact model ID">' +
      '<input name="inputRate" aria-label="Input dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Input $/1M">' +
      '<input name="outputRate" aria-label="Output dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Output $/1M">' +
      '<input name="context" aria-label="Context tokens" type="number" min="0" max="100000000" placeholder="Context tokens">' +
      '<button type="button" class="icon-btn danger" data-do="remove-rate" aria-label="Remove model pricing">' +
      icon('x') +
      '</button>'
    rows.append(node)
    return
  }
  if (op === 'remove-rate') {
    button.closest('.rate-row').remove()
    return
  }
  assertFresh()
  if (op.startsWith('delete-')) return remove(op.slice(7), id)
  switch (op) {
    case 'add-provider': {
      if ($('provider-form') && !drawer.open) {
        $('provider-form').elements.name.focus()
        return
      }
      return show(
        'Add provider',
        providerForm(config.revision, null, false, config.reasoningControls, config.tokenBudgetSupported, config.inputLimitToggleSupported)
      )
    }
    case 'edit-provider':
      return show('Edit provider', providerForm(config.revision, p, false, config.reasoningControls))
    case 'test-provider':
      return providerCheck(button.closest('form'))
    case 'probe':
      return providerCheck(null, p)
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
  const focus = document.activeElement
  const unlock = target.id === 'unlock-form'
  const btn = target.matches('button') ? target : target.querySelector('button:not([type="button"])')
  if (btn) btn.disabled = true
  if (area) area.inert = true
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
    if (area) area.inert = false
    $('close').disabled = false
    busy = false
    if (focus?.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true })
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
  if (!button || !config || button.disabled) return
  menu(false)
  perform(() => action(button), button)
})
document.addEventListener('input', e => {
  if (e.target.form?.id === 'profile-form' && ['compactThreshold', 'maxInputTokens'].includes(e.target.name))
    formStatus(e.target.form, '')
  const form = e.target.closest('#provider-form')
  if (form) {
    formStatus(form, '')
    if (e.target.name === 'baseUrl' || e.target.name === 'apiKey')
      form.querySelector('datalist').replaceChildren()
    const old = byId(config.providers, form.dataset.id)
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
  if (e.target.id === 'guide-key') connectKey(e.target.value)
  if (
    e.target.form?.id === 'profile-form' &&
    ['mode', 'providerId', 'foldStyle', 'reasoningPolicy', 'inputLimitEnabled'].includes(e.target.name)
  )
    updateHistory(e.target.form)
  if (e.target.form?.id === 'provider-form' && e.target.name === 'mode') {
    const limit = e.target.form.querySelector('[data-limit-toggle]')
    if (limit) limit.hidden = e.target.value === 'relaydesk'
  }
  if (
    e.target.form?.id === 'provider-form' &&
    e.target.name === 'endpoint' &&
    e.target.value === 'responses'
  ) {
    const compact = e.target.form.elements.nativeCompact
    if (compact) compact.disabled = !e.target.checked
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
