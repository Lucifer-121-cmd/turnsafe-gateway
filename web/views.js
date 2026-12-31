import {
  $,
  routingModes,
  foldStrategies,
  protocols,
  esc,
  icon,
  btn,
  modeBadge,
  options,
  empty,
  modes,
  providerForm,
  foldNames,
  inputLimit,
  reasoningModes,
  clock,
  duration,
  num,
  notice,
} from './ui.js'
import { defaultLimits, maxBodyMiB, maxBufferMiB, efforts } from './gateway-settings.js'

import { codexModel, codexFields } from './codex-model.js'
import { clientFormats as setupFormats, upstreamProtocol } from './endpoint-routing.js'
import { dashboard, trafficCard, recoveryCard, refreshOverview } from './overview.js'
import { breakdownPanel, refreshBreakdown } from './breakdown.js'

export const pages = {
  overview: 'Overview',
  activity: 'Activity',
  analytics: 'Analytics',
  recovery: 'Recovery & logs',
  sessions: 'Sessions',
  providers: 'Providers',
  profiles: 'Profiles',
  limits: 'Request limits',
  keys: 'API keys',
}
export const byId = (rows, id) => rows.find(p => p.id === id)
export const selected = (config, id = config.activeId) => {
  const profile = byId(config.profiles, id)
  return { profile, provider: byId(config.providers, profile?.providerId) }
}
const add = btn('add-provider', 'Add provider', 'plus', '', 'primary')
const automatic = config => !!config.routing?.mode && config.routing.mode !== 'manual'
const heading = (title, details) => `<div class="section-head"><h2>${title}</h2><p>${details}</p></div>`
const state = (ok, name, off) => `<span class="result ${ok ? 'delivered' : 'idle'}">${ok ? name : off}</span>`
const action = (act, label, sym, id) => btn(act, label, sym, id, 'subtle')
const trash = (
  kind,
  row,
) => `<button type="button" class="icon-btn danger" data-do="delete-${kind}" data-id="${row.id}"
  aria-label="Delete ${esc(row.name)}" title="Delete">${icon('trash')}</button>`

export function pageActions(page, config) {
  if (page === 'providers')
    return config.providers.length
      ? btn('routing', 'Routing', 'branch') +
          btn('probe-all', 'Test all', 'plug-connected') +
          btn('reset-health', 'Reset health', 'refresh') +
          add
      : add
  if (page === 'profiles')
    return config.providers.some(p => !p.readOnly)
      ? btn('add-profile', 'New profile', 'plus', '', 'primary')
      : add
  if (page === 'keys') return config.profiles.length ? btn('add-key', 'New key', 'plus', '', 'primary') : add
  if (page === 'activity')
    return `<button type="button" class="btn primary" data-do="download-logs" aria-describedby="log-help" disabled>${icon('download')}Download logs</button>`
  return ''
}

export function overview(config) {
  if (!config.providers.length)
    return `<div class="welcome">
      <p class="eyebrow">First connection</p><h2>Add a provider</h2>
      <p>Choose an API and how to handle its traffic. We’ll create a local key for your first client.</p>
    </div>${providerForm(config.revision, null, true, config.reasoningControls, config.tokenBudgetSupported, config.inputLimitToggleSupported)}`
  return `${dashboard(config)}
    <section class="panel flush"><div class="between cap">${heading('Recent activity', 'One row per provider destination')}
      <a class="text-link" href="#activity">View all ${icon('arrow-right')}</a></div>
      <div id="recent"></div></section>
    <section class="metrics panel" id="metrics" aria-label="Run totals and daily spending"></section>
    <div class="overview-grid" id="reliability">${reliability(config)}</div>`
}
export function analytics(config) {
  return `<section class="metrics panel" id="metrics" aria-label="Run totals and daily spending"></section>
    <div class="overview-grid analytics">
      ${trafficCard()}
      <section class="panel">${heading('Engine activity', 'Since the gateway started')}<dl id="engines"></dl></section>
    </div>
    ${breakdownPanel(config.providers)}
    <div class="overview-grid" id="reliability">${reliability(config)}</div>
    <p class="footnote">Charts show active calls and the 250 most recent completed requests. A failover counts once per destination. Latency measures time to first response. Unpriced calls are excluded from cost estimates.</p>`
}
export function requestLimits(config) {
  const saved = config.requestLimits
  if (!saved) return '<p class="notice">Restart the updated gateway to edit request limits.</p>'
  const { maxBodyBytes, maxBuffered, bodyOverride, bufferOverride } = config.limits
  const preset = (label, request, buffer) =>
    `<button type="button" class="btn subtle" data-do="limits-preset" data-body="${request}" data-buffer="${buffer}">${label} · ${request} / ${buffer} MiB</button>`
  return `<div class="limits-layout">
    <form class="panel stack" id="limits-form" data-rev="${config.revision}">
      ${heading('Gateway limits', 'These settings apply to every provider and profile on this gateway.')}
      <div class="buttons" aria-label="Request size and shared buffer presets">
        ${preset('Default', defaultLimits.maxBodyMiB, defaultLimits.maxBufferMiB)}
        ${preset('Large chats', 256, 1024)}
      </div>
      <label>Maximum request size (MiB)<input name="maxBodyMiB" type="number" min="1" max="${maxBodyMiB}" step="1" required value="${saved.maxBodyMiB}"></label>
      <label>Shared buffer (MiB)<input name="maxBufferMiB" type="number" min="1" max="${maxBufferMiB}" step="1" required value="${saved.maxBufferMiB}"></label>
      <p class="notice" id="limits-hint" role="status" hidden></p>
      ${notice}
      <div class="buttons end"><button class="btn" type="reset">Discard changes</button><button class="btn primary" type="submit">Save limits</button></div>
      <small>Saved limits persist across restarts. Requests already in progress keep their original limits.</small>
    </form>
    <section class="panel stack"><h2>Active limits</h2><dl>
      <div><dt>Per request${bodyOverride ? ' · launch override' : ''}</dt><dd id="active-body">${bytes(maxBodyBytes)}</dd></div>
      <div><dt>Shared buffer${bufferOverride ? ' · launch override' : ''}</dt><dd id="active-buffer">${bytes(maxBuffered)}</dd></div>
      <div><dt>Buffer in use</dt><dd id="active-buffer-used">—</dd></div>
    </dl>${bodyOverride || bufferOverride ? '<p class="notice">Launch overrides take priority until restart.</p>' : ''}<small>Large requests can use several times their size in memory while parsing.</small></section>
  </div>`
}

