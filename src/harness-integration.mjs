import fs from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { check, InputError, newToken, same } from './storage.mjs'
import { TOMLParser } from './vendor/toml.cjs'
import { parseDocument, stringify as stringifyYaml } from 'yaml'
import { upstreamProtocol } from '../web/endpoint-routing.js'
import { validModel } from '../web/codex-model.js'

const maxBytes = 2 * 1024 * 1024
const hash = text => createHash('sha256').update(text).digest('hex')
const unsafe = 'Use a configuration directory and file that the gateway process can access.'
const apps = {
  claude: { name: 'Claude Code', protocol: 'anthropic', relative: ['.claude', 'settings.json'], type: 'json' },
  'claude-desktop': { name: 'Claude Desktop', protocol: 'anthropic', type: 'claude-desktop' },
  gemini: { name: 'Gemini CLI', protocol: 'google', relative: ['.gemini', '.env'], type: 'env' },
  opencode: { name: 'OpenCode', protocol: 'chat', relative: ['.config', 'opencode', 'opencode.json'], type: 'opencode' },
  openclaw: { name: 'OpenClaw', protocol: 'chat', relative: ['.openclaw', 'openclaw.json'], type: 'openclaw' },
  hermes: { name: 'Hermes', protocol: 'chat', relative: ['.hermes', 'config.yaml'], type: 'hermes' },
  pi: { name: 'Pi', protocol: 'chat', relative: ['.pi', 'agent', 'models.json'], type: 'pi' },
  mcode: { name: 'MiniMax Code', protocol: 'chat', relative: ['.minimax', 'config.yaml'], type: 'mcode' },
  kimi: { name: 'Kimi Code', protocol: 'chat', relative: ['.kimi-code', 'config.toml'], type: 'kimi' },
  dsh: { name: 'DeepSeek Harness', protocol: 'chat', relative: ['.dsh', 'profiles', 'web', 'cordis.patch.yml'], type: 'dsh' },
  agy: { name: 'Antigravity', protocol: 'google', relative: ['.gemini', 'config', 'config.json'], type: 'agy' },
  omp: { name: 'Oh My Pi', protocol: 'chat', relative: ['.omp', 'agent', 'models.yml'], type: 'omp' },
  workbuddy: { name: 'WorkBuddy', protocol: 'chat', relative: ['.workbuddy', 'models.json'], type: 'model-list' },
  codebuddy: { name: 'CodeBuddy CLI', protocol: 'chat', relative: ['.codebuddy', 'models.json'], type: 'model-list' },
  copilot: { name: 'GitHub Copilot CLI', protocol: 'chat', relative: ['.copilot', 'providers.json'], type: 'copilot' },
  zcode: { name: 'ZCode', protocol: 'chat', relative: ['.zcode', 'v2', 'provider_config.json'], type: 'zcode' },
  qoder: { name: 'Qoder CLI', protocol: 'chat', relative: ['.qoder', 'settings.json'], type: 'qoder' },
  stepcode: { name: 'Step Code', protocol: 'chat', relative: ['.stepcode', 'models.json'], type: 'stepcode' },
  grokbuild: { name: 'Grok Build', protocol: 'responses', relative: ['.grok', 'config.toml'], type: 'grok' },
}

function resolveSymlinkTarget(file) {
  const maxHops = 40
  let current = resolve(file)
  for (let i = 0; i < maxHops; i++) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!info?.isSymbolicLink()) return current
    const target = fs.readlinkSync(current)
    current = isAbsolute(target) ? target : resolve(dirname(current), target)
  }
  throw new InputError('Harness configuration contains too many symbolic links.', 422)
}

function ensureDirectory(path) {
  fs.mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = fs.statSync(path, { throwIfNoEntry: false })
  check(stat?.isDirectory(), unsafe, 422)
}

function readText(file) {
  const target = resolveSymlinkTarget(file)
  const stat = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return null
  check(stat.isFile() && stat.size <= maxBytes, unsafe, 422)
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const after = fs.fstatSync(fd)
    check(stat.dev === after.dev && stat.ino === after.ino, unsafe, 422)
    const bytes = fs.readFileSync(fd)
    const text = bytes.toString('utf8')
    check(Buffer.from(text).equals(bytes), 'Configuration must be UTF-8.', 422)
    return text
  } finally {
    fs.closeSync(fd)
  }
}

function writeNew(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } catch (error) {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(file) } catch {}
    throw error
  }
  fs.closeSync(fd)
}

