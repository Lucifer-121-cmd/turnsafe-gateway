import fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { check } from './storage.mjs'
import { knownProviderCode, refused } from './stream.mjs'
import { reportedEfforts } from '../web/gateway-settings.js'

const transportFailures = new Set(['network', 'timeout', 'upstream_5xx', 'stream'])

const totals = () => ({
  requests: 0,
  attempts: 0,
  delivered: 0,
  incomplete: 0,
  failed: 0,
  cancelled: 0,
  interrupted: 0,
  retries: 0,
  folds: 0,
  corrections: 0,
  rejected: 0,
  spentUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  estimatedInputTokens: 0,
  unpricedRequests: 0,
})
const clean = (value, provider, token) => {
  if (typeof value !== 'string' || value.length > 160) return ''
  return value
    .replaceAll(provider.apiKey, '[redacted]')
    .replaceAll(token, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, '')
}
export function activityLog(dir) {
  const file = join(dir, 'activity.jsonl')
  const fd = fs.openSync(
    file,
    fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK,
    0o600
  )
  const stat = fs.fstatSync(fd)
  try {
    check(stat.isFile() && stat.nlink === 1, 'Activity log must be a regular file.')
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600)
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
  const stream = fs.createWriteStream(file, { fd })
  stream.on('error', () => console.warn('Activity log unavailable. Check disk space and file permissions.'))
  return {
    write(row) {
      if (!stream.destroyed && stream.writableLength < 4 * 1024 * 1024)
        stream.write(JSON.stringify(row) + '\n')
    },
    close() {
      return new Promise(resolve => (stream.destroyed ? resolve() : stream.end(resolve)))
    },
  }
}
export function activity(changed, log, { usage, health } = {}) {
  const inflight = new Map(),
    recent = [],
    perProfile = new Map(),
    lastInference = new Map()
  const all = totals()
  const routing = { failovers: 0, translations: 0, compactions: 0, modelFallbacks: 0, cacheHits: 0 }
  const startedAt = Date.now()
  function begin(req, route, token) {
    const { provider, profile, keyId, revision } = route
    const started = performance.now()
    const elapsed = () => Math.round(performance.now() - started)
    const scope = profile.id + '\0' + provider.account
    if (!perProfile.has(scope)) {
      if (perProfile.size >= 1024) perProfile.delete(perProfile.keys().next().value)
      perProfile.set(scope, totals())
    }
    const counts = perProfile.get(scope)
    const inc = k => {
      all[k]++
      counts[k]++
    }
    const path = req.url.split('?')[0].replace(/\/$/, '')
    const row = {
      id: randomUUID(),
      time: Date.now(),
      providerId: provider.id,
      providerName: provider.name,
      profileId: profile.id,
      profileName: profile.name,
      mode: profile.mode,
      keyId,
      revision,
      model: '',
      tries: 0,
      firstMs: null,
      replyBytes: 0,
      path: ['/v1/models', '/v1/responses', '/v1/responses/compact', '/v1/chat/completions', '/v1/messages'].includes(path)
        ? path : /^\/v1(?:beta)?\/models\/[^/]+:(streamGenerateContent|generateContent)$/.test(path)
          ? '/v1/models/generateContent' : '/v1/other',
      status: 'Reading',
      outcome: 'active',
      timeline: [],
    }
    function note(engine, event, detail = {}) {
      row.timeline.push({ ms: elapsed(), engine, event, ...detail })
      changed()
    }
    function checkSize(bytes) {
      if (row.maxBodyBytes && bytes * 100 >= row.maxBodyBytes * 85 && !row.nearBodyLimit) {
        row.nearBodyLimit = true
        note('Gateway', 'Warning · at least 85% of request size limit')
      }
    }
    const attempts = []
    let hold, lease, attemptUsage, attemptReplyBytes, attemptInput, limitReason, attemptNote
    let queuedAt
    let savedThrough = 0
    function saveAttempt() {
      if (!hold || row.tries <= savedThrough) return
      savedThrough = row.tries
      if (attemptUsage) attempts.push(attemptUsage)
      // Explicit client errors without reported usage are refusals. Their
      // JSON error text isn't model output. Preserve earlier billable attempts.
      else if (
        refused(row.providerCode) ||
        (row.providerStatus >= 400 && row.providerStatus < 500 && row.providerStatus !== 408)
      )
        return
      else if (attemptReplyBytes > 0 && row.providerStatus < 400 && !row.providerCode)
        attempts.push({
          source: 'estimate',
          input: attemptInput,
          output: Math.ceil(attemptReplyBytes / 4),
        })
      else attempts.push({ source: 'unknown', input: attemptInput })
    }
    function commitUsage() {
      const details = usage.reconcile(hold, {
        provider,
        profile,
        model: row.model,
        inputEstimate: row.inputEstimate,
        attempts,
      })
      const prior = row.usage
      row.usage = {
        source: prior && prior.source !== details.source ? 'mixed' : details.source,
        input: (prior?.input ?? 0) + details.input,
        output: (prior?.output ?? 0) + details.output,
        usd: prior?.usd === null || details.usd === null ? null : (prior?.usd ?? 0) + details.usd,
        priced: prior?.priced !== false && details.priced,
        unknownAttempts: (prior?.unknownAttempts ?? 0) + details.unknownAttempts,
      }
      counts.inputTokens += details.reportedInput
      all.inputTokens += details.reportedInput
      counts.estimatedInputTokens += details.estimatedInput
      all.estimatedInputTokens += details.estimatedInput
      counts.outputTokens += details.output
      all.outputTokens += details.output
      if (details.usd === null) inc('unpricedRequests')
      else {
        counts.spentUsd = Math.round((counts.spentUsd + details.usd) * 1e8) / 1e8
        all.spentUsd = Math.round((all.spentUsd + details.usd) * 1e8) / 1e8
      }
      note(
        'Gateway',
        details.source === 'provider'
          ? 'Provider usage reconciled'
          : details.unknownAttempts
            ? 'Usage estimated · provider acceptance unknown'
            : 'Usage estimated',
        {
          input: details.input,
          output: details.output,
          usd: details.usd,
          priced: details.priced,
          unknownAttempts: details.unknownAttempts,
        }
      )
    }
    inc('requests')
    inflight.set(row.id, { row, scope })
    note('Gateway', 'Accepted')
    return {
      upload(bytes, limit) {
        row.requestBytes = bytes
        row.maxBodyBytes = limit
        checkSize(bytes)
      },
      bodyLimit({ stage, bytes, limit, partial }) {
        row.limitSource = stage
        row.maxBodyBytes = limit
        if (stage === 'upload') {
          row.requestBytes = bytes
          if (partial) row.partialUpload = true
        } else row.preparedBytes = bytes
        note('Gateway', stage === 'upload' ? 'Upload exceeds byte limit' : 'Prepared request exceeds byte limit')
      },
      rerouted(id) {
        routing.failovers++
        row.failoverFrom = id
        note('Gateway', 'Failover to approved provider')
      },
      queued(position) {
        queuedAt = Date.now()
        row.status = 'Queued'
        row.queuePosition = position
        note('Gateway', 'Queued for provider slot', { position })
      },
      admitted() {
        if (queuedAt == null) return
        row.queueWaitMs = Math.max(0, Date.now() - queuedAt)
        note('Gateway', 'Provider slot acquired', { queueWaitMs: row.queueWaitMs })
        queuedAt = undefined
      },
      translation(from, to, webSearchOmitted) {
        if (row.translated) return
        routing.translations++
        row.translated = true
        row.clientProtocol = from
        row.upstreamProtocol = to
        note('Gateway', 'Protocol translated')
        if (webSearchOmitted) note('Gateway', 'Optional web search omitted')
      },
      effort(value) {
        if (reportedEfforts.includes(value)) row.reasoningEffort = value
      },
      fallback() {
        // Settle the last model's usage before reserving the remaining attempts
        // at the new model's own rate. A model refusal may carry no usage.
        saveAttempt()
        if (hold && attempts.length) commitUsage()
        else if (hold) usage.cancel(hold)
        hold = undefined
        attempts.length = 0
        routing.modelFallbacks++
        row.modelFallback = true
        note('Gateway', 'Model fallback')
      },
      compacted(detail) {
        routing.compactions++
        if (detail.reused) routing.cacheHits++
        row.compacted = true
        row.checkpointReused = detail.reused
        row.compactionInput = detail.beforeTokens
        row.compactionOutput = detail.afterTokens
        note('TurnSafe', detail.reused ? 'Reused provider checkpoint' : 'Provider compacted history', {
          originalInputTokens: detail.beforeTokens, estimatedInputTokens: detail.afterTokens,
        })
      },
      wireEstimate(estimate, limit, converted) {
        if (!row.history) return
        const { budget, reasoning } = row.history
        const sameEstimate = estimate === budget.estimatedInputTokens
        budget.estimatedInputTokens = estimate
        budget.nearLimit = limit !== null && estimate * 100 >= limit * 85
        budget.blocked = limit !== null && estimate > limit
        if (converted && reasoning) {
          reasoning.kept = 0
          reasoning.olderKept = 0
          reasoning.translated = true
          if (budget.encryptedInputTokens !== undefined) budget.encryptedInputTokens = 0
        }
        if (!sameEstimate && budget.nearLimit) note('TurnSafe', budget.blocked ? 'Input token limit exceeded' : 'Warning · at least 85% of input limit', {
          estimatedInputTokens: estimate, maxInputTokens: limit,
        })
      },
      model(name) {
        row.model = clean(name, provider, token)
      },
      estimates(detail) {
        row.contextEstimate = detail
        changed()
      },
      limitReason() {
        return limitReason
      },
      responseBytes(bytes) {
        if (Number.isSafeInteger(bytes) && bytes > 0) {
          row.replyBytes += bytes
          attemptReplyBytes += bytes
        }
      },
      providerResponse(status) {
        row.providerStatus = Number(status)
        if (attemptNote) attemptNote.providerStatus = row.providerStatus
      },
      providerReport(report) {
        // Several stream events can repeat the same snapshot. Keep only the
        // strongest observation from this attempt, without summing duplicates.
        const current = (row.providerReport ??= {})
        if (reportedEfforts.includes(report.effort)) current.effort = report.effort
        if (report.compaction) current.compaction = true
        if (report.context) current.context = report.context
        if (report.removed != null && report.removed >= (current.removed ?? 0)) {
          // Replace the breakdown with one complete snapshot. Merging maxima
          // per category could make their sum exceed the number removed.
          for (const field of ['removed', 'prefix', 'turnBoundary', 'modelMismatch', 'identityMismatch']) {
            if (report[field] != null) current[field] = report[field]
            else delete current[field]
          }
        }
        changed()
      },
      terminal(event) {
        row.terminalEvent = event
      },
      providerError(code, reason, turns) {
        if (knownProviderCode(code)) {
          row.providerCode = code
          if (attemptNote) attemptNote.providerCode = code
        }
        if (code === 'session_turn_limit_exceeded' && Number.isSafeInteger(turns)) {
          row.reportedTurns = turns
          if (attemptNote) attemptNote.reportedTurns = turns
        }
        if (transportFailures.has(reason) || reason === 'rate_limit_exceeded') row.lastFailureCause = reason
      },
      healthLease(value) {
        lease = value
      },
      usage(detail) {
        if (detail) attemptUsage = detail
      },
      reportedInputTokens(count) {
        if (!Number.isSafeInteger(count) || count < 0 || count === row.reportedInputTokens) return
        row.reportedInputTokens = count
        if (attemptNote) attemptNote.reportedInputTokens = count
        changed()
      },
      archived(success) {
        const budget = row.history.budget
        budget.archiveSaved = success
        budget.archiveFailed = !success
        note('TurnSafe', success ? 'Older folded items archived locally' : 'Local archive write failed', {
          items: budget.evictedItems,
        })
      },
      reserve(body, model, outputReserve, attempts) {
        const held = usage.reserve({ provider, profile, model, input: body, outputReserve, attempts })
        if (held.blocked) {
          limitReason = held.reason
          return false
        }
        hold = held
        row.inputEstimate = held.inputEstimate
        row.contextEstimate = {
          input: held.inputEstimate,
          context: provider.rates.find(rate => rate.model === model)?.context ?? 0,
        }
        row.contextEstimate.percent = row.contextEstimate.context
          ? Math.round((100 * row.contextEstimate.input) / row.contextEstimate.context)
          : null
        row.estimateUsd = held.estimateUsd
        changed()
        return true
      },
      history(detail) {
        const previous = row.history
        if (detail.cacheHit && !previous?.cacheHit) routing.cacheHits++
        row.history = detail
        if (detail.budget?.evictedItems) detail.budget.archiveSaved = false
        if (detail.folded && !previous?.folded) inc('folds')
        if (previous) inc('corrections')
        if (previous && row.contextEstimate) {
          row.contextEstimate.input = detail.estimatedTokens
          row.contextEstimate.percent = detail.contextPercent
        }
        note('TurnSafe', detail.reason, {
          original: detail.original,
          forwarded: detail.forwarded,
          items: detail.folded,
          encryptedKept: detail.reasoning?.kept,
          estimatedTokens: detail.estimatedTokens,
          originalEstimate: detail.originalEstimate,
          context: detail.context,
          contextPercent: detail.contextPercent,
        })
        if (!previous && detail.budget?.initialInputTokens != null)
          note('TurnSafe', 'Adjusted history to fit input limit', {
            initialInputTokens: detail.budget.initialInputTokens,
            estimatedInputTokens: detail.budget.estimatedInputTokens,
            maxInputTokens: detail.budget.maxInputTokens,
          })
        if (detail.budget?.nearLimit) {
          const { blocked, estimatedInputTokens, maxInputTokens } = detail.budget
          note('TurnSafe', blocked ? 'Input token limit exceeded' : 'Warning · at least 85% of input limit', {
            estimatedInputTokens,
            maxInputTokens,
          })
        }
      },
      attempt(bytes, compactEstimate) {
        if (row.tries) saveAttempt()
        row.tries++
        attemptUsage = null
        attemptReplyBytes = 0
        attemptInput = Number.isSafeInteger(bytes) ? Math.ceil(bytes / 4) : (row.inputEstimate ?? 0)
        delete row.providerStatus
        delete row.providerCode
        delete row.reportedTurns
        delete row.reportedInputTokens
        delete row.providerReport
        delete row.lastFailureCause
        row.status = 'Sending'
        inc('attempts')
        note(
          profile.mode === 'turnsafe'
            ? 'TurnSafe'
            : profile.mode === 'relaydesk'
              ? 'RelayDesk'
              : 'Request coordinator',
          'Attempt ' + row.tries
        )
        // Keep one numeric snapshot per attempt. A correction can replace
        // row.history before the preceding attempt's usage is reconciled.
        attemptNote = row.timeline.at(-1)
        if (Number.isSafeInteger(bytes)) {
          row.preparedBytes = bytes
          attemptNote.preparedBytes = bytes
          checkSize(bytes)
        }
        if (compactEstimate !== undefined) {
          attemptNote.estimatedInputTokens = compactEstimate
          attemptNote.maxInputTokens = row.history?.budget?.maxInputTokens ?? null
          attemptNote.compactPrefix = true
        } else if (row.history?.budget) {
          const { originalInputTokens, estimatedInputTokens, encryptedInputTokens, maxInputTokens, evictedItems } =
            row.history.budget
          Object.assign(attemptNote, {
            originalInputTokens,
            estimatedInputTokens,
            encryptedInputTokens,
            maxInputTokens,
            evictedItems,
          })
        }
      },
      retry(cause, delay, detail) {
        row.status = 'Waiting'
        row.lastFailureCause = cause
        inc('retries')
        note(
          ['context', 'compaction', 'reasoning', 'native_compact'].includes(cause) ? 'TurnSafe' : 'RelayDesk',
          detail || cause,
          { delay, cause }
        )
      },
      received() {
        row.firstMs = elapsed()
        row.status = 'Streaming'
        note('Gateway', 'First response')
      },
      finish(status) {
        if (!inflight.delete(row.id)) return
        if (row.tries) saveAttempt()
        row.durationMs = elapsed()
        if (limitReason) status = '429 DAILY LIMIT'
        row.status = status
        if (!row.limitSource && row.history?.budget?.blocked) row.limitSource = 'tokens'
        if (!row.limitSource && row.providerStatus === 413) row.limitSource = 'provider'
        row.outcome = /^2\d\d /.test(status)
          ? 'delivered'
          : status === 'INCOMPLETE'
            ? 'incomplete'
            : status === 'STREAM ERR'
              ? 'interrupted'
              : ['CLIENT GONE', 'STOPPED'].includes(status)
                ? 'cancelled'
                : /^(503 (BUSY|CIRCUIT OPEN)|429 DAILY LIMIT)$/.test(status)
                  ? 'rejected'
                  : 'failed'
        inc(row.outcome)
        if (row.outcome === 'delivered' && ['/v1/responses', '/v1/chat/completions', '/v1/messages', '/v1/models/generateContent'].includes(row.path)) {
          lastInference.delete(provider.account)
          lastInference.set(provider.account, Date.now())
          if (lastInference.size > 256) lastInference.delete(lastInference.keys().next().value)
        }
        if (hold && attempts.length) commitUsage()
        else if (hold) usage.cancel(hold)
        if (lease) {
          const cause = refused(row.providerCode) ? 'refused' : (row.lastFailureCause ?? row.outcome)
          if (
            row.outcome !== 'cancelled' &&
            (row.providerStatus !== undefined || transportFailures.has(cause))
          )
            health.record(
              provider,
              row.outcome === 'delivered' || row.outcome === 'incomplete',
              row.providerStatus ?? 'transport_error',
              row.durationMs,
              cause,
              lease
            )
          else health.abandon(provider, lease)
        }
        if (row.outcome === 'cancelled' && row.terminalEvent)
          note('Gateway', 'Client disconnected after a terminal event was written')
        note('Gateway', status)
        recent.unshift({ row, scope })
        if (recent.length > 250) recent.pop()
        log?.write(row)
      },
    }
  }
  function snapshot(route) {
    const scope = route ? route.profile.id + '\0' + route.provider.account : null
    const rows = items => items.filter(item => !scope || item.scope === scope).map(item => item.row)
    const queue = rows([...inflight.values()].reverse())
    return {
      startedAt,
      now: Date.now(),
      totals: scope ? perProfile.get(scope) || totals() : all,
      inflight: queue.length,
      queue,
      activity: rows(recent),
    }
  }
  function lastDeliveries(routes) {
    const out = Object.create(null)
    for (const { provider } of routes) {
      const stamp = lastInference.get(provider.account)
      if (stamp) out[provider.id] = stamp
    }
    return out
  }
  return { begin, snapshot, lastDeliveries, routingStats: () => ({ ...routing }) }
}