export function recovery(config) {
  return `<div class="overview-grid recovery-summary">
    <section class="panel">
      ${heading('Recovery settings', 'Managed per profile')}
      <dl>${[
        ['Automatic compaction', 'autoCompact'],
        ['Local fold cache', 'foldCache'],
      ]
        .map(
          ([label, key]) =>
            `<div><dt>${label}</dt><dd>${config.profiles.filter(p => p.mode !== 'relaydesk' && p[key]).length} of ${config.profiles.length} profiles</dd></div>`,
        )
        .join('')}</dl>
      <a href="#profiles" class="text-link">Manage profiles ${icon('arrow-right')}</a>
    </section>
    <section class="panel">
      ${heading('Local fold cache', 'Encrypted history prefixes on this computer')}
      <div id="cache-stats" class="capacity"></div>
      ${btn('clear-fold-cache', 'Clear cache', 'trash')}
    </section>
  </div>
  ${recoveryCard(true)}
  <p class="footnote">Select a request to inspect its timeline. ${config.logging ? 'Local activity logging is on.' : 'Activity clears on restart.'} <a class="text-link" href="/portal/activity.log" download>Export recent JSONL</a> includes names and all recent finished calls. Use <a href="#activity" class="text-link">Activity</a> to download filtered logs with names removed.</p>`
}
export function refreshDashboard(config, data, view) {
  if (!['overview', 'analytics', 'recovery'].includes(view)) return
  refreshOverview(config, data, view)
  if (view === 'analytics') refreshBreakdown(data)
  if ($('metrics')) $('metrics').innerHTML = metricSummary(data, config)
  if ($('engines')) $('engines').innerHTML = engineSummary(data.totals)
  if ($('reliability')) $('reliability').innerHTML = reliability(config)
}
export function metricSummary(m, config) {
  const t = m.totals
  const spend = (config.usage ?? []).reduce((sum, row) => sum + row.estimatedUsd, 0)
  const unpriced = config.usage?.some(row => row.unpricedModels.length)
  const items = [
    ['Requests', t.requests, 'send'],
    ['In flight', m.inflight, 'activity'],
    ['Delivered', t.delivered, 'circle-check'],
    ['Needs attention', t.incomplete + t.interrupted + t.failed + t.rejected, 'alert-triangle'],
    [
      unpriced && spend ? 'Priced usage' : 'Estimated today',
      unpriced && !spend ? 'Unpriced' : '$' + spend.toFixed(6),
      'database',
    ],
  ]
  return items
    .map(
      ([name, value, symbol]) => `<div><div>${icon(symbol)}${name}</div><strong>${num(value)}</strong></div>`,
    )
    .join('')
}
export function reliability(config) {
  const health = (config.providerHealth ?? [])
    .map(
      provider =>
        `<div class="record health-row">
      <div class="grow"><strong>${esc(provider.name)}</strong>
        <small>${provider.recentFailures} recent transport failures · ${provider.rateLimited} rate limited</small></div>
      <div class="health-state ${esc(provider.state)}">
        <span class="light ${provider.state === 'closed' ? 'ok' : ''}">${esc(provider.state)}</span>
        <small>${provider.p95Ms === null ? 'No latency sample' : 'p50 ' + duration(provider.p50Ms) + ' · p95 ' + duration(provider.p95Ms)}</small>
        ${provider.state === 'open' && provider.retryAt ? '<small>Retry after ' + clock(provider.retryAt) + '</small>' : ''}
      </div>
    </div>`,
    )
    .join('')
  const usage = (config.usage ?? [])
    .map(row => {
      const profile = esc(byId(config.profiles, row.profileId)?.name || 'Profile')
      const unpriced = row.unpricedModels.length > 0
      const amount = '$' + row.estimatedUsd.toFixed(6)
      const cost =
        (unpriced ? (row.estimatedUsd ? amount + ' priced' : 'Unpriced') : amount) +
        (row.limitUsd ? ' / $' + row.limitUsd.toFixed(6) : ' · no limit')
      const warning = unpriced
        ? ' · Missing rates for ' + esc(row.unpricedModels.map(id => id || 'unspecified model').join(', '))
        : ''
      return (
        '<div><dt>' +
        profile +
        '</dt><dd>' +
        cost +
        '<small>' +
        row.inputTokens.toLocaleString() +
        ' input · ' +
        row.outputTokens.toLocaleString() +
        ' output tokens · ' +
        '$' +
        row.reservedUsd.toFixed(6) +
        ' reserved' +
        (row.unknownAttempts ? ' · ' + row.unknownAttempts + ' attempt(s) had no usage report' : '') +
        warning +
        '</small></dd></div>'
      )
    })
    .join('')
  return `<section class="panel">
    <div class="section-head"><h2>Provider health</h2>
      <p>Passive readings from requests already passing through the gateway. No monitoring requests are sent upstream.</p></div>
    ${health || empty('Waiting for provider traffic', 'Health and p95 latency appear after requests reach a provider.', 'activity')}
  </section>
  <section class="panel">
    <div class="section-head"><h2>Usage & spending estimates</h2>
      <p>Provider-reported counts where available. Prices are user-entered. Fallback token estimates are approximate.</p></div>
    ${
      usage
        ? '<dl class="usage-table">' + usage + '</dl>'
        : empty(
            'No usage recorded today',
            'Add model prices to see cost estimates. Daily limits reject unpriced models.',
            'database',
          )
    }
  </section>`
}
export function engineSummary(t) {
  return [
    ['Upstream attempts', t.attempts],
    ['Retries', t.retries],
    ['Requests with folding', t.folds],
    ['Request corrections', t.corrections],
    ['Interrupted / cancelled', t.interrupted + ' / ' + t.cancelled],
  ]
    .map(([label, n]) => `<div><dt>${label}</dt><dd class="mono">${n}</dd></div>`)
    .join('')
}
export function filters(config) {
  const select = (title, choices, id) =>
    `<select aria-label="${title}" id="${id}"><option value="">All ${title}</option>${options(choices)}</select>`
  return `<section class="panel flush">
    <div class="filters">
      <input id="query" type="search" aria-label="Search model or request" placeholder="Search model or request">
      ${select('providers', config.providers, 'provider-filter')}
      ${select('profiles', config.profiles, 'profile-filter')}
      ${select(
        'modes',
        Object.entries(modes).map(([id, name]) => ({ id, name })),
        'mode-filter',
      )}
      ${select(
        'outcomes',
        ['active', 'delivered', 'failed', 'incomplete', 'interrupted', 'cancelled', 'rejected'].map(id => ({
          id,
          name: id,
        })),
        'result-filter',
      )}
      <select aria-label="Time range" id="time-filter"><option value="0">All recent</option><option value="5">Last 5 minutes</option><option value="60">Last hour</option><option value="1440">Last 24 hours</option></select>
      ${btn('hold', 'Freeze', 'player-pause', '', 'subtle')}
    </div><div id="recent"></div></section>
    <p class="footnote" id="log-help"><strong id="log-count">Waiting for activity</strong> · Download logs saves the visible requests as JSON. Names are replaced with labels. Keys and chat content are excluded.</p>
    <p class="footnote">Up to 250 finished calls plus active calls. Failovers appear as separate provider rows. ${config.logging ? 'Local activity logging is on.' : 'Activity clears on restart.'}
      <a class="text-link" href="/portal/activity.log" download>Export recent JSONL</a> includes names and all recent finished calls.</p>`
}
export function sessionRows(config, rows) {
  if (!rows.length)
    return empty(
      'No tracked conversations',
      'Send conversation history through a TurnSafe or Combined profile to see local counts.',
      'list-details',
    )
  return `<div class="table-wrap"><table><thead><tr><th>Session</th><th>Provider / profile</th><th>Requests</th><th>Turns</th>
    <th>Peak</th><th>With folding</th><th>Errors</th><th>Last seen</th></tr></thead><tbody>${rows
      .map(
        s => `<tr>
      <td class="mono">${s.id}<small>${s.incremental ? 'Incremental' : 'History'}</small></td>
      <td>${esc(byId(config.providers, s.providerId)?.name)}<small>${esc(byId(config.profiles, s.profileId)?.name)}</small></td>
      <td>${num(s.requests)}</td><td>${s.original} → ${s.forwarded}</td><td>${s.peak}</td><td>${s.folds}</td><td>${s.errors}</td>
      <td>${esc(new Date(s.lastAt).toLocaleDateString())}<small>${clock(s.lastAt)}</small></td>
    </tr>`,
      )
      .join('')}</tbody></table></div>`
}
export function providers(config, checks) {
  if (!config.providers.length)
    return empty('No providers yet', 'Add an API root and a provider key.', 'server', add)
  return `<section class="panel flush">${config.providers
    .map(p => {
      const checked = checks?.[p.id]
      const delivered = config.lastDeliveries?.[p.id]
      const profileCount = config.profiles.filter(r => r.providerId === p.id).length
      return `<article class="record">
      <div class="avatar">${icon('server')}</div>
      <div class="grow"><div class="line"><h3>${esc(p.name)}</h3>${state(p.enabled, 'Enabled', 'Disabled')}</div>
      <p class="mono">${esc(p.baseUrl)}</p>
      <small>${esc(protocols[p.protocol || 'native'])}${p.translateAll ? ' · All client formats' : ''} · ${esc(p.model || 'Choose a model for Codex')} · ${profileCount} profile${profileCount === 1 ? '' : 's'} ·
        ${checked ? `Catalog ${checked.kind === 'catalog' ? 'verified' : esc(checked.kind)} · ${clock(checked.time)}` : 'Models not checked'}</small>
        <small>${delivered ? 'Last inference delivered at ' + clock(delivered) : 'No inference delivered this run'}</small></div>
      <div class="buttons">${action('probe', 'Test', 'plug-connected', p.id)}${
        p.readOnly
          ? '<small>Environment</small>'
          : action('edit-provider', 'Edit', 'edit', p.id) +
            action('toggle-provider', p.enabled ? 'Disable' : 'Enable', '', p.id) +
            trash('provider', p)
      }</div>
    </article>`
    })
    .join(
      '',
    )}</section><p class="footnote">A catalog check tests model listing only. Choose Client setup to send an optional inference test.</p>`
}
export function profiles(config) {
  if (!config.profiles.length)
    return empty(
      'No profiles yet',
      'Profiles pair a saved provider with an operating mode.',
      'settings-2',
      config.providers.length ? btn('add-profile', 'New profile', 'plus') : add,
    )
  return `<section class="panel flush">${config.profiles
    .map(p => {
      const provider = byId(config.providers, p.providerId)
      const target = upstreamProtocol(provider, 'responses')
      const style = p.standaloneFolding ? 'standalone' : p.foldStyle
      const member = automatic(config) && config.routing.members.find(row => row.profileId === p.id)
      const folding =
        p.foldStrategy === 'maximal'
          ? 'Maximal'
          : (foldStrategies[p.foldStrategy] || 'Classic') +
            ' · Fold after ' +
            num(p.keepTurns) +
            ' turns' +
            (p.foldStrategy === 'windowed' && p.retainTurns != null ? ' · Retain ' + num(p.retainTurns) : '')
      const reasoning = p.standaloneFolding
        ? 'Older reasoning · supplied summaries only'
        : p.foldStyle === 'compact'
          ? 'Older reasoning compacted'
          : 'Encrypted reasoning · ' + reasoningModes[p.reasoningPolicy]
      return `<article class="record"><div class="avatar">${icon('settings-2')}</div>
      <div class="grow"><div class="line"><h3>${esc(p.name)}</h3>${modeBadge(p.mode)}
      ${config.activeId === p.id ? state(provider?.enabled, automatic(config) ? 'Manual default' : 'Active', 'Disabled') : ''}
      ${member ? state(provider?.enabled, 'In pool' + (config.routing.mode === 'weighted' ? ' · weight ' + member.weight : ''), 'Disabled') : ''}</div>
      <p>${esc(provider?.name)} · ${esc(provider?.baseUrl)}</p>
      <small>${p.maxAttempts} max attempts · ${p.timeoutSec}s timeout · ${p.concurrency ? p.concurrency + ' calls' : 'provider concurrency'}${p.dailyUsd ? ' · $' + p.dailyUsd.toFixed(6) + '/day' : ''}${p.mode === 'relaydesk' ? '' : ' · ' + esc(folding) + ' · ' + esc(foldNames[style]) + (p.foldCache ? ' · Fold cache on' : '') + (p.autoCompact ? ' · Auto compaction on' : '')}</small>
      ${config.codexIntegration && target ? `<small>Codex subagents per chat · ${p.codexSubagents || 'Off'}</small>` : ''}
      ${p.mode !== 'relaydesk' && config.tokenBudgetSupported ? `<small>Input limit · ${p.inputLimitEnabled === false ? 'Off' : esc(num(inputLimit(config, p))) + ' tokens' + (p.maxInputTokens == null ? ' (gateway default)' : '')}</small>` : ''}
      ${p.mode !== 'relaydesk' && target && p.reasoningPolicy ? `<small>Responses · ${target !== 'responses' ? 'Encrypted reasoning omitted during translation' : esc(reasoning)}${target === 'responses' && p.compactThreshold ? ' · Provider compaction at ' + num(p.compactThreshold) + ' tokens' : ''}</small>` : ''}</div>
      <div class="buttons">${config.activeId !== p.id && provider?.enabled ? btn('activate', automatic(config) ? 'Set manual default' : 'Make active', '', p.id) : ''}
        ${p.readOnly ? '<small>Environment</small>' : action('edit-profile', 'Edit', 'edit', p.id) + trash('profile', p)}</div>
    </article>`
    })
    .join(
      '',
    )}</section><p class="footnote">${automatic(config) ? 'Unpinned keys use the ' + routingModes[config.routing.mode] + ' pool. The manual default applies when automatic routing is off.' : 'Unpinned keys use the active profile.'} Pinned keys stay on their selected profile.</p>`
}
export function keys(config) {
  if (!config.keys.length)
    return empty(
      'No client keys',
      'Create a key for a direct harness or CC Switch.',
      'key',
      config.profiles.length ? btn('add-key', 'New key', 'plus') : add,
    )
  return `<section class="panel flush">${config.keys
    .map(
      k => `<article class="record">
    <div class="avatar">${icon('key')}</div><div class="grow"><div class="line"><h3>${esc(k.name)}</h3>${state(!k.revoked, 'Valid', 'Revoked')}</div>
      <p>${k.profileId ? 'Pinned to ' + esc(byId(config.profiles, k.profileId)?.name || 'Unavailable profile') : automatic(config) ? 'Uses routing pool · ' + routingModes[config.routing.mode] : 'Follows active profile'}</p></div>
    <div class="buttons">${
      k.readOnly
        ? '<small>Environment</small>'
        : (k.revoked ? '' : btn('guide', 'Connect', 'plug-connected', k.id)) +
          action('rotate', k.revoked ? 'Regenerate' : 'Rotate', 'refresh', k.id) +
          (k.revoked ? '' : action('revoke', 'Revoke', '', k.id)) +
          trash('key', k)
    }</div>
    </article>`,
    )
    .join(
      '',
    )}</section><p class="footnote">Rotate or revoke to stop new calls with the current key. Requests already running can finish.</p>`
}
function acceptsClient({ provider }, endpoint) {
  if (!provider?.enabled) return false
  if (!endpoint) return true
  return Object.hasOwn(setupFormats, endpoint) && !!upstreamProtocol(provider, setupFormats[endpoint].protocol)
}
export function clientRoutes(config, key, endpoint) {
  if (!key || key.revoked || key.readOnly) return []
  const routes =
    !key.profileId && automatic(config)
      ? config.routing.members.map(m => selected(config, m.profileId))
      : [selected(config, key.profileId ?? config.activeId)]
  return routes.filter(route => acceptsClient(route, endpoint))
}

