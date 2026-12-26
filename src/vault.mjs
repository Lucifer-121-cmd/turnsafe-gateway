// Optional Linux Secret Service protection and portable configuration backups.
// The keyring is only accessed by explicit configuration/startup commands.
// Neither provider nor client credentials are passed in process arguments.
import fs from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { atomicWrite, check, InputError, newToken, privateRead } from './storage.mjs'

// Keep the original authenticated formats and Secret Service lookup attributes across rebrands.
const VAULT = 'unified-gateway/keyring/v1'
const BACKUP = 'unified-gateway/backup/v1'
const limit = 16 * 1024 * 1024
const badSecret = 'Cannot open the protected file. Check its integrity and the unlock key or passphrase.'

function seal(data, key, format, ref) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(JSON.stringify([format, ref])))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
  return {
    format,
    ref,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  }
}
function unseal(envelope, key) {
  try {
    const { format, ref, nonce, tag, data } = envelope
    const iv = Buffer.from(nonce, 'base64')
    const auth = Buffer.from(tag, 'base64')
    if (iv.length !== 12 || auth.length !== 16) throw Error()
    const cipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(JSON.stringify([format, ref])))
    cipher.setAuthTag(auth)
    return JSON.parse(
      Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString('utf8')
    )
  } catch {
    throw new InputError(badSecret)
  }
}

function secretService(operation, ref, value) {
  check(process.platform === 'linux', 'Keyring protection requires Linux Secret Service and secret-tool.')
  const args = [operation]
  if (operation === 'store') args.push('--label=TurnSafe Gateway · local configuration')
  args.push('application', 'unified-gateway', 'vault', ref)
  const result = spawnSync('secret-tool', args, {
    input: value ?? '',
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 4096,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  check(
    result.status === 0 && !result.error,
    'Keyring unavailable. Install secret-tool and unlock your desktop keyring. No plaintext fallback was used.'
  )
  return result.stdout.trim()
}

function getKey(ref, service) {
  check(typeof ref === 'string' && /^[a-f0-9-]{36}$/.test(ref), 'Invalid vault identifier.')
  const raw = service('lookup', ref)
  check(typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw), 'Keyring item is missing or invalid.')
  return Buffer.from(raw, 'hex')
}

export function readRegistryFile(file, service = secretService) {
  const stored = JSON.parse(privateRead(file, limit))
  if (stored?.format !== VAULT) return { config: stored }
  const key = getKey(stored.ref, service)
  const decoded = unseal(stored, key)
  check(/^[0-9a-f]{48}$/.test(decoded?.admin), 'Invalid portal key in protected registry.')
  return { config: decoded.config, vault: { key, ref: stored.ref, admin: decoded.admin } }
}

export function saveRegistryFile(file, config, vault) {
  const value = vault ? seal({ config, admin: vault.admin }, vault.key, VAULT, vault.ref) : config
  const serialized = JSON.stringify(value, null, 2) + '\n'
  check(Buffer.byteLength(serialized) <= limit, 'Configuration exceeds the 16 MiB file limit.')
  atomicWrite(file, serialized)
}

// The CLI owns the writer lock. Do not remove the old administrator key
// until the entire registry has been replaced with a protected revision.
export function protectRegistry(dir, config, service = secretService) {
  const ref = randomUUID()
  const key = randomBytes(32)
  service('store', ref, key.toString('hex'))
  const stored = getKey(ref, service)
  check(stored.equals(key), 'The keyring did not preserve the new key. Original configuration retained.')
  const vault = { key, ref, admin: newToken() }
  saveRegistryFile(join(dir, 'config.json'), config, vault)
  try {
    fs.unlinkSync(join(dir, 'portal.key'))
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('The old portal.key is inactive and could not be removed.')
  }
  return vault
}

function derive(password, ref) {
  check(
    typeof password === 'string' && password.length >= 12 && password.length <= 2048,
    'Choose a backup passphrase between 12 and 2048 characters.'
  )
  check(typeof ref === 'string' && /^[a-f0-9]{32}$/.test(ref), 'Invalid backup salt.')
  return scryptSync(password, Buffer.from(ref, 'hex'), 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 })
}
export function backupConfig(file, config, password) {
  const ref = randomBytes(16).toString('hex')
  const data = seal({ config, createdAt: new Date().toISOString() }, derive(password, ref), BACKUP, ref)
  const text = JSON.stringify(data) + '\n'
  check(Buffer.byteLength(text) <= limit, 'Backup exceeds 16 MiB.')
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}
export function readBackup(file, password) {
  const data = JSON.parse(privateRead(file, limit))
  check(data?.format === BACKUP, 'Select an encrypted TurnSafe Gateway backup.')
  return unseal(data, derive(password, data.ref))
}
export async function readPassword(io, file, confirm) {
  if (file) return privateRead(file, 8192).replace(/\r?\n$/, '')
  check(io.stdin.isTTY && io.stderr.isTTY, 'Use a private terminal or --passphrase-file with a private file.')
  const hidden = new Writable({
    write(_part, _encoding, done) {
      done()
    },
  })
  const rl = createInterface({ input: io.stdin, output: hidden, terminal: true, historySize: 0 })
  const cancel = new AbortController()
  rl.on('SIGINT', () => cancel.abort())
  const ask = async label => {
    io.stderr.write(label)
    try {
      return await rl.question('', { signal: cancel.signal })
    } finally {
      io.stderr.write('\n')
    }
  }
  try {
    const pass = await ask('Backup passphrase (hidden): ')
    if (confirm) check(pass === (await ask('Repeat passphrase: ')), 'Passphrases do not match.')
    return pass
  } finally {
    rl.close()
  }
}
