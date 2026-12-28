'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { createHash } = require('node:crypto')
const { saveFoldArchive } = require('../src/fold-archive.cjs')

const scope = '../private-session\0client'
const failure = { message: 'Could not save the private folded history archive.' }
const digest = data => createHash('sha256').update(data).digest('hex')
const folded = index => ({ index, item: { role: 'user', content: '[earlier assistant reply]\n答 ' + index } })
const posix = process.platform !== 'win32'

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'turnsafe-archive-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function recover(dir, id) {
  assert.match(id, /^[a-f0-9]{64}\/[a-f0-9]{64}\.json$/)
  const path = join(dir, 'fold-archive', id)
  const raw = await fs.readFile(path)
  assert.equal(id, digest(scope) + '/' + digest(raw) + '.json')
  const manifest = JSON.parse(raw)
  const records = []
  const files = []
  for (const hash of manifest.chunks) {
    const file = join(dirname(path), 'chunks', hash + '.json')
    const data = await fs.readFile(file)
    assert.equal(digest(data), hash)
    files.push(file)
    records.push(...JSON.parse(data))
  }
  assert.equal(manifest.version, 1)
  assert.equal(manifest.count, records.length)
  return { path, files, field: manifest.field, records }
}

test('empty saves leave no trace and private JSON files recover the ordered folded items', async t => {
  const dir = await fixture(t)
  assert.equal(await saveFoldArchive(dir, scope, 'input', []), null)
  assert.deepEqual(await fs.readdir(dir), [])
  const rows = [folded(2), folded(7), folded(11)]
  rows[1].item = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'quoted' }] }
  const records = rows.map(row => ({ ...row, original: 'never archive raw input' }))
  const id = await saveFoldArchive(dir, scope, 'input', records)
  const { path, files, field, records: recovered } = await recover(dir, id)
  assert.equal(field, 'input')
  assert.deepEqual(recovered, rows)
  for (const file of [path, ...files]) {
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), /private-session|never archive/)
    if (posix) assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  }
  if (posix) {
    for (const folder of [join(dir, 'fold-archive'), dirname(path), dirname(files[0])])
      assert.equal((await fs.stat(folder)).mode & 0o777, 0o700)
  }
  const other = await saveFoldArchive(dir, 'another-session', 'input', rows)
  assert.notEqual(dirname(other), dirname(id))
})

test('concurrent identical saves converge and growing histories reuse earlier chunks', async t => {
  const dir = await fixture(t)
  const rows = Array.from({ length: 65 }, (_, index) => folded(index))
  const save = () => saveFoldArchive(dir, scope, 'messages', rows)
  const ids = await Promise.all(Array.from({ length: 8 }, save))
  assert.equal(new Set(ids).size, 1)
  const first = await recover(dir, ids[0])
  assert.equal(first.field, 'messages')
  assert.deepEqual(first.records, rows)
  assert.equal((await fs.readdir(dirname(first.path))).length, 2) // chunks/ and one manifest
  assert.equal((await fs.readdir(dirname(first.files[0]))).length, first.files.length)
  const grown = [...rows, folded(80)]
  const next = await recover(dir, await saveFoldArchive(dir, scope, 'messages', grown))
  assert.deepEqual(next.records, grown)
  assert.equal(next.files[0], first.files[0])
  assert.notEqual(next.path, first.path)
  assert.equal(await save(), ids[0])
  assert.deepEqual((await recover(dir, ids[0])).records, rows)
})

test('a concurrent rename during verification rechecks the published file', { skip: !posix }, async t => {
  const dir = await fixture(t)
  const save = () => saveFoldArchive(dir, scope, 'messages', [folded(1)])
  const id = await save()
  const { path } = await recover(dir, id)
  await fs.copyFile(path, path + '.tmp')
  const open = fs.open
  let reads = 0
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args)
    if (file === path && ++reads === 1) await fs.rename(path + '.tmp', path)
    return handle
  })
  assert.equal(await save(), id)
  assert.equal(reads, 2)
})

