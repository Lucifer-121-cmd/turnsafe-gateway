// Responses exposes namespaces, while the target function APIs have a single
// name. Map only explicit function declarations in this request. Neither a
// provider string nor a prefix alone confers membership in a client namespace.
import { createHash } from 'node:crypto'
import { record, invalid, unsupported, defined } from './protocol-common.mjs'

const checkName = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s)
const key = (namespace, name) => JSON.stringify([namespace, name])
function aliasFor(namespace, name) {
  const suffix = createHash('sha256').update(key(namespace, name)).digest('hex').slice(0, 16)
  return 'ns_' + (namespace + '__' + name).slice(0, 44) + '_' + suffix
}

export function namespaceTools(body) {
  if (!Array.isArray(body?.tools) || !body.tools.some(t => t?.type === 'namespace')) {
    if (body?.tool_choice?.namespace || (Array.isArray(body?.input) && body.input.some(item =>
      item?.type === 'function_call' && item.namespace))) unsupported('undeclared function namespace')
    return { body }
  }
  const reserved = new Set(body.tools.filter(t => t?.type === 'function').map(t => t.name))
  const aliases = new Map()
  const functions = new Map()
  const namespaces = new Set()
  const tools = []
  for (const tool of body.tools) {
    if (tool?.type !== 'namespace') {
      tools.push(tool)
      continue
    }
    if (!checkName(tool.name) || namespaces.has(tool.name) || !Array.isArray(tool.tools) || !tool.tools.length ||
        (tool.description != null && typeof tool.description !== 'string')) invalid('tool namespace')
    if (Object.keys(tool).some(k => !['type', 'name', 'description', 'tools'].includes(k)))
      unsupported('provider-specific namespace options')
    namespaces.add(tool.name)
    for (const fn of tool.tools) {
      if (!record(fn) || fn.type !== 'function' || fn.namespace) unsupported('non-function namespace members')
      if (!checkName(fn.name) || (fn.description != null && typeof fn.description !== 'string')) invalid('namespace member')
      const alias = aliasFor(tool.name, fn.name)
      if (reserved.has(alias) || functions.has(alias)) invalid('a duplicate tool name')
      aliases.set(key(tool.name, fn.name), alias)
      functions.set(alias, { name: fn.name, namespace: tool.name })
      const description = [tool.description, fn.description].filter(Boolean).join('\n\n') || undefined
      tools.push(defined({ ...fn, name: alias, description }))
    }
  }
  function rewrite(item) {
    if (!item?.namespace) return item
    const name = aliases.get(key(item.namespace, item.name))
    if (!name) unsupported('undeclared function namespace')
    const { namespace, ...rest } = item
    return { ...rest, name }
  }
  const normalized = { ...body, tools }
  if (body.tool_choice?.namespace) normalized.tool_choice = rewrite(body.tool_choice)
  if (Array.isArray(body.input)) normalized.input = body.input.map(i => i?.type === 'function_call' ? rewrite(i) : i)
  return { body: normalized, functions }
}
