import { DEFAULT_WINDOW, DEFAULT_COMPACT } from './codex-model.js'
import { efforts, effortHelp } from './gateway-settings.js'
import { clientFormats, upstreamProtocol } from './endpoint-routing.js'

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
  relaydesk: 'Retry temporary failures without folding conversation history.',
  turnsafe: 'Organize long conversations without generic retries.',
  combined: 'Prepare history once and retry within one shared limit.',
}
export const clock = n =>
  new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
export const duration = ms =>
  ms == null ? '—' : ms < 1000 ? Math.max(0, ms) + ' ms' : (ms / 1000).toFixed(1) + ' s'
export const modeBadge = name => `<span class="badge ${name}">${modes[name]}</span>`
export const num = n => n.toLocaleString()
export const bytes = n =>
  n == null
    ? '—'
    : n < 1024
      ? num(n) + ' B'
      : n < 1048576
        ? (n / 1024).toFixed(1) + ' KiB'
        : (n / 1048576).toFixed(1) + ' MiB'
export const btn = (act, title, symbol, id = '', kind = '') =>
  `<button type="button" data-do="${act}" data-id="${esc(id)}" class="btn ${kind}">${symbol ? icon(symbol) : ''}${esc(title)}</button>`
export const options = (rows, selected) =>
  rows
    .map(p => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}${p.disabled ? ' disabled' : ''}>${esc(p.name)}</option>`)
    .join('')
export const choices = (labels, selected) =>
  options(
    Object.entries(labels).map(([id, name]) => ({ id, name })),
    selected
  )
export const routingModes = {
  manual: 'Manual',
  failover: 'Failover',
  'round-robin': 'Round robin',
  weighted: 'Weighted',
  'least-latency': 'Least latency',
}
export const foldStrategies = { classic: 'Classic', windowed: 'Windowed', maximal: 'Maximal' }
export const strategyHelp = {
  classic: 'Keep a rolling window of recent turns and fold older history.',
  windowed:
    'When the turn count crosses the threshold, fold back to the retained count. Reuse that boundary until the window fills again.',
  maximal:
    'Fold every eligible older turn on each request. Keep the current user message, latest exchange, instructions and pending tool calls. The turn threshold does not apply.',
}
export const protocols = {
  native: 'Native · match client endpoint',
  chat: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  google: 'Google Generate Content',
}
export const protocolHelp = {
  native:
    'OpenAI-compatible provider. Matching Responses and Chat Completions requests go directly to their endpoints.',
  chat: 'Use the API root before /chat/completions. Translate supported requests to Chat Completions.',
  responses: 'Use the API root before /responses. Translate supported requests to Responses.',
  anthropic:
    'Use the API root before /messages, usually ending in /v1. Translate supported requests to Messages.',
  google:
    'Use the API root before /models, usually ending in /v1beta. Translate supported requests to Generate Content.',
}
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

const inputLimitToggle = (
  enabled,
  onboarding = false
) => `<div class="options" data-limit-toggle ${onboarding ? 'hidden' : ''}>
  <label><input type="checkbox" name="inputLimitEnabled" ${enabled ? 'checked' : ''} aria-describedby="limit-help">Limit input tokens</label>
  <small id="limit-help">${onboarding ? 'New profiles use Preserve text and Stable reasoning for Responses. You can edit these in Profiles. ' : ''}Leave unchecked to fold history without a local token cap. The gateway’s request size limit and provider limits still apply.</small>
