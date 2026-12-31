import {createHash, createHmac} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import {isIP} from 'node:net'
import {addressBytes} from './mysql.mjs'
import {join} from 'node:path'
import {decrypt, equal, fail, health, home, rows} from './common.mjs'

const signedHeaders = ['signature', 'signature-input', 'content-digest', 'idempotency-key', 'host']
const required = ['@method', '@target-uri', 'content-digest', 'idempotency-key']
const digestAlgorithms = new Map([['sha-256', 'sha256'], ['sha-512', 'sha512']])
const ipAccess = JSON.parse(readFileSync(new URL('../contracts/ip-access.json', import.meta.url), 'utf8'))

async function clientRateLimit(ctx, db, ip) {
  const [setting] = await rows(db, ipAccess.limit)
  const rpm = Number(setting?.rpm ?? 0)
  if (rpm <= 0) return
  let observed
  await db.beginTransaction()
  try {
    const sql = db.legacy ? ipAccess.legacy : ipAccess
    if (db.legacy) await rows(db, sql.init, [ip])
    await rows(db, sql.count, db.legacy ? [rpm, ip] : [ip, rpm])
    const [current] = await rows(db, sql.observed, [ip])
    observed = current
    await db.commit()
  } catch (error) {
    await db.rollback()
    throw error
  }
  if (observed?.hits == null || observed.retry_after == null) fail(503)
  if (Number(observed.hits) > rpm) {
    ctx.res.setHeader('Retry-After', String(Math.max(1, Number(observed.retry_after))))
    fail(429, 'rate-limit')
  }
}

export async function principal(ctx, db) {
  if (!health().running || existsSync(join(home, 'paused'))) fail(503, 'unavailable')
  const addresses = ctx.req.headersDistinct['x-duavia-client-ip']
  if (addresses?.length !== 1 || !isIP(addresses[0]) || addresses[0].includes('%')) fail(403, 'ip-denied')
  const ip = db.legacy ? addressBytes(addresses[0]) : addresses[0]
  await clientRateLimit(ctx, db, ip)
  const headers = ctx.req.headersDistinct.authorization
  if (headers?.length !== 1) fail(401, 'unauthorized')
  const token = /^Bearer ([a-z0-9_-]{1,96})\.([^,\s]+)$/i.exec(headers[0])
  if (!token) fail(401, 'unauthorized')
  const [row] = await rows(db, `SELECT a.scope_id,a.connection_id,a.material FROM ixl_credentials a
    JOIN ixl_connections b USING(scope_id,connection_id) JOIN ixl_scopes s ON s.scope_id=a.scope_id
    WHERE a.credential_id=? AND a.kind='bearer' AND a.status='active' AND b.status='active'
    AND s.status='active' AND a.valid_from<=UTC_TIMESTAMP(6) AND a.revoked_at IS NULL
    AND (a.expires_at IS NULL OR a.expires_at>UTC_TIMESTAMP(6))`, [token[1]])
  if (!row || !equal(decrypt(row.material), token[2])) fail(401, 'unauthorized')
  const sql = db.legacy ? ipAccess.legacy : ipAccess
  const [access] = await rows(db, sql.allowed, [...(db.legacy ? [ip, ip] : [ip]), row.scope_id, row.connection_id])
  if (access?.listed == null) fail(503)
  if (Number(access.listed) > 0 && !Number(access.permitted)) fail(403, 'ip-denied')
  return [row.scope_id, row.connection_id]
}

function binary(value) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 === 1 ||
      value.includes('=') && value.length % 4 !== 0) fail(401, 'signature')
  return Buffer.from(value, 'base64')
}

async function signingKey(db, client, keyId) {
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(keyId)) fail(401, 'signature')
  const [row] = await rows(db, `SELECT material FROM ixl_credentials
    WHERE scope_id=? AND connection_id=? AND credential_id=? AND kind='signature'
    AND status='active' AND revoked_at IS NULL AND valid_from<=UTC_TIMESTAMP(6)
    AND (expires_at IS NULL OR expires_at>UTC_TIMESTAMP(6))`, [...client, keyId])
  if (!row) fail(401, 'signature')
  const key = binary(decrypt(row.material))
  if (key.length !== 32) fail(401, 'signature')
  return key
}

function verifyDigest(header, raw) {
  const seen = new Set()
  for (const entry of header.split(',')) {
    const part = /^[ \t]*(sha-[0-9]+)=:([^:]+):[ \t]*$/.exec(entry)
    if (!part || !digestAlgorithms.has(part[1]) || seen.has(part[1])) fail(401, 'signature')
    const expected = createHash(digestAlgorithms.get(part[1])).update(raw).digest()
    if (!equal(expected, binary(part[2]))) fail(401, 'signature')
    seen.add(part[1])
  }
}