test('a large folded message stays in one shared chunk across extending prefixes', async t => {
  const dir = await fixture(t)
  const rows = [folded(0)]
  rows[0].item.content += 'x'.repeat(150_000)
  let chunk
  for (let index = 1; index <= 8; index++) {
    const id = await saveFoldArchive(dir, scope, 'messages', rows)
    const result = await recover(dir, id)
    assert.deepEqual(result.records, rows)
    chunk ??= result.files[0]
    assert.equal(result.files[0], chunk)
    rows.push(folded(index))
  }
})

test('corrupt chunks and manifests fail closed without overwriting damaged bytes', async t => {
  const dir = await fixture(t)
  const save = () => saveFoldArchive(dir, scope, 'messages', [folded(1)])
  const { path, files } = await recover(dir, await save())
  for (const file of [...files, path]) {
    const original = await fs.readFile(file)
    const broken = Buffer.alloc(original.length, 65)
    await fs.writeFile(file, broken)
    await assert.rejects(save(), failure)
    assert.deepEqual(await fs.readFile(file), broken)
    await fs.writeFile(file, original)
  }
})

test('a failed publication leaves the earlier manifest usable and can be retried', async t => {
  const dir = await fixture(t)
  const rows = [folded(1)]
  const save = records => saveFoldArchive(dir, scope, 'messages', records)
  const first = await save(rows)
  const folder = dirname(join(dir, 'fold-archive', first))
  const before = await fs.readdir(folder)
  const rename = fs.rename
  const fault = t.mock.method(fs, 'rename', (temp, path) => {
    if (dirname(path) === folder) throw Error('private storage failure')
    return rename(temp, path)
  })
  const grown = [...rows, folded(2)]
  await assert.rejects(save(grown), failure)
  fault.mock.restore()
  assert.deepEqual(await fs.readdir(folder), before)
  assert.deepEqual((await recover(dir, first)).records, rows)
  assert.deepEqual((await recover(dir, await save(grown))).records, grown)
})

test('unsafe directories, links and exposed files are refused', { skip: !posix }, async t => {
  const dir = await fixture(t)
  const root = join(dir, 'fold-archive')
  const target = join(dir, 'target')
  const save = () => saveFoldArchive(dir, scope, 'input', [folded(1)])
  await fs.mkdir(target, { mode: 0o700 })
  await fs.symlink(target, root)
  await assert.rejects(save(), failure)
  assert.deepEqual(await fs.readdir(target), [])
  await fs.unlink(root)
  const { files } = await recover(dir, await save())
  const [file] = files
  for (const path of [dir, root, dirname(dirname(file)), dirname(file), file]) {
    const mode = path === file ? 0o600 : 0o700
    await fs.chmod(path, mode | 0o040)
    await assert.rejects(save(), failure)
    await fs.chmod(path, mode)
  }
  const copy = join(target, 'linked.json')
  await fs.link(file, copy)
  await assert.rejects(save(), failure)
  await fs.unlink(file)
  await fs.symlink(copy, file)
  await assert.rejects(save(), failure)
})

test('invalid records and filesystem failures surface only a fixed error', async t => {
  const dir = await fixture(t)
  const save = rows => saveFoldArchive(dir, scope, 'input', rows)
  await assert.rejects(save([folded(3), folded(2)]), failure)
  await assert.rejects(save([{ index: 1, item: { role: 'assistant', content: 'raw reply' } }]), failure)
  const blocked = join(dir, 'blocked')
  await fs.writeFile(blocked, 'ordinary file')
  await assert.rejects(saveFoldArchive(blocked, scope, 'input', [folded(1)]), error => {
    assert.equal(error.message, failure.message)
    assert.equal(error.cause, undefined)
    assert.equal(error.path, undefined)
    assert.doesNotMatch(error.stack, /blocked|private-session|earlier assistant/)
    return true
  })
})
