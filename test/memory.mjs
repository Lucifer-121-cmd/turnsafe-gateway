// Test-only adapter. Run each file in its own Node test process. No real
// network activity occurs, including for unexpected mock destinations.
import http from 'node:http'
import { duplexPair, Readable } from 'node:stream'

const servers = new Map()
let nextPort = 34000
export function installMemoryTransport() {
  if (process.env.GATEWAY_TEST_TCP === '1') return
  http.Server.prototype.listen = function (port, host, callback) {
    if (typeof port === 'object') {
      host = port.host
      port = port.port
    }
    if (host !== '127.0.0.1') throw Error('Expected mock loopback host')
    const id = port || ++nextPort
    if (servers.has(id)) {
      process.nextTick(() => this.emit('error', Object.assign(Error('busy'), { code: 'EADDRINUSE' })))
      return this
    }
    const sockets = new Set()
    servers.set(id, this)
    const hold = setInterval(() => {}, 30000)
    this.address = () => ({ port: id, address: host, family: 'IPv4' })
    this.on('connection', socket => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    this.closeAllConnections = () => {
      for (const s of sockets) s.destroy()
    }
    this.close = done => {
      clearInterval(hold)
      servers.delete(id)
      this.closeAllConnections()
      process.nextTick(() => {
        this.emit('close')
        done?.()
      })
      return this
    }
    if (callback) this.once('listening', callback)
    process.nextTick(() => this.emit('listening'))
    return this
  }
  const agent = new http.Agent({ keepAlive: false })
  agent.createConnection = (opt, cb) => {
    const server = servers.get(Number(opt.port))
    if (opt.host !== '127.0.0.1' || !server) {
      process.nextTick(cb, Object.assign(Error('No fixture'), { code: 'ECONNREFUSED' }))
      return
    }
    const [client, source] = duplexPair()
    for (const [side, other] of [
      [client, source],
      [source, client],
    ]) {
      Object.assign(side, {
        remoteAddress: '127.0.0.1',
        localAddress: '127.0.0.1',
        remotePort: side === client ? opt.port : 55000,
        localPort: side === client ? 55000 : opt.port,
        connecting: false,
        pending: false,
      })
      let timer
      side.setNoDelay = side.setKeepAlive = side.ref = side.unref = () => side
      side.destroySoon = () => side.end()
      side.setTimeout = (ms, fn) => {
        clearTimeout(timer)
        timer = ms ? setTimeout(() => side.emit('timeout'), ms).unref() : null
        if (fn) side.once('timeout', fn)
        return side
      }
      for (const method of ['push', 'write']) {
        const original = side[method]
        side[method] = function (...args) {
          timer?.refresh()
          return original.apply(this, args)
        }
      }
      side.once('close', () => {
        clearTimeout(timer)
        other.destroy()
      })
    }
    server.emit('connection', source)
    return client
  }
  http.globalAgent = agent
  globalThis.fetch = (url, options = {}) =>
    new Promise((resolve, reject) => {
      if (!String(url).startsWith('http://127.0.0.1:')) return reject(Error('Unexpected destination in test'))
      const { method, headers, body, signal } = options
      const req = http.request(url, { method, headers, signal, agent }, res => {
        const empty = [204, 304].includes(res.statusCode) || method === 'HEAD'
        if (empty) res.resume()
        const headers = new Headers()
        for (const [name, v] of Object.entries(res.headers))
          for (const h of [].concat(v)) headers.append(name, h)
        resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, headers }))
      })
      req.on('error', reject)
      req.end(body)
    })
}
