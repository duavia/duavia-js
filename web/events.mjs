import {randomBytes} from 'node:crypto'
import {readdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {constants} from 'node:os'
import dgram from 'unix-dgram'
import {fail, home, md5} from './common.mjs'

const prefix = scope => 'sse-' + md5(scope).toString('hex') + '-'
const notification = Buffer.from('1')

export function adminPublish(scope) {
  const name = prefix(scope)
  const paths = readdirSync(home).filter(entry => entry.startsWith(name))
  if (!paths.length) return
  const socket = dgram.createSocket('unix_dgram')
  try {
    for (const entry of paths) {
      const path = join(home, entry)
      socket.send(notification, 0, notification.length, path, error => {
        if (error?.errno === -constants.errno.ECONNREFUSED) rmSync(path, {force: true})
      })
    }
  } finally {
    socket.close()
  }
}

export function listenToActivity({res}, scope, authorize) {
  if (res.destroyed || res.writableEnded) return
  const path = join(home, prefix(scope) + randomBytes(6).toString('hex'))
  if (Buffer.byteLength(path) >= 108) fail(503, 'unavailable')
  const socket = dgram.createSocket('unix_dgram')
  let pending = false
  let checking = false
  let closed = false
  let heartbeat

  function close() {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    socket.close()
    rmSync(path, {force: true})
    if (!res.destroyed && !res.writableEnded) res.end()
  }

  async function notify() {
    if (closed || checking || !pending || res.writableNeedDrain) return
    checking = true
    try {
      await authorize()
      if (!closed && !res.writableNeedDrain) {
        pending = false
        res.write('data: changed\n\n')
      }
    } catch {
      close()
    } finally {
      checking = false
    }
  }

  try {
    socket.bind(path)
  } catch {
    socket.close()
    fail(503, 'unavailable')
  }
  socket.once('error', close)
  socket.on('message', () => {
    pending = true
    void notify()
  })
  res.once('close', close)
  res.once('error', close)
  res.on('drain', notify)
  res.writeHead(200, {
    'Cache-Control': 'no-store', 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no'
  })
  res.write('retry: 2000\ndata: ready\n\n')
  heartbeat = setInterval(() => {
    if (!res.writableNeedDrain) res.write(': alive\n\n')
  }, 15000)
}
