import fs from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { check, InputError, newToken, same } from './storage.mjs'
import { supportsPath } from './routing.mjs'
import { codexModel } from '../web/codex-model.js'
import { mergeCodex, subagentLimit } from './codex-config.mjs'

const maxBytes = 2 * 1024 * 1024
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const stale = 'Codex settings changed. Review the changes again before applying.'
const pathError = 'Use a Codex directory and file that the gateway process can access.'

function checkHome(home) {
  check(isAbsolute(home) && home === resolve(home), 'Use an absolute, normalized CODEX_HOME path.')
  const info = fs.statSync(home, { throwIfNoEntry: false })
  if (info) check(info.isDirectory(), pathError, 422)
  return !!info
}

// Match CC Switch's live-file behavior. The configured path can be a symlink,
// and the link itself must remain in place after an atomic replacement.
function resolveSymlinkTarget(file) {
  const maxHops = 40
  let current = resolve(file)
  for (let i = 0; i < maxHops; i++) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!info?.isSymbolicLink()) return current
    const target = fs.readlinkSync(current)
    current = isAbsolute(target) ? target : resolve(dirname(current), target)
  }
  throw new InputError('Codex configuration contains too many symbolic links.', 422)
}

function read(file) {
  const target = resolveSymlinkTarget(file)
  const info = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile(), pathError, 422)
  check(info.size <= maxBytes, 'Codex configuration exceeds 2 MiB.', 422)
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const after = fs.fstatSync(fd)
    check(info.dev === after.dev && info.ino === after.ino, pathError, 422)
    const bytes = fs.readFileSync(fd)
    const text = bytes.toString('utf8')
    check(Buffer.from(text).equals(bytes) && !text.startsWith('\uFEFF'), 'Use UTF-8 without a BOM for config.toml.', 422)
    return text
  } finally {
    fs.closeSync(fd)
  }
}

function writeNew(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, text)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    try { fs.unlinkSync(file) } catch {}
    throw error
  }
}

function replace(home, before, after) {
  if (!checkHome(home)) fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const file = join(home, 'config.toml')
  const target = resolveSymlinkTarget(file)
  const directory = dirname(target)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temp = join(directory, '.turnsafe-' + randomUUID() + '.tmp')
  const backup = before === null ? null : 'config.toml.turnsafe-' + new Date().toISOString().replaceAll(':', '-') +
    '-' + randomUUID().slice(0, 8) + '.bak'
  writeNew(temp, after)
  try {
    check(read(file) === before, stale, 412)
    if (backup) writeNew(join(home, backup), before)
    // Codex may save its own settings while the confirmation is open.
    check(checkHome(home) && read(file) === before, stale, 412)
    fs.renameSync(temp, target)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
  return backup
}

function target(registry, keyId, revision) {
  const cfg = registry.view()
  check(cfg.revision === revision, 'Settings changed. Refresh and try again.', 409)
  const key = cfg.keys.find(k => k.id === keyId)
  check(key && !key.revoked && !key.readOnly, 'Choose an active managed local API key.')
  check(cfg.running, 'Resume forwarding before connecting Codex.')
  const ids = key.profileId || cfg.routing.mode === 'manual'
    ? [key.profileId || cfg.activeId] : cfg.routing.members.map(m => m.profileId)
  const routes = registry.routes().filter(({ profile, provider }) =>
    ids.includes(profile.id) && provider.enabled && supportsPath(provider, '/v1/responses'))
  check(routes.length, 'Choose a route with Responses enabled.')
  const selection = codexModel(routes.map(r => r.provider))
  check(!selection.error, selection.error, 422)
  return {
    token: registry.edit('reveal', { id: key.id, revision }).token,
    ...selection,
    limit: subagentLimit(routes.map(r => r.profile)),
  }
}

// Only the server chooses the path, URL, key and TOML. Opaque receipts are
// local to the unlocked portal session. Never send file contents to the UI.
export function codexIntegration(home, registry, endpoint) {
  home = resolve(home)
  const file = join(home, 'config.toml')
  const receipts = new Map()
  function remember(ticket, data) {
    if (receipts.size >= 64) receipts.delete(receipts.keys().next().value)
    const receipt = newToken()
    receipts.set(ticket + data.action, { ...data, receipt, expires: Date.now() + 10 * 60 * 1000 })
    return receipt
  }

  function run(action, input, ticket) {
    checkHome(home)
    const before = read(file)
    const pending = receipts.get(ticket + action)
    if (action !== 'codex-preview') {
      check(pending && pending.expires > Date.now() && pending.action === action && same(pending.receipt, input.receipt),
        'This confirmation expired. Review the changes again.', 412)
      receipts.delete(ticket + action)
      check(pending.before === (before === null ? null : hash(before)), stale, 412)
      if (action === 'codex-undo') {
        const saved = read(join(home, pending.backup))
        check(saved !== null && hash(saved) === pending.original, 'The backup has changed or is unavailable.', 412)
        return { restored: true, backup: replace(home, before, saved) }
      }
      check(pending.keyId === input.keyId && pending.revision === input.revision, stale, 412)
    }

    const base = endpoint()
    const options = target(registry, input.keyId, input.revision)
    const { next, replacesCustom, addModel } = mergeCodex(before ?? '', { ...options, base })
    check(Buffer.byteLength(next) <= maxBytes, 'Updated Codex configuration exceeds 2 MiB.', 422)
    if (action === 'codex-preview') {
      return {
        file, base, limit: options.limit, addsModel: addModel ? options.model : null,
        model: options.model, codexContextWindow: options.codexContextWindow, codexAutoCompact: options.codexAutoCompact,
        exists: before !== null, replacesCustom, changed: next !== before,
        receipt: next === before ? null : remember(ticket, {
          action: 'codex-apply', revision: input.revision, keyId: input.keyId,
          before: before === null ? null : hash(before), after: hash(next),
        }),
      }
    }
    check(action === 'codex-apply' && pending.after === hash(next), stale, 412)
    const backup = replace(home, before, next)
    receipts.delete(ticket + 'codex-undo')
    return {
      applied: true, backup,
      undo: backup && remember(ticket, { action: 'codex-undo', backup, original: hash(before), before: hash(next) }),
    }
  }

  return (action, input, ticket) => {
    try {
      return run(action, input, ticket)
    } catch (error) {
      if (error instanceof InputError) throw error
      throw new InputError('Cannot access Codex settings. Check the directory, file permissions and available space.', 500)
    }
  }
}
