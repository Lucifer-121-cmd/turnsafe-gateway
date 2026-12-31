// Shared by the provider editor, the copyable TOML and the local writer.
// These are Codex client preferences, independent of gateway input budgets.
export const DEFAULT_WINDOW = 1_000_000
export const DEFAULT_COMPACT = 950_000

export function validModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value)
}

export function contextError(window, compact) {
  if (!Number.isSafeInteger(window) || window < 2) return 'Enter a context window of at least 2 whole tokens.'
  if (!Number.isSafeInteger(compact) || compact < 1) return 'Enter a positive whole number for auto-compact.'
  if (compact >= window) return 'Auto-compact must be below the context window.'
  return ''
}

export function codexModel(providers) {
  const model = providers[0]?.model
  if (!providers.length || providers.some(p => !validModel(p.model)))
    return { error: 'Select a model in Providers & routing before applying to Codex.' }
  if (providers.some(p => p.model !== model))
    return { error: 'This pool has different models. Use a pinned key or select the same model or alias on all eligible providers.' }
  const codexContextWindow = Math.min(...providers.map(p => p.codexContextWindow ?? DEFAULT_WINDOW))
  const codexAutoCompact = Math.min(...providers.map(p => p.codexAutoCompact ?? DEFAULT_COMPACT))
  const error = contextError(codexContextWindow, codexAutoCompact)
  return error ? { error } : { model, codexContextWindow, codexAutoCompact }
}

export function codexFields(settings) {
  return {
    model: settings.model,
    model_context_window: settings.codexContextWindow,
    model_auto_compact_token_limit: settings.codexAutoCompact,
  }
}
