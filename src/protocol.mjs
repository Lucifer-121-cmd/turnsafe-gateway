import {
  ProtocolError, detectProtocol, googleModel, invalid, record, streamRequested, unsupported,
} from './protocol-common.mjs'
import { canonicalizeClient, encodeRequest } from './protocol-input.mjs'
import { translateJson } from './protocol-output.mjs'
import { translateEvents } from './protocol-events.mjs'
import { namespaceTools } from './tool-namespaces.mjs'
import { upstreamProtocol } from '../web/endpoint-routing.js'

export { ProtocolError, detectProtocol, googleModel, protocolErrorBody, streamRequested } from './protocol-common.mjs'
export { canonicalizeClient } from './protocol-input.mjs'

export function protocolHeaders(protocol, apiKey) {
  if (protocol === 'anthropic') return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
  if (protocol === 'google') return { 'x-goog-api-key': apiKey }
  return { authorization: 'Bearer ' + apiKey }
}

// A native request retains its original query encoding and repeated values,
// except client authentication parameters. Never forward a Google API key.
export function withoutKey(url) {
  const at = url.indexOf('?')
  if (at < 0) return url
  const query = url.slice(at + 1).split('&').filter(field => {
    const key = new URLSearchParams(field).keys().next().value?.toLowerCase()
    return !['key', 'api_key', 'access_token'].includes(key)
  }).join('&')
  return url.slice(0, at) + (query ? '?' + query : '')
}
function apiPath(protocol, model, stream) {
  if (protocol === 'google') {
    if (typeof model !== 'string' || !/^[\w.-]+$/.test(model) || /^\.{1,2}$/.test(model)) invalid('Google model ID')
    return '/v1/models/' + model + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent')
  }
  if (protocol === 'chat') return '/v1/chat/completions'
  if (protocol === 'responses') return '/v1/responses'
  if (protocol === 'anthropic') return '/v1/messages'
  unsupported('this provider protocol')
}

export { upstreamProtocol }

export function prepareProtocol({ url, body, model, provider, stream, source }) {
  const client = detectProtocol(url)
  if (!client) throw new ProtocolError(400, 'invalid_request_error', 'Unknown inference endpoint.')
  source ??= client
  const upstream = upstreamProtocol(provider, client)
  if (!upstream) unsupported('this client endpoint')
  const translated = upstream !== client
  model ??= googleModel(url) ?? body?.model ?? provider.model
  stream = streamRequested(url) || (stream ?? body?.stream === true)
  const path = !translated && client !== 'google' ? withoutKey(url) : apiPath(upstream, model, stream)
  let request = body, bindings, webSearchOmitted = false
  // After folding a Messages/Google request the source may already have the
  // Responses shape. Still run its target encoder to validate provider-only
  // options before a translated request is sent.
  if (source !== upstream || translated) {
    let canonical = canonicalizeClient({ body, url, model, stream, source })
    // Codex can advertise optional hosted search alongside local functions.
    // Never turn a required tool choice into a plain text request.
    if (provider.translateAll && client === 'responses' && translated &&
        (canonical.tool_choice == null || canonical.tool_choice === 'auto') &&
        Array.isArray(canonical.tools) && canonical.tools.some(tool => tool?.type === 'web_search')) {
      const tools = canonical.tools.filter(tool => tool?.type !== 'web_search')
      if (tools.length) {
        canonical = { ...canonical, tools }
        webSearchOmitted = true
      }
    }
    const scoped = client === 'responses' && translated ? namespaceTools(canonical) : { body: canonical }
    bindings = scoped.functions
    request = encodeRequest({ ...scoped.body, model, stream }, upstream)
  } else if (upstream !== 'google' && record(body) && model && model !== body.model) {
    request = { ...body, model }
  }
  return {
    client, upstream, url: path, body: request, translated, webSearchOmitted,
    headers: protocolHeaders(upstream, provider.apiKey), stream, model,
    json: (data, status) => translated ? translateJson(client, upstream, model, data, status, bindings) : data,
    events: (readable, onUpstreamUsage, onUpstreamReport) => translated
      ? translateEvents(client, upstream, model, readable, onUpstreamUsage, bindings, onUpstreamReport)
      : readable,
  }
}
