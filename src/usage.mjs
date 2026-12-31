import fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, privateRead } from './storage.mjs'

const version = 1
const dayKey = () => new Date().toISOString().slice(0, 10)
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000000
// Count the existing wire buffer directly. Large histories need no extra
// decoded copy just to estimate the cost of the next attempt.
export const tokenEstimate = value => Math.ceil((Buffer.isBuffer(value) ? value.length : Buffer.byteLength(String(value ?? ''), 'utf8')) / 4)
// Some providers report only the prompt count. Keep it for comparison
// without turning partial usage into an authoritative billing record.
function normalizedUsage(data) {
  if (!data?.usageMetadata) return data?.response?.usage ?? data?.usage ?? data?.completion?.usage
  const g = data.usageMetadata
  const thoughts = g.thoughtsTokenCount ?? 0
  return {
    input_tokens: g.promptTokenCount,
    output_tokens: validCount(g.candidatesTokenCount) && validCount(thoughts)
      ? g.candidatesTokenCount + thoughts : undefined,
  }
}
export function extractInputTokens(data) {
  const usage = normalizedUsage(data)
  const input = usage?.input_tokens ?? usage?.prompt_tokens ?? usage?.inputTokens
  return validCount(input) ? input : undefined
}
export function extractUsage(data) {
  const usage = normalizedUsage(data)
  if (!usage) return null
  const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens
  const output = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens
  if (!validCount(input) || !validCount(output)) return null
  return { source: 'provider', input, output }
}
export function costFor(rate, input, output) {
  if (!rate || rate.inputRate == null || rate.outputRate == null) return null
  return Math.round(((rate.inputRate * input + rate.outputRate * output) / 1e6) * 1e8) / 1e8
}
function tuple(row) {
  return [row.day, row.providerId, row.account, row.profileId, row.model, row.source].join('\0')
}
// The estimator never edits request history. It reports a rough UTF-8 byte
// estimate alongside exact provider counts whenever the response exposes them.
export function usageStore(dir) {
  const file = join(dir, 'usage.json')
  const totals = new Map()
  const reservations = new Map()
  if (fs.existsSync(file)) {
    const saved = JSON.parse(privateRead(file))
    if (saved.version === version && Array.isArray(saved.entries))
      for (const row of saved.entries.slice(-10000)) {
        if (
          !row ||
          typeof row.day !== 'string' ||
          !['providerId', 'account', 'profileId', 'model'].every(k => typeof row[k] === 'string') ||
          !['provider', 'estimate'].includes(row.source) ||
          !validCount(row.input) ||
          !validCount(row.output) ||
          !Number.isFinite(row.usd) ||
          row.usd < 0 ||
          typeof row.priced !== 'boolean'
        )
          continue
        const normalized = {
          ...row,
          unknownAttempts:
            Number.isSafeInteger(row.unknownAttempts) && row.unknownAttempts >= 0 ? row.unknownAttempts : 0,
        }
        totals.set(tuple(normalized) + '\0' + (normalized.priced ? 'priced' : 'unpriced'), normalized)
      }
  }
  let timer,
    dirty = false
  function flush() {
    clearTimeout(timer)
    timer = null
    if (!dirty) return
    const cutoff = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)
    const rows = [...totals.values()].filter(row => row.day >= cutoff).slice(-10000)
    atomicWrite(file, JSON.stringify({ version, entries: rows }) + '\n')
    dirty = false
  }
  function changed() {
    dirty = true
    if (!timer)
      timer = setTimeout(() => {
        try {
          flush()
        } catch {
          console.warn('Could not persist local usage totals. Check data directory permissions.')
        }
      }, 700).unref()
  }
  function recost(row, provider) {
    if (row.priced) return row.usd
    const rate = provider.rates.find(item => item.model === row.model)
    return costFor(rate, row.input, row.output)
  }
  function currentForProfile(profileId, provider, day = dayKey()) {
    let recorded = 0
    for (const row of totals.values()) {
      if (row.day !== day || row.profileId !== profileId) continue
      const value = recost(row, provider)
      if (value === null) return Infinity
      recorded += value
    }
    const held = [...reservations.values()]
      .filter(row => row.day === day && row.profileId === profileId)
      .reduce((sum, row) => sum + row.usd, 0)
    return recorded + held
  }
  function reserve({
    provider,
    profile,
    model,
    input,
    outputReserve = profile.outputReserve,
    attempts = profile.maxAttempts ?? 1,
  }) {
    const estimateInput = tokenEstimate(input)
    if (!profile.dailyUsd)
      return { id: null, estimateUsd: null, unpriced: false, inputEstimate: estimateInput, outputReserve }
    const rate = provider.rates.find(row => row.model === model)
    const estimateUsd = costFor(rate, estimateInput * attempts, outputReserve * attempts)
    if (estimateUsd === null)
      return {
        blocked: true,
        unpriced: true,
        reason: 'No input and output prices are configured for ' + model + '.',
      }
    const spent = currentForProfile(profile.id, provider)
    if (!Number.isFinite(spent))
      return {
        blocked: true,
        unpriced: true,
        reason:
          'Recent model usage is unpriced. Add a rate for each recent model or remove the daily spending limit.',
      }
    if (spent + estimateUsd > profile.dailyUsd + 1e-8) {
      return {
        blocked: true,
        unpriced: false,
        reason: 'This profile’s estimated daily spending limit is reached.',
      }
    }
    const id = randomUUID()
    reservations.set(id, { id, day: dayKey(), profileId: profile.id, usd: estimateUsd })
    return { id, estimateUsd, unpriced: false, inputEstimate: estimateInput, outputReserve }
  }
  function reconcile(
    hold,
    { provider, profile, model, inputEstimate, input, reported, responseText, responseBytes, attempts }
  ) {
    const reserve = hold?.id ? reservations.get(hold.id) : null
    if (reserve) reservations.delete(hold.id)
    const rate = provider.rates.find(row => row.model === model)
    const records = attempts ?? [
      {
        source: reported?.source === 'provider' ? 'provider' : 'estimate',
        input:
          reported?.input ?? (Number.isSafeInteger(inputEstimate) ? inputEstimate : tokenEstimate(input)),
        output:
          reported?.output ??
          (Number.isSafeInteger(responseBytes) ? Math.ceil(responseBytes / 4) : tokenEstimate(responseText)),
      },
    ]
    const sums = {
      provider: { input: 0, output: 0, usd: 0, priced: true },
      estimate: { input: 0, output: 0, usd: 0, priced: true },
      unknown: 0,
    }
    for (const attempt of records) {
      if (attempt?.source === 'unknown') {
        sums.unknown++
        const inputTokens = attempt.input ?? inputEstimate ?? tokenEstimate(input)
        const outputTokens = hold?.outputReserve ?? profile.outputReserve
        const estimate = costFor(rate, inputTokens, outputTokens)
        sums.estimate.input += inputTokens
        sums.estimate.output += outputTokens
        if (estimate === null) sums.estimate.priced = false
        else sums.estimate.usd += estimate
        continue
      }
      if (
        !['provider', 'estimate'].includes(attempt?.source) ||
        !validCount(attempt.input) ||
        !validCount(attempt.output)
      )
        continue
      const target = sums[attempt.source]
      target.input += attempt.input
      target.output += attempt.output
      const amount = costFor(rate, attempt.input, attempt.output)
      if (amount === null) target.priced = false
      else target.usd += amount
    }
    for (const source of ['provider', 'estimate']) {
      const group = sums[source]
      if (!group.input && !group.output && group.priced) continue
      const usd = group.priced ? Math.round(group.usd * 1e8) / 1e8 : null
      const key =
        tuple({
          day: dayKey(),
          providerId: provider.id,
          account: provider.account,
          profileId: profile.id,
          model,
          source,
        }) +
        '\0' +
        (usd === null ? 'unpriced' : 'priced')
      const row = totals.get(key) ?? {
        day: dayKey(),
        providerId: provider.id,
        account: provider.account,
        profileId: profile.id,
        model,
        source,
        input: 0,
        output: 0,
        usd: 0,
        priced: usd !== null,
        unknownAttempts: 0,
      }
      row.input += group.input
      row.output += group.output
      if (usd !== null) row.usd = Math.round((row.usd + usd) * 1e8) / 1e8
      if (source === 'estimate') row.unknownAttempts += sums.unknown
      totals.delete(key)
      totals.set(key, row)
    }
    while (totals.size > 10000) totals.delete(totals.keys().next().value)
    changed()
    const inputTokens = sums.provider.input + sums.estimate.input
    const outputTokens = sums.provider.output + sums.estimate.output
    const amounts = [sums.provider, sums.estimate]
    const reportedUsage = records.some(a => a?.source === 'provider')
    const estimatedUsage = records.some(a => a?.source === 'unknown' || a?.source === 'estimate')
    const priced = amounts.every(group => group.priced)
    const usd = priced ? Math.round(amounts.reduce((sum, group) => sum + group.usd, 0) * 1e8) / 1e8 : null
    return {
      source: reportedUsage ? (estimatedUsage ? 'mixed' : 'provider') : 'estimate',
      reportedInput: sums.provider.input,
      estimatedInput: sums.estimate.input,
      input: inputTokens,
      output: outputTokens,
      usd,
      priced,
      unknownAttempts: sums.unknown,
      exceeded: !!(
        profile.dailyUsd &&
        usd !== null &&
        currentForProfile(profile.id, provider) > profile.dailyUsd
      ),
    }
  }
  function cancel(hold) {
    if (hold?.id && reservations.delete(hold.id)) changed()
  }
  function today(routes) {
    const day = dayKey()
    const result = routes.map(({ provider, profile }) => {
      const rows = [...totals.values()].filter(row => row.day === day && row.profileId === profile.id)
      const inputTokens = rows.reduce((sum, row) => sum + row.input, 0)
      const outputTokens = rows.reduce((sum, row) => sum + row.output, 0)
      let spend = 0
      const unpriced = []
      for (const row of rows) {
        const amount = recost(row, provider)
        if (amount === null) unpriced.push(row.model)
        else spend += amount
      }
      const estimatedUsd = Math.round(spend * 1e6) / 1e6
      const unpricedModels = [...new Set(unpriced)]
      const unknownAttempts = rows.reduce((sum, row) => sum + (row.unknownAttempts ?? 0), 0)
      const held = [...reservations.values()]
        .filter(row => row.day === day && row.profileId === profile.id)
        .reduce((sum, row) => sum + row.usd, 0)
      const remainingUsd =
        profile.dailyUsd && !unpricedModels.length
          ? Math.max(0, Math.round((profile.dailyUsd - estimatedUsd - held) * 1e6) / 1e6)
          : null
      return {
        profileId: profile.id,
        providerId: provider.id,
        inputTokens,
        outputTokens,
        estimatedUsd,
        reservedUsd: Math.round(held * 1e6) / 1e6,
        limitUsd: profile.dailyUsd,
        remainingUsd,
        unpricedModels,
        unknownAttempts,
      }
    })
    return result
  }
  return {
    reserve,
    reconcile,
    cancel,
    today,
    flush,
    get totals() {
      return [...totals.values()]
    },
    get reservations() {
      return [...reservations.values()]
    },
  }
}
