import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { DEFAULT_WINDOW, DEFAULT_COMPACT, contextError, validModel } from '../web/codex-model.js'
import { defaultLimits, limitsError, efforts, effortError } from '../web/gateway-settings.js'
import { supportsCompaction, upstreamProtocol } from '../web/endpoint-routing.js'
import { MAX_INPUT_TOKENS } from './input-budget.cjs'
import { check, ensureDir, InputError, int, newToken, same } from './storage.mjs'
import { readRegistryFile, saveRegistryFile, protectRegistry, backupConfig } from './vault.mjs'

export const MODES = ['relaydesk', 'turnsafe', 'combined']
const PROTOCOLS = ['native', 'chat', 'responses', 'anthropic', 'google']
const EFFORTS = Object.keys(efforts)
const ROUTING_MODES = ['manual', 'failover', 'round-robin', 'weighted', 'least-latency']
export const DEFAULT_PORT = 20570
export const isLocal = h => ['127.0.0.1', 'localhost', '[::1]', '::1', '::ffff:127.0.0.1'].includes(h)
const id = () => randomUUID()
const label = (v, name = 'Name', max = 80) => {
  check(
    typeof v === 'string' && v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v),
    `${name} must contain 1–${max} printable characters.`
  )
  return v.trim()
}
const bool = v => {
  check(typeof v === 'boolean', 'Expected true or false.')
  return v
}
const oneOf = (v, choices) => {
  check(choices.includes(v), 'Choose a supported option.')
  return v
}
const credential = v => {
  check(typeof v === 'string' && /^[!-~]{1,8192}$/.test(v), 'Enter a provider API key without whitespace.')
  return v
}
const uid = v => {
  check(typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v), 'Invalid record ID.')
  return v
}
function money(value, title) {
  check(
    Number.isFinite(value) &&
      value >= 0 &&
      value <= 100000 &&
      Math.abs(Math.round(value * 1e6) - value * 1e6) < 0.0001,
    title + ' must be between 0 and 100000 with at most six decimal places.'
  )
  return value
}
function rateCard(rows) {
  check(Array.isArray(rows) && rows.length <= 256, 'Save up to 256 model settings per provider.')
  const seen = new Set()
  return rows.map(row => {
    const model = label(row?.model, 'Model ID', 160)
    check(!seen.has(model), 'Each model ID must be unique within its provider.')
    seen.add(model)
    const priced = row.inputRate != null || row.outputRate != null
    return {
      model,
      inputRate: priced ? money(row.inputRate, 'Input price') : null,
      outputRate: priced ? money(row.outputRate, 'Output price') : null,
      context: int(row.context ?? 0, 'Context size', 0, 100000000),
    }
  })
}
function modelAliases(value) {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    'Model aliases must be an object.'
  )
  const rows = Object.entries(value)
  check(rows.length <= 256, 'Save up to 256 model aliases per provider.')
  const aliases = new Map()
  for (const [key, target] of rows) {
    const name = label(key, 'Model alias', 160)
    check(!['__proto__', 'prototype', 'constructor'].includes(name), 'Choose another model alias.')
    check(!aliases.has(name), 'Model aliases must be unique.')
    aliases.set(name, label(target, 'Target model', 160))
  }
  return Object.fromEntries(aliases)
}
function fallbackList(value) {
  check(Array.isArray(value) && value.length <= 256, 'Save up to 256 fallback models per provider.')
  const models = Array.from(value, model => label(model, 'Fallback model', 160))
  check(new Set(models).size === models.length, 'Fallback models must be unique.')
  return models
}
function routingSettings(value = {}, profiles) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Invalid routing settings.')
  const { mode = 'manual', members = [], sticky = true, stickyTtlSec = 1800 } = value
  oneOf(mode, ROUTING_MODES)
  check(Array.isArray(members) && members.length <= 512, 'Choose up to 512 routing profiles.')
  check(mode === 'manual' || members.length, 'Choose at least one profile for automatic routing.')
  const seen = new Set()
  return {
    mode,
    members: Array.from(members, member => {
      const profileId = uid(member?.profileId)
      check(profiles.has(profileId), 'Choose a saved profile for routing.')
      check(!seen.has(profileId), 'Each routing profile must be unique.')
      seen.add(profileId)
      return { profileId, weight: int(member.weight, 'Routing weight', 1, 100) }
    }),
    sticky: bool(sticky),
    stickyTtlSec: int(stickyTtlSec, 'Session affinity duration', 1, 86400),
  }
}
export function normalizeBase(value, port) {
  const raw = label(value, 'Base URL', 2048)
  check(URL.canParse(raw), 'Enter an absolute provider API root, including https://.')
  const u = new URL(raw)
  check(
    u.protocol === 'https:' || (u.protocol === 'http:' && isLocal(u.hostname)),
    'Use HTTPS for remote providers. Plain HTTP is allowed on loopback.'
  )
  check(
    !u.username && !u.password && !/[?#]/.test(u.href),
    'Remove credentials, query strings and fragments from the API root.'
  )
  check(
    !isLocal(u.hostname) || Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== port,
    'The provider cannot point to this gateway.'
  )
  check(
    !/\/(?:responses(?:\/compact)?|chat\/completions|models)\/?$/i.test(u.pathname),
    'Enter the API root, without the endpoint name.'
  )
  return u.href.replace(/\/+$/, '')
}
export function providerDraft(input, previous, port) {
  const name = label(input.name, 'Provider name')
  const baseUrl = normalizeBase(input.baseUrl, port)
  const reused = !input.apiKey && previous?.baseUrl === baseUrl
  check(
    reused || input.apiKey,
    previous ? 'Re-enter the provider key when changing its URL.' : 'Enter a provider API key.'
  )
  const apiKey = credential(reused ? previous.apiKey : input.apiKey)
  const endpoints = input.endpoints ?? previous?.endpoints ?? ['responses', 'chat/completions']
  check(
    Array.isArray(endpoints) &&
      endpoints.length &&
      endpoints.every(x => ['responses', 'chat/completions'].includes(x)),
    'Choose at least one inference endpoint.'
  )
  const model = input.model === undefined ? previous?.model ?? '' : input.model
  // Older records and catalog drafts may have no selected model yet.
  check(model === '' || (typeof model === 'string' && validModel(model.trim()) && !model.includes(apiKey)),
    'Choose a valid model ID without credentials.')
  const codexContextWindow = input.codexContextWindow === undefined
    ? previous?.codexContextWindow ?? DEFAULT_WINDOW : input.codexContextWindow
  const codexAutoCompact = input.codexAutoCompact === undefined
    ? previous?.codexAutoCompact ?? DEFAULT_COMPACT : input.codexAutoCompact
  const error = contextError(codexContextWindow, codexAutoCompact)
  check(!error, error)
  const {
    protocol = previous?.protocol ?? 'native',
    translateAll = previous?.translateAll ?? false,
    reasoningEffort = previous?.reasoningEffort ?? 'inherit',
    modelMap = previous?.modelMap ?? {},
    fallbackModels = previous?.fallbackModels ?? [],
  } = input
  const nativeResponses = upstreamProtocol({ protocol, endpoints, translateAll }, 'responses') === 'responses'
  const effortIssue = effortError(reasoningEffort, protocol, nativeResponses)
  check(!effortIssue, effortIssue)
  return {
    id: previous?.id || id(),
    name,
    baseUrl,
    apiKey,
    model: model ? label(model, 'Model', 160) : '',
    codexContextWindow,
    codexAutoCompact,
    protocol: oneOf(protocol, PROTOCOLS),
    translateAll: bool(translateAll),
    reasoningEffort: oneOf(reasoningEffort, EFFORTS),
    modelMap: modelAliases(modelMap),
    fallbackModels: fallbackList(fallbackModels),
    rates: rateCard(input.rates ?? previous?.rates ?? []),
    breakerThreshold: int(
      input.breakerThreshold ?? previous?.breakerThreshold ?? 5,
      'Circuit breaker threshold',
      1,
      30
    ),
    breakerCooldownSec: int(
      input.breakerCooldownSec ?? previous?.breakerCooldownSec ?? 30,
      'Circuit breaker cooldown',
      5,
      900
    ),
    endpoints: [...new Set(endpoints)],
    nativeCompact: bool(input.nativeCompact ?? previous?.nativeCompact ?? false),
    extraRoutes: bool(input.extraRoutes ?? previous?.extraRoutes ?? false),
    enabled: bool(input.enabled ?? previous?.enabled ?? true),
    account: previous?.baseUrl === baseUrl && previous.apiKey === apiKey ? previous.account : id(),
  }
}
function profile(input, previous) {
  const setting = (field, fallback) => input[field] ?? previous?.[field] ?? fallback
  const keepTurns = int(setting('keepTurns', 80), 'Native history budget', 4, 10000)
  // Older saved profiles can predate these fields. Keep their original
  // Auto and enabled defaults on load, restore and partial edits.
  const defaults = previous
    ? { reasoningPolicy: 'auto', inputLimitEnabled: true }
    : { reasoningPolicy: 'stable', inputLimitEnabled: false }
  // Omit the limit to keep the current setting, or pass null to use the gateway default.
  const {
    maxInputTokens = previous?.maxInputTokens ?? null,
    foldStrategy = previous?.foldStrategy ?? 'classic',
    retainTurns = previous?.retainTurns ?? Math.max(4, Math.floor(keepTurns * 7 / 10)),
    foldCache = previous?.foldCache ?? false,
    autoCompact = previous?.autoCompact ?? false,
    inputLimitEnabled = previous?.inputLimitEnabled ?? defaults.inputLimitEnabled,
  } = input
  // An additive flag keeps the saved configuration readable by v1.3.0.
  const foldStyle = oneOf(setting('foldStyle', 'lossless'), ['lossless', 'compact'])
  const standaloneFolding = bool(setting('standaloneFolding', false))
  check(!standaloneFolding || foldStyle === 'lossless', 'Choose either Standalone TurnSafe or Compact.')
  check(!standaloneFolding || foldStrategy === 'classic', 'Standalone TurnSafe requires Classic folding.')
  // A full form and a partial edit can both carry the previous retention target.
  // Only that unchanged target can be clamped when reducing the history budget.
  const clampRetention = keepTurns < previous?.keepTurns && retainTurns === previous.retainTurns
  const compactThreshold = int(setting('compactThreshold', 0), 'Provider compaction threshold', 0, 100000000)
  check(
    !compactThreshold || compactThreshold >= 1000,
    'Use 0 to leave compaction to the client or enter at least 1,000 tokens.'
  )
  return {
    id: previous?.id ?? id(),
    name: label(input.name, 'Profile name'),
    providerId: uid(input.providerId),
    mode: oneOf(setting('mode', 'relaydesk'), MODES),
    maxAttempts: int(setting('maxAttempts', 3), 'Total attempts', 1, 8),
    timeoutSec: int(setting('timeoutSec', 900), 'Total timeout', 5, 3600),
    keepTurns,
    foldStrategy: oneOf(foldStrategy, ['classic', 'windowed', 'maximal']),
    retainTurns: int(
      clampRetention ? Math.min(retainTurns, keepTurns) : retainTurns,
      'Retained turns',
      4,
      keepTurns
    ),
    foldCache: bool(foldCache),
    autoCompact: bool(autoCompact),
    inputLimitEnabled: bool(inputLimitEnabled),
    maxInputTokens:
      maxInputTokens === null ? null : int(maxInputTokens, 'Maximum input tokens', 1, MAX_INPUT_TOKENS),
    foldStyle,
    standaloneFolding,
    reasoningPolicy: oneOf(setting('reasoningPolicy', defaults.reasoningPolicy), ['auto', 'stable', 'summaries']),
    compactThreshold,
    codexSubagents: int(
      input.codexSubagents === undefined ? previous?.codexSubagents ?? 0 : input.codexSubagents,
      'Codex subagents', 0, 2147483647
    ),
    concurrency: int(setting('concurrency', 0), 'Profile concurrency', 0, 512),
    dailyUsd: money(setting('dailyUsd', 0), 'Daily spending limit'),
    outputReserve: int(setting('outputReserve', 4096), 'Estimated output tokens', 1, 10000000),
  }
}
function initial() {
  return {
    version: 1,
    revision: 0,
    port: DEFAULT_PORT,
    running: true,
    requestLimits: { ...defaultLimits },
    activeId: null,
    routing: routingSettings(),
    providers: [],
    profiles: [],
    keys: [],
  }
}
const validateIdList = (rows, max) => {
  check(Array.isArray(rows) && rows.length <= max, `Expected at most ${max} records.`)
  const ids = new Set(Array.from(rows, r => uid(r?.id)))
  check(ids.size === rows.length, 'Duplicate ID.')
  return ids
}
function validate(raw, allowEnv = false) {
  check(raw?.version === 1, 'Unknown configuration format.')
  int(raw.port, 'Port', 1, 65535)
  int(raw.revision, 'Revision', 0, Number.MAX_SAFE_INTEGER)
  bool(raw.running)
  const limits = raw.requestLimits ?? defaultLimits
  const limitIssue = limitsError(limits.maxBodyMiB, limits.maxBufferMiB)
  check(!limitIssue, limitIssue)
  raw.requestLimits = { maxBodyMiB: limits.maxBodyMiB, maxBufferMiB: limits.maxBufferMiB }
  const pids = validateIdList(raw.providers, 128)
  const profiles = validateIdList(raw.profiles, 512)
  validateIdList(raw.keys, 1024)
  raw.routing = routingSettings(raw.routing, profiles)
  check(
    raw.activeId === null || profiles.has(raw.activeId) || (allowEnv && raw.activeId === 'env-turnsafe'),
    'Invalid active profile.'
  )
  const unique = new Set()
  for (const p of raw.providers) {
    check(p.id !== 'env-turnsafe' && p.apiKey, 'Invalid saved provider.')
    uid(p.account)
    Object.assign(p, providerDraft(p, p, raw.port))
  }
  for (const p of raw.profiles) {
    check(p.id !== 'env-turnsafe' && pids.has(p.providerId), 'Missing profile provider.')
    Object.assign(p, profile(p, p))
    check(
      !p.autoCompact || supportsCompaction(find(raw.providers, p.providerId)),
      'Automatic compaction requires native compaction on a Native or Responses provider with Responses enabled.'
    )
  }
  for (const k of raw.keys) {
    check(
      k.id !== 'env-turnsafe' &&
        (k.profileId === null || profiles.has(k.profileId) || (allowEnv && k.profileId === 'env-turnsafe')),
      'Missing key profile.'
    )
    label(k.name, 'Key name')
    if (k.token === null) continue
    check(typeof k.token === 'string' && /^[a-f0-9]{48}$/.test(k.token), 'Invalid local key.')
    check(!unique.has(k.token), 'Duplicate local key.')
    unique.add(k.token)
  }
  return raw
}
function envRecords(env, port) {
  if (!env) return null
  const token = env.TURNSAFE_API_KEY
  const apiKey = env.TURNSAFE_UPSTREAM_API_KEY || env.XINGCHI_API_KEY
  check(
    typeof token === 'string' && /^[!-~]{24,8192}$/.test(token) && apiKey && env.TURNSAFE_UPSTREAM,
    'For --turnsafe-env provide TURNSAFE_UPSTREAM, TURNSAFE_UPSTREAM_API_KEY and a TURNSAFE_API_KEY of at least 24 characters.'
  )
  const provider = providerDraft(
    {
      name: 'TurnSafe · environment',
      baseUrl: env.TURNSAFE_UPSTREAM,
      apiKey,
      nativeCompact: env.TURNSAFE_NATIVE_COMPACT === '1',
    },
    null,
    port
  )
  const account = createHash('sha256')
    .update(provider.baseUrl + '\0' + apiKey)
    .digest('hex')
    .slice(0, 32)
  const fixed = { id: 'env-turnsafe', readOnly: true }
  return {
    provider: { ...provider, account, ...fixed },
    profile: {
      ...profile({
        name: 'TurnSafe · environment',
        providerId: fixed.id,
        mode: 'turnsafe',
        inputLimitEnabled: oneOf(env.TURNSAFE_INPUT_LIMIT_ENABLED ?? '1', ['0', '1']) === '1',
        keepTurns: Math.max(4, Number(env.TURNSAFE_KEEP_TURNS || 80)),
        foldStyle:
          env.TURNSAFE_FOLD_STYLE === 'standalone' ? 'lossless' : env.TURNSAFE_FOLD_STYLE || 'lossless',
        standaloneFolding: env.TURNSAFE_FOLD_STYLE === 'standalone',
        reasoningPolicy: env.TURNSAFE_REASONING_POLICY || 'auto',
        compactThreshold: Number(env.TURNSAFE_COMPACT_THRESHOLD || 0),
      }),
      ...fixed,
    },
    key: { ...fixed, name: 'Environment key', profileId: fixed.id, token },
  }
}
function addSetup(raw, provider, token, active = false, settings = {}, clientKeyMode = null) {
  const route = profile({ ...settings, name: provider.name, providerId: provider.id })
  const mode = clientKeyMode === null ? null : oneOf(clientKeyMode, ['shared', 'pinned'])
  if (mode === 'shared') {
    const existing = raw.keys.find(key => key.profileId === null && key.token)
    if (existing) {
      raw.providers.push(provider)
      raw.profiles.push(route)
      if (active) raw.activeId = route.id
      return { profileId: route.id, keyId: existing.id, keyReused: true }
    }
  }
  const follow = !raw.profiles.length && !raw.activeId && !raw.keys.some(k => !k.profileId) && active
  const key = {
    id: id(),
    name: mode === 'shared' ? 'Shared gateway key' : follow ? 'Active profile' : provider.name,
    profileId: mode === 'shared' || (mode === null && follow) ? null : route.id,
    token,
  }
  raw.providers.push(provider)
  raw.profiles.push(route)
  raw.keys.push(key)
  if (active) raw.activeId = route.id
  return { profileId: route.id, keyId: key.id }
}
function find(rows, wanted) {
  const found = rows.find(row => row.id === wanted)
  check(found, 'Record no longer exists. Refresh and try again.', 404)
  return found
}
export function openRegistry(dir, { env, readOnly = false, keyring } = {}) {
  const file = path.join(dir, 'config.json')
  let raw = initial()
  let vault
  if (!readOnly) ensureDir(dir)
  if (fs.existsSync(file)) {
    try {
      const loaded = readRegistryFile(file, keyring)
      raw = validate(loaded.config, true)
      vault = loaded.vault
    } catch (e) {
      throw e instanceof SyntaxError ? new InputError('Invalid config.json. Restore the last valid file.') : e
    }
  } else if (!readOnly) saveRegistryFile(file, raw)
  const legacy = envRecords(env, raw.port)
  function merged(source) {
    if (!legacy) return source
    check(
      !source.keys.some(k => same(k.token, legacy.key.token)),
      'An environment key conflicts with a saved key.'
    )
    normalizeBase(legacy.provider.baseUrl, source.port)
    return {
      ...source,
      providers: [...source.providers, legacy.provider],
      profiles: [...source.profiles, legacy.profile],
      keys: [...source.keys, legacy.key],
    }
  }
  // Resolve the ordered pool once per revision. The index never goes on disk
  // or into a settings response, and pending requests keep the previous records.
  function snapshotOf(source) {
    const records = merged(source)
    const providers = new Map(records.providers.map(p => [p.id, p]))
    const routes = new Map(records.profiles.map(profile => [
      profile.id, { profile, provider: providers.get(profile.providerId) },
    ]))
    const first = records.routing.members.find(m => routes.get(m.profileId).provider.enabled)
    return { ...records, routes, firstEnabled: first?.profileId }
  }
  let live = snapshotOf(raw)
  let routeRevision = live.revision
  function commit(next, limitsOnly = false) {
    check(!readOnly, 'Read-only registry.')
    next.revision++
    validate(next, true)
    const snapshot = snapshotOf(next)
    saveRegistryFile(file, next, vault)
    raw = next
    live = snapshot
    if (!limitsOnly) routeRevision = live.revision
  }
  function view() {
    return {
      version: 1,
      protected: Boolean(vault),
      revision: live.revision,
      port: live.port,
      requestLimits: structuredClone(live.requestLimits),
      activeId: live.activeId,
      routing: structuredClone(live.routing),
      running: live.running,
      providers: live.providers.map(
        ({
          id,
          name,
          baseUrl,
          model,
          codexContextWindow,
          codexAutoCompact,
          protocol,
          translateAll,
          reasoningEffort,
          modelMap,
          fallbackModels,
          rates,
          breakerThreshold,
          breakerCooldownSec,
          enabled,
          endpoints,
          nativeCompact,
          extraRoutes,
          readOnly,
        }) => ({
          id,
          name,
          baseUrl,
          model,
          codexContextWindow,
          codexAutoCompact,
          protocol,
          translateAll,
          reasoningEffort,
          modelMap: { ...modelMap },
          fallbackModels: [...fallbackModels],
          rates: structuredClone(rates),
          breakerThreshold,
          breakerCooldownSec,
          enabled,
          endpoints: [...endpoints],
          nativeCompact,
          extraRoutes,
          readOnly: readOnly === true || undefined,
        })
      ),
      profiles: live.profiles.map(
        ({
          id,
          name,
          providerId,
          mode,
          maxAttempts,
          timeoutSec,
          keepTurns,
          foldStrategy,
          retainTurns,
          foldCache,
          autoCompact,
          inputLimitEnabled,
          maxInputTokens,
          foldStyle,
          standaloneFolding,
          reasoningPolicy,
          compactThreshold,
          codexSubagents,
          concurrency,
          dailyUsd,
          outputReserve,
          readOnly,
        }) => ({
          id,
          name,
          providerId,
          mode,
          maxAttempts,
          timeoutSec,
          keepTurns,
          foldStrategy,
          retainTurns,
          foldCache,
          autoCompact,
          inputLimitEnabled,
          maxInputTokens,
          foldStyle,
          standaloneFolding,
          reasoningPolicy,
          compactThreshold,
          codexSubagents,
          concurrency,
          dailyUsd,
          outputReserve,
          readOnly: readOnly === true || undefined,
        })
      ),
      keys: live.keys.map(({ id, name, profileId, token, readOnly }) => ({
        id,
        name,
        profileId,
        revoked: !token,
        readOnly: readOnly === true || undefined,
      })),
    }
  }
  function authenticate(token) {
    let found
    for (const key of live.keys) if (same(token, key.token)) found = key
    check(found, 'A valid local gateway key is required.', 401)
    const pinned = found.profileId !== null
    const automatic = !pinned && live.routing.mode !== 'manual'
    const selected = automatic ? live.firstEnabled : (found.profileId ?? live.activeId)
    const route = live.routes.get(selected)
    check(
      route,
      automatic ? 'No enabled provider in this routing group.' : 'Select an active profile in the gateway.',
      503
    )
    check(route.provider.enabled, 'The selected provider is disabled.', 503)
    return { ...route, keyId: found.id, revision: live.revision, pinned }
  }
  function current(revision) {
    check(
      revision === raw.revision,
      'Settings changed in another window. Refresh and review the current selection.',
      409
    )
  }
  function draft(input) {
    current(input.revision)
    const prev = input.id ? find(live.providers, input.id) : null
    if (prev?.readOnly) return prev
    return providerDraft(input, prev, live.port)
  }
  function edit(action, input) {
    current(input.revision)
    const next = structuredClone(raw)
    const { providers, profiles, keys } = next
    const result = {}
    const replace = (list, item) => {
      list[list.findIndex(x => x.id === item.id)] = item
    }
    const removeMember = pid => {
      const { routing } = next
      if (!routing.members.some(m => m.profileId === pid)) return
      routing.members = routing.members.filter(m => m.profileId !== pid)
      if (routing.mode !== 'manual' && !routing.members.length) {
        routing.mode = 'manual'
        next.activeId = null
      }
    }
    const removeProfile = pid => {
      removeMember(pid)
      next.profiles = next.profiles.filter(p => p.id !== pid)
      next.keys = next.keys.filter(k => k.profileId !== pid)
      if (next.activeId === pid) next.activeId = null
    }
    switch (action) {
      case 'provider': {
        const previous = input.id ? find(providers, input.id) : null
        const p = providerDraft(input, previous, raw.port)
        result.providerId = p.id
        if (previous) {
          replace(providers, p)
          if (!supportsCompaction(p)) {
            for (const route of profiles) if (route.providerId === p.id) route.autoCompact = false
          }
          // Keep the names generated at onboarding in sync. Preserve
          // individually named profiles and keys.
          for (const route of profiles)
            if (route.providerId === p.id && route.name === previous.name) {
              route.name = p.name
              for (const k of keys) if (k.profileId === route.id && k.name === previous.name) k.name = p.name
            }
        } else {
          const first = !live.profiles.length && !live.activeId && !keys.some(k => !k.profileId && k.token)
          const clientKeyMode = input.clientKeyMode == null
            ? null
            : oneOf(input.clientKeyMode, ['shared', 'pinned'])
          Object.assign(result, addSetup(next, p, newToken(), first, input, clientKeyMode))
        }
        break
      }
      case 'provider-enabled':
        find(providers, input.id).enabled = bool(input.enabled)
        break
      case 'provider-delete': {
        find(providers, input.id)
        next.providers = providers.filter(p => p.id !== input.id)
        for (const p of profiles) if (p.providerId === input.id) removeProfile(p.id)
        break
      }
      case 'profile': {
        const prev = input.id ? find(profiles, input.id) : null
        const provider = find(providers, input.providerId)
        const p = profile(input, prev)
        if (prev && prev.providerId !== p.providerId) {
          removeMember(p.id)
          if (prev.autoCompact && !supportsCompaction(provider)) p.autoCompact = false
        }
        if (prev) replace(profiles, p)
        else profiles.push(p)
        result.profileId = p.id
        break
      }
      case 'profile-delete':
        find(profiles, input.id)
        removeProfile(input.id)
        break
      case 'routing':
        next.routing = routingSettings({ ...next.routing, ...input }, new Set(profiles.map(p => p.id)))
        break
      case 'activate': {
        const target = find(live.profiles, input.id)
        check(find(live.providers, target.providerId).enabled, 'Enable this provider first.')
        next.activeId = target.id
        break
      }
      case 'key': {
        if (input.profileId !== null) find(live.profiles, input.profileId)
        result.keyId = id()
        keys.push({
          id: result.keyId,
          name: label(input.name, 'Key name'),
          profileId: input.profileId,
          token: newToken(),
        })
        break
      }
      case 'reveal': {
        const k = find(keys, input.id)
        check(k.token, 'Key is revoked.')
        return { token: k.token }
      }
      case 'rotate':
        find(keys, input.id).token = newToken()
        result.keyId = input.id
        break
      case 'revoke':
        find(keys, input.id).token = null
        break
      case 'key-delete':
        find(keys, input.id)
        next.keys = keys.filter(k => k.id !== input.id)
        break
      case 'running':
        next.running = bool(input.running)
        break
      case 'request-limits': {
        const issue = limitsError(input.maxBodyMiB, input.maxBufferMiB)
        check(!issue, issue)
        next.requestLimits = { maxBodyMiB: input.maxBodyMiB, maxBufferMiB: input.maxBufferMiB }
        break
      }
      default:
        throw new InputError('Unknown management action.', 404)
    }
    commit(next, action === 'request-limits')
    return { ...result, config: view() }
  }
  function importRelay(source, apply = false) {
    check(!(source?.version === 1 && Array.isArray(source.profiles) && Array.isArray(source.keys)),
      'This is a TurnSafe Gateway registry. Use npm run backup and npm run restore to migrate your settings.')
    check(Array.isArray(source?.providers), 'Choose a RelayDesk config with a providers array.')
    const next = structuredClone(raw)
    const notes = []
    const seen = new Set(live.keys.map(k => k.token).filter(Boolean))
    for (const item of source.providers) {
      const p = providerDraft(
        { name: item.name, baseUrl: item.baseUrl, apiKey: item.apiKey, extraRoutes: true },
        null,
        raw.port
      )
      const collision = item.token && seen.has(item.token)
      if (item.token) seen.add(item.token)
      const duplicate = next.providers.some(prev => prev.baseUrl === p.baseUrl && prev.apiKey === p.apiKey)
      notes.push({ name: p.name, collision: Boolean(collision), duplicate, revoked: !item.token })
      if (!duplicate && !collision) addSetup(next, p, item.token ?? null)
    }
    validate(next, true)
    if (apply) {
      check(
        !notes.some(n => n.collision || n.duplicate),
        'Resolve key collisions and duplicate providers before importing.'
      )
      commit(next)
    }
    return notes
  }
  return {
    view,
    authenticate,
    edit,
    draft,
    importRelay,
    get protectedAdmin() {
      return vault?.admin
    },
    enableKeyring(service = keyring) {
      check(!readOnly && !vault, 'The configuration is already protected or read-only.')
      vault = protectRegistry(dir, raw, service)
    },
    backup(file, passphrase) {
      backupConfig(file, raw, passphrase)
    },
    restore(config, apply = false) {
      const next = validate(structuredClone(config), true)
      merged(next)
      const result = {
        providers: next.providers.length,
        profiles: next.profiles.length,
        keys: next.keys.length,
        port: next.port,
      }
      if (apply) {
        next.revision = raw.revision
        commit(next)
      }
      return result
    },
    matches(providerId, draft) {
      const p = live.providers.find(x => x.id === providerId)
      return p && p.baseUrl === draft.baseUrl && p.protocol === draft.protocol && same(p.apiKey, draft.apiKey)
    },
    routes() {
      return Array.from(live.routes.values(), route => ({ ...route }))
    },
    get routing() {
      return structuredClone(live.routing)
    },
    get revision() {
      return raw.revision
    },
    get routeRevision() {
      return routeRevision
    },
    get requestLimits() {
      return structuredClone(live.requestLimits)
    },
    get port() {
      return raw.port
    },
    get running() {
      return raw.running
    },
    savePort(port) {
      if (raw.port !== port) commit({ ...structuredClone(raw), port })
    },
  }
}
