import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('../test/', import.meta.url))
// A user's production input limit must not change the synthetic fixtures.
delete process.env.TURNSAFE_MAX_INPUT_TOKENS
delete process.env.TURNSAFE_MAX_BODY_BYTES
const files = readdirSync(dir)
  .filter(name => /\.test\.[cm]js$/.test(name))
  .sort()
let failed = 0
for (const name of files) {
  console.log('\n' + name)
  // Run in a fresh process for each file to isolate the test-only HTTP adapter.
  const test = spawnSync(
    process.execPath,
    ['--test', '--test-isolation=none', ...process.argv.slice(2), name],
    { cwd: dir, stdio: 'inherit', timeout: 60000 }
  )
  if (test.status !== 0) {
    failed++
    if (test.error) console.error(test.error.message)
  }
}
if (failed) process.exitCode = 1
