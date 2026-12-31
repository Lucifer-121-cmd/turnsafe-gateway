#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { openRegistry } from './registry.mjs'
import { acquireWriter, adminSecret, check, defaultDir, ensureDir, int } from './storage.mjs'
import { choosePort, parsePort } from './ports.mjs'
import { createGateway } from './server.mjs'
import { MiB, maxBodyMiB, maxBufferMiB } from '../web/gateway-settings.js'
import { inputTokenLimit } from './input-budget.cjs'
import { readBackup, readPassword } from './vault.mjs'

const help = `TurnSafe Gateway v${pkg.version} · Node 24+
  npm start                        Start on the saved port, initially 20570
  npm start -- --port 20571         Bind and remember a new preferred port
  npm run portal                    Print the private portal link
  npm run import -- FILE            Preview a RelayDesk config import
  npm run import -- FILE --apply    Import after reviewing the preview
  npm run keyring                   Protect the stopped gateway with Linux Secret Service
  npm run backup -- FILE            Create a private, passphrase-encrypted backup
  npm run restore -- FILE           Preview a backup, then repeat with --apply to restore

Options
  --data-dir DIR                    Dedicated private folder, default ~/.turnsafe-gateway-v2
  --headless                        Fail on port conflict without waiting for input
  --turnsafe-env                    Include a read-only TurnSafe environment profile
  --passphrase-file FILE            Private backup password file for non-interactive use
  --log                             Append redacted request activity to activity.jsonl
  --max-inflight N                  Simultaneous calls, default 32
  --per-provider N                  Calls per upstream, default 12
  --max-body-mib N                  Temporary request size override, 1–512 MiB
  --max-buffer-mib N                Temporary shared buffer override, 1–4096 MiB
  --help                            Print these options

Environment overrides include GATEWAY_DATA_DIR, GATEWAY_PORT and GATEWAY_HEADLESS=1.
TURNSAFE_MAX_BODY_BYTES sets the request ceiling in bytes (1024–268435456).
--max-body-mib takes precedence. The byte ceiling is separate from token limits.
TURNSAFE_MAX_INPUT_TOKENS sets the TurnSafe default (1–240000, normally 230000).
New profiles start with the limit off. Enable it in Profiles. For --turnsafe-env only,
set TURNSAFE_INPUT_LIMIT_ENABLED=0 to keep folding without a local token cap.
Older folded items removed to fit are saved as private plaintext in fold-archive/.
Use --data-dir with all commands if your instance uses a custom directory.`

function portalLink(port, key) {
  return `http://127.0.0.1:${port}/portal#unlock=${key}`
}

