// Per-provider FIFO admission. The queue holds only request coordinators.
// Request bodies remain owned by the gateway request and are released through
// the normal request lifecycle.

export class ProviderQueueClosed extends Error {
  constructor() {
    super('Provider queue is shutting down.')
    this.name = 'ProviderQueueClosed'
    this.code = 'GATEWAY_STOPPING'
  }
}

function abortError() {
  const error = new Error('The client disconnected while waiting for a provider slot.')
  error.name = 'AbortError'
  error.code = 'CLIENT_GONE'
  return error
}

export function createProviderQueue({ perProvider = 12, onChange = () => {} } = {}) {
  const queues = new Map()
  const activeProviders = new Map()
  const activeProfiles = new Map()
  const pausedUntil = new Map()
  let closed = false
  let queued = 0

  const providerId = job => job.provider.id
  const profileId = job => job.profile.id
  const profileLimit = job => job.profile.concurrency > 0 ? job.profile.concurrency : perProvider
  const providerActive = job => activeProviders.get(providerId(job)) ?? 0
  const profileActive = job => activeProfiles.get(profileId(job)) ?? 0

  function changed() {
    try { onChange() } catch {}
  }

  function canStart(job) {
    const until = pausedUntil.get(providerId(job)) ?? 0
    return until <= Date.now() && providerActive(job) < perProvider && profileActive(job) < profileLimit(job)
  }

  function bump(map, key, delta) {
    const next = (map.get(key) ?? 0) + delta
    if (next > 0) map.set(key, next)
    else map.delete(key)
  }

  function scheduleDrain(key, delay) {
    if (delay <= 0) return drain(key)
    const timer = setTimeout(() => drain(key), Math.min(delay, 2147483647))
    timer.unref?.()
  }

  function drain(key) {
    const queue = queues.get(key)
    if (!queue) return
    for (;;) {
      const item = queue[0]
      if (!item || !canStart(item)) break
      queue.shift()
      queued--
      if (item.aborted) continue
      item.started = true
      item.cleanup?.()
      bump(activeProviders, key, 1)
      bump(activeProfiles, profileId(item), 1)
      changed()
      Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          bump(activeProviders, key, -1)
          bump(activeProfiles, profileId(item), -1)
          changed()
          drain(key)
        })
    }
    if (!queue.length) queues.delete(key)
    else {
      const until = pausedUntil.get(key) ?? 0
      if (until > Date.now()) scheduleDrain(key, until - Date.now())
    }
    changed()
  }

  function hasImmediateSlot(job) {
    const queue = queues.get(providerId(job))
    return !queue?.length && canStart(job)
  }

  function run(job, task, { signal, onQueued } = {}) {
    if (closed) return Promise.reject(new ProviderQueueClosed())
    if (signal?.aborted) return Promise.reject(abortError())
    const key = providerId(job)
    drain(key)
    return new Promise((resolve, reject) => {
      const queue = queues.get(key) ?? []
      if (!queues.has(key)) queues.set(key, queue)
      const item = { ...job, task, resolve, reject, started: false, aborted: false, cleanup: null }
      const remove = () => {
        if (!item.aborted && !item.started) {
          const index = queue.indexOf(item)
          if (index >= 0) {
            queue.splice(index, 1)
            queued--
            item.aborted = true
            reject(abortError())
            if (!queue.length) queues.delete(key)
            drain(key)
          }
        }
      }
      if (signal) {
        signal.addEventListener('abort', remove, { once: true })
        item.cleanup = () => signal.removeEventListener('abort', remove)
      }
      queue.push(item)
      queued++
      if (queue.length > 1 || !canStart(item)) onQueued?.(queue.length)
      drain(key)
    })
  }

  function pause(provider, delayMs) {
    const key = provider.id ?? provider
    const delay = Number.isFinite(delayMs) ? Math.max(0, Math.ceil(delayMs)) : 0
    if (!delay) return
    const until = Date.now() + delay
    if (until > (pausedUntil.get(key) ?? 0)) pausedUntil.set(key, until)
    scheduleDrain(key, delay)
    changed()
  }

  function snapshot() {
    const providers = []
    const keys = new Set([...queues.keys(), ...activeProviders.keys(), ...pausedUntil.keys()])
    for (const key of keys) {
      const queue = queues.get(key)
      const until = pausedUntil.get(key) ?? 0
      if (!queue?.length && !activeProviders.has(key) && until <= Date.now()) {
        pausedUntil.delete(key)
        continue
      }
      providers.push({
        providerId: key,
        active: activeProviders.get(key) ?? 0,
        queued: queue?.length ?? 0,
        pausedUntil: until > Date.now() ? until : null,
      })
    }
    return { queued, active: [...activeProviders.values()].reduce((sum, count) => sum + count, 0), providers }
  }

  function close() {
    closed = true
    const error = new ProviderQueueClosed()
    for (const [key, queue] of queues) {
      for (const item of queue) {
        item.cleanup?.()
        item.aborted = true
        item.reject(error)
      }
      queues.delete(key)
    }
    queued = 0
    changed()
  }

  return { run, hasImmediateSlot, pause, snapshot, close }
}
