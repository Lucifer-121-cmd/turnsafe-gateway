import assert from 'node:assert/strict'
import fs from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }
import { main } from '../src/cli.mjs'
import { defaultDir } from '../src/storage.mjs'
import { openRegistry } from '../src/registry.mjs'
import { backupConfig, readBackup } from '../src/vault.mjs'
import { installMemoryTransport } from './memory.mjs'

// Simulate the documented defaults without probing any live listener or home.
delete process.env.GATEWAY_TEST_TCP
installMemoryTransport()

function sandbox(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'turnsafe-install-'))
  t.mock.method(os, 'homedir', () => home)
  const previous = process.env
  process.env = { ...previous, HOME: home, USERPROFILE: home }
  for (const key of ['GATEWAY_DATA_DIR', 'GATEWAY_PORT', 'GATEWAY_HEADLESS', 'TURNSAFE_MAX_INPUT_TOKENS', 'TURNSAFE_MAX_BODY_BYTES'])
    delete process.env[key]
  const gateways = new Set()
  t.after(async () => {
    try {
      for (const gateway of gateways) await gateway.stop()
    } finally {
      process.env = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  const dir = join(home, '.turnsafe-gateway-v2')
  // Fail before a default-path CLI invocation on a system that ignores the mocked home.
  assert.equal(defaultDir(), dir)
  async function run(args, input = '', tty = false) {
    let output = ''
    const stream = new Writable({
      write(part, encoding, done) {
        output += part
        done()
      },
    })
    stream.isTTY = tty
    const gateway = await main(args, { stdin: Readable.from([input]), stdout: stream, stderr: stream })
    if (gateway) gateways.add(gateway)
    return { gateway, output }
  }
  return { home, dir, run }
}

const file = (dir, name = 'config.json') => fs.readFileSync(join(dir, name), 'utf8')
const saved = dir => JSON.parse(file(dir))
const url = port => 'http://127.0.0.1:' + port

async function unlock(port, key) {
  const root = url(port)
  const headers = { origin: root, 'x-gateway': '1', 'content-type': 'application/json' }
  const response = await fetch(root + '/portal/unlock', {
    method: 'POST', headers, body: JSON.stringify({ key }),
  })
  assert.equal(response.status, 200)
  headers.cookie = response.headers.get('set-cookie').split(';')[0]
  const config = await fetch(root + '/portal/config', { headers })
  assert.equal(config.status, 200)
  return config.json()
}

test('V2 first launch uses a fresh home, resolves a busy V1 port and reopens the saved portal', async t => {
  const { home, dir, run } = sandbox(t)
  const v1 = join(home, '.unified-gateway')
  const old = await run(['--data-dir', v1, '--port', '20570', '--headless'])
  const before = [file(v1), file(v1, 'portal.key'), file(v1, 'gateway.lock')]
  const help = (await run(['--help'])).output
  assert.ok(help.includes(pkg.version))
  assert.ok(help.includes('~/.turnsafe-gateway-v2'))
  await assert.rejects(run(['--portal']), /Start the gateway once/)
  await assert.rejects(run(['--headless']), /20570.*--port/)
  assert.equal(fs.existsSync(dir), false)
  const launched = await run([], '70000\n20570\n20571\n')
  assert.match(launched.output, /65535/)
  assert.match(launched.output, /20571 is saved/)
  assert.ok(launched.output.includes(dir))
  assert.ok(launched.output.includes(pkg.version))
  assert.ok(launched.output.includes(url(20571) + '/v1'))
  assert.doesNotMatch(launched.output, /#unlock=/)
  const secret = file(dir, 'portal.key').trim()
  assert.notEqual(secret, before[1].trim())
  const link = (await run(['--portal'])).output
  assert.ok(link.includes(url(20571) + '/portal#unlock=' + secret))
  const initial = await unlock(20571, secret)
  assert.equal(initial.gatewayVersion, pkg.version)
  assert.equal(initial.limits.maxBodyBytes, 128 * 1024 * 1024)
  assert.equal(initial.port, 20571)
  assert.deepEqual([initial.providers, initial.profiles, initial.keys], [[], [], []])
  assert.equal(initial.routing.mode, 'manual')
  assert.equal(fs.existsSync(join(dir, 'gateway.lock')), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    for (const entry of ['config.json', 'portal.key', 'gateway.lock'])
      assert.equal(fs.statSync(join(dir, entry)).mode & 0o777, 0o600)
  }
  await launched.gateway.stop()
  assert.equal(fs.existsSync(join(dir, 'gateway.lock')), false)
  const restarted = await run([], '', true)
  assert.equal(restarted.gateway.service.server.address().port, 20571)
  assert.ok(restarted.output.includes(url(20571) + '/portal#unlock=' + secret))
  assert.deepEqual((await unlock(20571, secret)).profiles, [])
  assert.deepEqual([file(v1), file(v1, 'portal.key'), file(v1, 'gateway.lock')], before)
  assert.equal(old.gateway.service.server.address().port, 20570)
})

test('explicit settings override environment and saved settings without replacing a running writer', async t => {
  const { home, dir, run } = sandbox(t)
  const environment = join(home, 'environment')
  process.env.GATEWAY_DATA_DIR = environment
  process.env.GATEWAY_PORT = '30500'
  process.env.GATEWAY_HEADLESS = '1'
  const alternate = await run(['--data-dir', dir, '--port', '30501'], '', true)
  assert.doesNotMatch(alternate.output, /#unlock=/)
  assert.equal(saved(dir).port, 30501)
  assert.equal(fs.existsSync(environment), false)
  const second = await run([])
  assert.equal(saved(environment).port, 30500)
  await assert.rejects(run(['--port', '30502']), /locked/)
  assert.equal(saved(environment).port, 30500)
  await second.gateway.stop()
  const retry = await run(['--port', '30502'])
  assert.equal(saved(environment).port, 30502)
  await retry.gateway.stop()
  const overridden = await run([])
  assert.equal(saved(environment).port, 30500)
  await overridden.gateway.stop()
  delete process.env.GATEWAY_PORT
  assert.equal((await run([])).gateway.service.server.address().port, 30500)
  assert.equal(file(dir, 'portal.key').trim().length, 48)
  assert.notEqual(file(dir, 'portal.key'), file(environment, 'portal.key'))
})

test('CLI restores a V1 backup with its keys and policies, keeps rollback data and exports a V2 copy', async t => {
  const { home, dir, run } = sandbox(t)
  const password = 'synthetic backup passphrase'
  const passfile = join(home, 'password')
  fs.writeFileSync(passfile, password + '\n', { mode: 0o600 })
  const backup = join(home, 'turnsafe-v1.ugbackup')
  const token = 'ab'.repeat(24)
  const provider = {
    id: 'source', name: 'Original', apiKey: 'synthetic-local-only', account: 'original-account',
    baseUrl: 'http://127.0.0.1:49999/v1', endpoints: ['responses'], model: 'local-test',
  }
  // Prior registry shape, intentionally independent of V2's provider/profile builders.
  const legacy = {
    version: 1, revision: 7, running: false, activeId: 'main', port: 20570,
    providers: [provider],
    profiles: [
      { id: 'main', name: 'Combined', providerId: provider.id, mode: 'combined', keepTurns: 20,
        maxAttempts: 4, inputLimitEnabled: false, reasoningPolicy: 'stable' },
      { id: 'old', name: 'Legacy', providerId: provider.id, mode: 'turnsafe', keepTurns: 4 },
    ],
    keys: [
      { id: 'main-key', name: 'Main', token, profileId: null },
      { id: 'pinned-key', name: 'Pinned', token: 'ca'.repeat(24), profileId: 'old' },
      { id: 'revoked', name: 'Revoked', token: null, profileId: 'main' },
    ],
  }
  backupConfig(backup, legacy, password)
  const original = fs.readFileSync(backup)
  const args = ['--restore', backup, '--passphrase-file', passfile]
  const preview = await run(args)
  assert.match(preview.output, /1 providers, 2 profiles, 3 keys, port 20570/)
  assert.match(preview.output, /Preview only/)
  assert.equal(fs.existsSync(dir), false)
  const first = await run(['--port', '20572', '--headless'])
  const originalRegistry = saved(dir)
  const secret = file(dir, 'portal.key')
  await assert.rejects(run([...args, '--apply']), /locked/)
  assert.deepEqual(saved(dir), originalRegistry)
  await first.gateway.stop()
  const applied = await run([...args, '--apply'])
  assert.match(applied.output, /Configuration restored/)
  assert.equal(file(dir, 'portal.key'), secret)
  assert.deepEqual(fs.readFileSync(backup), original)
  const snapshots = fs.readdirSync(dir).filter(name => name.startsWith('before-restore-'))
  assert.equal(snapshots.length, 1)
  assert.deepEqual(readBackup(join(dir, snapshots[0]), password).config, originalRegistry)
  assert.equal(saved(dir).port, 20570)
  const launched = await run(['--port', '20572', '--headless'])
  const config = await unlock(20572, secret.trim())
  assert.equal(config.port, 20572)
  assert.equal(config.running, false)
  assert.equal(config.routing.mode, 'manual')
  assert.equal(config.providers[0].protocol, 'native')
  assert.equal(config.keys[2].revoked, true)
  const registry = openRegistry(dir, { readOnly: true })
  const mainKey = registry.authenticate(token)
  assert.equal(mainKey.pinned, false)
  assert.equal(mainKey.profile.id, 'main')
  assert.equal(mainKey.profile.maxAttempts, 4)
  assert.equal(mainKey.profile.inputLimitEnabled, false)
  assert.equal(mainKey.profile.reasoningPolicy, 'stable')
  assert.equal(mainKey.provider.apiKey, provider.apiKey)
  const pinned = registry.authenticate(legacy.keys[1].token)
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.profile.reasoningPolicy, 'auto')
  assert.equal(pinned.profile.inputLimitEnabled, true)
  for (const { profile } of [mainKey, pinned]) {
    assert.equal(profile.foldStrategy, 'classic')
    assert.equal(profile.foldCache, false)
    assert.equal(profile.autoCompact, false)
  }
  const exported = join(home, 'v2-backup.ugbackup')
  const exportArgs = ['--backup', exported, '--passphrase-file', passfile]
  const result = await run(exportArgs)
  assert.match(result.output, /Encrypted configuration backup saved/)
  await assert.rejects(run(exportArgs), { code: 'EEXIST' })
  assert.deepEqual(readBackup(exported, password).config, saved(dir))
  const publicText = [preview.output, applied.output, launched.output, result.output,
    JSON.stringify(config), fs.readFileSync(exported, 'utf8')].join(' ')
  for (const value of [token, legacy.keys[1].token, provider.apiKey, password, secret.trim()])
    assert.ok(!publicText.includes(value))
})

test('body size override accepts legacy bytes and gives the CLI priority over the environment', async t => {
  const { run, dir } = sandbox(t)
  process.env.TURNSAFE_MAX_BODY_BYTES = '123bad'
  await assert.rejects(run([]), /TURNSAFE_MAX_BODY_BYTES/)
  assert.equal(fs.existsSync(dir), false)
  process.env.TURNSAFE_MAX_BODY_BYTES = '65536'
  const old = await run([])
  assert.equal(old.gateway.service.settings().limits.maxBodyBytes, 65536)
  await old.gateway.stop()
  const cli = await run(['--max-body-mib', '192', '--max-buffer-mib', '512'])
  assert.equal(cli.gateway.service.settings().limits.maxBodyBytes, 192 * 1024 * 1024)
  assert.equal(cli.gateway.service.settings().limits.maxBuffered, 512 * 1024 * 1024)
  assert.match(cli.output, /192 MiB per request/)
})

test('invalid management combinations and invalid launch settings have no filesystem side effects', async t => {
  const { dir, run } = sandbox(t)
  for (const [args, expected] of [
    [['--portal', '--keyring'], /one management command/],
    [['--apply'], /requires --import/],
    [['--passphrase-file', 'unused'], /backup or restore/],
    [['--backup', 'unused'], /No configuration to back up/],
    [['--port', '65536'], /65535/],
    [['--max-inflight', '0'], /Maximum concurrent requests/],
    [['--per-provider', '0'], /Per-provider requests/],
    [['--max-buffer-mib', '0'], /Request buffer/],
    [['--max-body-mib', '0'], /Request body/],
    [['--max-body-mib', '513'], /Request body/],
    [['--max-body-mib', '1.5'], /Request body/],
  ]) {
    await assert.rejects(run(args), expected)
    assert.equal(fs.existsSync(dir), false)
  }
})

test('CLI rejects empty and whitespace-only paths before any launch or management side effect', async t => {
  const { home, run } = sandbox(t)
  for (const flag of ['--data-dir', '--backup', '--restore', '--import', '--passphrase-file']) {
    for (const path of ['', '  ', '\t ']) {
      const args = [flag, path]
      if (flag === '--data-dir') args.push('--portal')
      if (flag === '--passphrase-file') args.push('--restore', join(home, 'unused.ugbackup'))
      await assert.rejects(run(args), new RegExp(flag + '.*non-empty path'))
      assert.deepEqual(fs.readdirSync(home), [])
    }
  }
})

test('RelayDesk import rejects a V1 registry with migration advice, without changing either installation', async t => {
  const { home, dir, run } = sandbox(t)
  const source = join(home, 'old-settings.json')
  const provider = { id: 'source', name: 'Fixture', baseUrl: 'http://127.0.0.1:49999/v1', apiKey: 'fixture-only' }
  const token = 'aa'.repeat(24)
  const v1 = JSON.stringify({
    version: 1, revision: 2, port: 20570, running: true, activeId: 'main',
    providers: [{ ...provider, account: 'test-account' }],
    profiles: [{ id: 'main', providerId: 'source', name: 'Main', mode: 'combined' }],
    keys: [{ id: 'original', name: 'Pinned', token, profileId: 'main' }],
  })
  fs.writeFileSync(source, v1, { mode: 0o600 })
  await assert.rejects(run(['--import', source]), /TurnSafe Gateway.*backup.*restore/i)
  assert.equal(fs.existsSync(dir), false)
  const destination = await run(['--port', '20571'])
  await destination.gateway.stop()
  const before = file(dir)
  await assert.rejects(run(['--import', source, '--apply']), /TurnSafe Gateway.*backup.*restore/i)
  assert.equal(file(dir), before)
  assert.equal(fs.readFileSync(source, 'utf8'), v1)
  const relay = join(home, 'relaydesk.json')
  fs.writeFileSync(relay, JSON.stringify({ providers: [{ ...provider, token }] }), { mode: 0o600 })
  await run(['--import', relay, '--apply'])
  const route = openRegistry(dir, { readOnly: true }).authenticate(token)
  assert.equal(route.pinned, true)
  assert.equal(route.profile.mode, 'relaydesk')
})