function codexConfig(base, limit, selection) {
  // Use the same top-level model fields as Apply. Keys stay out of the snippet.
  return [
    'model_provider = "custom"',
    ...Object.entries(codexFields(selection)).map(([key, value]) => key + ' = ' + JSON.stringify(value)),
    '',
    '[model_providers.custom]',
    'name = "TurnSafe Gateway"',
    'base_url = "' + base + '"',
    'env_key = "TURNSAFE_CLIENT_KEY"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
    '[agents]',
    'enabled = ' + (limit > 0),
    ...(limit > 0 ? ['max_concurrent_threads_per_session = ' + limit] : ['', '[features]', 'multi_agent_v2 = false']),
  ].join('\n')
}

function codexSetup(config, eligible, base, selectedAppId) {
  const profiles = eligible.map(r => r.profile)
  const limit = Math.min(...profiles.map(p => p.codexSubagents ?? 0))
  const editable = profiles.length === 1 && !profiles[0].readOnly
  const selection = codexModel(eligible.map(r => r.provider))
  const providerIds = [...new Set(eligible.map(r => r.provider.id))]
  const edit = providerIds.length === 1 && !eligible[0].provider.readOnly
    ? btn('edit-provider', 'Edit model settings', 'edit', providerIds[0], 'subtle') : ''
  if (selection.error)
    return `<div class="notice">${esc(selection.error)}${edit ? '<div class="buttons">' + edit + '</div>' : ''}</div>`
  const { model, codexContextWindow, codexAutoCompact } = selection
  const setup = config.codexIntegration && config.running
    ? `<section class="codex-setup stack" aria-label="Codex integration">
      <div class="between"><h3>Codex integration</h3><code>custom</code></div>
      <dl class="codex-values">
        <div><dt>Model</dt><dd>${esc(model)}</dd></div>
        <div><dt>Context window</dt><dd>${num(codexContextWindow)}</dd></div>
        <div><dt>Auto-compact at</dt><dd>${num(codexAutoCompact)}</dd></div>
      </dl>
      ${providerIds.length > 1 ? '<small>Each token setting uses the lowest value across eligible providers.</small>' : ''}
      ${editable ? `<div class="copy-field"><label>Subagents per chat
        <input id="codex-limit" type="number" min="0" max="2147483647" required value="${limit}" data-saved="${limit}" aria-describedby="codex-limit-help"></label>
        <button type="button" class="btn" id="codex-save" data-do="codex-save" data-id="${esc(profiles[0].id)}" hidden>Save limit</button>
      </div><small id="codex-limit-help">0 turns spawning off. 1 allows one child alongside the main chat. The limit applies to ${esc(profiles[0].name)}.</small>`
        : `<p>Subagents per chat · <strong>${limit || 'Off'}</strong></p>
          <small>${profiles.length > 1 ? 'The lowest limit across eligible profiles applies. Edit individual limits in Profiles.' : 'The environment profile uses the default limit.'}</small>`}
      <p>Connect Codex on this computer using the selected local key. Review the changes before writing to <code>config.toml</code>.</p>
      <small>Restart Codex after applying. Old chats can retain their previous tools.</small>
      ${selectedAppId === 'codex' ? '<small>Codex is selected below. Use the target button there to apply these settings.</small>' : `<div class="buttons">${btn('codex-apply', 'Apply to Codex', 'plug-connected', '', 'primary')}${edit}</div>
      <div id="codex-result" role="status" hidden></div>`}
    </section>` : ''
  const manual = `<p>Set <code>TURNSAFE_CLIENT_KEY</code> to the local API key above. Merge these settings into <code>~/.codex/config.toml</code>. Keep <code>model_provider</code> at the top level. Replace any existing <code>max_threads</code> when setting a new limit.</p>
    <div class="client-snippet"><div class="between"><strong>config.toml</strong>${btn('copy-codex', 'Copy TOML', 'copy', '', 'subtle')}</div>
    <pre><code id="codex-config">${esc(codexConfig(base, limit, selection))}</code></pre></div>
    <small>Replace existing model and token values at the top level. Codex uses HTTP Responses. The gateway controls retries.</small>`
  return setup ? setup + '<details><summary>Manual setup with an environment variable</summary><div class="stack">' + manual + '</div></details>' : manual
}