</div>`

const removeRow = (op, label) =>
  `<button type="button" class="icon-btn danger" data-do="remove-${op}" aria-label="Remove ${label}" title="Remove ${label}">${icon('x')}</button>`
export const aliasRow = ([alias, model] = []) => `<div class="line model-row" data-alias>
  <label class="grow">Client alias<input name="modelAlias" value="${esc(alias)}" required maxlength="160" spellcheck="false"></label>
  <label class="grow">Provider model<input name="modelTarget" value="${esc(model)}" required maxlength="160" list="models" spellcheck="false"></label>
  ${removeRow('alias', 'model alias')}</div>`
export const fallbackRow = model => `<div class="line model-row" data-fallback>
  <label class="grow">Fallback model<input name="fallbackModel" value="${esc(model)}" required maxlength="160" list="models" spellcheck="false"></label>
  ${removeRow('fallback', 'fallback model')}</div>`
function modelSettings(p) {
  return `<details><summary>Model aliases, fallbacks and reasoning</summary>
    <div class="stack">
      <label>Reasoning effort<select name="reasoningEffort" aria-label="Reasoning effort" aria-describedby="effort-help">${choices(efforts, p?.reasoningEffort ?? 'inherit')}</select>
        <small id="effort-help" aria-live="polite">${esc(effortHelp(p?.reasoningEffort))}</small></label>
      <div><strong>Model aliases</strong><small>Map exact client model IDs to models on this provider.</small>
        <div data-alias-rows>${Object.entries(p?.modelMap ?? {})
          .map(aliasRow)
          .join('')}</div>
        ${btn('add-alias', 'Add alias', 'plus', '', 'subtle')}</div>
      <div><strong>Fallback models</strong><small>RelayDesk and Combined can try these models in order after a model error, within the attempt limit. Requests with encrypted reasoning, provider-managed state or an idempotency key stay on the original model. Each attempt may incur charges.</small>
        <div data-fallback-rows>${(p?.fallbackModels ?? []).map(fallbackRow).join('')}</div>
        ${btn('add-fallback', 'Add fallback', 'plus', '', 'subtle')}</div>
    </div></details>`
}
export function endpointPreview(provider) {
  const rows = Object.values(clientFormats)
  return rows.map(({ title, protocol, client }) => {
    const upstream = upstreamProtocol(provider, protocol)
    const target = rows.find(row => row.protocol === upstream)
    const label = client && client !== title ? client + ' · ' + title : title
    return `<div><dt>${esc(label)}</dt><dd>${!target ? 'Off' : protocol === upstream
      ? 'Direct' : icon('arrow-right') + esc(target.title)}</dd></div>`
  }).join('')
}

export function providerForm(
  revision,
  p,
  first = false,
  reasoningControls = false,
  tokenBudgetSupported = false,
  inputLimitToggleSupported = false
) {
  const endpoints = p?.endpoints ?? ['responses', 'chat/completions']
  const protocol = p?.protocol ?? 'native'
  const translateAll = p?.translateAll === true
  const route = { protocol, endpoints, translateAll }
  const rateRows = (p?.rates ?? []).map(rate => rateRow(rate)).join('')
  const model = p?.model || ''
  const window = p?.codexContextWindow ?? DEFAULT_WINDOW
  const compact = p?.codexAutoCompact ?? DEFAULT_COMPACT
  return `<form id="provider-form" data-id="${esc(p?.id)}" data-rev="${revision}" autocomplete="off" class="stack ${first ? 'setup panel' : ''}">
    <div class="form-pair">
      <div class="stack">
        ${first ? '<h2>Connection details</h2>' : ''}
        ${field('name', 'Provider name', p?.name, 'required maxlength="80" placeholder="My provider"')}
        <label>Provider protocol<select name="protocol" aria-label="Provider protocol" aria-describedby="protocol-help">${choices(protocols, protocol)}</select>
          <small id="protocol-help">${esc(protocolHelp[protocol])}</small></label>
        <div class="endpoint-settings">
          <label class="choice"><input type="checkbox" name="translateAll" ${translateAll ? 'checked' : ''} aria-controls="endpoint-preview">
            <span><strong>Convert all client formats</strong><small>Responses, Chat Completions, Messages and Google Generate Content</small></span></label>
          <dl id="endpoint-preview" aria-label="Client to provider routes" aria-live="polite" ${translateAll ? '' : 'hidden'}>${endpointPreview(route)}</dl>
          <small data-conversion-warning ${translateAll && upstreamProtocol(route, 'responses') !== 'responses' ? '' : 'hidden'}>Codex translation omits encrypted reasoning and can omit optional hosted web search.</small>
        </div>
        <label>API base URL<input type="url" required name="baseUrl" value="${esc(p?.baseUrl)}" placeholder="https://api.example.com/v1" maxlength="2048" spellcheck="false" aria-label="API base URL" aria-describedby="base-help">
          <small id="base-help">Include the API version. Leave off the endpoint name.</small></label>
        <div><label for="upstream-key">Provider API key</label><span class="secret"><input id="upstream-key" name="apiKey" type="password" ${p ? '' : 'required'} autocomplete="new-password" spellcheck="false" maxlength="8192" aria-describedby="key-note"
          placeholder="${p ? 'Leave blank to keep saved key' : 'Enter your upstream API key'}">
          <button type="button" data-do="show-secret" aria-label="Show provider key" aria-controls="upstream-key">${icon('eye')}</button></span>
          <small id="key-note" data-key-note>${p ? 'Enter a new key to replace the saved one. A new URL requires a key.' : 'Saved locally as plaintext unless keyring protection is enabled. Only the gateway uses this key.'}</small></div>
        ${p ? '' : `<label>Client API key
          <select name="clientKeyMode" aria-label="Client API key">
            <option value="shared" selected>Use the shared gateway key</option>
            <option value="pinned">Create a provider-specific key</option>
          </select>
          <small>The shared key follows the active provider in Manual mode and the routing pool in automatic modes. Existing provider-specific keys stay unchanged.</small>
        </label>`}
        <section class="model-settings stack" aria-label="Model and context">
          <div class="between">
            <label for="provider-model">Model · required</label>
            ${btn('fetch-models', 'Fetch models', 'refresh', '', 'subtle')}
          </div>
          <select id="provider-model" name="model" required aria-label="Model" aria-describedby="catalog-status">
            <option value="">${model ? 'Choose a model' : 'Fetch models to choose'}</option>
            ${model ? `<option selected value="${esc(model)}">${esc(model)}</option>` : ''}
          </select>
          <label data-manual-model hidden>Model ID or alias
            <input name="manualModel" maxlength="160" spellcheck="false" disabled placeholder="Enter an exact model ID">
          </label>
          <small id="catalog-status" role="status">${model ? 'Saved selection. Fetch models to change it.' : 'Enter the API root and key, then fetch the provider’s model list.'}</small>
          <datalist id="models"></datalist>
          <div class="pair">
            ${field('codexContextWindow', 'Context window', window, 'type="number" min="2" step="1" required aria-describedby="codex-tokens-help"')}
            ${field('codexAutoCompact', 'Auto-compact at', compact, 'type="number" min="1" step="1" required aria-describedby="codex-tokens-help"')}
          </div>
          <small id="codex-tokens-help">In tokens. Use a window your model supports. Auto-compact must be lower. Save, then choose Apply to Codex in Client setup.</small>
        </section>
        ${modelSettings(p)}
        <details class="rate-settings"><summary>Pricing and provider context</summary>
          <small>Estimates only. These model rates and context sizes are separate from the Codex settings above. Leave both prices blank for context only.</small>
          <div data-rate-rows>${rateRows}</div>
          ${btn('add-rate', 'Add model rates', 'plus', '', 'subtle')}
        </details>
        <details><summary>Supported endpoints</summary><div class="stack options">
          <div class="stack options" data-endpoint-selection ${translateAll && protocol !== 'native' ? 'hidden' : ''}>
          <small data-endpoint-label>${translateAll ? 'Available provider endpoints' : 'Allowed OpenAI client endpoints'}</small>
          ${['responses', 'chat/completions'].map(ep => `<label><input type="checkbox" name="endpoint" value="${ep}" ${endpoints.includes(ep) ? 'checked' : ''}>/v1/${ep}</label>`).join('')}
          </div>
          ${
            reasoningControls
              ? `<label><input type="checkbox" name="nativeCompact" ${p?.nativeCompact ? 'checked' : ''} ${upstreamProtocol(route, 'responses') === 'responses' ? '' : 'disabled'} aria-describedby="compact-permission">/v1/responses/compact</label>
          <small id="compact-permission">Allow native compaction calls. Requires the Responses endpoint and Native or Responses protocol. Each call may incur charges.</small>`
              : ''
          }
          <small data-translated-clients ${protocol === 'native' && !translateAll ? 'hidden' : ''}>Messages and Google Generate Content are enabled. Translation omits private reasoning and may reject unsupported tools.</small>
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
    <div class="buttons end form-actions">
      <button class="btn primary" type="submit">${p ? 'Save changes' : 'Save provider'} ${icon('arrow-right')}</button></div>
    ${
      p
        ? '<small>These changes apply to all profiles using this provider. Existing calls finish on their original route.</small>'
        : '<small>Saving creates a provider, its first profile and a local client key.</small>'
    }
  </form>`
}
export const rateRow = rate => `<div class="rate-row">
  <input name="rateModel" aria-label="Priced model ID" maxlength="160" placeholder="Exact model ID" value="${esc(rate?.model)}" required list="models">
  <input name="inputRate" aria-label="Input dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Input $/1M" value="${rate?.inputRate ?? ''}">
  <input name="outputRate" aria-label="Output dollars per million tokens" type="number" min="0" max="100000" step="0.000001" placeholder="Output $/1M" value="${rate?.outputRate ?? ''}">
  <input name="context" aria-label="Context tokens" type="number" min="0" max="100000000" placeholder="Context tokens" value="${rate?.context || ''}">
  ${removeRow('rate', 'model pricing')}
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
export const defaultRetention = keepTurns => Math.max(4, Math.floor((keepTurns * 7) / 10))
export function profileForm(config, p) {
  const providerChoices = config.providers.filter(row => !row.readOnly)
  const style = p?.standaloneFolding ? 'standalone' : (p?.foldStyle ?? 'lossless')
  const policy = p ? (p.reasoningPolicy ?? 'auto') : 'stable'
  const strategy = p?.foldStrategy ?? 'classic'
  const keepTurns = p?.keepTurns ?? 80
  const retain = p?.retainTurns ?? defaultRetention(keepTurns)
  return `<form class="stack" id="profile-form" data-rev="${config.revision}" data-id="${esc(p?.id)}">
    ${field('name', 'Profile name', p?.name, 'required maxlength="80"')}
    <label>Provider<select name="providerId">${options(providerChoices, p?.providerId)}</select></label>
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
    ${config.codexIntegration ? `<label>Codex subagents per chat
      <input name="codexSubagents" type="number" min="0" max="2147483647" required value="${esc(p?.codexSubagents ?? 0)}" aria-describedby="codex-profile-help">
      <small id="codex-profile-help">0 turns spawning off. 1 allows one child in addition to the main chat. Save here, then use Client setup → Codex → Apply to Codex.</small></label>` : ''}
    ${field('outputReserve', 'Tokens reserved per request for spending checks', p?.outputReserve ?? 4096, 'type="number" min="1" max="10000000" required')}
    <div class="stack" data-history>
      <label>Folding strategy<select name="foldStrategy" aria-label="Folding strategy" aria-describedby="strategy-help">${choices(foldStrategies, strategy)}</select>
        <small id="strategy-help">${esc(strategyHelp[strategy])}</small></label>
      <label data-keep>Start folding after (turns)<input name="keepTurns" value="${esc(keepTurns)}" type="number" min="4" max="10000" required aria-describedby="turn-help">
        <small id="turn-help">Each assistant reply or tool call counts once. The gateway checks every full request, including resumed chats.</small>
      </label>
      <label data-retain>Retain recent turns<input type="number" min="4" max="${esc(keepTurns)}" name="retainTurns" value="${esc(retain)}" required aria-label="Retain recent turns" aria-describedby="retain-help">
        <small id="retain-help">Choose between 4 and the folding threshold. The default is 70% of the threshold, rounded down with a minimum of 4.</small></label>
      ${config.inputLimitToggleSupported ? inputLimitToggle(p ? p.inputLimitEnabled !== false : false) : ''}
      ${
        config.tokenBudgetSupported
          ? `<label data-limit-value>Maximum input tokens<input name="maxInputTokens" value="${esc(p?.maxInputTokens)}" type="number" min="1" max="240000" step="1" placeholder="${esc(inputLimit(config))}" aria-describedby="budget-help">
        <small id="budget-help">Enter 1 to 240,000 or leave blank for the gateway default (${esc(num(inputLimit(config)))}). TurnSafe may fold earlier and save older quotes as private plaintext on this computer to fit the limit.</small>
      </label>`
          : ''
      }
      <label>Older history<select name="foldStyle" aria-label="Older history" aria-describedby="fold-help">${options(
        [
          { id: 'lossless', name: foldNames.lossless },
          ...(config.standaloneFoldingSupported ? [{ id: 'standalone', name: foldNames.standalone }] : []),
          { id: 'compact', name: 'Compact · may discard content' },
        ],
        style
      )}</select><small id="fold-help">${esc(foldHelp[style])}</small></label>
      <div class="options"><label><input type="checkbox" name="foldCache" ${p?.foldCache ? 'checked' : ''} aria-describedby="cache-help">Cache folded history locally</label>
        <small id="cache-help">Reuse matching history for up to 24 hours. The gateway stores encrypted content and its key on this computer. It can also reuse matching provider checkpoints in memory for up to 15 minutes. Clear both caches in Recovery &amp; logs.</small></div>
      ${
        config.reasoningControls
          ? `<div data-responses-settings class="stack">
        <label data-reasoning-policy>Encrypted reasoning · Responses
          <select name="reasoningPolicy" aria-label="Encrypted reasoning · Responses" aria-describedby="reasoning-help">${options(
            Object.entries(reasoningModes).map(([id, name]) => ({ id, name })),
            policy
          )}</select>
          <small id="reasoning-help">${esc(reasoningHelp[policy])}</small>
        </label>
        <small data-translation-note hidden>Translating Responses to this provider removes encrypted reasoning, including recent items. Native compaction requires the Native or Responses protocol.</small>
        <details class="native-settings" ${p?.compactThreshold || p?.autoCompact ? 'open' : ''}><summary>Provider compaction · optional</summary>
          <div class="stack">
          ${field('compactThreshold', 'Request compaction at this many tokens', p?.compactThreshold ?? 0, 'type="number" min="0" max="100000000" aria-describedby="compact-help"')}
          <small id="compact-help">0 leaves the threshold to the client. Use 1,000 or more only if your provider supports compaction and your client keeps the returned items. Client settings take priority.</small>
          <div class="options"><label><input type="checkbox" name="autoCompact" ${p?.autoCompact ? 'checked' : ''} aria-describedby="auto-compact-help">Recover from context limit errors</label>
            <small id="auto-compact-help" aria-live="polite"></small></div>
          </div>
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
  <label>Route<select name="profileId"><option value="">Follow routing · ${esc(routingModes[config.routing?.mode ?? 'manual'])}</option>${options(config.profiles)}</select></label>
  <small>A pinned key stays on its assigned profile. A following key uses the active profile in Manual mode. Automatic routing can send its conversation history to any selected provider.</small>
  ${notice}<button class="btn primary">Generate client key</button>
</form>`
const sizeReasons = {
  upload: '413 · Upload size',
  prepared: '413 · Prepared size',
  tokens: '413 · Token limit',
  provider: '413 · Provider',
}
function sizeLabel(row) {
  if (Object.hasOwn(sizeReasons, row.limitSource)) return '<small>' + sizeReasons[row.limitSource] + '</small>'
  return row.nearBodyLimit ? '<small class="size-warning">Near size limit</small>' : ''
}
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
      <td><span class="result ${esc(r.outcome)}">${esc(r.outcome === 'active' ? r.status : r.outcome)}</span>${sizeLabel(r)}</td>
      <td><button class="icon-btn" data-do="trace" data-id="${esc(r.id)}" aria-label="Request details for ${esc(r.providerName)} at ${clock(r.time)}">${icon('chevron-right')}</button></td>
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
  'reasoning-budget':
    'To meet the input limit, TurnSafe used summaries or omission notices for older encrypted reasoning during local folding.',
  'threshold-size': 'TurnSafe skipped the optional compaction setting to fit the request size limit.',
  'threshold-rejected': 'The provider rejected the compaction setting. TurnSafe retried without it.',
  'reasoning-size': 'TurnSafe used available summaries for older reasoning to fit the request size limit.',
  'reasoning-context':
    'The provider reported a full context. TurnSafe retried with available summaries for older reasoning.',
  'reasoning-rejected':
    'The provider rejected encrypted history. TurnSafe retried with available summaries for older reasoning.',
  'reasoning-item':
    'The provider rejected one older item. TurnSafe kept its summary when available during local folding.',
}

const contextNames = { current_turn: 'Current turn only', all_turns: 'All compatible turns' }

function reasoningDetails(row) {
  const h = row.history
  const r = h.reasoning
  const report = row.providerReport
  if (!r) return ''
  const converted = r.translated || (row.translated && row.clientProtocol === 'responses')
  const beforeCheckpoint = row.compacted
  const entries = []
  const notes = []
  if (r.received || report?.removed != null || report?.context) {
    const mode =
      h.reason === 'compact' || h.reason === 'shorter context' ? 'Local compact' : reasoningModes[r.policy]
    if (mode && h.folded) entries.push(['Older reasoning policy', mode])
    if (converted && r.received) {
      entries.push(['Encrypted items received', num(r.received)])
      entries.push(['Encrypted items after translation', '0'])
      notes.push(
        'The destination protocol cannot carry encrypted Responses reasoning. Translation omits these items, including recent ones.'
      )
    } else if (r.received) {
      entries.push([
        beforeCheckpoint ? 'Kept before provider compaction' : 'Kept intact by TurnSafe',
        `${num(r.kept)} of ${num(r.received)}`,
      ])
      if (beforeCheckpoint)
        notes.push(
          'The provider replaced part of the history with a checkpoint. The number of encrypted items retained inside it is unknown.'
        )
    }
    if (!converted && r.olderKept) entries.push(['From older history', num(r.olderKept)])
    if (r.olderSummaries) entries.push(['Older items with a summary', num(r.olderSummaries)])
    if (!converted && r.received > r.kept) {
      entries.push([
        beforeCheckpoint ? 'Omitted before provider compaction' : 'Omitted by TurnSafe',
        num(r.received - r.kept),
      ])
      if (h.audit?.encryptedWithoutSummary)
        entries.push(['Of those, without a summary', num(h.audit.encryptedWithoutSummary)])
    }
    if (report?.context) entries.push(['Provider reasoning scope', contextNames[report.context]])
    if ((!converted && !beforeCheckpoint && r.kept) || report?.removed != null) {
      const status = !row.tries ? 'No attempt yet' : row.outcome === 'active' ? 'Pending' : 'Unknown'
      entries.push(['Removed by provider', report?.removed == null ? status : num(report.removed)])
      if (report?.prefix) entries.push(['Because earlier history changed', num(report.prefix)])
      if (report?.turnBoundary) entries.push(['Outside the active turn', num(report.turnBoundary)])
      if (report?.modelMismatch) entries.push(['Different model', num(report.modelMismatch)])
      if (report?.identityMismatch) entries.push(['Different account or user', num(report.identityMismatch)])
      if (report?.removed == null && row.tries && row.outcome !== 'active')
        notes.push('No removal report received. Whether the model reused these items is unknown.')
      else if (
        report?.prefix &&
        r.policy === 'auto' &&
        !converted &&
        !beforeCheckpoint &&
        (!h.foldStrategy || h.foldStrategy === 'classic')
      )
        notes.push('Stable mode changes older history less often. It may help keep recent reasoning usable.')
      else if (report?.removed != null)
        notes.push('Removal counts come from the provider. They cannot confirm what the model used.')
    } else if (report?.context && !r.received && !beforeCheckpoint && !converted) {
      notes.push(
        'The provider reported this scope. No encrypted reasoning items were included in the request.'
      )
    }
  }
  if (r.checkpoints) entries.push(['Compaction items received', num(r.checkpoints)])
  if (r.threshold) entries.push(['Provider compaction requested', num(r.threshold) + ' tokens'])
  else if (r.clientManaged) entries.push(['Provider compaction', 'Client controlled'])
  if (report?.compaction) entries.push(['Compaction item returned', 'Yes'])
  for (const reason of r.fallbacks ?? [])
    if (Object.hasOwn(fallbackHelp, reason)) notes.push(fallbackHelp[reason])
  if (!entries.length && !notes.length) return ''
  const title =
    r.received || report?.removed != null || report?.context ? 'Encrypted reasoning' : 'Provider compaction'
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

function preparedItems(row) {
  const s = row.history.structured
  if (!s) return ''
  const entries = [
    ['Assistant replies', num(s.replies)],
    ['Tool calls', num(s.toolCalls)],
    ['Tool results', num(s.toolResults)],
    ['Reasoning items', num(s.reasoning)],
  ]
  if (s.toolLists) entries.push(['MCP tool lists', num(s.toolLists)])
  const title = row.compacted
    ? 'Structured items before provider compaction'
    : row.translated
      ? 'Structured items before translation'
      : 'Structured items in this request'
  return `<div class="fold-report"><strong>${title}</strong>${facts(entries)}</div>`
}

function budgetNotice(row) {
  const budget = row.history?.budget
  if (row.limitSource === 'upload' || row.limitSource === 'prepared') {
    const upload = row.limitSource === 'upload'
    const stage = upload ? 'The upload before folding' : 'The prepared request'
    const measured = (row.partialUpload ? 'at least ' : '') + num(upload ? row.requestBytes : row.preparedBytes)
    const delivery = row.tries ? 'This retry was stopped locally.' : 'Nothing was sent to the provider.'
    return `<p class="notice error">HTTP 413 · ${stage} was ${esc(measured)} bytes. The local size limit is ${esc(num(row.maxBodyBytes))} bytes. ${delivery} This limit is separate from “Limit input tokens”. Compact the chat or review <code>--max-body-mib</code>.</p>`
  }
  if (row.limitSource === 'provider')
    return '<p class="notice error">HTTP 413 · The provider rejected the request as too large. Check its request size and context limits. Changing the local size limit cannot raise the provider’s limit.</p>'
  if (budget?.archiveFailed)
    return '<p class="notice error">HTTP 507 · TurnSafe could not save the older items. It stopped before sending this attempt. Check free space and data directory permissions.</p>'
  if (budget?.blocked)
    return `<p class="notice error">HTTP 413 · TurnSafe estimated ${esc(num(budget.estimatedInputTokens))} input tokens against a local limit of ${esc(num(budget.maxInputTokens))}. ${row.tries ? 'TurnSafe stopped this retry before sending it.' : 'Nothing was sent to the provider.'} Shorten the input or review “Limit input tokens” in Profiles.</p>`
  const sizeWarning = row.nearBodyLimit
    ? `<p class="notice">${icon('alert-triangle')} Near the local request size limit. The upload or a prepared request reached at least 85% of ${esc(bytes(row.maxBodyBytes))}. Consider compacting the chat before the next large request.</p>` : ''
  if (budget?.nearLimit)
    return sizeWarning + `<p class="notice">${icon('alert-triangle')} Near the input limit. ${row.compacted ? 'The retry with the checkpoint' : 'The prepared request'} uses an estimated ${esc(num(budget.estimatedInputTokens))} of ${esc(num(budget.maxInputTokens))} tokens (at least 85%).</p>`
  return sizeWarning
}

function budgetDetails(row) {
  const budget = row.history.budget
  if (!budget) return ''
  const entries = [
    [
      budget.initialInputTokens != null ? 'After adjusting history' : 'Original input estimate',
      num(budget.originalInputTokens),
    ],
    [
      row.compacted
        ? 'Before provider compaction'
        : row.translated
          ? 'Translated input estimate'
          : 'Prepared input estimate',
      num(
        row.compacted && Number.isSafeInteger(row.compactionInput)
          ? row.compactionInput
          : budget.estimatedInputTokens
      ),
    ],
    ['Maximum input tokens', budget.maxInputTokens === null ? 'Off' : num(budget.maxInputTokens)],
  ]
  if (budget.initialInputTokens != null)
    entries.unshift(['Before adjusting history', num(budget.initialInputTokens)])
  if (budget.encryptedInputTokens)
    entries.push([
      row.translated
        ? 'Encrypted reasoning before translation'
        : row.compacted
          ? 'Encrypted reasoning before provider compaction'
          : 'Included for encrypted reasoning',
      num(budget.encryptedInputTokens),
    ])
  if (row.compacted && Number.isSafeInteger(row.compactionOutput) && row.compactionOutput >= 0)
    entries.push(['Retry estimate with checkpoint', num(row.compactionOutput)])
  if (Number.isSafeInteger(row.reportedInputTokens) && row.reportedInputTokens >= 0)
    entries.push(['Provider-reported input · last attempt', num(row.reportedInputTokens)])
  entries.push([
    budget.archiveSaved === false ? 'Items selected for archiving' : 'Older items omitted',
    num(budget.evictedItems),
  ])
  return `<div class="fold-report"><strong>Input token budget</strong>${facts(entries)}
    ${budget.maxInputTokens === null ? '<small>The local cap is off. Estimates are for comparison only.</small>' : ''}
    ${budget.encryptedInputTokens && !row.translated && !row.compacted ? '<small>The estimate includes encoded reasoning. Providers can count it differently.</small>' : ''}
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
  const stage = row.compacted ? 'provider compaction' : row.translated ? 'protocol translation' : ''
  const trigger = h.reason === 'compaction trigger'
  const maximal = h.foldStrategy === 'maximal'
  const windowed = h.foldStrategy === 'windowed'
  const classic = !maximal && !windowed
  const stable = classic && h.reasoning?.policy === 'stable' && h.folded
  const standalone = h.standaloneFolding
  const windowUsed =
    h.forwarded + (standalone && h.structured ? h.structured.reasoning + h.structured.toolLists : 0)
  const protectedGroup =
    !trigger && !h.incremental && !maximal && target && h.original > target && windowUsed !== target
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
      'The client referenced an earlier response or conversation. TurnSafe skipped local folding. The full turn count is unknown.'
  } else if (h.folded) {
    title = compact ? 'Older history compacted' : 'Older history folded'
    description = compact
      ? 'TurnSafe grouped older items into a transcript. Some text, media or tool details may be missing.'
      : h.budget?.evictedItems
        ? 'TurnSafe quoted older replies and tool activity before applying the input limit.'
        : 'TurnSafe quoted older replies and tool activity locally. Your saved chat stays unchanged.'
  } else if (protectedGroup) {
    title = 'History kept together'
    description = 'TurnSafe could not safely separate the older items for this request.'
  } else {
    title = stage ? 'No local folding needed' : 'No folding needed'
    description = h.original
      ? 'TurnSafe did not fold any turns.'
      : 'This request contains no previous assistant replies or tool calls.'
  }
  const settings = []
  if (Object.hasOwn(foldStrategies, h.foldStrategy) && !h.incremental && !trigger)
    settings.push(['Folding strategy', foldStrategies[h.foldStrategy]])
  if (h.foldCache) {
    const reused = h.cacheHit && Number.isSafeInteger(h.cachedItems) && h.cachedItems > 0
    settings.push([
      'Fold cache',
      reused
        ? num(h.cachedItems) + (h.cachedItems === 1 ? ' item reused' : ' items reused')
        : 'No items reused',
    ])
  }
  if (Number.isSafeInteger(h.protectedGroups) && h.protectedGroups > 0)
    settings.push(['Protected groups', num(h.protectedGroups)])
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
  } else if (windowed && limit && !h.incremental && !trigger) {
    settings.push(['Start folding after', turns(limit)])
    if (h.retainTurns) settings.push(['Retain after overflow', turns(h.retainTurns)])
    if (target && h.folded) settings.push(['Recent target for this request', turns(target)])
  } else if (classic && limit && !h.incremental && !trigger)
    settings.push([stable ? 'Maximum recent history' : 'Rolling window', turns(limit)])
  if (h.reason === 'shorter context' && target) settings.push(['Reduced target on retry', turns(target)])
  if (!maximal && h.budget?.initialInputTokens != null && target < limit)
    settings.push(['Window reduced for input limit', turns(target)])
  if (count != null && requests != null)
    settings.push([
      session ? 'Session requests folded so far' : 'Session requests folded by this point',
      `${num(count)} of ${num(requests)}`,
    ])
  else settings.push(['Session fold count', h.session ? 'Unavailable' : 'Untracked'])
  const totals = [
    ['Total', h.original],
    [stage ? 'Unfolded' : 'Unchanged', h.forwarded],
    ['Folded', folded],
  ]
  if (classic && !standalone && !stable && target && folded >= target) {
    const windows = Math.floor(folded / target)
    const rest = folded % target
    settings.push([
      'Equivalent in windows of ' + num(target),
      `${num(windows)} full${rest ? ' + ' + num(rest) + ' more' : ''}`,
    ])
  }
  return `<details class="history-details">
    <summary><span>${stage ? 'Local history' : 'History'} ${icon('chevron-right')}</span><strong>${esc(summary)}</strong></summary>
    <div class="history-body">
      <strong class="history-status">${esc(title)}</strong>
      <p>${esc(description)}</p>
      ${stage ? `<small>Turn counts, structured items and text checks describe local folding before ${stage}. The provider can receive a different history.</small>` : ''}
      ${budgetDetails(row)}
      ${h.incremental ? '' : `<dl class="history-counts">${totals.map(([key, value]) => `<div><dt>${key}</dt><dd>${esc(num(value))}</dd></div>`).join('')}</dl>`}
      ${settings.length ? facts(settings) : ''}
      ${standalone ? windowDetails(h) : ''}
      ${protectedGroup ? '<small>Linked tool calls and protected items stay together. TurnSafe also keeps at least four recent replies or calls. The window can differ from the target.</small>' : ''}
      ${!classic && !h.incremental && !trigger ? `<small>${esc(strategyHelp[h.foldStrategy])}</small>` : ''}
      ${stable ? '<small>Stable mode folds a few older turns together so that more requests share the same history.</small>' : classic && !standalone && h.folded ? '<small>As new turns arrive, the oldest move out of the window. Each request can include the same older turns.</small>' : ''}
      ${h.folded || row.providerCode === 'session_turn_limit_exceeded' ? preparedItems(row) : ''}
      ${reasoningDetails(row)}
      ${h.folded ? foldReport(h, compact) : ''}
      <small class="history-help">TurnSafe counts one turn per assistant reply or tool call. Providers can count differently. Your client can also use a separate token count for auto-compaction.</small>
    </div></details>`
}