function commit(file, before, after, home) {
  const target = resolveSymlinkTarget(file)
  const dir = dirname(target)
  ensureDirectory(dir)
  const temp = join(dir, '.turnsafe-' + randomUUID() + '.tmp')
  const backup = before === null ? null : file + '.turnsafe-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID().slice(0, 8) + '.bak'
  writeNew(temp, after)
  try {
    check(readText(file) === before, 'Configuration changed while you were reviewing it. Preview again.', 412)
    if (backup) writeNew(backup, before)
    check(readText(file) === before, 'Configuration changed while you were reviewing it. Preview again.', 412)
    fs.renameSync(temp, target)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
  return backup
}

function commitMany(files, home) {
  const committed = []
  try {
    for (const item of files) {
      const backup = commit(item.file, item.before, item.after, home)
      committed.push({ ...item, backup })
    }
    return committed
  } catch (error) {
    for (const item of committed.reverse()) {
      try {
        const current = readText(item.file)
        if (current !== null && hash(current) === hash(item.after)) {
          if (item.before === null) {
            try { fs.unlinkSync(resolveSymlinkTarget(item.file)) } catch {}
          } else {
            commit(item.file, current, item.before, home)
          }
        }
      } catch {}
    }
    throw error
  }
}

function stripJsonComments(text) {
  let out = ''
  let quote = ''
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (quote) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"') { quote = ch; out += ch; continue }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      out += ' '
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function parseJson(text, file, jsonc = false) {
  if (text === null || text.trim() === '') return {}
  try {
    const value = JSON.parse(jsonc ? stripJsonComments(text) : text)
    check(value && typeof value === 'object' && !Array.isArray(value), 'Configuration root must be an object.', 422)
    return value
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError('Cannot safely read ' + file + '. Fix its JSON syntax before applying.', 422)
  }
}

function envValue(value) {
  return '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n') + '"'
}

function patchEnv(before, fields) {
  const replaced = new Set(Object.keys(fields))
  const lines = (before ?? '').split(/\r?\n/)
  const kept = lines.filter(line => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    return !match || !replaced.has(match[1])
  })
  while (kept.length && kept.at(-1) === '') kept.pop()
  if (kept.length) kept.push('')
  for (const [key, value] of Object.entries(fields)) kept.push(key + '=' + envValue(value))
  return kept.join('\n') + '\n'
}

function parseYamlAny(text, file) {
  const doc = parseDocument(text ?? '', { prettyErrors: false })
  check(!doc.errors.length, 'Cannot safely read ' + file + '. Fix its YAML syntax before applying.', 422)
  return doc.toJS({ maxAliasCount: 1000 }) ?? {}
}

function parseYaml(text, file) {
  const value = parseYamlAny(text, file)
  check(value && typeof value === 'object' && !Array.isArray(value), 'Configuration root must be a YAML object.', 422)
  return value
}

function stringifyYamlConfig(value) {
  return stringifyYaml(value, { lineWidth: 0, indentSeq: false })
}

function tomlPath(node) {
  return (node.key?.keys ?? []).map(part => part.name ?? part.value)
}

function tomlTables(text) {
  try {
    const body = new TOMLParser(text ?? '').parse().body[0]?.body ?? []
    return {
      nodes: body,
      tables: body.filter(node => node.type === 'TOMLTable'),
      pairs: body.flatMap(node => node.type === 'TOMLTable'
        ? node.body.map(pair => ({ pair, path: [...node.resolvedKey, ...tomlPath(pair)] }))
        : [{ pair: node, path: tomlPath(node) }]),
    }
  } catch {
    throw new InputError('Cannot safely read TOML configuration. Fix its syntax before applying.', 422)
  }
}

function tomlKey(part) {
  return /^[A-Za-z0-9_-]+$/.test(part) ? part : JSON.stringify(part)
}

function tomlHeader(path) {
  return '[' + path.map(tomlKey).join('.') + ']'
}

function tomlValue(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return JSON.stringify(value)
}

function mergeToml(text, { tables: wantedTables, top = {} }) {
  const { tables, pairs } = tomlTables(text)
  const edits = []
  const appended = []
  const isPath = (a, b) => a.length === b.length && a.every((part, i) => part === b[i])
  const isDescendant = (a, b) => a.length >= b.length && b.every((part, i) => part === a[i])

  for (const [path, values] of Object.entries(wantedTables)) {
    const wanted = path.split('\u0000')
    const matches = tables.filter(table => isDescendant(table.resolvedKey, wanted))
    check(matches.length <= 1 || matches.every(table => table.resolvedKey.length > wanted.length),
      'TOML contains duplicate managed table ' + tomlHeader(wanted) + '.', 422)
    const first = matches[0]
    const tableStart = first?.range[0]
    const last = matches.at(-1)
    const lastIndex = last ? tables.indexOf(last) : -1
    const nextTable = lastIndex >= 0
      ? tables.slice(lastIndex + 1).find(table => !isDescendant(table.resolvedKey, wanted))
      : null
    const tableEnd = nextTable?.range[0] ?? (last?.parent?.range?.[1] ?? text.length)
    const body = [tomlHeader(wanted), ...Object.entries(values).map(([key, value]) => key + ' = ' + tomlValue(value))].join('\n') + '\n'
    if (first) edits.push({ start: tableStart, end: tableEnd, data: body })
    else appended.push(body)
  }

  for (const [key, value] of Object.entries(top)) {
    const row = pairs.find(entry => isPath(entry.path, [key]))
    if (row) edits.push({ start: row.pair.value.range[0], end: row.pair.value.range[1], data: tomlValue(value) })
    else {
      const firstTable = tables[0]
      if (firstTable) edits.push({ start: firstTable.range[0], end: firstTable.range[0], data: key + ' = ' + tomlValue(value) + '\n\n' })
      else appended.unshift(key + ' = ' + tomlValue(value) + '\n')
    }
  }

  let next = text ?? ''
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) next = next.slice(0, edit.start) + edit.data + next.slice(edit.end)
  if (appended.length) {
    next = next.replace(/[ \t\r\n]+$/, '')
    next += (next ? '\n\n' : '') + appended.join('\n')
  }
  try { new TOMLParser(next).parse() }
  catch { throw new InputError('The proposed TOML configuration is invalid. No changes were written.', 422) }
  return next.endsWith('\n') ? next : next + '\n'
}

