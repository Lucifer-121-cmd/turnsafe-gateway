import { reportedEfforts } from './gateway-settings.js'

// Build a portable report from the Activity view, never from the registry
// or disk logs. Keep explicit field lists so new metadata stays private by default.
const allowed = (value, choices) => (choices.includes(value) ? value : undefined)
const providerCodes = [
  'client_not_allowed',
  'session_turn_limit_exceeded',
  'session_request_limit_exceeded',
  'invalid_api_key',
  'permission_error',
  'authentication_error',
  'rate_limit_error',
  'overloaded_error',
  'invalid_request_error',
  'invalid_encrypted_content',
  'unknown_parameter',
  'unsupported_value',
  'unsupported_parameter',
  'context_length_exceeded',
  'insufficient_quota',
  'rate_limit_exceeded',
  'model_not_found',
  'gateway_queue_full',
  'server_error',
  'upstream_error',
]
const causes = [
  'context',
  'compaction',
  'reasoning',
  'gateway_queue_full',
  'rate_limit_exceeded',
  'upstream_5xx',
  'network',
  'model',
  'native_compact',
  'timeout',
  'stream',
]
const historyReasons = [
  'incremental',
  'compaction trigger',
  'standalone',
  'lossless',
  'compact',
  'unchanged',
  'shorter context',
]
const fallbacks = [
  'reasoning-budget',
  'threshold-size',
  'threshold-rejected',
  'reasoning-size',
  'reasoning-item',
  'reasoning-context',
  'reasoning-rejected',
]

function fields(row, names) {
  const result = {}
  for (const key of names.split(' ')) {
    const value = row?.[key]
    if (Number.isFinite(value) || typeof value === 'boolean' || value === null) result[key] = value
  }
  return result
}

// Only retain fixed event types and numbers. Free-form status text, provider
// errors, user-defined fields and model identifiers are never copied through.
function timelineEntry(note) {
  const attempt = typeof note.event === 'string' && /^Attempt [1-8]$/.test(note.event)
  const cause = allowed(note.cause, causes)
  const event = attempt
    ? note.event
    : cause
      ? 'Retry'
      : allowed(note.event, [
          ...historyReasons,
          'Accepted',
          'Queued for provider slot',
          'Provider slot acquired',
          'Failover to approved provider',
          'Protocol translated',
          'Optional web search omitted',
          'Model fallback',
          'Reused provider checkpoint',
          'Provider compacted history',
          'First response',
          'Adjusted history to fit input limit',
          'Older folded items archived locally',
          'Local archive write failed',
          'Input token limit exceeded',
          'Upload exceeds byte limit',
          'Prepared request exceeds byte limit',
          'Warning · at least 85% of request size limit',
          'Warning · at least 85% of input limit',
          'Provider usage reconciled',
          'Usage estimated',
          'Usage estimated · provider acceptance unknown',
          'Client disconnected after a terminal event was written',
        ])
  if (!event) return
  return {
    event,
    cause,
    engine: allowed(note.engine, ['Gateway', 'RelayDesk', 'TurnSafe', 'Request coordinator']),
    providerCode: allowed(note.providerCode, providerCodes),
    ...fields(
      note,
      'ms delay position queueWaitMs original forwarded items compactPrefix encryptedKept providerStatus reportedTurns initialInputTokens originalInputTokens estimatedInputTokens encryptedInputTokens maxInputTokens evictedItems reportedInputTokens input output unknownAttempts preparedBytes'
    ),
  }
}
function historyDetails(h, session) {
  if (!h) return
  const r = h.reasoning
  return {
    session,
    reason: allowed(h.reason, historyReasons),
    foldStrategy: allowed(h.foldStrategy, ['classic', 'windowed', 'maximal']),
    ...fields(
      h,
      'original forwarded folded keepTurns retainTurns foldCache cachedItems cacheHit protectedGroups effectiveKeepTurns standaloneFolding incremental sessionFolds sessionRequests context contextPercent'
    ),
    structured: fields(h.structured, 'replies toolCalls toolResults reasoning toolLists'),
    budget: fields(
      h.budget,
      'initialInputTokens originalInputTokens estimatedInputTokens encryptedInputTokens maxInputTokens evictedItems nearLimit blocked archiveSaved archiveFailed'
    ),
    audit:
      h.audit &&
      fields(
        h.audit,
        'replies toolCalls toolResults userMessages reasoning otherItems encryptedOmitted encryptedWithoutSummary summariesKept mediaKept mediaOmitted textParts textKept shortenedItems shortenedArchives fallbackItems'
      ),
    reasoning: r && {
      policy: allowed(r.policy, ['auto', 'stable', 'summaries', 'unchanged']),
      fallbacks: r.fallbacks?.filter(value => fallbacks.includes(value)),
      ...fields(r, 'received kept olderKept olderSummaries checkpoints threshold clientManaged'),
    },
  }
}
function aliases(label) {
  const seen = new Map()
  return value => {
    if (!value) return
    if (!seen.has(value)) seen.set(value, label + '-' + (seen.size + 1))
    return seen.get(value)
  }
}

