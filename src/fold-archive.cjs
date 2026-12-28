'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const posix = process.platform !== 'win32'
const digest = data => createHash('sha256').update(data).digest('hex')
const isPrivate = info => !posix || (info.uid === process.getuid() && !(info.mode & 0o077))

async function syncDirectory(dir) {
  if (!posix) return
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function privateDirectory(dir) {
  const created = await fs.mkdir(dir, { mode: 0o700, recursive: true })
  const info = await fs.lstat(dir)
  if (!info.isDirectory() || !isPrivate(info)) throw Error('Unsafe directory')
  if (created) await syncDirectory(dirname(dir))
}

async function matches(path, data) {
  let info
  try {
    info = await fs.lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!info.isFile()) throw Error('Unsafe file')
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    info = await handle.stat()
    // A concurrent rename can unlink the inode between open and stat.
    // Validate the published name again before accepting it.
    if (info.nlink === 0) return matches(path, data)
    if (!info.isFile() || info.nlink !== 1 || !isPrivate(info) || info.size !== data.length)
      throw Error('Unsafe file')
    if (!(await handle.readFile()).equals(data)) throw Error('Corrupt archive')
    return true
  } finally {
    await handle.close()
  }
}

// Only identical bytes can race to the same name. Publish complete, flushed
// files by rename so a concurrent reader never sees a partial chunk.
async function store(dir, text) {
  const data = Buffer.from(text + '\n')
  const hash = digest(data)
  const path = join(dir, hash + '.json')
  if (await matches(path, data)) return hash
  const temp = join(dir, randomUUID() + '.tmp')
  const handle = await fs.open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(temp, path)
  } catch (error) {
    await fs.unlink(temp).catch(() => {})
    // Another writer may have published the same file first on Windows.
    if (!(await matches(path, data))) throw error
  }
  return hash
}

// Bound the amount of history rewritten when a prefix grows. Large messages
// get their own files. A short tail uses power-of-two blocks so appending
// one message usually reuses most of the tail as well.
function* blocks(records) {
  let group = []
  let bytes = 0
  let previous = -1
  for (const { index, item } of records) {
    if (
      !Number.isSafeInteger(index) ||
      index <= previous ||
      item?.role !== 'user' ||
      (item.type !== undefined && item.type !== 'message') ||
      !(typeof item.content === 'string' || Array.isArray(item.content)) ||
      Object.keys(item).some(key => !['type', 'role', 'content'].includes(key))
    )
      throw Error('Invalid folded item')
    previous = index
    const line = JSON.stringify({ index, item })
    const length = Buffer.byteLength(line)
    if (group.length && (group.length === 64 || bytes + length > 128 * 1024)) {
      yield group
      group = []
      bytes = 0
    }
    group.push(line)
    bytes += length
  }
  while (group.length) yield group.splice(0, 2 ** Math.floor(Math.log2(group.length)))
}

async function saveFoldArchive(dataDir, scope, field, records) {
  try {
    if (!Array.isArray(records)) throw Error('Invalid records')
    if (!records.length) return null
    if (!dataDir || typeof scope !== 'string' || !scope || !['input', 'messages'].includes(field))
      throw Error('Invalid archive')
    const owner = digest(scope)
    const root = resolve(dataDir, 'fold-archive')
    const dir = join(root, owner)
    const parts = join(dir, 'chunks')
    for (const path of [dirname(root), root, dir, parts]) await privateDirectory(path)

    const chunks = []
    for (const group of blocks(records)) chunks.push(await store(parts, '[' + group.join(',\n') + ']'))
    await syncDirectory(parts)
    const manifest = JSON.stringify({ version: 1, field, count: records.length, chunks }, null, 2)
    const hash = await store(dir, manifest)
    await syncDirectory(dir)
    return owner + '/' + hash + '.json'
  } catch {
    // Never propagate a filesystem path, scope, or content through relay errors.
    throw Error('Could not save the private folded history archive.')
  }
}

module.exports = { saveFoldArchive }
