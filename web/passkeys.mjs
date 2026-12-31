import {existsSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {adminToken} from './audit.mjs'
import {decrypt, equal, fail, home, locked, md5, rows} from './common.mjs'
import {credentialBytes, options, verifyProof} from './webauthn.mjs'

const ticketsPath = join(home, 'passkeys')
const enrollment = join(home, 'enrollment')
const time = () => Math.floor(Date.now() / 1000)

function adminTicket(ticket, ceremony) {
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) fail(401, 'passkey')
  return locked('passkeys', async () => {
    const saved = existsSync(ticketsPath) ? JSON.parse(readFileSync(ticketsPath, 'utf8')) : {}
    const now = time()
    const active = Object.fromEntries(Object.entries(saved).filter(([, entry]) => entry.expires > now))
    const key = md5(ticket).toString('hex')
    const previous = active[key]
    if (ceremony) {
      if (Object.keys(active).length >= 512) fail(429, 'busy')
      active[key] = {...ceremony, expires: now + 120}
    } else {
      if (!previous) fail(401, 'passkey')
      delete active[key]
    }
    writeFileSync(ticketsPath + '.new', JSON.stringify(active), {mode: 0o600})
    renameSync(ticketsPath + '.new', ticketsPath)
    return previous
  })
}

async function adminKey(db, login, key) {
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 256) fail(401, 'passkey')
  const value = md5(key)
  const [account] = await rows(db, `SELECT admin_id FROM ixl_admins WHERE login=? AND ((status='active' AND recovery=?)
    OR (status='pending' AND invite=? AND invite_until>UTC_TIMESTAMP(6))) FOR UPDATE`, [login, value, value])
  if (!account) fail(401, 'passkey')
  return account.admin_id
}

export async function adminBegin(db, origin, body) {
  const ceremony = {rp: new URL(origin).hostname, origin, challenge: adminToken()}
  if (Object.hasOwn(body, 'login')) {
    const {login, key} = body
    if (typeof login !== 'string' || !/^[A-Za-z0-9._@+-]{1,128}$/.test(login)) fail(422, 'login')
    const first = !(await rows(db, 'SELECT admin_id FROM ixl_admins LIMIT 1')).length
    const admin = first ? adminToken() : await adminKey(db, login, key)
    Object.assign(ceremony, {login, first, admin})
  }
  const ticket = adminToken()
  await adminTicket(ticket, ceremony)
  return {ticket, options: JSON.stringify({publicKey: options(ceremony)})}
}

async function register(db, ceremony, key, id, proof) {
  const {admin, login, first} = ceremony
  const recovery = adminToken()
  const params = [id, proof.key, proof.counter, md5(recovery)]
  if (first) {
    const scopes = await rows(db, "SELECT scope_id FROM ixl_scopes WHERE scope_id='default' FOR UPDATE")
    if (!scopes.length) fail(409, 'scope')
    if ((await rows(db, 'SELECT admin_id FROM ixl_admins LIMIT 1 FOR UPDATE')).length) fail(409, 'account')
    if (typeof key !== 'string' || !existsSync(enrollment)) fail(403, 'invalid-enrollment')
    const {token, expires} = JSON.parse(decrypt(readFileSync(enrollment, 'utf8')))
    if (expires < time() || !equal(token, key)) fail(403, 'invalid-enrollment')
    await rows(db, `INSERT INTO ixl_admins(admin_id,login,credential_id,public_key,signature_count,status,recovery,created_at)
      VALUES(?,?,?,?,?,'active',?,UTC_TIMESTAMP(6))`, [admin, login, ...params])
    await rows(db, "INSERT INTO ixl_admin_roles(scope_id,admin_id,role) VALUES ('default',?,'Admin')", [admin])
  } else {
    if (admin !== await adminKey(db, login, key)) fail(401, 'passkey')
    await rows(db, `UPDATE ixl_admins SET credential_id=?,public_key=?,signature_count=?,status='active',
      recovery=?,invite=NULL,invite_until=NULL WHERE admin_id=?`, [...params, admin])
    await rows(db, 'DELETE FROM ixl_sessions WHERE admin_id=?', [admin])
  }
  return {admin, login, recovery}
}

async function authenticate(db, ceremony, id, credential) {
  const [account] = await rows(db, `SELECT admin_id,login,signature_count,public_key FROM ixl_admins
    WHERE credential_id=? AND status='active' FOR UPDATE`, [id])
  if (!account) fail(401, 'passkey')
  const {counter} = await verifyProof(credential, ceremony, account)
  await rows(db, 'UPDATE ixl_admins SET signature_count=? WHERE admin_id=?', [counter, account.admin_id])
  return {admin: account.admin_id, login: account.login}
}

export async function adminFinish(db, origin, body, issue) {
  const {ticket, credential, key} = body
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) fail(401, 'passkey')
  const ceremony = await adminTicket(ticket)
  if (ceremony.origin !== origin) fail(401, 'passkey')
  const id = credentialBytes(credential.id, 1023)
  const proof = ceremony.admin ? await verifyProof(credential, ceremony) : null
  async function complete() {
    await db.beginTransaction()
    try {
      const account = proof ? await register(db, ceremony, key, id, proof) : await authenticate(db, ceremony, id, credential)
      const session = await issue(account.admin, account.login, Boolean(proof))
      await db.commit()
      return {...session, result: proof ? {recovery: account.recovery} : {}}
    } catch (error) {
      await db.rollback()
      throw error
    }
  }
  if (!ceremony.first) return complete()
  return locked('enrollment', async () => {
    const reply = await complete()
    rmSync(enrollment, {force: true})
    return reply
  })
}
