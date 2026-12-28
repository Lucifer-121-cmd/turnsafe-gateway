import fs from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { atomicWrite, privateRead, check } from './storage.mjs'
import { reasoningCounts } from './reasoning.mjs'
import { encryptedInputTokens, inputTokenLimit, planInputBudget } from './input-budget.cjs'
import { saveFoldArchive } from './fold-archive.cjs'
import {
  MIN_NATIVE_TURNS,
  getTurnList,
  historyShape,
  providerTurnCount,
  foldExcessModelTurns,
  readRequestKey,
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
    const length = Buffer.byteLength(JSON.stringify(fitted.body))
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
  let high = best ? 0 : Math.min(before, current.target) - 1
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
export function historyStore(dir, { capacity = maxEntries, warn = console.warn, maxInputTokens } = {}) {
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
    headers,
    call,
    keyId,
    model = '',
    responses = 'input' in body,
    maxBodyBytes = Infinity,
    wire,
    compaction = false,
  }) {
    const scope = fingerprint([provider.id, provider.account, profile.id])
    const raw = readRequestKey(body, headers) || synthesizeSessionKey(body)
    const sid = !compaction && safeSessionKey(raw) ? fingerprint([scope, keyId, raw]) : null
    const incremental = Boolean(body.previous_response_id || body.conversation)
    const input = getTurnList(body)
    const before = providerTurnCount(input)
    const rate = (provider.rates || []).find(row => row.model === model)
    const originalBytes = wire?.length ?? Buffer.byteLength(JSON.stringify(body), 'utf8')
    const originalEstimate = Math.ceil(originalBytes / 4)
    const original = responses ? reasoningCounts(body) : null
    const trigger = compaction || (responses && input.at(-1)?.type === 'compaction_trigger')
    const passthrough = incremental || trigger
    const standalone = !passthrough && profile.standaloneFolding === true && profile.foldStyle === 'lossless'
    const style = standalone ? 'standalone' : profile.foldStyle
    const policy =
      responses && !standalone && style !== 'compact' ? (profile.reasoningPolicy ?? 'auto') : 'summaries'
    // A client-supplied context_management (even null) always takes priority.
    // No extra provider call, no change to storage or conversation identity.
    const inject =
      responses &&
      !passthrough &&
      !Object.hasOwn(body, 'context_management') &&
      (Array.isArray(body.input) || typeof body.input === 'string') &&
      profile.compactThreshold > 0
    function prepare(budget, selection, native, rejectedIndex, summarizeThrough = -1) {
      const plan = passthrough
        ? { body, providerTurns: before, folded: 0 }
        : foldExcessModelTurns(body, budget, 70, style, selection, rejectedIndex, summarizeThrough)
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
      planInputBudget(plan.body, limit, plan.body === body ? wire : undefined, profile.inputLimitEnabled)
    const size = plan =>
      plan.body === body ? originalBytes : Buffer.byteLength(JSON.stringify(plan.body), 'utf8')
    const fallbacks = []
    let folded = prepare(profile.keepTurns, policy, inject)
    let fitted = fit(folded)
    let length = size(fitted)
    if (folded.native && (length > maxBodyBytes || fitted.budget.blocked)) {
      folded = prepare(profile.keepTurns, policy, false)
      fitted = fit(folded)
      length = size(fitted)
      fallbacks.push('threshold-size')
    }
    let initialInputTokens
    if (fitted.budget.blocked && !passthrough && before > MIN_NATIVE_TURNS) {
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
    let forwardedEstimate = Math.ceil(length / 4)
    const context = rate?.context ?? 0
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
          ...(original?.encrypted && { encryptedInputTokens: encryptedInputTokens(fitted.body) }),
          ...(initialInputTokens !== undefined && { initialInputTokens }),
        },
        standaloneFolding: standalone,
        folded: folded.folded,
        keepTurns: profile.keepTurns,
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
      prepared: fitted.body,
      blocked: fitted.budget.blocked,
      async saveArchive() {
        if (!fitted.records.length) return
        try {
          await saveFoldArchive(dir, JSON.stringify([scope, keyId, sid]), fitted.field, fitted.records)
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
        if (passthrough || Object.hasOwn(headers, 'idempotency-key')) return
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
            // The provider indexes the fitted list. The adapter indexes the
            // untrimmed fold. Retained items keep their object identity.
            const originalIndex = folded.body.input.indexOf(fitted.body.input[index])
            if (!folded.preservedIndices.has(originalIndex)) return
            next = prepare(folded.target, 'auto', folded.native, originalIndex, folded.summarizeThrough)
            fallback = 'reasoning-item'
          } else {
            next = prepare(folded.target, 'summaries', folded.native)
            fallback = cause === 'context' ? 'reasoning-context' : 'reasoning-rejected'
          }
        } else if (cause === 'context' && profile.foldStyle === 'compact' && folded.target > 4) {
          const smaller = Math.max(4, Math.floor(Math.min(folded.target, folded.providerTurns) / 2))
          next = prepare(smaller, 'summaries', folded.native)
          if (!next.folded || next.providerTurns >= folded.providerTurns) return
        } else return
        const candidate = fit(next)
        if (candidate.budget.blocked) return
        const bytes = Buffer.from(JSON.stringify(candidate.body))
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
  return { begin, snapshot, flush }
}
