import fs from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { atomicWrite, privateRead, check } from './storage.mjs'
import { reasoningCounts } from './reasoning.mjs'
import { encryptedInputTokens, inputTokenLimit, planInputBudget } from './input-budget.cjs'
import { saveFoldArchive } from './fold-archive.cjs'
import { createFoldCache } from './fold-cache.cjs'
import {
  MIN_NATIVE_TURNS,
  getTurnList,
  historyShape,
  providerTurnCount,
  foldExcessModelTurns,
  foldOptions,
  requestKeys,
  synthesizeSessionKey,
  safeSessionKey,
} from './session-adapter.cjs'

const fingerprint = values => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
const numericFields = [
  'lastAt',
  'requests',
  'folds',
  'corrections',
  'original',
  'forwarded',
  'peak',
  'errors',
]
const maxEntries = 1000

// If the usual fold cannot fit, try a smaller recent window locally.
// Every candidate starts from the original history, uses the same grouping
// rules and gets a full budget check. Only the winning plan can be archived.
function fitSmallerWindow(before, current, prepare, fit, policy, maxBodyBytes) {
  const tryPlan = plan => {
    const fitted = fit(plan)
    if (fitted.budget.blocked) return
    const length = fitted.projectedBytes ?? Buffer.byteLength(JSON.stringify(fitted.body))
    if (length <= maxBodyBytes) return { folded: plan, fitted, length }
  }
  // Prefer the existing representation. If the encrypted prefix itself is too
  // large, check whether the selected window can work with supplied summaries.
  const withSummaries = plan => {
    if (!plan.preservedIndices?.size) return
    const result = tryPlan(prepare(plan.target, 'summaries', false))
    if (result) return { ...result, older: plan.preservedIndices }
  }
  let best = withSummaries(current)
  let low = MIN_NATIVE_TURNS
  let high = best || current.maximal ? 0 : Math.min(before, current.target) - 1
  while (low <= high) {
    const target = Math.floor((low + high) / 2)
    const plan = prepare(target, policy, false)
    const result = tryPlan(plan) ?? withSummaries(plan)
    if (result) {
      best = result
      low = target + 1
    } else high = target - 1
  }
  if (!best?.older) return best

  // Narrow the fallback to the oldest necessary prefix. All positions refer
  // to the untrimmed fold. Auto preserves the already chosen Stable boundary.
  const older = [...best.older]
  const target = best.folded.target
  low = 0
  high = older.length - 2
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = tryPlan(prepare(target, 'auto', false, undefined, older[mid]))
    if (candidate) {
      best = candidate
      high = mid - 1
    } else low = mid + 1
  }
  return { ...best, summaries: true }
}