function quoted(input, start) {
  if (input[start] !== '"') fail(401, 'signature')
  let value = ''
  for (let i = start + 1; i < input.length; i++) {
    let c = input[i]
    if (c === '"') return [value, i + 1]
    if (c === '\\') {
      c = input[++i]
      if (c !== '"' && c !== '\\') fail(401, 'signature')
    }
    if (c < ' ' || c > '~') fail(401, 'signature')
    value += c
  }
  fail(401, 'signature')
}

function parameters(input, offset) {
  const params = Object.create(null)
  let canonical = ''
  const key = /; *([a-z]+)=/y
  const integer = /[0-9]{1,15}/y
  while (offset < input.length) {
    key.lastIndex = offset
    const pair = key.exec(input)
    if (!pair || Object.hasOwn(params, pair[1])) fail(401, 'signature')
    const name = pair[1]
    offset = key.lastIndex
    canonical += ';' + name + '='
    if (name === 'created' || name === 'expires') {
      integer.lastIndex = offset
      const value = integer.exec(input)
      if (!value) fail(401, 'signature')
      params[name] = Number(value[0])
      canonical += params[name]
      offset = integer.lastIndex
    } else {
      if (!['alg', 'nonce', 'keyid', 'tag'].includes(name)) fail(401, 'signature')
      const [value, end] = quoted(input, offset)
      params[name] = value
      canonical += input.slice(offset, end)
      offset = end
    }
  }
  const now = Date.now() / 1000
  if (!params.keyid || params.alg !== 'hmac-sha256' || params.created === undefined ||
      params.created > now + 5 || params.created < now - 305 || params.expires < now - 5) fail(401, 'signature')
  return {params, canonical}
}

function signatureBase(req) {
  const input = req.headers['signature-input']
  const match = /^([a-z*][a-z0-9_.*-]*)=\(([^)]*)\)/.exec(input)
  if (!match) fail(401, 'signature')
  const ids = match[2].replace(/^ +/, '').replace(/ +$/, '').split(/ +/)
  const fields = ids.map(id => {
    if (!/^"@?[a-z0-9.-]+"$/.test(id)) fail(401, 'signature')
    return id.slice(1, -1)
  })
  const covered = new Set(fields)
  if (covered.size !== fields.length || !required.every(field => covered.has(field))) fail(401, 'signature')
  const {params, canonical} = parameters(input, match[0].length)
  const host = req.headers.host
  const query = req.url.indexOf('?')
  const derived = {
    '@method': req.method, '@target-uri': 'https://' + host + req.url, '@authority': host.toLowerCase(),
    '@scheme': 'https', '@path': query < 0 ? req.url : req.url.slice(0, query),
    '@query': query < 0 ? '?' : req.url.slice(query)
  }
  const lines = fields.map((field, i) => {
    const value = field.startsWith('@') ? derived[field] : req.headers[field]
    if (typeof value !== 'string' || /[\r\n]/.test(value)) fail(401, 'signature')
    return ids[i] + ': ' + value
  })
  lines.push('"@signature-params": (' + ids.join(' ') + ')' + canonical)
  return {label: match[1], params, base: lines.join('\n')}
}

export async function verifyWebhook(ctx, db, client, raw, idem) {
  const {req} = ctx
  if (signedHeaders.some(key => req.headersDistinct[key]?.length !== 1) ||
      req.headers['idempotency-key'] !== idem || idem.includes(',') || req.headers.host.includes(',')) {
    fail(401, 'signed-header')
  }
  const {label, params, base} = signatureBase(req)
  const match = /^([a-z*][a-z0-9_.*-]*)=:([^:]+):$/.exec(req.headers.signature)
  if (!match || match[1] !== label) fail(401, 'signature')
  const signature = binary(match[2])
  const key = await signingKey(db, client, params.keyid)
  if (!equal(createHmac('sha256', key).update(base).digest(), signature)) fail(401, 'signature')
  verifyDigest(req.headers['content-digest'], raw)
  if (!params.nonce || !/^[A-Za-z0-9._~+\/=-]{1,160}$/.test(params.nonce)) fail(401, 'nonce')
  const duration = (params.expires ?? 0) - params.created
  if (duration <= 0 || duration > 300) fail(401, 'signature-expired')
  const expiry = new Date((params.expires + 30) * 1000).toISOString().slice(0, 19).replace('T', ' ')
  try {
    await rows(db, `INSERT INTO ixl_webhook_nonces(scope_id,connection_id,signer_id,nonce,expires_at)
      VALUES(?,?,?,?,?)`, [...client, params.keyid, params.nonce, expiry])
  } catch (error) {
    if (error.errno === 1062 || error.sqlState === '23000') fail(401, 'reused-nonce')
    throw error
  }
}
