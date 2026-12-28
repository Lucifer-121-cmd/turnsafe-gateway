// Static markup and presentation helpers. Escape all provider and request data.
export const $ = id => document.getElementById(id)
export const esc = text =>
  String(text ?? '').replace(
    /[&<>"']/g,
    c =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c]
  )
export const icon = name =>
  `<svg class="icon" aria-hidden="true"><use href="/portal/icons.svg#${name}"/></svg>`
export const modes = { relaydesk: 'RelayDesk', turnsafe: 'TurnSafe', combined: 'Combined' }
const help = {
  relaydesk: 'Keep original request bytes and retry temporary failures.',
  turnsafe: 'Organize long conversations without generic retries.',
  combined: 'Prepare history once and retry within one shared limit.',
}
export const clock = n =>
  new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
export const duration = ms =>
  ms == null ? '—' : ms < 1000 ? Math.max(0, ms) + ' ms' : (ms / 1000).toFixed(1) + ' s'
export const modeBadge = name => `<span class="badge ${name}">${modes[name]}</span>`
export const num = n => n.toLocaleString()
export const btn = (act, title, symbol, id = '', kind = '') =>
  `<button type="button" data-do="${act}" data-id="${esc(id)}" class="btn ${kind}">${symbol ? icon(symbol) : ''}${esc(title)}</button>`
