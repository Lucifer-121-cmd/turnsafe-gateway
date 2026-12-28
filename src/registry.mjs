import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { MAX_INPUT_TOKENS } from './input-budget.cjs'
import { check, ensureDir, InputError, int, newToken, same } from './storage.mjs'
import { readRegistryFile, saveRegistryFile, protectRegistry, backupConfig } from './vault.mjs'

export const MODES = ['relaydesk', 'turnsafe', 'combined']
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
  const model = input.model ?? previous?.model ?? ''
  return {
    id: previous?.id || id(),
    name,
    baseUrl,
    apiKey,
    model: model ? label(model, 'Model', 160) : '',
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
  // Older saved profiles can predate these fields. Keep their original
  // Auto and enabled defaults on load, restore and partial edits.
  const defaults = previous
    ? { reasoningPolicy: 'auto', inputLimitEnabled: true }
    : { reasoningPolicy: 'stable', inputLimitEnabled: false }
  // Omit the limit to keep the current setting, or pass null to use the gateway default.
  const {
    maxInputTokens = previous?.maxInputTokens ?? null,
    inputLimitEnabled = previous?.inputLimitEnabled ?? defaults.inputLimitEnabled,
  } = input
  // An additive flag keeps the saved configuration readable by v1.3.0.
  const foldStyle = oneOf(setting('foldStyle', 'lossless'), ['lossless', 'compact'])
  const standaloneFolding = bool(setting('standaloneFolding', false))
  check(!standaloneFolding || foldStyle === 'lossless', 'Choose either Standalone TurnSafe or Compact.')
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
    keepTurns: int(setting('keepTurns', 80), 'Native history budget', 4, 10000),
    inputLimitEnabled: bool(inputLimitEnabled),
    maxInputTokens:
      maxInputTokens === null ? null : int(maxInputTokens, 'Maximum input tokens', 1, MAX_INPUT_TOKENS),
    foldStyle,
    standaloneFolding,
    reasoningPolicy: oneOf(setting('reasoningPolicy', defaults.reasoningPolicy), ['auto', 'stable', 'summaries']),
    compactThreshold,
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
    activeId: null,
    providers: [],
    profiles: [],
    keys: [],
  }
}
const validateIdList = (rows, max) => {
  check(Array.isArray(rows) && rows.length <= max, `Expected at most ${max} records.`)
  const ids = new Set(rows.map(r => uid(r.id)))
  check(ids.size === rows.length, 'Duplicate ID.')
  return ids
}
function validate(raw, allowEnv = false) {
  check(raw?.version === 1, 'Unknown configuration format.')
  int(raw.port, 'Port', 1, 65535)
  int(raw.revision, 'Revision', 0, Number.MAX_SAFE_INTEGER)
  bool(raw.running)
  const pids = validateIdList(raw.providers, 128)
  const profiles = validateIdList(raw.profiles, 512)
  validateIdList(raw.keys, 1024)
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
function addSetup(raw, provider, token, active = false, settings = {}) {
  const { mode, inputLimitEnabled, reasoningPolicy } = settings
  const route = profile({ name: provider.name, providerId: provider.id, mode, inputLimitEnabled, reasoningPolicy })
  const follow = !raw.profiles.length && !raw.activeId && !raw.keys.some(k => !k.profileId) && active
  const key = {
    id: id(),
    name: follow ? 'Active profile' : provider.name,
    profileId: follow ? null : route.id,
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
  let live = merged(raw)
  function commit(next) {
    check(!readOnly, 'Read-only registry.')
    next.revision++
    validate(next, true)
    const snapshot = merged(next)
    saveRegistryFile(file, next, vault)
    raw = next
    live = snapshot
  }
  function view() {
    return {
      version: 1,
      protected: Boolean(vault),
      revision: live.revision,
      port: live.port,
      activeId: live.activeId,
      running: live.running,
      providers: live.providers.map(
        ({
          id,
          name,
          baseUrl,
          model,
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
          rates: structuredClone(rates),
          breakerThreshold,
          breakerCooldownSec,
          enabled,
          endpoints,
          nativeCompact,
          extraRoutes,
          readOnly,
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
          inputLimitEnabled,
          maxInputTokens,
          foldStyle,
          standaloneFolding,
          reasoningPolicy,
          compactThreshold,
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
          inputLimitEnabled,
          maxInputTokens,
          foldStyle,
          standaloneFolding,
          reasoningPolicy,
          compactThreshold,
          concurrency,
          dailyUsd,
          outputReserve,
          readOnly,
        })
      ),
      keys: live.keys.map(({ id, name, profileId, token, readOnly }) => ({
        id,
        name,
        profileId,
        revoked: !token,
        readOnly,
      })),
    }
  }
  function authenticate(token) {
    let found
    for (const key of live.keys) if (same(token, key.token)) found = key
    check(found, 'A valid local gateway key is required.', 401)
    const selected = found.profileId ?? live.activeId
    const route = live.profiles.find(p => p.id === selected)
    check(route, 'Select an active profile in the gateway.', 503)
    const provider = live.providers.find(p => p.id === route.providerId)
    check(provider?.enabled, 'The selected provider is disabled.', 503)
    return { provider, profile: route, keyId: found.id, revision: live.revision }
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
    const removeProfile = pid => {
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
          // Keep the names generated at onboarding in sync. Preserve
          // individually named profiles and keys.
          for (const route of profiles)
            if (route.providerId === p.id && route.name === previous.name) {
              route.name = p.name
              for (const k of keys) if (k.profileId === route.id && k.name === previous.name) k.name = p.name
            }
        } else {
          const first = !live.profiles.length && !live.activeId && !keys.some(k => !k.profileId && k.token)
          Object.assign(result, addSetup(next, p, newToken(), first, input))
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
        find(providers, input.providerId)
        const p = profile(input, prev)
        if (prev) replace(profiles, p)
        else profiles.push(p)
        result.profileId = p.id
        break
      }
      case 'profile-delete':
        find(profiles, input.id)
        removeProfile(input.id)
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
      default:
        throw new InputError('Unknown management action.', 404)
    }
    commit(next)
    return { ...result, config: view() }
  }
  function importRelay(source, apply = false) {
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
      return p && p.baseUrl === draft.baseUrl && same(p.apiKey, draft.apiKey)
    },
    routes() {
      return live.profiles.map(profile => ({
        profile,
        provider: live.providers.find(p => p.id === profile.providerId),
      }))
    },
    get revision() {
      return raw.revision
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