function removeTomlTables(text, predicate) {
  const { tables } = tomlTables(text)
  const remove = tables.filter(predicate)
  if (!remove.length) return text
  const edits = []
  for (const table of remove) {
    const index = tables.indexOf(table)
    const next = tables.slice(index + 1).find(candidate => !candidate.resolvedKey.slice(0, table.resolvedKey.length).every((part, i) => part === table.resolvedKey[i]))
    edits.push({ start: table.range[0], end: next?.range[0] ?? text.length })
  }
  let next = text
  for (const edit of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + next.slice(edit.end)
  return next
}

function managedModelId(model) {
  return String(model).trim()
}

function configuredPath(raw, fallback) {
  return raw && String(raw).trim() ? (isAbsolute(raw) ? raw : resolve(raw)) : fallback
}

function mergeGrok(text, { model, key, base, contextWindow }) {
  let nodes
  try { nodes = new TOMLParser(text).parse().body[0].body }
  catch { throw new InputError('Cannot safely parse Grok Build TOML. Check the file before applying.', 422) }
  const tables = nodes.filter(node => node.type === 'TOMLTable')
  const pairs = nodes.flatMap(node => node.type === 'TOMLTable'
    ? node.body.map(pair => ({ pair, path: [...node.resolvedKey, ...(pair.key.keys ?? []).map(part => part.name ?? part.value)] }))
    : [{ pair: node, path: (node.key.keys ?? []).map(part => part.name ?? part.value) }])
  const get = path => pairs.find(row => row.path.length === path.length && path.every((part, i) => row.path[i] === part))?.pair
  const modelTable = tables.find(table => table.resolvedKey.length === 2 && table.resolvedKey[0] === 'model' && table.resolvedKey[1] === 'turnsafe')
  const modelsTable = tables.find(table => table.resolvedKey.length === 1 && table.resolvedKey[0] === 'models')
  check(!pairs.some(row => row.path.length === 1 && ['model', 'models'].includes(row.path[0])),
    'Grok Build uses an inline model table. Convert it to ordinary TOML tables before applying.', 422)
  if (modelTable) {
    const marker = modelTable.body.find(pair => (pair.key.keys ?? []).some(part => (part.name ?? part.value) === 'name'))
    check(marker?.value?.value === 'TurnSafe Gateway', 'Grok Build already has a model named turnsafe. Rename it before applying.', 409)
  }
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const edits = []
  const appended = []
  const setTable = (table, path, values) => {
    const additions = []
    for (const [keyName, value] of Object.entries(values)) {
      const pair = get([...path, keyName])
      if (pair) {
        if (pair.value.value !== value) edits.push({ start: pair.value.range[0], end: pair.value.range[1], data: JSON.stringify(value) })
      } else additions.push(keyName + ' = ' + JSON.stringify(value))
    }
    if (!additions.length) return
    if (!table) {
      appended.push('[' + path.map(part => JSON.stringify(part)).join('.') + ']', ...additions)
      return
    }
    const end = text.indexOf('\n', table.key.range[1])
    const at = end < 0 ? text.length : end + 1
    edits.push({ start: at, end: at, data: (end < 0 ? nl : '') + additions.join(nl) + nl })
  }
  setTable(modelsTable, ['models'], { default: 'turnsafe' })
  setTable(modelTable, ['model', 'turnsafe'], {
    model, name: 'TurnSafe Gateway', base_url: base, api_key: key,
    api_backend: 'responses', context_window: contextWindow,
  })
  let next = text
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) next = next.slice(0, edit.start) + edit.data + next.slice(edit.end)
  if (appended.length) next += (next && !next.endsWith('\n') ? nl + nl : next ? nl : '') + appended.join(nl) + nl
  try { new TOMLParser(next).parse() }
  catch { throw new InputError('The proposed Grok Build TOML is invalid. No changes were written.', 422) }
  return next
}