export const options = (rows, selected) =>
  rows
    .map(p => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('')
export const empty = (title, description, symbol = 'activity', action = '') =>
  `<div class="empty">${icon(symbol)}<strong>${esc(title)}</strong><p>${esc(description)}</p>${action}</div>`
export const field = (name, title, value = '', extra = '') =>
  `<label>${esc(title)}<input name="${name}" value="${esc(value)}" ${extra}></label>`
export const notice = '<p class="notice" data-result role="status" hidden></p>'
const radio = mode => `<fieldset class="modes">
  <legend>Operating mode</legend>
  ${Object.entries(modes)
    .map(
      ([id, title]) => `<label>
    <input type="radio" name="mode" value="${id}" ${mode === id ? 'checked' : ''}>
    <span><strong>${title}</strong><small>${help[id]}</small></span>
    ${icon({ relaydesk: 'broadcast', turnsafe: 'list-details', combined: 'bolt' }[id])}</label>`
    )
    .join('')}
  <small>Retries may repeat billable work. Change the attempt limit in Profiles.</small>
</fieldset>`

const inputLimitToggle = (enabled, onboarding = false) => `<div class="options" data-limit-toggle ${onboarding ? 'hidden' : ''}>
  <label><input type="checkbox" name="inputLimitEnabled" ${enabled ? 'checked' : ''} aria-describedby="limit-help">Limit input tokens</label>
  <small id="limit-help">${onboarding ? 'New profiles use Preserve text and Stable reasoning for Responses. You can edit these in Profiles. ' : ''}Leave unchecked to fold by turn count alone. Provider limits still apply.</small>
</div>`

export function providerForm(
  revision,
  p,
  first = false,
  reasoningControls = false,
  tokenBudgetSupported = false,
  inputLimitToggleSupported = false
) {
  const endpoints = p?.endpoints ?? ['responses', 'chat/completions']
  const rateRows = (p?.rates ?? []).map(rate => rateRow(rate)).join('')
  const actions = btn('test-provider', 'Test connection', 'plug-connected')
  return `<form id="provider-form" data-id="${esc(p?.id)}" data-rev="${revision}" autocomplete="off" class="stack ${first ? 'setup panel' : ''}">
    <div class="form-pair">
      <div class="stack">
        ${first ? '<h2>Connection details</h2>' : ''}
        ${field('name', 'Provider name', p?.name, 'required maxlength="80" placeholder="My provider"')}
        <label>API base URL<input type="url" required name="baseUrl" value="${esc(p?.baseUrl)}" placeholder="https://api.example.com/v1" maxlength="2048" spellcheck="false">
          <small>Include the API root. Leave off /responses or /chat/completions.</small></label>
        <label>Provider API key<span class="secret"><input name="apiKey" type="password" ${p ? '' : 'required'} autocomplete="new-password" spellcheck="false" maxlength="8192"
          placeholder="${p ? 'Leave blank to keep saved key' : 'Enter your upstream API key'}">
          <button type="button" data-do="show-secret" aria-label="Show provider key">${icon('eye')}</button></span>
          <small data-key-note>${p ? 'Enter a new key to replace the saved one. A new URL requires a key.' : 'Saved in a private local file as plaintext. Only the gateway uses this key.'}</small></label>
        ${field('model', 'Preferred model (optional)', p?.model, 'maxlength="160" placeholder="Enter a model ID or test to discover" list="models" spellcheck="false"')}
        <datalist id="models"></datalist>
        <details class="rate-settings"><summary>Pricing and context · user supplied</summary>
          <small>Enter current provider metadata. Catalog checks do not verify prices or context limits. Dashboard estimates are approximate.</small>
          <div data-rate-rows>${rateRows}</div>
          ${btn('add-rate', 'Add model rates', 'plus', '', 'subtle')}
        </details>
        <details><summary>Supported endpoints</summary><div class="stack options">
          ${['responses', 'chat/completions'].map(ep => `<label><input type="checkbox" name="endpoint" value="${ep}" ${endpoints.includes(ep) ? 'checked' : ''}>/v1/${ep}</label>`).join('')}
          ${
            reasoningControls
              ? `<label><input type="checkbox" name="nativeCompact" ${p?.nativeCompact ? 'checked' : ''} ${endpoints.includes('responses') ? '' : 'disabled'}>/v1/responses/compact</label>
          <small>Allow clients to request native compaction from this provider. Requires Responses. Each call may incur usage charges.</small>`
              : ''
          }
          <label><input type="checkbox" name="extraRoutes" ${p?.extraRoutes ? 'checked' : ''}>Allow other /v1/* routes</label>
          <small>Extra routes skip history changes. Writes are sent once.${reasoningControls ? ' Standalone compaction has its own switch.' : ''}</small>
        </div></details>
      </div>
      <div class="stack">
      ${p ? '' : radio('relaydesk')}
      ${!p && inputLimitToggleSupported ? inputLimitToggle(false, true) : ''}
      ${!p && tokenBudgetSupported ? '<small>TurnSafe and Combined can save older folded messages as private plaintext on this computer when input exceeds the profile limit.</small>' : ''}
      <div class="advanced-pair">
        ${field('breakerThreshold', 'Failures before circuit opens', p?.breakerThreshold ?? 5, 'type="number" min="1" max="30" required')}
        ${field('breakerCooldownSec', 'Circuit cooldown seconds', p?.breakerCooldownSec ?? 30, 'type="number" min="5" max="900" required')}
      </div>
      </div>
    </div>
    ${notice}
    <div class="buttons between form-actions">${actions}
      <button class="btn primary" type="submit">${p ? 'Save changes' : 'Save provider'} ${icon('arrow-right')}</button></div>
    ${
      p
        ? '<small>These changes apply to all profiles using this provider. Existing calls finish on their original route.</small>'
        : '<small>Saving creates a provider, its first profile and a local client key. Model discovery is optional.</small>'
    }
  </form>`
}
export const rateRow = rate => `<div class="rate-row">
  <input name="rateModel" aria-label="Priced model ID" maxlength="160" placeholder="Exact model ID" value="${esc(rate?.model)}">
  <input name="inputRate" aria-label="Input dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Input $/1M" value="${rate?.inputRate ?? ''}">
  <input name="outputRate" aria-label="Output dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Output $/1M" value="${rate?.outputRate ?? ''}">
  <input name="context" aria-label="Context tokens" type="number" min="0" max="100000000" placeholder="Context tokens" value="${rate?.context || ''}">
  <button type="button" class="icon-btn danger" data-do="remove-rate" aria-label="Remove model pricing">${icon('x')}</button>
</div>`
export const reasoningModes = { auto: 'Auto', stable: 'Stable', summaries: 'Summaries' }
export const inputLimit = (config, profile) =>
  profile?.maxInputTokens ?? config.defaultMaxInputTokens ?? 230000
export const foldNames = { lossless: 'Preserve text', standalone: 'Standalone TurnSafe', compact: 'Compact' }
export const foldHelp = {
  lossless: 'Keep supported text from older replies and tool results as quoted history.',
  standalone:
    'Reasoning items and MCP tool lists share the window with recent replies and calls. TurnSafe omits older encrypted reasoning and quotes any supplied summaries. Recent items stay intact.',
  compact: 'Group older history into a shorter transcript. This can cut text and omit encrypted reasoning.',
}
export const reasoningHelp = {
  auto: 'Keep encrypted items intact as the window moves. If the provider rejects older items, TurnSafe can retry with available summaries.',
  stable:
    'Keep encrypted items intact. Fold up to eight turns at a time so earlier history changes less often. Fewer recent turns may stay in their original format.',
  summaries:
    'Quote available summaries for older items and omit their encrypted data. Recent items stay intact.',
}
export function profileForm(config, p) {
  const choices = config.providers.filter(row => !row.readOnly)
  const style = p?.standaloneFolding ? 'standalone' : (p?.foldStyle ?? 'lossless')
  const policy = p ? (p.reasoningPolicy ?? 'auto') : 'stable'
  return `<form class="stack" id="profile-form" data-rev="${config.revision}" data-id="${esc(p?.id)}">
    ${field('name', 'Profile name', p?.name, 'required maxlength="80"')}
    <label>Provider<select name="providerId">${options(choices, p?.providerId)}</select></label>
    ${radio(p?.mode || 'relaydesk')}
    <div class="pair">
      ${field('maxAttempts', 'Total attempts', p?.maxAttempts ?? 3, 'type="number" min="1" max="8" required')}
      ${field('timeoutSec', 'Timeout (seconds)', p?.timeoutSec ?? 900, 'type="number" min="5" max="3600" required')}
    </div>
    <small>Includes the first attempt. Set to 1 to disable all replays.</small>
    <div class="pair">
      ${field('concurrency', 'Max parallel calls · 0 uses provider limit', p?.concurrency ?? 0, 'type="number" min="0" max="512" required')}
      ${field('dailyUsd', 'Estimated daily limit · USD · 0 disables', p?.dailyUsd ?? 0, 'type="number" min="0" max="100000" step="0.000001" required')}
    </div>
    ${field('outputReserve', 'Tokens reserved per request for spending checks', p?.outputReserve ?? 4096, 'type="number" min="1" max="10000000" required')}
    <div class="stack" data-history>
      <label>Start folding after (turns)<input name="keepTurns" value="${esc(p?.keepTurns ?? 80)}" type="number" min="4" max="10000" required aria-describedby="turn-help">
        <small id="turn-help">Each assistant reply or tool call counts once. The gateway checks every full request, including resumed chats.</small>
      </label>
      ${config.inputLimitToggleSupported ? inputLimitToggle(p ? p.inputLimitEnabled !== false : false) : ''}
      ${
        config.tokenBudgetSupported
          ? `<label data-limit-value>Maximum input tokens<input name="maxInputTokens" value="${esc(p?.maxInputTokens)}" type="number" min="1" max="240000" step="1" placeholder="${esc(inputLimit(config))}" aria-describedby="budget-help">
        <small id="budget-help">Enter 1 to 240,000 or leave blank for the gateway default (${esc(num(inputLimit(config)))}). TurnSafe may fold earlier and save older quotes as private plaintext on this computer to fit the limit.</small>
      </label>`
          : ''
      }
      <label>Older history<select name="foldStyle" aria-describedby="fold-help">${options(
        [
          { id: 'lossless', name: foldNames.lossless },
          ...(config.standaloneFoldingSupported ? [{ id: 'standalone', name: foldNames.standalone }] : []),
          { id: 'compact', name: 'Compact · may discard content' },
        ],
        style
      )}</select><small id="fold-help">${esc(foldHelp[style])}</small></label>
      ${
        config.reasoningControls
          ? `<div data-responses-settings class="stack">
        <label data-reasoning-policy>Encrypted reasoning · Responses
          <select name="reasoningPolicy" aria-describedby="reasoning-help">${options(
            Object.entries(reasoningModes).map(([id, name]) => ({ id, name })),
            policy
          )}</select>
          <small id="reasoning-help">${esc(reasoningHelp[policy])}</small>
        </label>
        <details class="native-settings" ${p?.compactThreshold ? 'open' : ''}><summary>Provider compaction · optional</summary>
          ${field('compactThreshold', 'Request compaction at this many tokens', p?.compactThreshold ?? 0, 'type="number" min="0" max="100000000" aria-describedby="compact-help"')}
          <small id="compact-help">0 leaves compaction to the client. Use 1,000 or more only if your provider supports compaction and your client keeps the returned items. Client settings take priority.</small>
        </details>
      </div>`
          : '<small>Restart the gateway to enable encrypted reasoning controls.</small>'
      }
    </div>
    ${notice}<button class="btn primary">Save profile</button>
  </form>`
}
export const keyForm = config => `<form id="key-form" class="stack" data-rev="${config.revision}">
  ${field('name', 'Key name', '', 'required maxlength="80" placeholder="Laptop"')}
  <label>Route<select name="profileId"><option value="">Follow active profile</option>${options(config.profiles)}</select></label>
  <small>A pinned key always uses its assigned profile. A following key changes destination when the active profile changes.</small>
  ${notice}<button class="btn primary">Generate client key</button>
</form>`
export function activityRows(rows) {
  if (!rows.length)
    return empty('No requests to display', 'Matching requests will appear here as they arrive.')
  return `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Provider / model</th><th>Mode</th>
    <th>Attempts</th><th>Duration</th><th>Outcome</th><th aria-label="Details"></th></tr></thead>
    <tbody>${rows
      .map(
        r => `<tr data-row="${esc(r.id)}">
      <td class="mono">${clock(r.time)}</td>
      <td><strong>${esc(r.providerName)}</strong><small>${esc(r.model || r.path)}</small></td>
      <td>${modeBadge(r.mode)}</td><td class="mono">×${r.tries}</td>
      <td class="mono" ${r.outcome === 'active' ? `data-start="${r.time}"` : ''}>${duration(r.durationMs ?? Date.now() - r.time)}</td>
      <td><span class="result ${esc(r.outcome)}">${esc(r.outcome === 'active' ? r.status : r.outcome)}</span></td>
      <td><button class="icon-btn" data-do="trace" data-id="${esc(r.id)}" aria-label="Request details">${icon('chevron-right')}</button></td>
    </tr>`
      )
      .join('')}</tbody></table></div>`
}
const turns = n => `${num(n)} ${n === 1 ? 'turn' : 'turns'}`
const facts = entries =>
  `<dl>${entries.map(([title, value]) => `<div><dt>${esc(title)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`

function foldReport(history, compact) {
  const a = history.audit
  const items = `${num(history.folded)} ${history.folded === 1 ? 'item' : 'items'} converted`
  if (!a) return `<p>${esc(items)}. This request has no recorded breakdown.</p>`
  const changes = []
  const addCount = (title, count) => {
    if (count) changes.push([title, num(count)])
  }
  if (!compact && a.textParts) {
    const matched = `${num(a.textKept)} of ${num(a.textParts)}`
    const label = history.budget?.evictedItems
      ? 'Exact text matches before eviction'
      : 'Text parts kept exactly'
    changes.push([label, a.textKept === a.textParts ? matched + ' (100%)' : matched])
  }
  if (!compact) {
    addCount('Images and file references kept', a.mediaKept)
    addCount('Media omitted', a.mediaOmitted)
    addCount('Summaries quoted as text', a.summariesKept)
  }
  if (!history.reasoning) {
    addCount('Encrypted reasoning items omitted', a.encryptedOmitted)
    if (!compact) addCount('Of those, without a summary', a.encryptedWithoutSummary)
  }
  addCount('Items with limited detail', a.fallbackItems)
  addCount('Items cut short', a.shortenedItems)
  addCount('Archive sections cut short', a.shortenedArchives)
  const categories = [
    [a.userMessages, 'user message'],
    [a.replies, 'assistant reply', 'assistant replies'],
    [a.toolCalls, 'tool call'],
    [a.toolResults, 'tool result'],
    [a.reasoning, 'reasoning item'],
    [a.otherItems, 'other item'],
  ].filter(([n]) => n > 0)
  const nestedCalls = categories.reduce((total, [n]) => total + n, 0) > history.folded
  const breakdown = categories.map(
    ([n, label, plural]) => `${num(n)} ${n === 1 ? label : plural || label + 's'}`
  )
  return `<div class="fold-report"><strong>${esc(items)}</strong>
    <p>${esc(breakdown.join(' · '))}</p>
    ${nestedCalls ? '<small>Some replies include tool calls. Each call counts as a turn within that item.</small>' : ''}
    ${changes.length ? facts(changes) : ''}
    ${!compact && a.textParts ? '<small>The text check compares folded replies and tool text. It cannot measure how well the model remembers them.</small>' : ''}</div>`
}

const fallbackHelp = {
  'reasoning-budget': 'To meet the input limit, TurnSafe used summaries or omission notices for older encrypted reasoning. Recent reasoning stayed intact.',
  'threshold-size': 'TurnSafe skipped the optional compaction setting to fit the request size limit.',
  'threshold-rejected': 'The provider rejected the compaction setting. TurnSafe retried without it.',
  'reasoning-size': 'TurnSafe used available summaries for older reasoning to fit the request size limit.',
  'reasoning-context':
    'The provider reported a full context. TurnSafe retried with available summaries for older reasoning.',
  'reasoning-rejected':
    'The provider rejected encrypted history. TurnSafe retried with available summaries for older reasoning.',
  'reasoning-item':
    'The provider rejected one older item. TurnSafe kept its summary when available and left the other encrypted items intact.',
}

const contextNames = { current_turn: 'Current turn only', all_turns: 'All compatible turns' }

function reasoningDetails(row) {
  const h = row.history
  const r = h.reasoning
  const report = row.providerReport
  if (!r) return ''
  const entries = []
  const notes = []
  if (r.received || report?.removed || report?.context) {
    const mode =
      h.reason === 'compact' || h.reason === 'shorter context' ? 'Local compact' : reasoningModes[r.policy]
    if (mode && h.folded) entries.push(['Older reasoning', mode])
    if (r.received) entries.push(['Kept intact by TurnSafe', `${num(r.kept)} of ${num(r.received)}`])
    if (r.olderKept) entries.push(['From older history', num(r.olderKept)])
    if (r.olderSummaries) entries.push(['Older items with a summary', num(r.olderSummaries)])
    if (r.received > r.kept) {
      entries.push(['Omitted by TurnSafe', num(r.received - r.kept)])
      if (h.audit?.encryptedWithoutSummary)
        entries.push(['Of those, without a summary', num(h.audit.encryptedWithoutSummary)])
    }
    if (report?.context) entries.push(['Provider reasoning scope', contextNames[report.context]])
    if (r.kept || report?.removed) {
      const status = !row.tries ? 'No attempt yet' : row.outcome === 'active' ? 'Pending' : 'Unknown'
      entries.push(['Removed by provider', report?.removed == null ? status : num(report.removed)])
      if (report?.prefix) entries.push(['Because earlier history changed', num(report.prefix)])
      if (report?.turnBoundary) entries.push(['Outside the active turn', num(report.turnBoundary)])
      if (report?.modelMismatch) entries.push(['Different model', num(report.modelMismatch)])
      if (report?.identityMismatch) entries.push(['Different account or user', num(report.identityMismatch)])
      if (report?.removed == null && row.tries && row.outcome !== 'active')
        notes.push('No removal report received. Whether the model reused these items is unknown.')
      else if (report?.prefix && r.policy === 'auto')
        notes.push('Stable mode changes older history less often. It may help keep recent reasoning usable.')
      else if (report?.removed != null)
        notes.push('Removal counts come from the provider. They cannot confirm what the model used.')
    } else if (report?.context && !r.received) {
      notes.push(
        'The provider reported this scope. No encrypted reasoning items were included in the request.'
      )
    }
  }
  if (r.checkpoints) entries.push(['Compaction items kept', num(r.checkpoints)])
  if (r.threshold) entries.push(['Provider compaction requested', num(r.threshold) + ' tokens'])
  else if (r.clientManaged) entries.push(['Provider compaction', 'Client controlled'])
  if (report?.compaction) entries.push(['Compaction item returned', 'Yes'])
  for (const reason of r.fallbacks ?? [])
    if (Object.hasOwn(fallbackHelp, reason)) notes.push(fallbackHelp[reason])
  if (!entries.length && !notes.length) return ''
  const title =
    r.received || report?.removed || report?.context ? 'Encrypted reasoning' : 'Provider compaction'
  return `<div class="fold-report reasoning-report"><strong>${title}</strong>${entries.length ? facts(entries) : ''}
    ${notes.map(note => `<small>${esc(note)}</small>`).join('')}</div>`
}

function windowDetails(h) {
  const s = h.structured
  if (!s || !h.folded) return ''
  const parts = [turns(h.forwarded)]
  if (s.reasoning) parts.push(num(s.reasoning) + (s.reasoning === 1 ? ' reasoning item' : ' reasoning items'))
  if (s.toolLists) parts.push(num(s.toolLists) + (s.toolLists === 1 ? ' MCP tool list' : ' MCP tool lists'))
  const results = s.toolResults
    ? ' Tool results stay with their calls and use no extra space in this count.'
    : ''
  return '<small>The recent window includes ' + esc(parts.join(' + ')) + '.' + results + '</small>'
}

function preparedItems(h) {
  const s = h.structured
  if (!s) return ''
  const entries = [
    ['Assistant replies', num(s.replies)],
    ['Tool calls', num(s.toolCalls)],
    ['Tool results', num(s.toolResults)],
    ['Reasoning items', num(s.reasoning)],
  ]
  if (s.toolLists) entries.push(['MCP tool lists', num(s.toolLists)])
  return `<div class="fold-report"><strong>Structured items in this request</strong>${facts(entries)}</div>`
}

function budgetNotice(budget) {
  if (budget?.archiveFailed)
    return '<p class="notice error">HTTP 507 · TurnSafe could not save the older items. It stopped before sending this attempt. Check free space and data directory permissions.</p>'
  if (budget?.blocked)
    return `<p class="notice error">HTTP 413 · TurnSafe estimated ${esc(num(budget.estimatedInputTokens))} input tokens against a local limit of ${esc(num(budget.maxInputTokens))}. Nothing was sent to the provider. Shorten the input or review “Limit input tokens” in Profiles.</p>`
  if (budget?.nearLimit)
    return `<p class="notice">${icon('alert-triangle')} Near the input limit. The prepared request uses an estimated ${esc(num(budget.estimatedInputTokens))} of ${esc(num(budget.maxInputTokens))} tokens (at least 85%).</p>`
  return ''
}

function budgetDetails(row) {
  const budget = row.history.budget
  if (!budget) return ''
  const entries = [
    [budget.initialInputTokens != null ? 'After adjusting history' : 'Original input estimate', num(budget.originalInputTokens)],
    ['Prepared input estimate', num(budget.estimatedInputTokens)],
    ['Maximum input tokens', budget.maxInputTokens === null ? 'Off' : num(budget.maxInputTokens)],
  ]
  if (budget.initialInputTokens != null)
    entries.unshift(['Before adjusting history', num(budget.initialInputTokens)])
  if (budget.encryptedInputTokens)
    entries.push(['Included for encrypted reasoning', num(budget.encryptedInputTokens)])
  if (Number.isSafeInteger(row.reportedInputTokens) && row.reportedInputTokens >= 0)
    entries.push(['Provider-reported input · last attempt', num(row.reportedInputTokens)])
  entries.push([
    budget.archiveSaved === false ? 'Items selected for archiving' : 'Older items omitted',
    num(budget.evictedItems),
  ])
  return `<div class="fold-report"><strong>Input token budget</strong>${facts(entries)}
    ${budget.maxInputTokens === null ? '<small>The local cap is off. Estimates are for comparison only.</small>' : ''}
    ${budget.encryptedInputTokens ? '<small>The estimate includes encoded reasoning. Providers can count it differently.</small>' : ''}
    ${budget.evictedItems && !budget.blocked && budget.archiveSaved !== false ? '<small>TurnSafe saved the omitted items locally as private plaintext. It does not add them back automatically. Text checks run before archiving.</small>' : ''}</div>`
}

function limitNotice(row) {
  if (row.providerCode === 'session_request_limit_exceeded')
    return '<p class="notice error">The provider rejected this session at its request limit. Folding changes the history in a request. It cannot reset the provider’s session counter.</p>'
  if (row.providerCode !== 'session_turn_limit_exceeded') return ''
  const h = row.history
  const reported = row.reportedTurns == null ? '' : ' It reported ' + turns(row.reportedTurns) + '.'
  const detail = h?.incremental
    ? 'The client referenced earlier history, so TurnSafe could only see part of the conversation.'
    : h?.folded
      ? `TurnSafe folded this request from ${num(h.original)} to ${turns(h.forwarded)} by its local count. The provider may count differently or keep its own history.`
      : 'The provider may count differently or keep its own history.'
  return `<p class="notice error">The provider rejected this session at its turn limit.${esc(reported)} ${esc(detail)}</p>`
}

function historyDetails(row, sessions, config) {
  const h = row.history
  if (!h) return ''
  const compact = h.reason === 'compact' || h.reason === 'shorter context'
  const folded = Math.max(0, h.original - h.forwarded)
  // Backwards compatibility for activity from a server still running 1.1.x.
  // Only use a matching profile revision. Never infer the limit from the result.
  const limit =
    h.keepTurns ??
    (row.revision != null && config?.revision === row.revision
      ? config.profiles?.find(p => p.id === row.profileId)?.keepTurns
      : null)
  const target = h.effectiveKeepTurns ?? (h.reason === 'shorter context' ? null : limit)
  const session =
    h.session && h.sessionFolds == null
      ? sessions?.find(
          s => s.id === h.session && s.profileId === row.profileId && s.providerId === row.providerId
        )
      : null
  const count = h.sessionFolds ?? session?.folds
  const requests = h.sessionRequests ?? session?.requests
  const summary = h.incremental ? 'Incremental' : `${num(h.original)} → ${turns(h.forwarded)}`
  const trigger = h.reason === 'compaction trigger'
  const stable = h.reasoning?.policy === 'stable' && h.folded
  const standalone = h.standaloneFolding
  const windowUsed =
    h.forwarded + (standalone && h.structured ? h.structured.reasoning + h.structured.toolLists : 0)
  const protectedGroup = !trigger && !h.incremental && target && h.original > target && windowUsed !== target
  let title, description
  if (h.budget?.archiveFailed) {
    title = 'Archive unavailable'
    description = 'TurnSafe could not confirm a complete local copy. This attempt stopped before delivery.'
  } else if (h.budget?.blocked) {
    title = 'Input token limit exceeded'
    description = 'TurnSafe could not fit the request within the limit. It saved no items.'
  } else if (trigger) {
    title = 'Client requested compaction'
    description = 'TurnSafe left this history intact for the provider to compact.'
  } else if (h.incremental) {
    title = 'Partial history'
    description =
      'The client referenced an earlier response or conversation. TurnSafe left this request unchanged. The full turn count is unknown.'
  } else if (h.folded) {
    title = compact ? 'Older history compacted' : 'Older history folded'
    description = compact
      ? 'TurnSafe grouped older items into a transcript. Some text, media or tool details may be missing.'
      : h.budget?.evictedItems
        ? 'TurnSafe quoted older replies and tool activity before applying the input limit.'
        : 'Older replies and tool activity appear as quoted history. Your saved chat stays unchanged.'
  } else if (protectedGroup) {
    title = 'History kept together'
    description = 'TurnSafe could not safely separate the older items for this request.'
  } else {
    title = 'No folding needed'
    description = h.original
      ? 'TurnSafe kept the full history in its original format.'
      : 'This request contains no previous assistant replies or tool calls.'
  }
  const settings = []
  if (h.folded || standalone)
    settings.push(['Folding mode', standalone ? foldNames.standalone : compact ? 'Compact' : 'Preserve text'])
  if (standalone && limit) {
    const windowLimit = h.budget?.initialInputTokens != null ? target : limit
    settings.push(['Start folding after', turns(limit)])
    if (h.folded)
      settings.push([
        'Recent window used',
        windowUsed > windowLimit
          ? num(windowUsed) + ' (target ' + num(windowLimit) + ')'
          : num(windowUsed) + ' of ' + num(windowLimit),
      ])
  } else if (limit && !h.incremental && !trigger)
    settings.push([stable ? 'Maximum recent history' : 'Rolling window', turns(limit)])
  if (h.reason === 'shorter context' && target) settings.push(['Reduced target on retry', turns(target)])
  if (h.budget?.initialInputTokens != null && target < limit)
    settings.push(['Window reduced for input limit', turns(target)])
  if (count != null && requests != null)
    settings.push([
      session ? 'Session requests folded so far' : 'Session requests folded by this point',
      `${num(count)} of ${num(requests)}`,
    ])
  else settings.push(['Session fold count', h.session ? 'Unavailable' : 'Untracked'])
  const totals = [
    ['Total', h.original],
    ['Unchanged', h.forwarded],
    ['Folded', folded],
  ]
  if (!standalone && !stable && target && folded >= target) {
    const windows = Math.floor(folded / target)
    const rest = folded % target
    settings.push([
      'Equivalent in windows of ' + num(target),
      `${num(windows)} full${rest ? ' + ' + num(rest) + ' more' : ''}`,
    ])
  }
  return `<details class="history-details">
    <summary><span>History ${icon('chevron-right')}</span><strong>${esc(summary)}</strong></summary>
    <div class="history-body">
      <strong class="history-status">${esc(title)}</strong>
      <p>${esc(description)}</p>
      ${budgetDetails(row)}
      ${h.incremental ? '' : `<dl class="history-counts">${totals.map(([key, value]) => `<div><dt>${key}</dt><dd>${esc(num(value))}</dd></div>`).join('')}</dl>`}
      ${settings.length ? facts(settings) : ''}
      ${standalone ? windowDetails(h) : ''}
      ${protectedGroup ? '<small>Linked tool calls and protected items stay together. TurnSafe also keeps at least four recent replies or calls. The window can differ from the target.</small>' : ''}
      ${stable ? '<small>Stable mode folds a few older turns together so that more requests share the same history.</small>' : !standalone && h.folded ? '<small>As new turns arrive, the oldest move out of the window. Each request can include the same older turns.</small>' : ''}
      ${h.folded || row.providerCode === 'session_turn_limit_exceeded' ? preparedItems(h) : ''}
      ${reasoningDetails(row)}
      ${h.folded ? foldReport(h, compact) : ''}
      <small class="history-help">TurnSafe counts one turn per assistant reply or tool call. Providers can count differently. Your client can also use a separate token count for auto-compaction.</small>
    </div></details>`
}

function timelineEvent(e, tries) {
  if (tries > 1 && e.event?.startsWith('Attempt ') && Number.isSafeInteger(e.estimatedInputTokens)) {
    const details = [e.event, num(e.estimatedInputTokens) + ' estimated input tokens']
    if (Number.isSafeInteger(e.reportedInputTokens) && e.reportedInputTokens >= 0)
      details.push(num(e.reportedInputTokens) + ' reported')
    if (Number.isSafeInteger(e.evictedItems) && e.evictedItems > 0)
      details.push(num(e.evictedItems) + ' archived')
    return details.join(' · ')
  }
  if (e.engine !== 'TurnSafe' || e.original == null) return e.event
  if (e.event === 'incremental') return 'Partial history left unchanged'
  if (e.event === 'compaction trigger') return 'Client requested provider compaction'
  if (!e.items) return e.original ? 'History unchanged' : 'No earlier turns in this request'
  const action =
    e.event === 'shorter context' ? 'Compacted for retry ·' : e.event === 'compact' ? 'Compacted' : 'Folded'
  return `${action} ${turns(e.original - e.forwarded)} · ${num(e.forwarded)} unchanged`
}

export function trace(row, sessions, config) {
  const details = [
    ['Provider', row.providerName],
    ['Profile', row.profileName],
    ['Mode', modes[row.mode]],
    ['Model', row.model || '—'],
    ['Endpoint', row.path],
    ['First response', duration(row.firstMs)],
    ['Duration', duration(row.durationMs ?? Date.now() - row.time)],
    ['Status', row.status],
  ]
  if (row.providerCode) details.push(['Provider error', row.providerCode])
  if (row.terminalEvent) details.push(['Stream terminal event', row.terminalEvent])
  if (row.history) details.push(['Local session', row.history.session || 'Untracked'])
  if (!row.history && row.providerReport?.context)
    details.push(['Provider reasoning scope', contextNames[row.providerReport.context]])
  if (!row.history && row.providerReport?.compaction) details.push(['Compaction item returned', 'Yes'])
  if (!row.history && row.providerReport?.removed != null)
    details.push(['Reasoning items removed by provider', num(row.providerReport.removed)])
  if (row.contextEstimate)
    details.push(
      [
        row.history?.budget ? 'Billing input estimate' : 'Estimated input tokens',
        row.contextEstimate.input.toLocaleString(),
      ],
      [
        'Approximate context',
        row.contextEstimate.context
          ? row.contextEstimate.percent + '% of ' + row.contextEstimate.context.toLocaleString()
          : 'No context limit set',
      ]
    )
  if (row.usage)
    details.push(
      [
        'Usage source',
        row.usage.source === 'provider'
          ? 'Provider-reported'
          : row.usage.source === 'mixed'
            ? 'Provider counts and estimates'
            : 'Approximate estimate',
      ],
      [
        row.history?.budget && row.tries > 1 ? 'Tokens across attempts' : 'Tokens',
        row.usage.input.toLocaleString() + ' input · ' + row.usage.output.toLocaleString() + ' output',
      ],
      ['Estimated cost', row.usage.priced ? '$' + row.usage.usd.toFixed(6) : 'Unpriced']
    )
  return `<div class="stack">${budgetNotice(row.history?.budget)}${limitNotice(row)}<div class="request-facts">${facts(details)}${historyDetails(row, sessions, config)}</div>
    <div class="timeline-title"><h3>Timeline</h3><small>Time since request started</small></div>
    <ol class="timeline">${row.timeline.map(e => `<li><time>${duration(e.ms)}</time><div><strong>${esc(e.engine)}</strong><p>${esc(timelineEvent(e, row.tries))}${e.delay ? ' · ' + duration(e.delay) : ''}</p></div></li>`).join('')}</ol></div>`
}
export function chart(rows) {
  const points = rows
    .filter(r => r.firstMs != null && r.outcome === 'delivered')
    .slice(0, 30)
    .reverse()
  if (!points.length)
    return empty('Waiting for a delivery', 'The last 30 first-response times will appear here.', 'chart-bar')
  const max = Math.max(100, ...points.map(r => r.firstMs))
  const step = Math.ceil(max / 3)
  return `<div class="chart"><div class="axis">${[3, 2, 1, 0].map(k => `<span>${duration(step * k)}</span>`).join('')}</div>
    <div class="bars">${points
      .map(
        r => `<button data-do="trace" data-id="${r.id}" title="${clock(r.time)} · ${duration(r.firstMs)} · ×${r.tries}" aria-label="Details for ${clock(r.time)}, ${duration(r.firstMs)}">
      <svg viewBox="0 0 10 100" preserveAspectRatio="none" aria-hidden="true"><path class="${r.tries > 1 ? 'retried' : ''}" d="M1 100V${Math.min(98, 100 - (r.firstMs * 100) / (3 * step))}H9V100Z"/></svg></button>`
      )
      .join('')}</div></div>
      <div class="legend"><span>Direct</span><span>Retried</span></div>`
}

// The setup check displays only recognized diagnoses. HTTP 200 can precede
// an error or an interruption, and answer text may contain event names.
export function inferenceResult(httpOK, endpoint, text) {
  let completed = false,
    partial = false,
    failed = false,
    reason = ''
  const chat = endpoint === 'chat/completions'
  const inspect = (value, event = '', json = false) => {
    const type = value?.type || event
    const response = value?.response ?? value
    const error = value?.error ?? response?.error
    const code = error?.code ?? value?.code
    if (
      error ||
      ['error', 'response.error', 'response.failed', 'response.cancelled'].includes(type) ||
      ['failed', 'cancelled'].includes(response?.status)
    ) {
      failed = true
      if (code === 'client_not_allowed')
        reason =
          'The provider refused this client (client_not_allowed). Other connected clients may still work.'
      if (code === 'session_turn_limit_exceeded')
        reason = 'The provider rejected the conversation history (session_turn_limit_exceeded).'
      if (code === 'session_request_limit_exceeded')
        reason = 'The provider reached its session request limit (session_request_limit_exceeded).'
      return
    }
    if (type === 'response.incomplete' || response?.status === 'incomplete') partial = true
    if (chat && Array.isArray(value?.choices)) {
      if (value.choices.some(c => ['length', 'content_filter'].includes(c?.finish_reason))) partial = true
      if (value.choices.some(c => c?.finish_reason || (json && c?.message))) completed = true
    }
    if (
      !chat &&
      (['response.completed', 'response.done'].includes(type) || (json && Array.isArray(response?.output)))
    )
      completed = true
  }
  try {
    if (text.trimStart().startsWith('{')) inspect(JSON.parse(text), '', true)
    else
      for (const frame of text.replace(/\r\n?/g, '\n').split('\n\n')) {
        const lines = frame.split('\n')
        const data = lines
          .filter(s => s.startsWith('data:'))
          .map(s => s.slice(5).trimStart())
          .join('\n')
          .trim()
        const event = lines
          .find(s => s.startsWith('event:'))
          ?.slice(6)
          .trim()
        if (data === '[DONE]') {
          if (chat) completed = true
        } else if (data || event) inspect(data ? JSON.parse(data) : {}, event)
      }
  } catch {
    failed = true
  }
  const done = httpOK && completed && !partial && !failed
  return {
    done,
    message: done
      ? 'Test request completed.'
      : reason ||
        (partial ? 'Incomplete response. See Activity.' : 'Could not confirm completion. See Activity.'),
  }
}
