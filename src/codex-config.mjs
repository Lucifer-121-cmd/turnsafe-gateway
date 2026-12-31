import { codexFields, codexModel } from '../web/codex-model.js'
import { TOMLParser } from './vendor/toml.cjs'
import { check, InputError } from './storage.mjs'

function codexProvider(base) {
  return {
    name: 'TurnSafe Gateway',
    base_url: base,
    wire_api: 'responses',
    requires_openai_auth: false,
    supports_websockets: false,
    request_max_retries: 0,
    stream_max_retries: 0,
  }
}

export const subagentLimit = profiles => Math.min(...profiles.map(p => p.codexSubagents ?? 0))

const keyParts = node => node.key.keys.map(part => part.name ?? part.value)
const matches = (keys, prefix) => prefix.every((name, i) => keys[i] === name)
const samePath = (a, b) => a.length === b.length && matches(a, b)
const custom = ['model_providers', 'custom']

function parse(text) {
  try {
    // Use source ranges to leave comments, multiline strings, unrelated
    // provider tables and the user's exact formatting in place.
    return new TOMLParser(text).parse().body[0].body
  } catch (error) {
    const line = Number.isInteger(error.lineNumber) ? ' near line ' + error.lineNumber : ''
    throw new InputError('Cannot safely parse Codex TOML' + line + '. Check the file before applying.', 422)
  }
}

export function mergeCodex(text, { base, token, limit, ...settings }) {
  const selection = codexModel([settings])
  check(!selection.error, selection.error, 422)
  const fields = codexFields(selection)
  const nodes = parse(text)
  const tables = nodes.filter(n => n.type === 'TOMLTable')
  const entries = nodes.flatMap(n => n.type === 'TOMLTable'
    ? n.body.map(pair => ({ pair, path: [...n.resolvedKey, ...keyParts(pair)] }))
    : [{ pair: n, path: keyParts(n) }])
  const find = (...path) => entries.find(e => samePath(e.path, path))?.pair
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const edits = []
  const append = []
  const prepend = []
  const edit = (node, data) => edits.push({ start: node.range[0], end: node.range[1], data })
  const unsupported = 'Use ordinary TOML tables for the custom provider, agents and features before applying.'
  for (const key of ['agents', 'features', 'model_providers']) {
    check(!find(key) && !tables.some(t => t.resolvedKey[0] === key && typeof t.resolvedKey[1] === 'number'), unsupported, 422)
  }
  const profile = find('profile')?.value.value
  if (profile) {
    const overrides = (...key) => find('profiles', profile, ...key)?.value.value
    check(!overrides('model_provider') || overrides('model_provider') === 'custom',
      'The selected Codex profile overrides the provider. Review that profile before applying.', 422)
    check(!find('profiles') && !find('profiles', profile) && !find('profiles', profile, 'features'),
      'Use ordinary TOML tables for the active Codex profile before applying.', 422)
    for (const [key, value] of Object.entries(fields))
      check(overrides(key) === undefined || overrides(key) === value,
        'The selected Codex profile overrides ' + key + '. Review that profile before applying.', 422)
    check(!(limit === 0 && overrides('features', 'multi_agent_v2') === true),
      'The selected Codex profile forces multi-agent tools on. Review that profile before applying.', 422)
  }

  function update(section, values) {
    const table = section && tables.find(t => samePath(t.resolvedKey, [section]))
    const dotted = section && !table && entries.some(e => e.path[0] === section && e.pair.parent.type === 'TOMLTopLevelTable')
    const additions = []
    for (const [key, value] of Object.entries(values)) {
      const pair = section ? find(section, key) : find(key)
      if (pair) {
        if (pair.value.value !== value) edit(pair.value, JSON.stringify(value))
      } else additions.push((dotted ? section + '.' : '') + key + ' = ' + JSON.stringify(value))
    }
    if (!additions.length) return
    if (!section || dotted) prepend.push(...additions)
    else if (!table) append.push(['[' + section + ']', ...additions].join(nl))
    else {
      // Insert after the header's line, outside any trailing comment.
      const end = text.indexOf('\n', table.key.range[1])
      const at = end < 0 ? text.length : end + 1
      edits.push({ start: at, end: at, data: (end < 0 ? nl : '') + additions.join(nl) + nl })
    }
  }

  const addModel = !find('model')
  update('', { model_provider: 'custom', ...fields })
  const legacy = find('agents', 'max_threads')
  check(!(legacy && find('agents', 'max_concurrent_threads_per_session')),
    'Codex has two subagent limits. Keep only one of max_threads and max_concurrent_threads_per_session.', 422)
  const field = legacy ? 'max_threads' : 'max_concurrent_threads_per_session'
  update('agents', { enabled: limit > 0, ...(limit > 0 ? { [field]: limit } : {}) })
  // In Codex 0.180 an explicit V2 feature can override agents.enabled.
  update('features', {
    ...(limit === 0 ? { multi_agent_v2: false } : {}),
    ...(find('features', 'multi_agent') ? { multi_agent: limit > 0 } : {}),
  })

  // A previous provider may have custom auth commands, headers or query
  // strings. Never reuse those against a different endpoint.
  const old = tables.filter(t => matches(t.resolvedKey, custom))
  check(!entries.some(e => matches(e.path, custom) && !old.includes(e.pair.parent)), unsupported, 422)
  check(!old.some(t => typeof t.resolvedKey[2] === 'number'), unsupported, 422)
  const block = [
    '[model_providers.custom]',
    ...Object.entries({ ...codexProvider(base), experimental_bearer_token: token })
      .map(([key, value]) => key + ' = ' + JSON.stringify(value)),
  ].join(nl)
  if (old.length) old.forEach((section, i) => edit(section, i === 0 ? block : ''))
  else append.unshift(block)

  let next = text
  for (const { start, end, data } of edits.sort((a, b) => b.start - a.start || b.end - a.end))
    next = next.slice(0, start) + data + next.slice(end)
  if (prepend.length) next = prepend.join(nl) + nl + next
  if (append.length) next += (next ? (next.endsWith('\n') ? nl : nl + nl) : '') + append.join(nl + nl) + nl
  parse(next)
  return { next, replacesCustom: old.length > 0, addModel }
}
