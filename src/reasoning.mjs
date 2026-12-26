import { encryptedReasoning, getTurnList } from './session-adapter.cjs'

// Only known labels may enter diagnostics. Never capture reasoning text or
// infer an effort setting from the token count, model name or request history.
const effortLevels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export function effortLevel(data) {
  const raw = data?.reasoning?.effort ?? data?.reasoning_effort
  if (typeof raw !== 'string' || raw.length > 24) return
  const value = raw.trim().toLowerCase()
  if (effortLevels.has(value)) return value
}

// Only counters leave the request. In particular, never send provider item
// IDs, raw transformation lists or encrypted_content to the activity feed.
export function reasoningCounts(body) {
  let encrypted = 0,
    checkpoints = 0
  for (const item of getTurnList(body)) {
    if (encryptedReasoning(item)) encrypted++
    if (item?.type === 'compaction') checkpoints++
  }
  return { encrypted, checkpoints }
}

// A response may report removals in several SSE snapshots. Each snapshot is
// cumulative. An empty list is different from a missing report. Neither
// establishes whether the model actually used any particular reasoning.
export function providerReport(response) {
  const transformations = response?.input_transformations
  const report = {}
  const context = response?.reasoning?.context
  if (context === 'current_turn' || context === 'all_turns') report.context = context
  if (Array.isArray(transformations)) {
    let removed = 0,
      prefix = 0,
      other = 0
    for (const entry of transformations) {
      if (entry?.type !== 'reasoning' || entry.action !== 'removed') {
        other++
        continue
      }
      removed++
      if (entry.reason === 'prefix_mismatch') prefix++
      if (entry.reason === 'turn_boundary') report.turnBoundary = (report.turnBoundary ?? 0) + 1
      if (entry.reason === 'model_mismatch') report.modelMismatch = (report.modelMismatch ?? 0) + 1
      if (entry.reason === 'organization_mismatch' || entry.reason === 'end_user_mismatch')
        report.identityMismatch = (report.identityMismatch ?? 0) + 1
    }
    if (!other || removed) Object.assign(report, { removed, prefix })
  }
  if (Array.isArray(response?.output) && response.output.some(item => item?.type === 'compaction'))
    report.compaction = true
  return Object.keys(report).length ? report : undefined
}

// Never act on the provider's prose. A narrowly identified compatibility
// rejection may allow one change to a gateway-supplied field before output.
export function compatibilityError(error) {
  if (!error || typeof error !== 'object') return
  const code = error.code ?? error.type
  const param = error.param
  if (
    typeof param === 'string' &&
    param.length <= 128 &&
    ['unsupported_parameter', 'unknown_parameter', 'invalid_request_error', 'unsupported_value'].includes(
      code
    ) &&
    /^context_management(?:\[0\]|\.0)?(?:\.(?:type|compact_threshold))?$/.test(param)
  )
    return { cause: 'compaction' }
  if (
    code === 'invalid_encrypted_content' &&
    (param == null || param === 'input' || param === 'encrypted_content')
  )
    return { cause: 'reasoning' }
  if (typeof param !== 'string' || param.length > 128) return
  const match = /^input(?:\[(\d{1,9})\]|\.(\d{1,9}))(\.encrypted_content)?$/.exec(param)
  if (
    match &&
    (code === 'invalid_encrypted_content' ||
      (match[3] && ['unsupported_parameter', 'unknown_parameter', 'invalid_request_error'].includes(code)))
  )
    return { cause: 'reasoning', index: Number(match[1] ?? match[2]) }
}