function plan(appId, file, before, { model, key, base, origin, contextWindow }) {
  const app = apps[appId]
  if (app.type === 'grok') return mergeGrok(before ?? '', { model, key, base, contextWindow })
  if (app.type === 'env') {
    return patchEnv(before, {
      GEMINI_API_KEY: key,
      GOOGLE_GEMINI_BASE_URL: origin,
      GEMINI_MODEL: model,
    })
  }
  if (['hermes', 'mcode', 'omp', 'dsh'].includes(app.type)) {
    if (app.type === 'dsh') {
      const value = parseYamlAny(before, file)
      check(Array.isArray(value), 'DeepSeek Harness configuration must be a YAML sequence.', 422)
      const entry = value.find(row => row && row.id === 'llm-pi-ai') ?? { id: 'llm-pi-ai', config: {} }
      check(!entry.config || typeof entry.config === 'object', 'Invalid DeepSeek Harness llm-pi-ai configuration.', 422)
      entry.config = entry.config && typeof entry.config === 'object' ? entry.config : {}
      entry.config.providers = entry.config.providers && typeof entry.config.providers === 'object' ? entry.config.providers : {}
      entry.config.providers.turnsafe = {
        api: 'openai-completions',
        options: { baseURL: base, apiKey: key },
        models: [{ id: model, contextWindow, maxTokens: 8192 }],
      }
      if (!value.includes(entry)) value.push(entry)
      return stringifyYamlConfig(value)
    }
    const value = parseYaml(before, file)
    if (app.type === 'hermes') {
      const providers = Array.isArray(value.custom_providers) ? value.custom_providers : []
      const managed = providers.find(row => row?.name === 'TurnSafe Gateway' || row?.name === 'turnsafe-gateway')
      const next = {
        ...(managed && typeof managed === 'object' ? managed : {}),
        name: 'TurnSafe Gateway', base_url: base, api_key: key,
        models: { [model]: { supports_tools: true } },
      }
      if (managed) providers[providers.indexOf(managed)] = next
      else providers.push(next)
      value.custom_providers = providers
      value.model = { ...(value.model && typeof value.model === 'object' ? value.model : {}),
        default: model, provider: 'TurnSafe Gateway', baseUrl: base,
        contextLength: contextWindow, maxTokens: 8192 }
    } else if (app.type === 'mcode') {
      value.custom_provider = value.custom_provider && typeof value.custom_provider === 'object' ? value.custom_provider : {}
      value.custom_provider['turnsafe-gateway'] = {
        ...(value.custom_provider['turnsafe-gateway'] && typeof value.custom_provider['turnsafe-gateway'] === 'object' ? value.custom_provider['turnsafe-gateway'] : {}),
        name: 'TurnSafe Gateway', kind: 'custom', enabled: true, api: 'openai-completions',
        options: { baseURL: base, apiKey: key }, models: { [model]: {} },
      }
      value.defaultModel = 'custom_provider:turnsafe-gateway/' + model
    } else if (app.type === 'omp') {
      value.providers = value.providers && typeof value.providers === 'object' ? value.providers : {}
      value.providers.turnsafe = {
        ...(value.providers.turnsafe && typeof value.providers.turnsafe === 'object' ? value.providers.turnsafe : {}),
        baseUrl: base, apiKey: key, api: 'openai-completions',
        models: [{ id: model, name: model, contextWindow, maxTokens: 8192 }],
      }
    }
    return stringifyYamlConfig(value)
  }
  if (app.type === 'kimi') {
    const cleaned = removeTomlTables(before ?? '', table => {
      if (table.resolvedKey[0] !== 'models' || !table.resolvedKey[1]?.startsWith('turnsafe/')) return false
      return table.body.some(pair => tomlPath(pair).length === 1 && tomlPath(pair)[0] === 'provider' && pair.value?.value === 'turnsafe')
    })
    return mergeToml(cleaned, {
      top: { default_model: 'turnsafe/' + managedModelId(model) },
      tables: {
        ['providers\u0000turnsafe']: { type: 'openai', base_url: base, api_key: key },
        ['models\u0000turnsafe/' + managedModelId(model)]: { provider: 'turnsafe', model, max_context_size: contextWindow },
      },
    })
  }
  const value = parseJson(before, file, ['opencode', 'openclaw', 'zcode', 'qoder', 'stepcode', 'agy'].includes(app.type))
  if (app.type === 'json') {
    value.env = { ...(value.env && typeof value.env === 'object' && !Array.isArray(value.env) ? value.env : {}),
      ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: key, ANTHROPIC_MODEL: model }
  } else if (app.type === 'opencode') {
    value.provider = value.provider && typeof value.provider === 'object' ? value.provider : {}
    const previous = value.provider.turnsafe
    check(!previous || previous.name === 'TurnSafe Gateway', 'OpenCode already has a provider named turnsafe. Rename it before applying.', 409)
    value.provider.turnsafe = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      name: 'TurnSafe Gateway', npm: '@ai-sdk/openai-compatible',
      options: { ...(previous?.options && typeof previous.options === 'object' ? previous.options : {}), baseURL: base, apiKey: key },
      models: { [model]: { ...(previous?.models?.[model] ?? {}), name: model } },
    }
    value.model = 'turnsafe/' + model
  } else if (app.type === 'pi') {
    value.providers = value.providers && typeof value.providers === 'object' ? value.providers : {}
    const previous = value.providers.turnsafe
    check(!previous || previous.name === 'TurnSafe Gateway' || previous.vendor === 'TurnSafe Gateway', 'Pi already has a provider named turnsafe. Rename it before applying.', 409)
    value.providers.turnsafe = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      name: 'TurnSafe Gateway', baseUrl: base, apiKey: key, api: 'openai-completions',
      models: [{ id: model, name: model, contextWindow, maxTokens: 8192 }],
    }
  } else if (app.type === 'openclaw') {
    value.models = value.models && typeof value.models === 'object' ? value.models : {}
    value.models.mode ??= 'merge'
    value.models.providers = value.models.providers && typeof value.models.providers === 'object' ? value.models.providers : {}
    const previous = value.models.providers.turnsafe
    check(!previous || previous.name === 'TurnSafe Gateway' || previous.vendor === 'TurnSafe Gateway', 'OpenClaw already has a provider named turnsafe. Rename it before applying.', 409)
    value.models.providers.turnsafe = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      name: 'TurnSafe Gateway', baseUrl: base, apiKey: key, api: 'openai-completions',
      models: [{ id: model, name: model, contextWindow }],
    }
    value.agents = value.agents && typeof value.agents === 'object' ? value.agents : {}
    value.agents.defaults = value.agents.defaults && typeof value.agents.defaults === 'object' ? value.agents.defaults : {}
    value.agents.defaults.model = { ...(value.agents.defaults.model && typeof value.agents.defaults.model === 'object' ? value.agents.defaults.model : {}), primary: 'turnsafe/' + model }
  } else if (app.type === 'agy') {
    value.gateway = { ...(value.gateway && typeof value.gateway === 'object' ? value.gateway : {}),
      enabled: true, url: origin, apiKey: key, wireProtocol: 'genai' }
    value.models = { ...(value.models && typeof value.models === 'object' ? value.models : {}),
      defaultModelId: model,
      list: [{ modelId: model, displayName: model, maxTokens: contextWindow, maxOutputTokens: 8192, supportsThinking: true }] }
  } else if (app.type === 'model-list') {
    const id = 'turnsafe-' + model
    value.models = Array.isArray(value.models) ? value.models : []
    value.models = value.models.filter(row => row?.vendor !== 'TurnSafe Gateway')
    const existing = value.models.findIndex(row => row && row.id === id)
    check(existing < 0 || value.models[existing]?.vendor === 'TurnSafe Gateway' || value.models[existing]?.name?.startsWith('TurnSafe Gateway'),
      'A ' + app.name + ' model already uses the TurnSafe model identifier. Rename that entry before applying.', 409)
    const next = {
      ...(existing >= 0 && value.models[existing] && typeof value.models[existing] === 'object' ? value.models[existing] : {}),
      id, name: 'TurnSafe Gateway · ' + model, vendor: 'TurnSafe Gateway',
      url: base + '/chat/completions', apiKey: key, supportsToolCall: true,
    }
    if (existing >= 0) value.models[existing] = next
    else value.models.push(next)
    value.availableModels = Array.isArray(value.availableModels) ? value.availableModels.filter(modelId => !String(modelId).startsWith('turnsafe-')) : []
    if (!value.availableModels.includes(id)) value.availableModels.push(id)
  } else if (app.type === 'copilot') {
    value.providers = Array.isArray(value.providers) ? value.providers : []
    value.models = Array.isArray(value.models) ? value.models : []
    const provider = 'turnsafe-gateway'
    value.models = value.models.filter(row => !(row?.provider === provider && (row?.name?.startsWith('TurnSafe Gateway') || row?.id?.startsWith(provider + '/'))))
    const providerIndex = value.providers.findIndex(row => row?.name === provider)
    const modelId = provider + '/' + model
    const modelIndex = value.models.findIndex(row => row?.id === modelId || (row?.provider === provider && row?.modelId === model))
    const providerValue = { ...(providerIndex >= 0 && value.providers[providerIndex] && typeof value.providers[providerIndex] === 'object' ? value.providers[providerIndex] : {}),
      name: provider, type: 'openai', wireApi: 'completions', baseUrl: base, apiKey: key }
    const modelValue = { ...(modelIndex >= 0 && value.models[modelIndex] && typeof value.models[modelIndex] === 'object' ? value.models[modelIndex] : {}),
      id: modelId, provider, modelId: model, name: 'TurnSafe Gateway · ' + model }
    if (providerIndex >= 0) value.providers[providerIndex] = providerValue
    else value.providers.push(providerValue)
    if (modelIndex >= 0) value.models[modelIndex] = modelValue
    else value.models.push(modelValue)
  } else if (app.type === 'zcode') {
    value.schemaVersion ??= 1
    value.config = value.config && typeof value.config === 'object' ? value.config : {}
    value.config.modelConfigRules ??= { providerModelRules: [], manualProviderModelRules: [] }
    value.config.providerConfigRules = value.config.providerConfigRules && typeof value.config.providerConfigRules === 'object' ? value.config.providerConfigRules : {}
    value.config.providerConfigRules.providerRules = Array.isArray(value.config.providerConfigRules.providerRules) ? value.config.providerConfigRules.providerRules : []
    const rules = value.config.providerConfigRules.providerRules
    const rule = {
      providerId: 'turnsafe-gateway', providerName: 'TurnSafe Gateway',
      config: { group: 'standard-personal', access: { type: 'api-key', apiKey: key }, personalModelIds: [model], modelOrder: [model],
        api: { type: 'openai-chat-completions', baseUrl: base } },
    }
    const index = rules.findIndex(row => row?.providerId === 'turnsafe-gateway')
    check(index < 0 || rules[index]?.providerName === 'TurnSafe Gateway', 'ZCode already has a provider named turnsafe-gateway. Rename it before applying.', 409)
    if (index >= 0) rules[index] = { ...(rules[index] && typeof rules[index] === 'object' ? rules[index] : {}), ...rule, config: { ...(rules[index]?.config ?? {}), ...rule.config } }
    else rules.push(rule)
  } else if (app.type === 'qoder') {
    value.providers = value.providers && typeof value.providers === 'object' ? value.providers : {}
    check(!value.providers['turnsafe-gateway'] || value.providers['turnsafe-gateway']?.displayName === 'TurnSafe Gateway',
      'Qoder already has a provider named turnsafe-gateway. Rename it before applying.', 409)
    value.providers['turnsafe-gateway'] = {
      ...(value.providers['turnsafe-gateway'] && typeof value.providers['turnsafe-gateway'] === 'object' ? value.providers['turnsafe-gateway'] : {}),
      displayName: 'TurnSafe Gateway', type: 'openai-compatible', protocol: 'openai', authType: 'bearer',
      baseUrl: base, apiKey: key, model,
      models: [{ model, contextWindow, maxOutputTokens: 8192, capabilities: { tools: true } }],
    }
    value.model = { ...(value.model && typeof value.model === 'object' ? value.model : {}), name: 'turnsafe-gateway/' + model }
  } else if (app.type === 'stepcode') {
    value.providers = value.providers && typeof value.providers === 'object' ? value.providers : {}
    check(!value.providers.turnsafe || value.providers.turnsafe?.name === 'TurnSafe Gateway',
      'Step Code already has a provider named turnsafe. Rename it before applying.', 409)
    value.providers.turnsafe = {
      ...(value.providers.turnsafe && typeof value.providers.turnsafe === 'object' ? value.providers.turnsafe : {}),
      name: 'TurnSafe Gateway', baseUrl: base, apiKey: key, api: 'openai-completions',
      models: [{ id: model, name: model, contextWindow, maxTokens: 8192 }],
    }
  }
  return JSON.stringify(value, null, 2) + '\n'
}

