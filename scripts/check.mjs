import { readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

for (const folder of ['src', 'test', 'scripts', 'web']) {
  const dir = fileURLToPath(new URL('../' + folder + '/', import.meta.url))
  for (const name of readdirSync(dir).filter(n => /\.[cm]?js$/.test(n))) {
    execFileSync(process.execPath, ['--check', join(dir, name)], { stdio: 'inherit' })
  }
}
console.log('Syntax checks passed.')
