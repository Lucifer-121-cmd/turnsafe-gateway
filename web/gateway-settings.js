export const MiB = 1024 * 1024
export const defaultLimits = Object.freeze({ maxBodyMiB: 128, maxBufferMiB: 256 })
export const maxBodyMiB = 512
export const maxBufferMiB = 4096
export function limitsError(body, buffer) {
  if (!Number.isInteger(body) || body < 1 || body > maxBodyMiB) return 'Use a whole request size from 1 to ' + maxBodyMiB + ' MiB.'
  if (!Number.isInteger(buffer) || buffer < 1 || buffer > maxBufferMiB) return 'Use a whole shared buffer size from 1 to ' + maxBufferMiB + ' MiB.'
  if (buffer < body * 2) return 'Allow at least ' + body * 2 + ' MiB for the upload and prepared request together.'
  return ''
}
export const efforts = Object.freeze({ inherit: 'Use client setting', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' })
export const reportedEfforts = Object.freeze(Object.keys(efforts).filter(value => value !== 'inherit'))
export function effortHelp(value) {
  if (value === 'persistent') return 'Responses only. Adds the hosted clock and a 24-hour deadline, removing fixed effort.'
  if (value === 'ultra') return 'Codex preset. Apply to Codex. It never enables subagents.'
  if (value === 'max') return 'Requests Max on supported providers.'
  return 'Override the client setting. Model support can vary.'
}
export function effortError(effort, protocol, responses) {
  if (effort === 'persistent' && (!responses || !['native', 'responses'].includes(protocol))) return 'Persistent requires Responses.'
  if (effort === 'ultra' && (!responses || !['native', 'responses'].includes(protocol))) return 'Ultra requires a Responses provider.'
  if (effort === 'max' && protocol === 'google') return 'Max is unavailable for Google.'
  return ''
}