function pathFor(appId, home, env) {
  const app = apps[appId]
  if (appId === 'claude') {
    return join(configuredPath(env.CLAUDE_CONFIG_DIR, join(home, '.claude')), 'settings.json')
  }
  if (appId === 'claude-desktop') {
    const root = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
    return {
      normal: join(root, 'Claude', 'claude_desktop_config.json'),
      threep: join(root, 'Claude-3p', 'claude_desktop_config.json'),
      profile: join(root, 'Claude-3p', 'configLibrary', '00000000-0000-4000-8000-000000157210.json'),
      meta: join(root, 'Claude-3p', 'configLibrary', '_meta.json'),
    }
  }
  if (appId === 'workbuddy') {
    const configured = env.WORKBUDDY_CONFIG_DIR || env.WORKBUDDY_AI_CONFIG_DIR
    return join(configuredPath(configured, join(home, '.workbuddy')), 'models.json')
  }
  if (appId === 'codebuddy') {
    return join(configuredPath(env.CODEBUDDY_CONFIG_DIR, join(home, '.codebuddy')), 'models.json')
  }
  if (appId === 'copilot') {
    return configuredPath(
      env.COPILOT_PROVIDERS_CONFIG,
      join(configuredPath(env.COPILOT_HOME, join(home, '.copilot')), 'providers.json'),
    )
  }
  if (appId === 'mcode') {
    const configured = env.MINIMAX_DATA_DIR || env.MAVIS_DATA_DIR
    return join(configuredPath(configured, join(home, '.minimax')), 'config.yaml')
  }
  if (appId === 'kimi') {
    return join(configuredPath(env.KIMI_CODE_HOME, join(home, '.kimi-code')), 'config.toml')
  }
  if (appId === 'dsh') {
    const root = configuredPath(env.DSH_HOME, join(home, '.dsh'))
    return join(root, 'profiles', 'web', 'cordis.patch.yml')
  }
  if (appId === 'stepcode') {
    const agent = env.STEP_CODING_AGENT_DIR && String(env.STEP_CODING_AGENT_DIR).trim()
    const root = agent
      ? dirname(configuredPath(agent, join(home, '.stepcode', 'agent')))
      : env.STEPCODE_CONFIG_DIR
        ? join(home, String(env.STEPCODE_CONFIG_DIR).trim().replace(/^[/\\]+/, ''))
        : join(home, '.stepcode')
    return join(root, 'models.json')
  }
  if (appId === 'qoder') {
    const configured = env.QODER_CONFIG_DIR || env.QODERCN_CONFIG_DIR
    return join(configuredPath(configured, join(home, '.qoder')), 'settings.json')
  }
  if (appId === 'omp') {
    const configured = env.PI_CODING_AGENT_DIR
      ? configuredPath(env.PI_CODING_AGENT_DIR, join(home, '.omp', 'agent'))
      : join(home, env.PI_CONFIG_DIR || '.omp', ...(env.OMP_PROFILE || env.PI_PROFILE ? ['profiles', env.OMP_PROFILE || env.PI_PROFILE, 'agent'] : ['agent']))
    for (const name of ['models.yml', 'models.yaml']) if (fs.existsSync(join(configured, name))) return join(configured, name)
    return join(configured, 'models.yml')
  }
  if (appId === 'grokbuild') return join(configuredPath(env.GROK_HOME, join(home, '.grok')), 'config.toml')
  if (appId === 'openclaw') {
    return configuredPath(
      env.OPENCLAW_CONFIG_PATH,
      join(configuredPath(env.OPENCLAW_STATE_DIR, join(home, '.openclaw')), 'openclaw.json'),
    )
  }
  if (appId === 'opencode') {
    const root = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
    const dir = join(root, 'opencode')
    for (const name of ['opencode.jsonc', 'opencode.json']) if (fs.existsSync(join(dir, name))) return join(dir, name)
    return join(dir, 'opencode.json')
  }
  if (appId === 'pi' && env.PI_CODING_AGENT_DIR && String(env.PI_CODING_AGENT_DIR).trim())
    return join(configuredPath(env.PI_CODING_AGENT_DIR, join(home, '.pi', 'agent')), 'models.json')
  return join(home, ...app.relative)
}

