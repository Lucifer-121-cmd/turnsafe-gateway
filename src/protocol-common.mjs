// Shared by both the JSON and SSE encoders. Never include request content in
// gateway-generated errors. Provider errors are returned only to the client.
export class ProtocolError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'ProtocolError'
    this.status = status
    this.code = code
  }
}

export function unsupported(what) {
  throw new ProtocolError(400, 'unsupported_parameter', 'Cannot translate ' + what + ' to this API.')
}

export function invalid(what) {
  throw new ProtocolError(400, 'invalid_request_error', 'Invalid ' + what + '.')
}

export function malformed() {
  throw new ProtocolError(502, 'upstream_error', 'Provider returned an invalid or unsupported response.')
}

const anthropicErrors = new Map([
  [400, 'invalid_request_error'], [401, 'authentication_error'], [403, 'permission_error'],
  [404, 'not_found_error'], [413, 'request_too_large'], [429, 'rate_limit_error'], [529, 'overloaded_error'],
])
const googleErrors = new Map([
  [400, 'INVALID_ARGUMENT'], [401, 'UNAUTHENTICATED'], [403, 'PERMISSION_DENIED'],
  [404, 'NOT_FOUND'], [429, 'RESOURCE_EXHAUSTED'], [503, 'UNAVAILABLE'], [504, 'DEADLINE_EXCEEDED'],
])

export function protocolErrorBody(protocol, code, message, status = 502) {
  if (protocol === 'anthropic') {
    const type = anthropicErrors.get(status) ?? (status < 500 ? 'invalid_request_error' : 'api_error')
    return { type: 'error', error: { type, code, message } }
  }
  if (protocol === 'google') {
    const name = googleErrors.get(status) ?? (status < 500 ? 'INVALID_ARGUMENT' : 'INTERNAL')
    return { error: { code: status, status: name, message, reason: code } }
  }
  const type = status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'server_error'
  return { error: { type, code, message } }
}

const errorCodes = new Map([
  ['RESOURCE_EXHAUSTED', [429, 'rate_limit_exceeded']], ['rate_limit_error', [429, 'rate_limit_exceeded']],
  ['rate_limit_exceeded', [429, 'rate_limit_exceeded']], ['INVALID_ARGUMENT', [400, 'invalid_request_error']],
  ['invalid_request_error', [400, 'invalid_request_error']], ['UNAUTHENTICATED', [401, 'invalid_api_key']],
  ['authentication_error', [401, 'invalid_api_key']], ['PERMISSION_DENIED', [403, 'permission_error']],
  ['permission_error', [403, 'permission_error']], ['NOT_FOUND', [404, 'not_found_error']],
  ['not_found_error', [404, 'not_found_error']], ['UNAVAILABLE', [503, 'service_unavailable']],
  ['overloaded_error', [529, 'overloaded_error']], ['DEADLINE_EXCEEDED', [504, 'timeout']],
  ['context_length_exceeded', [400, 'context_length_exceeded']],
  ['invalid_api_key', [401, 'invalid_api_key']], ['model_not_found', [404, 'model_not_found']],
  ['unsupported_parameter', [400, 'unsupported_parameter']], ['unsupported_value', [400, 'unsupported_value']],
  ['unknown_parameter', [400, 'unknown_parameter']], ['invalid_encrypted_content', [400, 'invalid_encrypted_content']],
  ['session_turn_limit_exceeded', [400, 'session_turn_limit_exceeded']],
  ['session_request_limit_exceeded', [400, 'session_request_limit_exceeded']],
  ['insufficient_quota', [429, 'insufficient_quota']], ['request_too_large', [413, 'request_too_large']],
  ['api_error', [500, 'upstream_error']], ['INTERNAL', [500, 'upstream_error']],
  ['server_error', [500, 'server_error']], ['gateway_queue_full', [503, 'gateway_queue_full']],
  ['response.cancelled', [400, 'cancelled']],
])

