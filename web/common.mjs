import {createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createConnection} from 'node:net'
import mysql from 'mysql2/promise'
import {connectOdbc} from './odbc.mjs'
import {legacySql} from './mysql.mjs'

export const home = process.env.DUAVIA_HOME || '/var/lib/duavia'
const master = readFileSync(process.env.DUAVIA_MASTER || '/run/secrets/master')
export const md5 = value => createHash('md5').update(value).digest()
const kid = md5(master).toString('hex')
const locks = new Map()

export async function locked(name, callback) {
  const previous = locks.get(name)
  let unlock
  const current = new Promise(resolve => { unlock = resolve })
  locks.set(name, current)
  await previous
  try {
    return await callback()
  } finally {
    unlock()
    if (locks.get(name) === current) locks.delete(name)
  }
}

export function equal(a, b) {
  if (![a, b].every(v => typeof v === 'string' || Buffer.isBuffer(v))) return false
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function fail(status, code = 'unavailable') {
  throw Object.assign(new Error(code), {problem: true, status, code})
}

export function send({res}, data, status = 200) {
  const output = JSON.stringify(data)
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
  res.end(output)
}

export function seal(value) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', master, nonce)
  cipher.setAAD(Buffer.from('duavia.' + kid))
  const payload = Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return kid + '.' + payload.toString('base64').replaceAll('+', '-').replaceAll('/', '_')
}

export function decrypt(input) {
  const parts = input.toString().split('.')
  if (parts.length > 2 || (parts.length === 2 && parts[0] !== kid)) fail(503)
  const payload = Buffer.from(parts.at(-1), 'base64url')
  if (payload.length < 28) fail(503)
  const cipher = createDecipheriv('aes-256-gcm', master, payload.subarray(0, 12))
  cipher.setAuthTag(payload.subarray(-16))
  cipher.setAAD(Buffer.from(parts.length === 2 ? 'duavia.' + kid : 'duavia'))
  return Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()]).toString()
}

export function health() {
  const state = JSON.parse(readFileSync(join(home, 'health'), 'utf8'))
  if (!Number.isFinite(state.at) || Date.now() / 1000 - state.at > 12) fail(503)
  return state
}

export async function database(config) {
  const {host, port, database, runtime, mysqlCa} = config
  const version = Number(config.mysqlVersion ?? 80400)
  const charset = version >= 50503 ? 'utf8mb4' : 'utf8'
  const db = config.mysqlDsn ? await connectOdbc(config) : await mysql.createConnection({
    host, port: Number(port), database, user: runtime.user, password: runtime.password,
    charset, timezone: 'Z', dateStrings: true, jsonStrings: true,
    connectTimeout: 6000, supportBigNumbers: true, flags: '-LOCAL_FILES',
    ssl: {ca: mysqlCa || undefined, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2'}
  })
  try {
    db.mysqlVersion = version
    db.legacy = Boolean(config.legacyMysql)
    if (version >= 40103) await db.query("SET time_zone='+00:00'")
    if (config.mysqlDsn && version >= 40100) await db.query('SET NAMES ' + charset)
    return db
  } catch (error) {
    db.destroy()
    throw error
  }
}

export async function rows(db, sql, params = []) {
  return (await db.execute(db.legacy ? legacySql(db, sql) : sql, params))[0]
}

export function parseData(text) {
  return JSON.parse(text, (key, value, context) =>
    Number.isInteger(value) && !Number.isSafeInteger(value) ? JSON.rawJSON(context.source) : value)
}

export function requestObject(raw) {
  let obj
  try {
    obj = parseData(Buffer.isBuffer(raw) ? new TextDecoder('utf-8', {fatal: true}).decode(raw) : raw)
  } catch {
    fail(400, 'invalid-body')
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(400, 'invalid-body')
  return obj
}

export async function work(command, args) {
  const frame = JSON.stringify([command, args]) + '\n'
  if (Buffer.byteLength(frame) > 16777216) fail(413, 'limit')
  const socket = createConnection(join(home, command === 'network' ? 'network.sock' : 'jobs.sock'))
  socket.setTimeout(285000, () => socket.destroy(new Error('worker timeout')))
  try {
    socket.write(frame)
    const chunks = []
    for await (const chunk of socket) chunks.push(chunk)
    const [status, response] = parseData(Buffer.concat(chunks).toString())
    if (status !== 200) fail(status, response)
    return response
  } catch (error) {
    if (command === 'network' && !error.status) fail(503, 'network-offline')
    throw error
  } finally {
    socket.destroy()
  }
}
