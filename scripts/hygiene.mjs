// Run from the repository root. Inspect the index, including new files in a staged release.
// Print filenames only so a suspected secret never appears in the CI log.
import { execFileSync } from 'node:child_process'

function git(...args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    // A child-process error can include the entire stdout buffer.
    throw Error('Unable to read the Git index. Check the checkout and staged file sizes.')
  }
}
const files = git('ls-files', '-z').split('\0').filter(Boolean)
const privatePath = /(^|\/)(node_modules\/|\.env(?:\.|$)|\.(?:unified|turnsafe)-gateway(?:-v2)?\/|(?:data|state|fold-archive|fold-cache)\/|(?:config|sessions|usage|session-state)\.json$|gateway\.lock$|.+\.(?:pem|key|p12|log|jsonl|sqlite\w*|db|ugbackup|zip|cache)$)/i
const credential = /(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|#unlock=[a-f0-9]{48})/
const userPath = /(?:\/(?:home|Users)\/[\w.-]+\/|[A-Za-z]:\\Users\\)/
for (const path of files) {
  if (privatePath.test(path) || /(^|\/)turnsafe-(?:activity-.*\.json|breakdown-.*\.csv)$/i.test(path)) {
    console.error('Private or generated file tracked:', path)
    process.exitCode = 1
  } else if (!/\.(?:woff2|png)$/.test(path)) {
    const content = git('show', ':' + path)
    if (credential.test(content) || userPath.test(content)) {
      console.error('Review potential secret or local user path in', path)
      process.exitCode = 1
    }
  }
}
if (!process.exitCode) console.log('Checked %d tracked files for private data and generated state.', files.length)