function planClaudeDesktop(file, before, { model, key, base }) {
  const value = parseJson(before, file)
  value.coworkEgressAllowedHosts = Array.isArray(value.coworkEgressAllowedHosts) ? value.coworkEgressAllowedHosts : ['*']
  value.disableDeploymentModeChooser = true
  value.inferenceGatewayApiKey = key
  value.inferenceGatewayAuthScheme = 'bearer'
  value.inferenceGatewayBaseUrl = base
  value.inferenceProvider = 'gateway'
  value.inferenceModels = [{ name: model, supports1m: true, prefer1m: true }]
  return JSON.stringify(value, null, 2) + '\n'
}

function planClaudeDesktopMeta(file, before) {
  const value = parseJson(before, file)
  value.entries = Array.isArray(value.entries) ? value.entries : []
  const id = '00000000-0000-4000-8000-000000157210'
  const row = value.entries.find(entry => entry?.id === id)
  if (row) row.name = 'TurnSafe Gateway'
  else value.entries.push({ id, name: 'TurnSafe Gateway' })
  value.appliedId = id
  return JSON.stringify(value, null, 2) + '\n'
}

function planStepCodeConfig(file, before, model) {
  return mergeToml(before ?? '', { top: { defaultProvider: 'turnsafe', defaultModel: model }, tables: {} })
}