function timelineEvent(e, row) {
  if (e.event === 'CLIENT GONE' && !row.terminalEvent)
    return 'CLIENT GONE · The client disconnected before delivery finished.'
  if (row.tries > 1 && e.event?.startsWith('Attempt ')) {
    const details = [e.event]
    if (e.compactPrefix) details.push('Provider compaction')
    if (Number.isSafeInteger(e.estimatedInputTokens) && e.estimatedInputTokens >= 0)
      details.push(num(e.estimatedInputTokens) + ' estimated input tokens')
    if (Number.isSafeInteger(e.reportedInputTokens) && e.reportedInputTokens >= 0)
      details.push(num(e.reportedInputTokens) + ' reported')
    if (!e.compactPrefix && Number.isSafeInteger(e.evictedItems) && e.evictedItems > 0)
      details.push(num(e.evictedItems) + ' archived')
    return details.join(' · ')
  }
  if (e.engine !== 'TurnSafe' || e.original == null) return e.event
  if (e.event === 'incremental') return 'Partial history left unchanged'
  if (e.event === 'compaction trigger') return 'Client requested provider compaction'
  const local = row.translated || row.compacted
  if (!e.items)
    return e.original
      ? local
        ? 'No local folding'
        : 'History unchanged'
      : 'No earlier turns in this request'
  const action =
    e.event === 'shorter context' ? 'Compacted for retry ·' : e.event === 'compact' ? 'Compacted' : 'Folded'
  return `${action} ${turns(e.original - e.forwarded)} · ${num(e.forwarded)} ${local ? 'left unfolded' : 'unchanged'}`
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
  if (row.providerStatus != null) details.push(['Last upstream HTTP status', row.providerStatus])
  if (Number.isSafeInteger(row.queueWaitMs) && row.queueWaitMs >= 0)
    details.push(['Provider queue wait', duration(row.queueWaitMs)])
  if (row.requestBytes > 0) {
    details.push(['Upload size', (row.partialUpload ? 'At least ' : '') + bytes(row.requestBytes)])
    if (row.preparedBytes != null) details.push(['Prepared request', bytes(row.preparedBytes)])
    if (row.maxBodyBytes) details.push(['Local request size limit', bytes(row.maxBodyBytes)])
  }
  if (row.translated) {
    const labels = [row.clientProtocol, row.upstreamProtocol].map(id =>
      Object.hasOwn(protocols, id) ? protocols[id] : null
    )
    details.push(['Protocol translation', labels.every(Boolean) ? labels.join(' → ') : 'Applied'])
  }
  const requested = row.reasoningEffort
  const reported = row.providerReport?.effort
  if (Object.hasOwn(efforts, requested) && requested !== 'inherit')
    details.push(['Requested reasoning effort', efforts[requested]])
  if (Object.hasOwn(efforts, reported) && reported !== 'inherit')
    details.push(['Provider-reported reasoning effort', efforts[reported]])
  if (row.failoverFrom) {
    const previous =
      row.revision != null && config?.revision === row.revision
        ? config.providers?.find(p => p.id === row.failoverFrom)?.name
        : null
    details.push(['Provider failover', previous ? 'From ' + previous : 'Used'])
  }
  if (row.modelFallback) details.push(['Fallback model', row.model || 'Used'])
  if (row.compacted) {
    details.push([
      'Context recovery',
      row.checkpointReused ? 'Reused provider checkpoint' : 'Provider compaction',
    ])
    if ([row.compactionInput, row.compactionOutput].every(n => Number.isSafeInteger(n) && n >= 0))
      details.push([
        'Estimated input before and after compaction',
        num(row.compactionInput) + ' → ' + num(row.compactionOutput) + ' tokens',
      ])
  }
  if (row.terminalEvent) details.push(['Stream terminal event', row.terminalEvent])
  if (row.history) details.push(['Local session', row.history.session || 'Untracked'])
  if (!row.history?.reasoning && row.providerReport?.context)
    details.push(['Provider reasoning scope', contextNames[row.providerReport.context]])
  if (!row.history?.reasoning && row.providerReport?.compaction)
    details.push(['Compaction item returned', 'Yes'])
  if (!row.history?.reasoning && row.providerReport?.removed != null)
    details.push(['Reasoning items removed by provider', num(row.providerReport.removed)])
  if (row.contextEstimate)
    details.push(
      [
        row.history?.budget ? 'Billing input estimate' : 'Estimated input tokens',
        row.contextEstimate.input.toLocaleString(),
      ],
      [
        row.compacted ? 'Approximate context before recovery' : 'Approximate context',
        row.contextEstimate.context
          ? row.contextEstimate.percent + '% of ' + row.contextEstimate.context.toLocaleString()
          : 'No context limit set',
      ]
    )
  if (row.usage) {
    const source = row.usage.source === 'provider'
      ? 'Provider-reported'
      : row.usage.source === 'mixed' ? 'Provider counts and estimates' : 'Approximate estimate'
    details.push(
      [
        'Usage source',
        row.usage.unknownAttempts
          ? source + ' · Includes the output reserve for unconfirmed attempts'
          : source,
      ],
      [
        row.tries > 1 ? 'Tokens across attempts' : 'Tokens',
        row.usage.input.toLocaleString() + ' input · ' + row.usage.output.toLocaleString() + ' output',
      ],
      ['Estimated cost', row.usage.priced ? '$' + row.usage.usd.toFixed(6) : 'Unpriced']
    )
  }
  return `<div class="stack">${budgetNotice(row)}${limitNotice(row)}<div class="request-facts">${facts(details)}${historyDetails(row, sessions, config)}</div>
    <div class="timeline-title"><h3>Timeline</h3><small>Time since request started</small></div>
    <ol class="timeline">${row.timeline.map(e => `<li><time>${duration(e.ms)}</time><div><strong>${esc(e.engine)}</strong><p>${esc(timelineEvent(e, row))}${e.delay ? ' · ' + duration(e.delay) : ''}</p></div></li>`).join('')}</ol></div>`
}
export function inferenceRequest(endpoint, model, text) {
  if (!model) throw Error('Enter a model ID.')
  const messages = [{ role: 'user', content: text }]
  if (endpoint === 'google') {
    if (!/^[\w.-]+$/.test(model) || /^\.{1,2}$/.test(model))
      throw Error('Enter a Google model ID without a path or query.')
    return {
      path: '/v1beta/models/' + model + ':generateContent',
      body: { contents: [{ role: 'user', parts: [{ text }] }] },
    }
  }
  if (endpoint === 'messages') return { path: '/v1/messages', body: { model, messages, max_tokens: 128 } }
  if (endpoint === 'responses') return { path: '/v1/responses', body: { model, input: text, stream: true } }
  if (endpoint === 'chat/completions')
    return { path: '/v1/chat/completions', body: { model, messages, stream: true } }
  throw Error('Select a supported inference endpoint.')
}

