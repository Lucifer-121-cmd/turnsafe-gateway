import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

// Reuse existing provider profiles, client keys and saved port after the rename.
export const defaultDir = () =>
  path.resolve(process.env.GATEWAY_DATA_DIR || path.join(os.homedir(), '.unified-gateway'))
export const newToken = () => randomBytes(24).toString('hex')
export function same(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a),
    y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
export class InputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}
export function check(ok, message, status) {
  if (!ok) throw new InputError(message, status)
}
export function int(value, label, min, max) {
  check(
    Number.isSafeInteger(value) && value >= min && value <= max,
    `${label} must be an integer from ${min} to ${max}.`
  )
  return value
}
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = fs.lstatSync(dir)
  check(info.isDirectory(), 'The data directory must be a private, ordinary directory.')
  if (process.platform !== 'win32') {
    check(!(info.mode & 0o077), 'Use a dedicated data directory with permissions 0700.')
  }
}
export function privateRead(file, maxBytes = 8 * 1024 * 1024) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes, 'Invalid or oversized local file.')
    if (process.platform !== 'win32') check(!(stat.mode & 0o077), `Use mode 0600 for ${path.basename(file)}.`)
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}
// A complete revision must be durable before the running gateway publishes it.
export function atomicWrite(file, text) {
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, text)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, file)
  } catch (error) {
    try {
      fs.unlinkSync(temp)
    } catch {}
    throw error
  }
}
export function adminSecret(dir) {
  const file = path.join(dir, 'portal.key')
  try {
    const key = privateRead(file, 1024).trim()
    check(/^[0-9a-f]{48}$/.test(key), 'Invalid portal.key. Restore your private key file.')
    return key
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    const key = newToken()
    fs.writeFileSync(file, key + '\n', { mode: 0o600, flag: 'wx' })
    return key
  }
}
// Acquire after binding so a conflicting port can still be resolved interactively.
export function acquireWriter(dir) {
  const file = path.join(dir, 'gateway.lock')
  const ticket = process.pid + ' ' + randomUUID()
  try {
    fs.writeFileSync(file, ticket, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new InputError(
      'This data directory is locked. Stop the other gateway or use --data-dir with a different directory. After a crash, confirm the old PID is gone before removing gateway.lock.'
    )
  }
  return () => {
    try {
      if (privateRead(file) === ticket) fs.unlinkSync(file)
    } catch {}
  }
}