export async function main(args = process.argv.slice(2), io = process) {
  const { values: v } = parseArgs({
    args,
    options: {
      'data-dir': { type: 'string' },
      port: { type: 'string' },
      headless: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      'turnsafe-env': { type: 'boolean' },
      log: { type: 'boolean' },
      portal: { type: 'boolean' },
      import: { type: 'string' },
      keyring: { type: 'boolean' },
      backup: { type: 'string' },
      restore: { type: 'string' },
      'passphrase-file': { type: 'string' },
      apply: { type: 'boolean' },
      'max-inflight': { type: 'string' },
      'per-provider': { type: 'string' },
      'max-body-mib': { type: 'string' },
      'max-buffer-mib': { type: 'string' },
    },
  })
  const print = s => io.stdout.write(s + '\n')
  if (v.help) {
    print(help)
    return
  }
  for (const name of ['data-dir', 'backup', 'restore', 'import', 'passphrase-file']) {
    if (v[name] !== undefined) check(v[name].trim(), '--' + name + ' requires a non-empty path.')
  }
  check(
    [v.portal, v.import, v.keyring, v.backup, v.restore].filter(x => x !== undefined).length <= 1,
    'Choose one management command at a time.'
  )
  check(!v.apply || v.import || v.restore, '--apply requires --import FILE or --restore FILE.')
  check(!v['passphrase-file'] || v.backup || v.restore, 'Use --passphrase-file with backup or restore.')
  const dir = path.resolve(v['data-dir'] ?? defaultDir())
  const env = v['turnsafe-env'] ? process.env : null
  const headless = v.headless || process.env.GATEWAY_HEADLESS === '1'
  const read = () => openRegistry(dir, { env, readOnly: true })
  if (v.portal) {
    const current = read()
    check(
      current.protectedAdmin || fs.existsSync(path.join(dir, 'portal.key')),
      'Start the gateway once before opening the portal.'
    )
    print('Private management link · keep this out of shared logs')
    print(portalLink(current.port, current.protectedAdmin || adminSecret(dir)))
    return
  }
  if (v.keyring) {
    ensureDir(dir)
    const release = acquireWriter(dir)
    try {
      openRegistry(dir, { env }).enableKeyring()
      print('Keyring protection enabled. The next launch will print a new private dashboard link.')
    } finally {
      release()
    }
    return
  }
  if (v.backup !== undefined || v.restore !== undefined) {
    const exporting = v.backup !== undefined
    const file = path.resolve(exporting ? v.backup : v.restore)
    if (exporting) check(fs.existsSync(path.join(dir, 'config.json')), 'No configuration to back up.')
    const pass = await readPassword(io, v['passphrase-file'], exporting)
    if (exporting) {
      read().backup(file, pass)
      print('Encrypted configuration backup saved to ' + file + '. Store the passphrase separately.')
      return
    }
    const backup = readBackup(file, pass)
    const before = read()
    const info = before.restore(backup.config)
    print(
      'Restore · ' +
        info.providers +
        ' providers, ' +
        info.profiles +
        ' profiles, ' +
        info.keys +
        ' keys, port ' +
        info.port +
        '.'
    )
    print('Destination storage · ' + (before.view().protected ? 'Linux keyring' : 'private plaintext file'))
    print(
      'Restoring replaces saved settings and may reactivate keys. Usage and local session counters stay in place.'
    )
    if (!v.apply) {
      print('Preview only. Stop the gateway before using --apply.')
      return
    }
    ensureDir(dir)
    const release = acquireWriter(dir)
    try {
      const exists = fs.existsSync(path.join(dir, 'config.json'))
      const destination = openRegistry(dir, { env })
      if (exists) {
        const rollback = path.join(dir, 'before-restore-' + Date.now() + '.ugbackup')
        destination.backup(rollback, pass)
        print('Previous configuration saved with the same passphrase to ' + rollback)
      }
      destination.restore(backup.config, true)
      print('Configuration restored. Start the gateway when ready.')
    } finally {
      release()
    }
    return
  }
  if (v.import) {
    const file = path.resolve(v.import)
    const stat = fs.lstatSync(file)
    check(
      stat.isFile() && stat.size <= 8 * 1024 * 1024,
      'Choose a regular RelayDesk configuration file under 8 MiB.'
    )
    let source
    try {
      source = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      throw Error('Could not read the RelayDesk JSON file.')
    }
    const preview = read().importRelay(source)
    print('RelayDesk import · original files will stay unchanged')
    for (const p of preview)
      print(
        `  ${p.name} · ${[p.collision && 'key collision', p.duplicate && 'duplicate provider', p.revoked && 'revoked'].filter(Boolean).join(', ') || 'ready'}`
      )
    print('Pinned keys are preserved. Imported profiles use RelayDesk with 3 attempts total.')
    print('The original retry settings, listener, logs and TurnSafe session files are not imported.')
    if (!v.apply) {
      print('Preview only. Add --apply to import while the gateway is stopped.')
      return
    }
    ensureDir(dir)
    const release = acquireWriter(dir)
    try {
      openRegistry(dir, { env }).importRelay(source, true)
      print(`Imported ${preview.length} providers.`)
    } finally {
      release()
    }
    return
  }
  const limits = {
    retry: v['max-body-mib'] !== undefined || process.env.TURNSAFE_MAX_BODY_BYTES ? {
      maxBodyBytes: v['max-body-mib'] !== undefined
        ? int(Number(v['max-body-mib']), 'Request body MiB', 1, maxBodyMiB) * MiB
        : int(Number(process.env.TURNSAFE_MAX_BODY_BYTES), 'TURNSAFE_MAX_BODY_BYTES', 1024, maxBodyMiB * MiB),
    } : {},
    maxInputTokens: inputTokenLimit(process.env.TURNSAFE_MAX_INPUT_TOKENS),
    maxInflight: int(Number(v['max-inflight'] ?? 32), 'Maximum concurrent requests', 1, 512),
    perProvider: int(Number(v['per-provider'] ?? 12), 'Per-provider requests', 1, 512),
    maxBuffered: v['max-buffer-mib'] === undefined ? undefined : int(Number(v['max-buffer-mib']), 'Request buffer MiB', 1, maxBufferMiB) * MiB,
  }
  const preferred = parsePort(v.port ?? process.env.GATEWAY_PORT ?? read().port)
  const listener = http.createServer({ headersTimeout: 15000, requestTimeout: 120000 })
  let release, service, secret
  const port = await choosePort(listener, preferred, {
    input: io.stdin,
    output: io.stderr,
    prompt: !headless,
    afterBind(bound) {
      ensureDir(dir)
      release = acquireWriter(dir)
      try {
        const registry = openRegistry(dir, { env })
        secret = registry.protectedAdmin || adminSecret(dir)
        registry.savePort(bound)
        // Only a regular local launch can update Codex. Demo and embedded
        // gateways never inherit access to the operator's home directory.
        const codexHome = process.env.CODEX_HOME
          ? path.resolve(process.env.CODEX_HOME)
          : path.join(homedir(), '.codex')
        service = createGateway({
          registry,
          listener,
          dir,
          admin: secret,
          logActivity: v.log,
          codexHome,
          harnessHome: process.env.TURNSAFE_HARNESS_HOME ? path.resolve(process.env.TURNSAFE_HARNESS_HOME) : homedir(),
          ...limits,
        })
      } catch (e) {
        release()
        throw e
      }
    },
  })
  const base = 'http://127.0.0.1:' + port
  print('\nTurnSafe Gateway · listening on ' + base)
  print('  Version   ' + pkg.version)
  print('  API       ' + base + '/v1')
  print('  Portal    ' + base + '/portal')
  print('  Data      ' + dir)
  print('  Body cap  ' + limits.retry.maxBodyBytes / (1024 * 1024) + ' MiB per request')
  if (port !== preferred)
    print('  Port ' + port + ' is saved. Update your client base URL to ' + base + '/v1.')
  if (io.stdout.isTTY && !headless) {
    print('\nPrivate dashboard link · keep this link private')
    print(portalLink(port, secret))
  } else {
    const options = v['data-dir'] || process.env.GATEWAY_DATA_DIR ? ' -- --data-dir "<Data folder shown above>"' : ''
    print('Run npm run portal' + options + ' in a private terminal for the management link.')
  }
  let stopped
  return {
    service,
    stop() {
      if (!stopped) stopped = service.close().finally(release)
      return stopped
    },
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const gateway = await main()
    if (gateway) {
      const stop = async () => {
        console.log('Draining active requests…')
        try {
          await gateway.stop()
        } catch (error) {
          console.error('Shutdown error', error.code || error.name)
          process.exitCode = 1
        }
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    }
  } catch (error) {
    console.error('TurnSafe Gateway · ' + error.message)
    process.exitCode = 1
  }
}
