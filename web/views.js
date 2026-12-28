import {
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

export const pages = {
  overview: 'Overview',
  activity: 'Activity',
  sessions: 'Sessions',
  providers: 'Providers',
  profiles: 'Profiles',
  keys: 'API keys',
}
export const byId = (rows, id) => rows.find(p => p.id === id)
export const selected = (config, id = config.activeId) => {
  const profile = byId(config.profiles, id)
  return { profile, provider: byId(config.providers, profile?.providerId) }
}
const add = btn('add-provider', 'Add provider', 'plus', '', 'primary')
const art = '<img src="/portal/tower.svg" alt="" class="landscape">'
const heading = (title, details) => `<div class="section-head"><h2>${title}</h2><p>${details}</p></div>`
const state = (ok, name, off) => `<span class="result ${ok ? 'delivered' : 'idle'}">${ok ? name : off}</span>`
const action = (act, label, sym, id) => btn(act, label, sym, id, 'subtle')
const trash = (
  kind,
  row
) => `<button type="button" class="icon-btn danger" data-do="delete-${kind}" data-id="${row.id}"
  aria-label="Delete ${esc(row.name)}" title="Delete">${icon('trash')}</button>`

export function pageActions(page, config) {
  if (page === 'overview') return config.providers.length ? add : ''
  if (page === 'providers') return add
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
    return `<div class="hero welcome">${art}
    <div><p class="eyebrow">First connection</p><h2>Add a provider</h2>
      <p>Choose an API and how to handle its traffic. We’ll create a local key for your first client.</p></div>
    </div>${providerForm(config.revision, null, true, config.reasoningControls, config.tokenBudgetSupported, config.inputLimitToggleSupported)}`
  const { provider, profile } = selected(config)
  const ready = !!provider?.enabled
  return `<div class="hero">${art}<div><p class="eyebrow">${ready ? 'Active profile' : profile ? 'Provider disabled' : 'No active profile'}</p>
    <h2>${esc(profile?.name || 'Choose a route')}</h2>
    <p>${
      profile
        ? `${modeBadge(profile.mode)} ${esc(provider?.name)} · ${esc(provider?.model || 'Client selects model')}`
        : 'Select where following keys send their requests.'
    }</p>
    <div class="buttons">${btn('switch', profile ? 'Switch profile' : 'Choose profile', 'settings-2', '', 'lime')}
    ${btn('guide', 'Client setup', 'plug-connected', '', 'glass')}</div></div></div>
    <div class="metrics panel" id="metrics"></div>
    <div class="overview-grid">
      <section class="panel">${heading('Delivery speed', 'Time to first response')}<div id="chart"></div></section>
      <section class="panel">${heading('Engine activity', 'Since the gateway started')}<dl id="engines"></dl></section>
    </div>
    <div class="overview-grid" id="reliability"></div>
    <section class="panel flush"><div class="between cap">${heading('Recent activity', 'One row per client request')}
      <a class="text-link" href="#activity">View all ${icon('arrow-right')}</a></div>
      <div id="recent"></div></section>`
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
      ([name, value, symbol]) => `<div><div>${icon(symbol)}${name}</div><strong>${num(value)}</strong></div>`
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
    </div>`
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
            'database'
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
        'mode-filter'
      )}
      ${select(
        'outcomes',
        ['active', 'delivered', 'failed', 'incomplete', 'interrupted', 'cancelled', 'rejected'].map(id => ({
          id,
          name: id,
        })),
        'result-filter'
      )}
      <select aria-label="Time range" id="time-filter"><option value="0">All recent</option><option value="5">Last 5 minutes</option><option value="60">Last hour</option><option value="1440">Last 24 hours</option></select>
      ${btn('hold', 'Freeze', 'player-pause', '', 'subtle')}
    </div><div id="recent"></div></section>
    <p class="footnote" id="log-help"><strong id="log-count">Waiting for activity</strong> · Download logs saves the visible requests as JSON. Names are replaced with labels. Keys and chat content are excluded.</p>
    <p class="footnote">Up to 250 finished calls plus active calls. ${config.logging ? 'Local activity logging is on.' : 'Activity clears on restart.'}
      <a class="text-link" href="/portal/activity.log" download>Export recent JSONL</a> includes names and all recent finished calls.</p>`
}
export function sessionRows(config, rows) {
  if (!rows.length)
    return empty(
      'No tracked conversations',
      'Send conversation history through a TurnSafe or Combined profile to see local counts.',
      'list-details'
    )
  return `<div class="table-wrap"><table><thead><tr><th>Session</th><th>Provider / profile</th><th>Requests</th><th>Turns</th>
    <th>Peak</th><th>With folding</th><th>Errors</th><th>Last seen</th></tr></thead><tbody>${rows
      .map(
        s => `<tr>
      <td class="mono">${s.id}<small>${s.incremental ? 'Incremental' : 'History'}</small></td>
      <td>${esc(byId(config.providers, s.providerId)?.name)}<small>${esc(byId(config.profiles, s.profileId)?.name)}</small></td>
      <td>${num(s.requests)}</td><td>${s.original} → ${s.forwarded}</td><td>${s.peak}</td><td>${s.folds}</td><td>${s.errors}</td>
      <td>${esc(new Date(s.lastAt).toLocaleDateString())}<small>${clock(s.lastAt)}</small></td>
    </tr>`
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
      <small>${esc(p.model || 'Client selects model')} · ${profileCount} profile${profileCount === 1 ? '' : 's'} ·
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
      ''
    )}</section><p class="footnote">A catalog check tests model listing only. Choose Client setup to send an optional inference test.</p>`
}
export function profiles(config) {
  if (!config.profiles.length)
    return empty(
      'No profiles yet',
      'Profiles pair a saved provider with an operating mode.',
      'settings-2',
      config.providers.length ? btn('add-profile', 'New profile', 'plus') : add
    )
  return `<section class="panel flush">${config.profiles
    .map(p => {
      const provider = byId(config.providers, p.providerId)
      const style = p.standaloneFolding ? 'standalone' : p.foldStyle
      const reasoning = p.standaloneFolding
        ? 'Older reasoning · supplied summaries only'
        : p.foldStyle === 'compact'
          ? 'Older reasoning compacted'
          : 'Encrypted reasoning · ' + reasoningModes[p.reasoningPolicy]
      return `<article class="record"><div class="avatar">${icon('settings-2')}</div>
      <div class="grow"><div class="line"><h3>${esc(p.name)}</h3>${modeBadge(p.mode)}
      ${config.activeId === p.id ? state(provider?.enabled, 'Active', 'Disabled') : ''}</div>
      <p>${esc(provider?.name)} · ${esc(provider?.baseUrl)}</p>
      <small>${p.maxAttempts} max attempts · ${p.timeoutSec}s timeout · ${p.concurrency ? p.concurrency + ' calls' : 'provider concurrency'}${p.dailyUsd ? ' · $' + p.dailyUsd.toFixed(6) + '/day' : ''}${p.mode === 'relaydesk' ? '' : ' · Fold after ' + num(p.keepTurns) + ' turns · ' + esc(foldNames[style])}</small>
      ${p.mode !== 'relaydesk' && config.tokenBudgetSupported ? `<small>Input limit · ${p.inputLimitEnabled === false ? 'Off' : esc(num(inputLimit(config, p))) + ' tokens' + (p.maxInputTokens == null ? ' (gateway default)' : '')}</small>` : ''}
      ${p.mode !== 'relaydesk' && provider?.endpoints.includes('responses') && p.reasoningPolicy ? `<small>Responses · ${esc(reasoning)}${p.compactThreshold ? ' · Provider compaction at ' + num(p.compactThreshold) + ' tokens' : ''}</small>` : ''}</div>
      <div class="buttons">${config.activeId !== p.id && provider?.enabled ? btn('activate', 'Make active', '', p.id) : ''}
        ${p.readOnly ? '<small>Environment</small>' : action('edit-profile', 'Edit', 'edit', p.id) + trash('profile', p)}</div>
    </article>`
    })
    .join(
      ''
    )}</section><p class="footnote">Following keys use the active profile. Pinned keys stay on their selected profile.</p>`
}
export function keys(config) {
  if (!config.keys.length)
    return empty(
      'No client keys',
      'Create a key for a direct harness or CC Switch.',
      'key',
      config.profiles.length ? btn('add-key', 'New key', 'plus') : add
    )
  return `<section class="panel flush">${config.keys
    .map(
      k => `<article class="record">
    <div class="avatar">${icon('key')}</div><div class="grow"><div class="line"><h3>${esc(k.name)}</h3>${state(!k.revoked, 'Valid', 'Revoked')}</div>
      <p>${k.profileId ? 'Pinned to ' + esc(byId(config.profiles, k.profileId)?.name || 'Unavailable profile') : 'Follows active profile'}</p></div>
    <div class="buttons">${
      k.readOnly
        ? '<small>Environment</small>'
        : (k.revoked ? '' : btn('guide', 'Connect', 'plug-connected', k.id)) +
          action('rotate', k.revoked ? 'Regenerate' : 'Rotate', 'refresh', k.id) +
          (k.revoked ? '' : action('revoke', 'Revoke', '', k.id)) +
          trash('key', k)
    }</div>
    </article>`
    )
    .join(
      ''
    )}</section><p class="footnote">Rotate or revoke to stop new calls with the current key. Requests already running can finish.</p>`
}
export function guide(config, which) {
  const choices = config.keys.filter(k => !k.revoked && !k.readOnly)
  const selectedKey = byId(choices, which) || choices.find(k => !k.profileId && config.activeId) || choices[0]
  if (!selectedKey)
    return empty(
      'Create a client key',
      'Choose a profile first. Environment keys stay in your shell.',
      'key',
      config.profiles.length ? btn('add-key', 'New key', 'plus') : btn('add-provider', 'Add provider', 'plus')
    )
  const { provider, profile } = selected(config, selectedKey.profileId ?? config.activeId)
  const ready = provider?.enabled && config.running
  return `<div class="stack" id="guide" data-rev="${config.revision}">
    <label>Client key<select id="guide-key">${options(choices, selectedKey.id)}</select></label>
    <div><p>${selectedKey.profileId ? 'Pinned' : 'Follows active profile'} · ${esc(profile?.name || 'No profile selected')}
    ${profile ? modeBadge(profile.mode) : ''}</p><small>${esc(provider?.baseUrl)}</small></div>
    <div class="copy-field"><label>Base URL<input readonly value="${esc(config.endpoint)}"></label>${btn('copy-base', 'Copy', 'copy')}</div>
    <div class="copy-field"><label>Local API key<input id="local-key" readonly type="password" placeholder="Hidden until requested" autocomplete="off"></label>
      ${btn('reveal', 'Reveal', 'eye', selectedKey.id)}${btn('copy-key', 'Copy', 'copy', selectedKey.id)}</div>
    <section class="instructions"><h3>Direct harness</h3><p>Use this base URL and local key with the provider’s exact model ID. Select ${provider?.endpoints.includes('responses') ? 'Responses' : 'Chat Completions'} over HTTP. Disable extra client retries.</p>
    <h3>CC Switch</h3><p>Add a custom provider with the same URL and key. Select a supported output format. Keep the harness pointed at CC Switch if it runs a local listener.</p></section>
    ${
      ready
        ? `<details><summary>Test inference</summary><form id="inference-form" class="stack" data-id="${selectedKey.id}">
      <p>Destination · ${esc(provider.baseUrl)}</p>
      <label>Endpoint<select name="endpoint">${options(provider.endpoints.map(id => ({ id, name: '/v1/' + id })))}</select></label>
      <label>Model ID<input name="model" required maxlength="160" value="${esc(provider.model)}"></label>
      <small>This sends “Reply with OK.” through the selected profile. Provider charges and retry settings apply.</small>
      <button class="btn">Send test request</button></form></details>`
        : '<p class="notice">Select an active, enabled profile and resume forwarding to send a test.</p>'
    }
    ${notice}</div>`
}