export function activityReport(rows, { gatewayVersion, snapshotAt, frozen, exportedAt }) {
  const provider = aliases('provider'),
    profile = aliases('profile'),
    model = aliases('model'),
    session = aliases('session')
  const requests = rows.map((row, index) => {
    const status = typeof row.status === 'string' ? row.status : ''
    const httpStatus = /^\d{3} /.test(status) ? Number(status.slice(0, 3)) : undefined
    const report = row.providerReport
    const usage = row.usage
    return {
      request: index + 1,
      ...fields(
        row,
        'time revision tries firstMs durationMs replyBytes providerStatus reportedTurns reportedInputTokens compacted checkpointReused compactionInput compactionOutput translated modelFallback requestBytes preparedBytes maxBodyBytes partialUpload nearBodyLimit'
      ),
      limitSource: allowed(row.limitSource, ['upload', 'prepared', 'tokens', 'provider']),
      provider: provider(row.providerId),
      failoverFrom: provider(row.failoverFrom),
      clientProtocol: allowed(row.clientProtocol, ['responses', 'chat', 'anthropic', 'google']),
      upstreamProtocol: allowed(row.upstreamProtocol, ['responses', 'chat', 'anthropic', 'google']),
      reasoningEffort: allowed(row.reasoningEffort, reportedEfforts),
      profile: profile(row.profileId),
      model: model(row.model),
      mode: allowed(row.mode, ['relaydesk', 'turnsafe', 'combined']),
      path: allowed(row.path, [
        '/v1/responses',
        '/v1/chat/completions',
        '/v1/responses/compact',
        '/v1/models',
        '/v1/other',
        '/v1/messages',
        '/v1/models/generateContent',
      ]),
      outcome: allowed(row.outcome, [
        'active',
        'delivered',
        'failed',
        'incomplete',
        'interrupted',
        'cancelled',
        'rejected',
      ]),
      httpStatus,
      status: allowed(status, [
        'Reading',
        'Sending',
        'Streaming',
        'Waiting',
        'INCOMPLETE',
        'UPSTREAM ERR',
        'STREAM ERR',
        'RELAY ERR',
        'CLIENT GONE',
        'STOPPED',
        '503 BUSY',
        '503 CIRCUIT OPEN',
        '429 DAILY LIMIT',
      ]),
      providerCode: allowed(row.providerCode, providerCodes),
      lastFailureCause: allowed(row.lastFailureCause, causes),
      terminalEvent: allowed(row.terminalEvent, [
        'response.completed',
        'response.incomplete',
        'response.done',
        'finish_reason',
        'finishReason',
        'message_stop',
        'blockReason',
        '[DONE]',
      ]),
      providerReport: report && {
        effort: allowed(report.effort, reportedEfforts),
        ...fields(report, 'removed prefix turnBoundary modelMismatch identityMismatch compaction'),
        context: allowed(report.context, ['current_turn', 'all_turns']),
      },
      usage: usage && {
        source: allowed(usage.source, ['provider', 'estimate', 'mixed']),
        ...fields(usage, 'input output unknownAttempts'),
      },
      history: historyDetails(row.history, session(row.history?.session)),
      timeline: row.timeline.map(timelineEntry).filter(Boolean),
    }
  })
  return {
    format: 'turnsafe-activity-v1',
    gatewayVersion,
    exportedAt: new Date(exportedAt).toISOString(),
    snapshotAt: new Date(snapshotAt).toISOString(),
    frozen,
    requestCount: requests.length,
    requests,
  }
}