// Keep access, billing and session refusals final across wrapper formats. A
// gateway may wrap one in a 5xx or a separate retryable outer error. Inspect
// only structured labels, never arbitrary provider text or model output.
const refusalCodes = new Map([
  ['client_not_allowed', 'client_not_allowed'], ['invalid_api_key', 'invalid_api_key'],
  ['authentication_error', 'authentication_error'], ['unauthenticated', 'authentication_error'],
  ['unauthorized', 'authentication_error'], ['permission_denied', 'permission_error'],
  ['permission_error', 'permission_error'], ['forbidden', 'permission_error'],
  ['account_deactivated', 'permission_error'], ['insufficient_quota', 'insufficient_quota'],
  ['quota_exceeded', 'insufficient_quota'], ['billing_hard_limit_reached', 'insufficient_quota'],
  ['credit_balance_too_low', 'insufficient_quota'], ['payment_required', 'insufficient_quota'],
  ['401', 'authentication_error'], ['402', 'insufficient_quota'], ['403', 'permission_error'],
])
export function hardRefusal(data) {
  let first
  for (const error of [data?.response?.error, data?.error, data]) {
    if (!record(error)) continue
    for (const key of [error.code, error.type, error.status, error.status_code, error.reason]) {
      if (typeof key !== 'string' && typeof key !== 'number') continue
      const name = String(key).toLowerCase()
      if (name === 'session_turn_limit_exceeded' || name === 'session_request_limit_exceeded')
        return { code: name, error }
      const code = refusalCodes.get(name)
      if (code) first ??= { code, error }
    }
  }
  return first
}

export function translateError(client, data, status) {
  const candidates = [data?.response?.error, data?.error, data].filter(Boolean)
  const refusal = hardRefusal(data)
  const err = refusal?.error ?? candidates[0]
  const keys = [err?.code, err?.status, err?.type].filter(key => typeof key === 'string' && key !== 'error')
  // The source can wrap a hard refusal in a transient outer code. Translation
  // must not change a permanent rejection into permission to replay a turn.
  const key = refusal?.code ?? keys.find(k => {
    const http = errorCodes.get(k)?.[0]
    return http >= 400 && http < 500 && (http !== 429 || k === 'insufficient_quota')
  }) ?? keys[0]
  const mapped = errorCodes.get(key)
  const number = status >= 400 ? status : Number.isInteger(err?.code) && err.code >= 400 && err.code < 600 ? err.code : mapped?.[0] ?? 502
  const code = mapped?.[1] ?? key ?? refusalCodes.get(String(number)) ??
    (number === 429 ? 'rate_limit_exceeded' : number < 500 ? 'invalid_request_error' : 'upstream_error')
  // A problem-details response can omit message. Only recognize fixed details
  // here, since free text can contain the submitted prompt or a credential.
  const detail = err?.detail ?? data?.detail
  const message = typeof err?.message === 'string' && err.message.trim() ? err.message
    : number === 403 && typeof detail === 'string' && /^authorization failed\.?$/i.test(detail.trim())
      ? 'Authorization failed. Check the provider key and inference access for this model.'
      : number === 403 ? 'The provider denied access (HTTP 403). Check model and inference permissions.'
        : 'The provider rejected the request.'
  const result = protocolErrorBody(client, code, message, number)
  if (typeof err?.param === 'string') result.error.param = err.param
  return result
}

export const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
export const defined = value => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined))
export const pathOnly = url => (url || '').split('?', 1)[0].replace(/\/$/, '')
const google = /^\/v1(?:beta)?\/models\/([\w.-]+):(streamGenerateContent|generateContent)$/
export const googleModel = url => google.exec(pathOnly(url))?.[1]
export const streamRequested = url => google.exec(pathOnly(url))?.[2] === 'streamGenerateContent'
export function detectProtocol(url) {
  switch (pathOnly(url)) {
    case '/v1/responses': return 'responses'
    case '/v1/chat/completions': return 'chat'
    case '/v1/messages': return 'anthropic'
    default: return googleModel(url) ? 'google' : null
  }
}