function dshRoot(home, env) {
  return configuredPath(env.DSH_HOME, join(home, '.dsh'))
}

function targetFiles(appId, home, env, details) {
  const spec = pathFor(appId, home, env)
  if (appId === 'claude-desktop') {
    return Object.entries(spec).map(([kind, file]) => ({
      file,
      before: readText(file),
      after: kind === 'normal' || kind === 'threep'
        ? JSON.stringify({ ...(parseJson(readText(file), file)), deploymentMode: '3p' }, null, 2) + '\n'
        : kind === 'profile'
          ? planClaudeDesktop(file, readText(file), details)
          : planClaudeDesktopMeta(file, readText(file)),
    }))
  }
  if (appId === 'dsh') {
    const root = dshRoot(home, env)
    const names = ['web', 'desktop', ...['headless', 'acp'].filter(name => fs.existsSync(join(root, 'profiles', name, 'cordis.patch.yml')))]
    return names.map(name => {
      const file = join(root, 'profiles', name, 'cordis.patch.yml')
      const before = readText(file)
      return { file, before, after: plan(appId, file, before ?? '[]\n', details) }
    })
  }
  const file = spec
  const before = readText(file)
  if (appId === 'stepcode') {
    const root = dirname(file)
    const config = join(root, 'config.toml')
    const configBefore = readText(config)
    return [
      { file, before, after: plan(appId, file, before, details) },
      { file: config, before: configBefore, after: planStepCodeConfig(config, configBefore, details.model) },
    ]
  }
  return [{ file, before, after: plan(appId, file, before, details) }]
}

function resolveTarget(registry, appId, input, home, endpoint) {
  const app = apps[appId]
  check(app, 'Choose a supported harness.', 422)
  const cfg = registry.view()
  check(cfg.revision === input.revision, 'Settings changed. Refresh and try again.', 409)
  const key = cfg.keys.find(row => row.id === input.keyId)
  check(key && !key.revoked && !key.readOnly, 'Choose an active managed local API key.')
  check(cfg.running, 'Resume forwarding before connecting a harness.')
  const ids = key.profileId || cfg.routing.mode === 'manual' ? [key.profileId || cfg.activeId] : cfg.routing.members.map(row => row.profileId)
  const routes = registry.routes().filter(({ profile, provider }) => ids.includes(profile.id) && provider.enabled && upstreamProtocol(provider, app.protocol))
  check(routes.length, app.name + ' needs ' + app.protocol + ' enabled on an eligible route.', 422)
  const model = routes[0]?.provider.model
  check(validModel(model) && routes.every(row => row.provider.model === model), 'Choose one valid shared model across this key’s eligible providers, or use a pinned key.', 422)
  const contextWindow = Math.min(...routes.map(row => row.provider.codexContextWindow ?? 1_000_000))
  const token = registry.edit('reveal', { id: key.id, revision: input.revision }).token
  const origin = new URL(endpoint).origin
  const base = appId === 'claude-desktop' ? origin + '/claude-desktop' : app.protocol === 'google' || app.protocol === 'anthropic' ? origin : origin + '/v1'
  const details = { model, key: token, base, origin, contextWindow }
  const files = targetFiles(appId, home, process.env, details)
  check(files.every(item => Buffer.byteLength(item.after) <= maxBytes), 'Updated harness configuration exceeds 2 MiB.', 422)
  return { app, appId, file: files[0].file, before: files[0].before, after: files[0].after, files, base, origin, model, keyName: key.name, token }
}