function clientInstructions(client, endpoint, origin, config, eligible, appId) {
  const { path } = setupFormats[endpoint]
  const versioned = endpoint === 'responses' || endpoint === 'chat/completions'
  const base = origin + (versioned ? '/v1' : '')
  const label = client === 'messages' ? 'ANTHROPIC_BASE_URL' : versioned ? 'API base URL' : 'Gateway origin'
  const url = `<div class="copy-field client-url"><label>${label}<input id="client-url" readonly value="${esc(base)}"></label>
    <button type="button" data-do="copy-client-url" class="btn" aria-label="Copy ${label}">${icon('copy')}Copy</button></div>`
  if (client === 'responses') return url + codexSetup(config, eligible, base, appId)
  if (client === 'messages')
    return `${url}
    <p>Set <code>ANTHROPIC_BASE_URL</code> to the origin above, without <code>/v1</code>. Set <code>ANTHROPIC_API_KEY</code> to the local API key. Choose a supported model ID or alias in Claude Code.</p>
    <small>Claude Code appends <code>/v1/messages</code> to the origin.</small>`
  if (client === 'google')
    return `${url}
    <p>Use the origin above and send the local API key in the <code>x-goog-api-key</code> header. Replace <code>&lt;model&gt;</code> with a supported model ID or alias.</p>
    <code>${esc(path)}</code><code>/v1beta/models/&lt;model&gt;:streamGenerateContent?alt=sse</code>`
  if (client === 'http')
    return `${url}<p>Use a supported model ID or alias and send the local API key in the <code>Authorization</code> header as a Bearer token. ${versioned ? 'If your client appends the full versioned path, use the origin only.' : 'Append the full versioned path to the origin.'}</p>
    <small>Expected request path <code>${esc(path)}</code></small>`
  return `${url}<p>In CC Switch, add a custom provider with the selected format and local API key. ${versioned ? `Use the base URL above if CC Switch appends the operation. If it adds the full versioned path, use <code>${esc(origin)}</code>.` : 'Use the origin above when sending the full versioned path.'}</p>
    <small>Expected request path <code>${esc(path)}</code></small>
    <small>Keep the client pointed at the CC Switch listener. Avoid forwarding the gateway back to that listener. Disable extra retries when the gateway handles them.</small>`
}

