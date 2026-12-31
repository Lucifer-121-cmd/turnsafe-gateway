'use strict'

const fs = require('node:fs')
const { join } = require('node:path')
const { createHash, createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
const { atomicWrite, privateRead } = require('./storage.mjs')

// Each scope owns one most-recent, exact prefix. The local key is separate
// from gateway credentials. Authentication binds the file to its scope, so
// replacing a file with another conversation's valid entry is a cache miss.
const limits = {
  maxEntries: 64,
  maxBytes: 32 * 1024 * 1024,
  maxEntryBytes: 4 * 1024 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
}
const entryName = /^[a-f0-9]{64}\.cache$/
const isPrivate = stat => process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077))
const inspect = path => fs.lstatSync(path, { throwIfNoEntry: false })

function createFoldCache(dir, { warn = console.warn, ...options } = {}) {
  const limit = key => Number.isSafeInteger(options[key]) && options[key] > 0
    ? Math.min(limits[key], options[key]) : limits[key]
  const maxEntries = limit('maxEntries')
  const maxBytes = limit('maxBytes')
  const maxEntryBytes = Math.min(maxBytes, limit('maxEntryBytes'))
  const ttlMs = limit('ttlMs')
  const root = join(dir, 'fold-cache')
  const keyFile = join(root, '.key')
  let warned = false
  function failed() {
    if (!warned) warn('Fold cache unavailable. Continuing with local conversion.')
    warned = true
  }
  function directory(create = false) {
    const base = inspect(dir)
    if (!base?.isDirectory() || !isPrivate(base)) throw Error('Unsafe data directory')
    let stat = inspect(root)
    if (!stat && !create) return false
    if (!stat) {
      fs.mkdirSync(root, { mode: 0o700 })
      stat = inspect(root)
    }
    if (!stat?.isDirectory() || !isPrivate(stat)) throw Error('Unsafe cache directory')
    return true
  }
  function checkedFile(path) {
    const stat = inspect(path)
    if (stat && (!stat.isFile() || stat.nlink !== 1 || !isPrivate(stat))) throw Error('Unsafe cache file')
    return stat
  }
  function readKey(create = false) {
    if (!checkedFile(keyFile) && create) atomicWrite(keyFile, randomBytes(32).toString('hex'))
    const key = privateRead(keyFile, 64)
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid cache key')
    return Buffer.from(key, 'hex')
  }

  // Only cache-owned regular files are pruned. Never traverse a symlink or
  // delete unknown files. Expiry is absolute, including on repeated hits.
  function prune(clear = false, incoming, incomingBytes = 0) {
    const entries = []
    let bytes = 0
    if (directory()) {
      const now = Date.now()
      for (const name of fs.readdirSync(root)) {
        if (!entryName.test(name)) continue
        const path = join(root, name)
        const stat = checkedFile(path)
        if (!stat || path === incoming) continue
        if (clear || stat.size > maxEntryBytes || now - stat.mtimeMs >= ttlMs) {
          fs.unlinkSync(path)
          continue
        }
        bytes += stat.size
        entries.push({ path, size: stat.size, mtimeMs: stat.mtimeMs })
      }
      if (clear && checkedFile(keyFile)) fs.unlinkSync(keyFile)
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
      while (entries.length + Number(!!incoming) > maxEntries || bytes + incomingBytes > maxBytes) {
        const { path, size } = entries.pop()
        fs.unlinkSync(path)
        bytes -= size
      }
    }
    return { entries: entries.length, bytes, maxEntries, maxBytes, ttlMs }
  }
  function stats() {
    try {
      return prune()
    } catch {
      failed()
      return { entries: 0, bytes: 0, maxEntries, maxBytes, ttlMs }
    }
  }
  function clear() {
    try {
      return prune(true)
    } catch {
      throw Error('Could not clear the private fold cache.')
    }
  }

  function scope(identity) {
    const id = createHash('sha256').update(JSON.stringify([2, identity])).digest('hex')
    const file = join(root, id + '.cache')
    const aad = Buffer.from(id)
    function read() {
      try {
        if (!directory()) return
        const stat = checkedFile(file)
        if (!stat) return
        if (stat.size > maxEntryBytes || Date.now() - stat.mtimeMs >= ttlMs) {
          fs.unlinkSync(file)
          return
        }
        const encoded = privateRead(file, maxEntryBytes)
        const bytes = Buffer.from(encoded, 'base64')
        if (bytes.toString('base64') !== encoded) throw Error('Invalid cache record')
        const decipher = createDecipheriv('aes-256-gcm', readKey(), bytes.subarray(0, 12), { authTagLength: 16 })
        decipher.setAAD(aad)
        decipher.setAuthTag(bytes.subarray(12, 28))
        const data = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
        const { created, value } = JSON.parse(data.toString('utf8'))
        const age = Date.now() - created
        if (age >= 0 && age < ttlMs) return value
      } catch {
        failed()
      }
    }
    function write(value) {
      try {
        const data = JSON.stringify({ created: Date.now(), value })
        if (4 * Math.ceil((Buffer.byteLength(data) + 28) / 3) > maxEntryBytes) return
        directory(true)
        checkedFile(file)
        const nonce = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', readKey(true), nonce)
        cipher.setAAD(aad)
        const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
        const encoded = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')
        // Reserve space first. If an unsafe entry or filesystem error stops
        // pruning, also skip the write so the cache cannot grow unbounded.
        prune(false, file, encoded.length)
        atomicWrite(file, encoded)
      } catch {
        failed()
      }
    }
    return { read, write }
  }
  return { scope, stats, clear }
}

module.exports = { createFoldCache }