export function harnessIntegration(home = homedir(), registry, endpoint) {
  home = resolve(home)
  const homeInfo = fs.statSync(home, { throwIfNoEntry: false })
  check(!homeInfo || homeInfo.isDirectory(), unsafe, 422)
  const pending = new Map()
  const appsList = Object.entries(apps).map(([id, app]) => ({ id, name: app.name, protocol: app.protocol }))
  function remember(ticket, action, data) {
    for (const [key, value] of pending) if (value.expires <= Date.now()) pending.delete(key)
    if (pending.size >= 64) pending.delete(pending.keys().next().value)
    const receipt = newToken()
    pending.set(ticket + action, { ...data, receipt, expires: Date.now() + 10 * 60 * 1000 })
    return receipt
  }
  function run(action, input, ticket) {
    check(['harness-preview', 'harness-apply', 'harness-undo'].includes(action), 'Unknown harness operation.', 404)
    const receiptKey = ticket + action
    const prior = pending.get(receiptKey)
    if (action !== 'harness-preview') {
      check(prior && prior.expires > Date.now() && same(prior.receipt, input.receipt), 'This confirmation expired. Review the changes again.', 412)
      pending.delete(receiptKey)
      if (action === 'harness-undo') {
        const files = prior.files ?? [{ file: prior.file, applied: prior.applied, original: prior.original, backup: prior.backup, before: prior.before }]
        for (const item of files) {
          const current = readText(item.file)
          check(current !== null && hash(current) === item.applied, 'The harness configuration changed after TurnSafe applied it. Leave those changes in place and preview again.', 412)
          if (item.before === null) continue
          const saved = item.backup ? readText(item.backup) : null
          check(saved !== null && hash(saved) === item.original, 'The backup has changed or is unavailable.', 412)
        }
        const restored = []
        for (const item of files.reverse()) {
          const current = readText(item.file)
          if (item.before === null) {
            try { fs.unlinkSync(resolveSymlinkTarget(item.file)) } catch (error) { if (error.code !== 'ENOENT') throw error }
            restored.push({ file: item.file, backup: null })
          } else {
            const saved = readText(item.backup)
            restored.push({ file: item.file, backup: commit(item.file, current, saved, home) })
          }
        }
        return { restored: true, backup: restored.find(item => item.backup)?.backup ?? null }
      }
      check(prior.appId === input.appId && prior.keyId === input.keyId && prior.revision === input.revision, 'Settings changed. Preview again.', 412)
    }
    const target = resolveTarget(registry, input.appId, input, home, endpoint())
    if (action === 'harness-preview') {
      return {
        appId: target.appId, app: target.app.name, file: target.file, model: target.model,
        base: target.base, origin: target.origin, exists: target.files.some(item => item.before !== null),
        changed: target.files.some(item => item.after !== item.before),
        files: target.files.map(item => ({ file: item.file, exists: item.before !== null, changed: item.after !== item.before })),
        receipt: target.files.every(item => item.after === item.before) ? null : remember(ticket, 'harness-apply', {
          appId: input.appId, keyId: input.keyId, revision: input.revision,
          file: target.file,
          files: target.files.map(item => ({
            file: item.file, before: item.before === null ? null : hash(item.before), after: hash(item.after), next: item.after,
          })),
        }),
      }
    }
    check(action === 'harness-apply' && prior.file === target.file && prior.files?.length === target.files.length &&
      prior.files.every((item, index) => item.file === target.files[index].file && item.before === (target.files[index].before === null ? null : hash(target.files[index].before)) && item.after === hash(target.files[index].after)),
      'Configuration changed while you were reviewing it. Preview again.', 412)
    const committed = commitMany(target.files, home)
    const backups = committed.filter(item => item.backup).map(item => item.backup)
    return { applied: true, backup: backups[0] ?? null, undo: remember(ticket, 'harness-undo', {
      file: target.file,
      files: committed.map(item => ({ file: item.file, before: item.before, backup: item.backup, original: item.before === null ? null : hash(item.before), applied: hash(item.after) })),
    }) }
  }
  return {
    apps: appsList,
    run(action, input, ticket) {
      try { return run(action, input, ticket) }
      catch (error) {
        if (error instanceof InputError) throw error
        throw new InputError('Cannot safely update the harness configuration. Check its file, directory permissions and available space.', 500)
      }
    },
  }
}