// Broadcast bounded snapshots. Slow viewers skip a frame and catch up later.
export function feed(snapshot) {
  let timer
  const viewers = new Map()
  const frame = () => 'data: ' + JSON.stringify(snapshot()) + '\n\n'
  const flush = () => {
    if (!viewers.size) return
    const data = frame()
    for (const res of viewers.keys()) if (!res.writableNeedDrain && !res.destroyed) res.write(data)
  }
  const ticker = setInterval(flush, 12000).unref()
  return {
    changed() {
      if (!timer && viewers.size)
        timer = setTimeout(() => {
          timer = null
          flush()
        }, 180)
    },
    add(res, expires, ticket) {
      check(viewers.size < 24, 'Too many live viewers.', 503)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' })
      res.write('retry: 2500\n' + frame())
      viewers.set(res, ticket)
      const expire = setTimeout(() => res.end(), Math.max(1, expires - Date.now())).unref()
      res.once('close', () => {
        clearTimeout(expire)
        viewers.delete(res)
      })
    },
    revoke(ticket) {
      for (const [res, id] of viewers)
        if (id === ticket) {
          viewers.delete(res)
          res.end()
        }
    },
    close() {
      clearTimeout(timer)
      clearInterval(ticker)
      for (const res of viewers.keys()) res.end()
      viewers.clear()
    },
  }
}
