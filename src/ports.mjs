import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { InputError, int } from './storage.mjs'

export function parsePort(raw) {
  const text = String(raw ?? '').trim()
  return int(/^\d{1,5}$/.test(text) ? Number(text) : NaN, 'Port', 1, 65535)
}
export async function bind(server, port) {
  const ready = once(server, 'listening')
  server.listen({ host: '127.0.0.1', port, exclusive: true })
  await ready
}

// Bind the real listener directly. A port availability probe would race the bind.
// Keep a single readline iterator so piped answers survive a second conflict.
export async function choosePort(
  server,
  preferred,
  { input = process.stdin, output = process.stderr, prompt = true, listen = bind, afterBind = () => {} } = {}
) {
  let port = parsePort(preferred)
  let rl, answers
  const stop = () => rl?.close()
  try {
    for (;;) {
      try {
        await listen(server, port)
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        const msg = `The port ${port} is being used.`
        if (!prompt) throw new InputError(msg + ' Choose another port with --port or GATEWAY_PORT.')
        if (!rl) {
          rl = createInterface({
            input,
            output,
            terminal: Boolean(input.isTTY && output.isTTY),
            crlfDelay: Infinity,
          })
          answers = rl[Symbol.asyncIterator]()
          rl.on('SIGINT', stop)
        }
        let question = msg + ' Please type a new port to use: '
        for (;;) {
          output.write(question)
          const line = await answers.next()
          if (line.done)
            throw new InputError(
              'No new port selected. Run again with --port 20571 or enter an available port.'
            )
          try {
            port = parsePort(line.value)
            break
          } catch {
            question = 'Please enter a whole number from 1 to 65535: '
          }
        }
        continue
      }
      try {
        await afterBind(port)
      } catch (error) {
        server.close()
        throw error
      }
      return port
    }
  } finally {
    rl?.close()
  }
}