// sessions.json contains only counters and fingerprints. Any evicted quotes
// are stored separately, and only when a request is about to be sent.
export function historyStore(dir, {
  capacity = maxEntries, warn = console.warn, maxInputTokens, foldCacheOptions,
} = {}) {
  const cache = createFoldCache(dir, { ...foldCacheOptions, warn })
  const defaultLimit = inputTokenLimit(maxInputTokens)
  const file = join(dir, 'sessions.json')
  const rows = new Map()
  let timer,
    dirty = false
  if (fs.existsSync(file)) {
    const data = JSON.parse(privateRead(file))
    check(data.version === 1 && Array.isArray(data.sessions), 'Unknown sessions.json format.')
    for (const row of data.sessions.slice(-capacity)) {
      if (
        !row ||
        !['id', 'scope'].every(k => typeof row[k] === 'string' && /^[a-f0-9]{32}$/.test(row[k])) ||
        !numericFields.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0)
      )
        continue
      rows.set(row.id, {
        id: row.id,
        scope: row.scope,
        incremental: !!row.incremental,
        ...Object.fromEntries(numericFields.map(k => [k, row[k]])),
      })
    }
  }
  function flush() {
    clearTimeout(timer)
    timer = null
    if (!dirty) return
    atomicWrite(file, JSON.stringify({ version: 1, sessions: [...rows.values()] }) + '\n')
    dirty = false
  }
  function changed() {
    dirty = true
    if (!timer)
      timer = setTimeout(() => {
        try {
          flush()
        } catch {
          warn('Could not write session counters. Check the gateway data directory.')
        }
      }, 750).unref()
  }
  function begin({
    provider,
    profile,
    body,
    identityBody = body,
    headers = {},
    call,
    keyId,
    model = '',
    responses = 'input' in body,
    maxBodyBytes = Infinity,
    wire,
    projectBody,
    compaction = false,
  }) {
    const scope = fingerprint([provider.id, provider.account, profile.id])
    // Native Messages and Google processing uses a normalized history that
    // intentionally omits provider metadata. Scope it using the original IDs.
    const identities = requestKeys(identityBody, headers)
    const ids = identities.filter(Boolean)
    // Match routing affinity. Keep the old single-ID fingerprint even if
    // repeated in a header, and preserve field positions for distinct IDs.
    let sid = null
    if (!compaction && ids.every(safeSessionKey)) {
      const identity = !ids.length ? synthesizeSessionKey(body)
        : ids.every(id => id === ids[0]) ? ids[0] : identities
      if (identity) sid = fingerprint([scope, keyId, identity])
    }
    const incremental = Boolean(body.previous_response_id || body.conversation)
    const input = getTurnList(body)
    const before = providerTurnCount(input)
    const modelContext = name => (provider.rates || []).find(row => row.model === name)?.context ?? 0
    const originalBytes = wire?.length ?? Buffer.byteLength(JSON.stringify(body), 'utf8')
    const originalEstimate = Math.ceil(originalBytes / 4)
    const original = responses ? reasoningCounts(body) : null
    const trigger = compaction || (responses && input.at(-1)?.type === 'compaction_trigger')
    const passthrough = incremental || trigger
    const standalone = !passthrough && profile.standaloneFolding === true && profile.foldStyle === 'lossless'
    const style = standalone ? 'standalone' : profile.foldStyle
    const options = foldOptions(profile.keepTurns, profile)
    const maximal = options.foldStrategy === 'maximal'
    const foldCache = profile.foldCache === true
    const policy =
      responses && !standalone && style !== 'compact' ? (profile.reasoningPolicy ?? 'auto') : 'summaries'
    // Cache only deterministic, initial conversions. Retries and budget
    // alternatives always rebuild their selection from this request.
    const prefixCache = foldCache && sid && !passthrough ? cache.scope([
      // A shared prompt_cache_key can accompany an explicit session ID.
      // Bind all supplied identifiers, including competing header hints.
      scope, keyId, sid, identities, provider.protocol, model, body.model, responses, style, policy, profile.keepTurns,
      options.foldStrategy, options.retainTurns, profile.maxInputTokens ?? defaultLimit,
      profile.inputLimitEnabled, profile.compactThreshold,
    ]) : undefined
    // A client-supplied context_management (even null) always takes priority.
    // No extra provider call, no change to storage or conversation identity.
    const inject =
      responses &&
      !passthrough &&
      !Object.hasOwn(body, 'context_management') &&
      (Array.isArray(body.input) || typeof body.input === 'string') &&
      profile.compactThreshold > 0
    function prepare(budget, selection, native, rejectedIndex, summarizeThrough = -1, initial = false) {
      const plan = passthrough
        ? { body, providerTurns: before, folded: 0 }
        : foldExcessModelTurns(body, budget, 70, style, selection, rejectedIndex, summarizeThrough, {
            ...options,
            fixedTarget: !initial,
            cache: initial ? prefixCache : undefined,
          })
      plan.maximal = maximal
      if (native)
        plan.body = {
          ...plan.body,
          context_management: [{ type: 'compaction', compact_threshold: profile.compactThreshold }],
        }
      plan.native = native
      plan.summarizeThrough = summarizeThrough
      plan.target ??= budget
      return plan
    }
    // Keep the full fold for corrections. Fit before byte-limit fallbacks so
    // evicting an old quote can save an otherwise intact reasoning item.
    const limit = profile.maxInputTokens ?? defaultLimit
    const fit = plan =>
      planInputBudget(plan.body, limit, plan.body === body ? wire : undefined, profile.inputLimitEnabled, projectBody)
    const size = plan =>
      plan.projectedBytes ?? plan.bodyBytes ?? (plan.body === body ? originalBytes : Buffer.byteLength(JSON.stringify(plan.body), 'utf8'))
    const fallbacks = []
    let folded = prepare(profile.keepTurns, policy, inject, undefined, -1, true)
    let fitted = fit(folded)
    let length = size(fitted)
    if (folded.native && (length > maxBodyBytes || fitted.budget.blocked)) {
      folded = prepare(profile.keepTurns, policy, false, undefined, -1, true)
      fitted = fit(folded)
      length = size(fitted)
      fallbacks.push('threshold-size')
    }
    let initialInputTokens
    if (fitted.budget.blocked && !passthrough && (before > MIN_NATIVE_TURNS || maximal)) {
      const smaller = fitSmallerWindow(before, folded, prepare, fit, policy, maxBodyBytes)
      if (smaller) {
        initialInputTokens = fitted.budget.originalInputTokens
        folded = smaller.folded
        fitted = smaller.fitted
        length = smaller.length
        if (smaller.summaries) fallbacks.push('reasoning-budget')
      }
    }
    if (!fitted.budget.blocked && length > maxBodyBytes && folded.preservedIndices?.size) {
      const next = prepare(folded.target, 'summaries', folded.native)
      const candidate = fit(next)
      const bytes = size(candidate)
      if (!candidate.budget.blocked && bytes < length) {
        folded = next
        fitted = candidate
        length = bytes
        fallbacks.push('reasoning-size')
      }
    }
    if (!fitted.budget.blocked && length <= maxBodyBytes) folded.saveCache?.()
    let forwardedEstimate = Math.ceil(length / 4)
    let context = modelContext(model)
    const row = rows.get(sid) ?? { id: sid, scope, requests: 0, folds: 0, corrections: 0, errors: 0, peak: 0 }
    row.lastAt = Date.now()
    row.requests++
    row.incremental = incremental
    row.original = before
    row.peak = Math.max(row.peak, before)
    row.forwarded = folded.providerTurns
    if (folded.folded) row.folds++
    const requestNumber = row.requests
    let foldCount = row.folds
    if (sid) {
      rows.delete(sid)
      rows.set(sid, row)
      while (rows.size > capacity) rows.delete(rows.keys().next().value)
      changed()
    }
    const record = reason =>
      call.history({
        session: sid?.slice(0, 12) ?? null,
        original: before,
        forwarded: folded.providerTurns,
        structured: historyShape(getTurnList(fitted.body)),
        budget: {
          ...fitted.budget,
          ...(original?.encrypted && {
            encryptedInputTokens: fitted.projectedEncryptedTokens ?? encryptedInputTokens(fitted.body),
          }),
          ...(initialInputTokens !== undefined && { initialInputTokens }),
        },
        standaloneFolding: standalone,
        folded: folded.folded,
        keepTurns: profile.keepTurns,
        ...options,
        foldCache,
        cacheHit: !!folded.cachedItems,
        cachedItems: folded.cachedItems ?? 0,
        protectedGroups: folded.protectedGroups ?? 0,
        effectiveKeepTurns: folded.target,
        // Capture the counters here so looking at an older request never
        // attributes later requests or a changed profile to that fold.
        sessionFolds: sid ? foldCount : null,
        sessionRequests: sid ? requestNumber : null,
        audit: folded.audit,
        ...(responses && {
          reasoning: {
            policy: passthrough ? 'unchanged' : policy,
            received: original.encrypted,
            kept: reasoningCounts(fitted.body).encrypted,
            olderKept: folded.preservedIndices?.size ?? 0,
            olderSummaries: folded.olderSummaries ?? 0,
            checkpoints: original.checkpoints,
            threshold: folded.native ? profile.compactThreshold : 0,
            clientManaged: trigger || Object.hasOwn(body, 'context_management'),
            fallbacks: [...fallbacks],
          },
        }),
        incremental,
        estimatedTokens: forwardedEstimate,
        originalEstimate,
        context,
        contextPercent: context ? Math.round((100 * forwardedEstimate) / context) : null,
        reason,
      })
    const initialReason = () =>
      incremental ? 'incremental' : trigger ? 'compaction trigger' : folded.folded ? style : 'unchanged'
    record(initialReason())
    return {
      // Corrections replace the fitted plan. Keep the resulting native items
      // and local quote-group identity available to every delivery attempt.
      get prepared() {
        return fitted.body
      },
      get blocked() {
        return fitted.budget.blocked
      },
      // A different model ID can push an exactly fitting request over its
      // cap. Refit the existing fold, retaining corrections and group IDs.
      // The same client request still counts only once for this session.
      refitModel(name) {
        context = modelContext(name)
        if (!projectBody || profile.inputLimitEnabled === false) return
        const candidate = fit(folded)
        const previous = fitted
        fitted = candidate
        forwardedEstimate = Math.ceil(size(fitted) / 4)
        if (previous.budget.evictedItems !== fitted.budget.evictedItems ||
            previous.budget.estimatedInputTokens !== fitted.budget.estimatedInputTokens ||
            previous.budget.blocked !== fitted.budget.blocked)
          record(initialReason())
        else {
          // The current archive already represents this exact prefix.
          fitted.evictedIndices = previous.evictedIndices
          if (previous.evictedIndices) fitted.records = []
        }
      },
      async saveArchive() {
        if (!fitted.records.length) return
        try {
          await saveFoldArchive(dir, JSON.stringify([scope, keyId, sid]), fitted.field, fitted.records)
          // Only the dropped positions are needed to translate a later
          // provider error from the fitted list to the untrimmed fold.
          fitted.evictedIndices = fitted.records.map(record => record.index)
          fitted.records = []
          call.archived?.(true)
        } catch (error) {
          call.archived?.(false)
          throw error
        }
      },
      // Rebuild from this request's original input. Keep the tail, identifiers
      // and any client-managed settings intact. Never retry a changed payload
      // under the same idempotency key or outside the delivery attempt budget.
      correct(previousBytes, cause = 'context', index, accept = () => true) {
        if (passthrough ||
            (typeof headers.has === 'function' && headers.has('idempotency-key')) ||
            Object.keys(headers).some(name => name.toLowerCase() === 'idempotency-key')) return
        let next, fallback
        if (cause === 'compaction' && folded.native) {
          next = { ...folded, body: { ...folded.body }, native: false }
          delete next.body.context_management
          fallback = 'threshold-rejected'
        } else if ((cause === 'reasoning' || cause === 'context') && folded.preservedIndices?.size) {
          // One compatibility retry per request. If the error specifically
          // identifies an older record, leave every other opaque item alone.
          if (fallbacks.some(s => s.startsWith('reasoning-') && s !== 'reasoning-budget')) return
          if (index !== undefined) {
            // The oldest removed quote is replaced by one marker. Translate
            // positions even when the client reused the same object twice.
            if (!Number.isSafeInteger(index) || index < 0 || index >= fitted.body.input.length) return
            const removed = fitted.evictedIndices ?? fitted.records.map(record => record.index)
            let originalIndex = index
            if (removed.length && index >= removed[0]) {
              if (index === removed[0]) return
              originalIndex--
              for (const position of removed) {
                if (position > originalIndex) break
                originalIndex++
              }
            }
            if (!folded.preservedIndices.has(originalIndex)) return
            next = prepare(folded.target, 'auto', folded.native, originalIndex, folded.summarizeThrough)
            fallback = 'reasoning-item'
          } else {
            next = prepare(folded.target, 'summaries', folded.native)
            fallback = cause === 'context' ? 'reasoning-context' : 'reasoning-rejected'
          }
        } else if (cause === 'context' && !maximal && profile.foldStyle === 'compact' && folded.target > 4) {
          const smaller = Math.max(4, Math.floor(Math.min(folded.target, folded.providerTurns) / 2))
          next = prepare(smaller, 'summaries', folded.native)
          if (!next.folded || next.providerTurns >= folded.providerTurns) return
        } else return
        const candidate = fit(next)
        if (candidate.budget.blocked) return
        // The relay checks its byte reservation against the encoded request.
        // Keep the canonical objects available through the prepared getter.
        const outgoing = candidate.projectedBytes == null ? candidate.body : projectBody(candidate.body)
        const bytes = Buffer.from(JSON.stringify(outgoing))
        if (
          bytes.length > maxBodyBytes ||
          (cause === 'context' &&
            (bytes.length >= previousBytes.length ||
              candidate.budget.estimatedInputTokens >= fitted.budget.estimatedInputTokens)) ||
          bytes.equals(previousBytes) ||
          !accept(bytes.length)
        )
          return
        if (fallback) fallbacks.push(fallback)
        if (next.folded && !folded.folded) {
          row.folds++
          foldCount++
        }
        folded = next
        fitted = candidate
        row.corrections++
        const nextEstimate = Math.ceil(bytes.length / 4)
        forwardedEstimate = nextEstimate
        if (row.requests === requestNumber) {
          row.forwarded = next.providerTurns
          row.estimatedTokens = nextEstimate
          row.contextPercent = context ? Math.round((100 * nextEstimate) / context) : null
        }
        record(fallback ? initialReason() : 'shorter context')
        if (sid) changed()
        return bytes
      },
      finish(success) {
        if (sid && !success) {
          row.errors++
          changed()
        }
      },
    }
  }
  function snapshot(routes, limit = 100) {
    const scopes = new Map(
      routes.map(({ provider, profile }) => [
        fingerprint([provider.id, provider.account, profile.id]),
        { providerId: provider.id, profileId: profile.id },
      ])
    )
    const result = []
    for (const { scope, id, ...data } of [...rows.values()].reverse()) {
      if (!scopes.has(scope)) continue
      result.push({ ...scopes.get(scope), id: id.slice(0, 12), ...data })
      if (result.length >= limit) break
    }
    return result
  }
  return { begin, snapshot, flush, clearFoldCache: cache.clear, foldCacheStats: cache.stats }
}