function clientSetup(config, key, routes, client, format, appId) {
  if (!routes.length)
    return '<p class="notice">No enabled provider is available for this key. Select an enabled route to see setup instructions.</p>'
  const url = URL.canParse(config.endpoint) && new URL(config.endpoint)
  if (
    !url ||
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    return '<p class="notice error">The local gateway address is unavailable. Refresh the dashboard.</p>'
  const supported = Object.keys(setupFormats).filter(id => routes.some(r => acceptsClient(r, id)))
  if (!supported.length)
    return '<p class="notice">Enable an inference endpoint on a provider for this route.</p>'
  const clients = supported
    .filter(id => setupFormats[id].client)
    .map(id => ({ id, name: setupFormats[id].client }))
  clients.push({ id: 'switch', name: 'CC Switch' }, { id: 'http', name: 'HTTP client' })
  const preferred = supported.find(id => setupFormats[id].protocol === routes[0].provider.protocol)
  const initial = preferred ?? supported[0]
  if (!byId(clients, client)) client = setupFormats[initial].client ? initial : 'http'
  const custom = client === 'switch' || client === 'http'
  const selectedApp = config.harnessApps?.find(app => app.id === appId)
  const appEndpoint = { responses: 'responses', chat: 'chat/completions', anthropic: 'messages', google: 'google' }[selectedApp?.protocol]
  const effectiveClient = selectedApp
    ? ({ responses: 'responses', chat: 'http', anthropic: 'messages', google: 'google' }[selectedApp.protocol] ?? client)
    : client
  const endpoint = selectedApp && appEndpoint ? appEndpoint : custom ? (supported.includes(format) ? format : initial) : client
  const eligible = routes.filter(r => acceptsClient(r, endpoint))
  const mixed = eligible.length < routes.length
  const clientProtocol = setupFormats[endpoint].protocol
  const targets = new Set(eligible.map(({ provider }) => upstreamProtocol(provider, clientProtocol)))
  const help = []
  if (mixed) {
    const names = eligible
      .slice(0, 3)
      .map(r => r.profile.name)
      .join(', ')
    const rest = eligible.length > 3 ? ' and ' + (eligible.length - 3) + ' more' : ''
    help.push(
      `Only ${eligible.length} of ${routes.length} enabled profiles accept ${setupFormats[endpoint].title}. Eligible profiles — ${names}${rest}.`,
    )
  }
  if ([...targets].some(target => target !== clientProtocol)) {
    const names = [...targets].map(target => protocols[target]).join(' / ')
    help.push('Protocol translation · ' + setupFormats[endpoint].title + ' → ' + names +
      '. Private reasoning can be omitted and unsupported features rejected.')
    if (clientProtocol === 'responses' && eligible.some(({ provider }) =>
      provider.translateAll && upstreamProtocol(provider, clientProtocol) !== 'responses'))
      help.push('Optional hosted web search may be omitted.')
  }
  if (!key.profileId && automatic(config) && config.routing.members.length > 1)
    help.push('Use a pinned key for provider-managed history.')
  const unavailable = []
  if (!supported.includes('responses')) unavailable.push('Codex requires Responses on this route.')
  if (!supported.includes('messages'))
    unavailable.push(
      'Claude Code and Google require an explicit provider protocol or conversion for all client formats.',
    )
  const models = new Set(eligible.map(r => r.provider.model || ''))
  const preferredModel = models.size === 1 ? eligible[0].provider.model || '' : ''
  const testModel =
    endpoint === 'google' && (!/^[\w.-]+$/.test(preferredModel) || /^\.{1,2}$/.test(preferredModel))
      ? ''
      : preferredModel
  const choices = supported.map(id => ({ id, name: setupFormats[id].title }))
  const harnessChoices = (config.harnessApps ?? []).map(app => {
    const endpoint = { responses: 'responses', chat: 'chat/completions', anthropic: 'messages', google: 'google' }[app.protocol]
    const available = supported.includes(endpoint)
    return {
      id: app.id,
      name: app.name + ' · ' + (protocols[app.protocol] ?? app.protocol),
      disabled: !available && app.id !== appId,
    }
  })
  const harnessReady = !selectedApp || supported.includes(endpoint)
  const harnessButton = selectedApp
    ? btn('harness-apply', 'Apply to ' + selectedApp.name, 'plug-connected', '', 'primary')
      .replace('<button ', '<button ' + (harnessReady ? '' : 'disabled '))
    : ''
  const harnessPanel = config.harnessIntegrationSupported ? `<section class="codex-setup stack" aria-label="Harness configuration">
    <div class="between"><h3>Install in a harness</h3><code>gateway-managed</code></div>
    <label>Target harness<select id="guide-harness" aria-describedby="harness-help"><option value="">Choose a harness</option>${options(harnessChoices, appId ?? '')}</select>
      <small id="harness-help">Choose where TurnSafe should install the local gateway URL and key. Disabled targets need a compatible endpoint on the selected route.</small></label>
    ${selectedApp && !harnessReady ? `<p class="notice">${esc(selectedApp.name)} needs ${esc(setupFormats[appEndpoint]?.title ?? selectedApp.protocol)} enabled on this key’s eligible routes.</p>` : ''}
    ${selectedApp ? `<p>TurnSafe will write the local gateway address and this key to <strong>${esc(selectedApp.name)}</strong> on the machine running the gateway. Its existing settings are backed up before changes.</p>
      <small>The local key is stored in the harness config. Provider credentials stay in TurnSafe.</small>
      <div class="buttons">${harnessButton}</div>
      <div id="harness-result" role="status" hidden></div>` : '<small>Select a harness to prepare its local configuration. This works for clients on the gateway machine, including SSH-forwarded server dashboards.</small>'}
  </section>` : ''
  return `<section class="instructions stack" aria-label="Client instructions">
    <div class="pair"><label>Client<select id="guide-client">${options(clients, client)}</select></label>
      ${custom ? `<label>Format<select id="guide-format">${options(choices, endpoint)}</select></label>` : ''}</div>
    ${help.length ? `<p class="notice">${esc(help.join(' '))}</p>` : ''}
    ${clientInstructions(effectiveClient, endpoint, url.origin, config, eligible, appId)}
    ${harnessPanel}
    ${unavailable.length ? `<small>${esc(unavailable.join(' '))}</small>` : ''}
  </section>
  ${
    config.running
      ? `<details id="test-inference"><summary>Test inference</summary><form id="inference-form" class="stack" data-id="${esc(key.id)}">
    <input type="hidden" name="endpoint" value="${esc(endpoint)}">
    <p>Endpoint · <code>${esc(setupFormats[endpoint].path)}</code></p>
    <label>Model ID<input name="model" required maxlength="160" value="${esc(testModel)}" placeholder="Model ID or alias"></label>
    <small>This sends “Reply with OK.” using this key’s routing settings. Provider charges and retry settings apply.</small>
    <button class="btn">Send test request</button></form></details>`
      : '<p class="notice">Resume forwarding to send a test request.</p>'
  }`
}

export function guide(config, which, client, format, appId) {
  const choices = config.keys.filter(k => !k.revoked && !k.readOnly)
  const selectedKey =
    byId(choices, which) ||
    choices.find(k => !k.profileId && (automatic(config) || config.activeId)) ||
    choices[0]
  if (!selectedKey)
    return empty(
      'Create a client key',
      'Choose a profile first. Environment keys stay in your shell.',
      'key',
      config.profiles.length
        ? btn('add-key', 'New key', 'plus')
        : btn('add-provider', 'Add provider', 'plus'),
    )
  const pooled = !selectedKey.profileId && automatic(config)
  const routes = clientRoutes(config, selectedKey)
  const addresses = routes
    .map(r => `<small>${esc(r.profile.name)} · ${esc(r.provider.baseUrl)}</small>`)
    .join('')
  return `<div class="stack" id="guide" data-rev="${config.revision}">
    <div class="stack" id="guide-controls">
    <label>Client key<select id="guide-key">${options(choices, selectedKey.id)}</select></label>
    <div class="guide-routes"><p>${pooled ? routingModes[config.routing.mode] + ' pool · unpinned key' : (selectedKey.profileId ? 'Pinned' : 'Follows active profile') + (routes[0] ? ' ' + modeBadge(routes[0].profile.mode) : '')}</p>${addresses}</div>
    <div class="copy-field"><label>Local API key<input id="local-key" readonly type="password" placeholder="Hidden until requested" autocomplete="off"></label>
      ${btn('reveal', 'Reveal', 'eye', selectedKey.id)}${btn('copy-key', 'Copy key', 'copy', selectedKey.id)}</div>
    ${clientSetup(config, selectedKey, routes, client, format, appId)}
    </div>
    ${notice}
    <button class="btn subtle" type="button" data-do="cancel-inference" hidden>Cancel test</button>
  </div>`
}
