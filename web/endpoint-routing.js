// The dashboard, router and encoder must agree before a local key can send a request.
export const clientFormats = {
  responses: { title: 'Responses', path: '/v1/responses', client: 'Codex', protocol: 'responses' },
  'chat/completions': { title: 'Chat Completions', path: '/v1/chat/completions', protocol: 'chat' },
  messages: { title: 'Messages', path: '/v1/messages', client: 'Claude Code', protocol: 'anthropic' },
  google: { title: 'Google', path: '/v1beta/models/<model>:generateContent', client: 'Google', protocol: 'google' },
}
const protocols = new Set(Object.values(clientFormats).map(format => format.protocol))
const openAI = ['responses', 'chat/completions']

export function upstreamProtocol(provider, client) {
  if (!provider || !protocols.has(client)) return null
  const { protocol = 'native', endpoints = openAI, translateAll = false } = provider
  if (!Array.isArray(endpoints) || !endpoints.length) return null
  const isOpenAI = client === 'responses' || client === 'chat'
  const direct = isOpenAI && endpoints.includes(client === 'chat' ? 'chat/completions' : 'responses')
  // RC4 stored incoming OpenAI permissions. Keep them until the owner opts in.
  if (protocol !== 'native') {
    if (!protocols.has(protocol) || (isOpenAI && !direct && !translateAll)) return null
    return protocol
  }
  if (direct) return client
  if (!translateAll) return null
  // With both native APIs available, prefer Responses for non-OpenAI clients.
  if (endpoints.includes('responses')) return 'responses'
  return endpoints.includes('chat/completions') ? 'chat' : null
}

export const supportsCompaction = provider =>
  provider?.nativeCompact === true && upstreamProtocol(provider, 'responses') === 'responses'