// The setup check displays only recognized diagnoses. HTTP 200 can precede
// an error or an interruption, and answer text may contain event names.
export function inferenceResult(httpOK, endpoint, text, status) {
  const denied = 'Access denied. Check the provider key and inference access for this model.'
  const timeout = 'The gateway or provider timed out. Check the attempt timeline in Activity.'
  let completed = false,
    messageFinished = false,
    partial = false,
    failed = false,
    reason = status === 403 ? denied : status === 504 ? timeout : ''
  const chat = endpoint === 'chat/completions'
  const inspect = (value, event = '', json = false) => {
    const type = value?.type || event
    const response = value?.response ?? value
    const error = value?.error ?? response?.error
    const code = error?.reason ?? error?.code ?? value?.code
    if (
      error ||
      ['error', 'response.error', 'response.failed', 'response.cancelled'].includes(type) ||
      ['failed', 'cancelled'].includes(response?.status)
    ) {
      failed = true
      if (code === 'timeout') reason = timeout
      if (code === 'permission_error') reason = denied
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
    if (endpoint === 'messages') {
      const stop = json ? value?.stop_reason : type === 'message_delta' && value?.delta?.stop_reason
      if (stop) {
        messageFinished = ['end_turn', 'stop_sequence', 'tool_use'].includes(stop)
        if (!messageFinished) partial = true
      }
      if (json && value?.type === 'message' && Array.isArray(value.content)) completed = messageFinished
      if (!json && type === 'message_stop') completed = messageFinished
      return
    }
    if (endpoint === 'google') {
      if (value?.promptFeedback?.blockReason) partial = true
      for (const candidate of value?.candidates ?? []) {
        if (candidate?.finishReason === 'STOP') completed = true
        else if (candidate?.finishReason) partial = true
      }
      return
    }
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
