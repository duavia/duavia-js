import {adminAudit, adminToken} from './audit.mjs'
import {database, decrypt, equal, fail, health, md5, rows, seal, send} from './common.mjs'
import {dashboard} from './dashboard.mjs'
import {adminPublish, listenToActivity} from './events.mjs'
import {adminBegin, adminFinish} from './passkeys.mjs'

const cookieName = '__Host-duavia='
const cookieFlags = '; Path=/; Secure; HttpOnly; SameSite=Strict'

function verifier(ctx, required = true) {
  const values = (ctx.req.headers.cookie ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(cookieName))
  const token = values[0]?.slice(cookieName.length)
  if (values.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(token)) return md5(token)
  if (required) fail(401, 'session')
}

async function adminSession(db, hash) {
  const [info] = await rows(db, `SELECT a.admin_id,a.login,s.csrf FROM ixl_sessions s JOIN ixl_admins a USING(admin_id)
    WHERE s.verifier=? AND s.expires_at>UTC_TIMESTAMP(6) AND a.status='active'`, [hash])
  if (!info) fail(401, 'session')
  const roles = await rows(db, 'SELECT scope_id,role FROM ixl_admin_roles WHERE admin_id=? ORDER BY scope_id',
    [info.admin_id])
  if (!roles.length) fail(403, 'permission')
  return {admin: info.admin_id, user: info.login, roles, csrf: decrypt(info.csrf)}
}

async function adminActor(db, hash, scope, csrf) {
  const session = await adminSession(db, hash)
  const roles = session.roles.filter(entry => entry.scope_id === scope).map(entry => entry.role)
  if (!roles.length) fail(403, 'permission')
  if (csrf !== null) {
    if (!equal(session.csrf, csrf)) fail(403, 'csrf')
    const result = await rows(db, `UPDATE ixl_sessions SET expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE
      WHERE verifier=? AND expires_at>UTC_TIMESTAMP(6)`, [hash])
    if (result.affectedRows !== 1) {
      if (!db.legacy) fail(401, 'session')
      await adminSession(db, hash)
    }
  }
  return {admin: session.admin, login: session.user, scope, roles}
}

async function adminIssue(ctx, db, admin, login, register) {
  const grants = await rows(db, 'SELECT DISTINCT scope_id FROM ixl_admin_roles WHERE admin_id=?', [admin])
  if (!grants.length) fail(403, 'permission')
  const scopes = grants.map(entry => entry.scope_id)
  const previous = verifier(ctx, false)
  if (previous) await rows(db, 'DELETE FROM ixl_sessions WHERE verifier=?', [previous])
  const token = adminToken()
  await rows(db, 'DELETE FROM ixl_sessions WHERE expires_at<=UTC_TIMESTAMP(6)')
  await rows(db, `INSERT INTO ixl_sessions(verifier,admin_id,csrf,expires_at)
    VALUES(?,?,?,UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE)`, [md5(token), admin, seal(adminToken())])
  for (const scope of scopes) {
    await adminAudit(db, {scope, login}, register ? 'enroll' : 'login', login, 'ok')
  }
  return {token, scopes}
}

async function authorizeEvent(config, hash, scope) {
  if (!health().exclusive) fail(503, 'not-exclusive')
  const db = await database(config)
  try {
    await adminActor(db, hash, scope, null)
  } finally {
    await db.end()
  }
}

export async function adminAccess(ctx, db, config, action, body) {
  const {headers, method} = ctx.req
  const events = action === 'events'
  const origin = 'https://' + headers.host
  if (origin !== config.adminOrigin || (headers.origin ?? (events ? origin : '')) !== origin) fail(403, 'origin')
  if (method !== (events ? 'GET' : 'POST')) fail(405, 'http-error')
  const state = health()
  if (!state.exclusive) fail(503, 'not-exclusive')
  if (action === 'start') {
    send(ctx, await adminBegin(db, origin, body))
    return
  }
  if (action === 'finish') {
    const issue = (admin, login, register) => adminIssue(ctx, db, admin, login, register)
    const {token, scopes, result} = await adminFinish(db, origin, body, issue)
    ctx.res.setHeader('Set-Cookie', cookieName + token + cookieFlags)
    for (const scope of scopes) adminPublish(scope)
    send(ctx, result)
    return
  }
  if (action === 'session') {
    const {user, roles, csrf} = await adminSession(db, verifier(ctx))
    send(ctx, {user, roles, csrf})
    return
  }
  const scope = events ? ctx.url.searchParams.get('scope') : headers['x-scope']
  if (typeof scope !== 'string' || !scope) fail(403, 'permission')
  const hash = verifier(ctx)
  const actor = await adminActor(db, hash, scope, events ? null : headers['x-csrf'] ?? '')
  if (action === 'logout') {
    await rows(db, 'DELETE FROM ixl_sessions WHERE verifier=?', [hash])
    ctx.res.setHeader('Set-Cookie', cookieName + '; Max-Age=0' + cookieFlags)
    send(ctx, {})
    return
  }
  if (events) {
    listenToActivity(ctx, scope, () => authorizeEvent(config, hash, scope))
    return
  }
  if (action === 'dashboard') {
    send(ctx, await dashboard(db, scope, state))
    return
  }
  return actor
}
