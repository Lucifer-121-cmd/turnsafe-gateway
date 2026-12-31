import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { createProviderQueue } from '../src/provider-queue.mjs'

const provider = { id: 'provider-fixture' }
const profile = { id: 'profile-fixture', concurrency: 1 }
const job = { provider, profile }

async function until(predicate, timeout = 500) {
  const end = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('condition was not reached')
    await wait(1)
  }
}

test('provider queue admits requests in FIFO order at concurrency one', async () => {
  const queue = createProviderQueue({ perProvider: 1 })
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers())
  const started = []
  const positions = []
  const tasks = gates.map((gate, index) => queue.run(job, async () => {
    started.push(index)
    await gate.promise
    return index
  }, { onQueued: position => positions.push([index, position]) }))

  await until(() => started.length === 1 && queue.snapshot().queued === 2)
  assert.deepEqual(started, [0])
  assert.deepEqual(positions, [[1, 1], [2, 2]])

  gates[0].resolve()
  await until(() => started.length === 2)
  assert.deepEqual(started, [0, 1])
  gates[1].resolve()
  await until(() => started.length === 3)
  assert.deepEqual(started, [0, 1, 2])
  gates[2].resolve()
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2])
  assert.deepEqual(queue.snapshot(), { queued: 0, active: 0, providers: [] })
})

test('queued requests can be cancelled without disturbing the active request', async () => {
  const queue = createProviderQueue({ perProvider: 1 })
  const active = Promise.withResolvers()
  const first = queue.run(job, async () => {
    await active.promise
    return 'first'
  })
  await until(() => queue.snapshot().active === 1)

  const controller = new AbortController()
  const second = queue.run(job, () => 'second', { signal: controller.signal })
  await until(() => queue.snapshot().queued === 1)
  controller.abort()
  await assert.rejects(second, error => error.code === 'CLIENT_GONE')
  assert.deepEqual(queue.snapshot(), {
    queued: 0,
    active: 1,
    providers: [{ providerId: provider.id, active: 1, queued: 0, pausedUntil: null }],
  })

  active.resolve()
  assert.equal(await first, 'first')
})

test('closing the gateway rejects queued work while allowing the active task to finish', async () => {
  const queue = createProviderQueue({ perProvider: 1 })
  const active = Promise.withResolvers()
  const first = queue.run(job, async () => {
    await active.promise
    return 'first'
  })
  await until(() => queue.snapshot().active === 1)
  const second = queue.run(job, () => 'second')
  await until(() => queue.snapshot().queued === 1)

  queue.close()
  await assert.rejects(second, error => error.code === 'GATEWAY_STOPPING')
  active.resolve()
  assert.equal(await first, 'first')
})

test('provider pause holds newly queued work until Retry-After expires', async () => {
  const queue = createProviderQueue({ perProvider: 2 })
  queue.pause(provider, 45)
  let started = false
  const task = queue.run({ provider, profile: { ...profile, concurrency: 2 } }, () => {
    started = true
    return 'done'
  })
  await wait(10)
  assert.equal(started, false)
  assert.equal(queue.snapshot().queued, 1)
  assert.equal(await task, 'done')
  assert.equal(started, true)
})

test('separate provider accounts can use their slots concurrently', async () => {
  const queue = createProviderQueue({ perProvider: 1 })
  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  const started = []
  const tasks = gates.map((gate, index) => queue.run({
    provider: { id: 'provider-' + index },
    profile: { id: 'profile-' + index, concurrency: 1 },
  }, async () => {
    started.push(index)
    await gate.promise
    return index
  }))

  await until(() => started.length === 2)
  assert.deepEqual(started, [0, 1])
  gates.forEach(gate => gate.resolve())
  assert.deepEqual(await Promise.all(tasks), [0, 1])
})
