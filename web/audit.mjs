import {randomBytes} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {rows} from './common.mjs'

export function adminToken() {
  return randomBytes(32).toString('base64url')
}

export async function adminAudit(db, actor, action, resource, result, before = null, after = null) {
  const changes = result === 'ok' && !isDeepStrictEqual(before, after)
    ? JSON.stringify({before, after}) : null
  const subject = typeof resource === 'string' && /^[A-Za-z0-9._@+-]{1,128}$/.test(resource) ? resource : action
  await rows(db, `INSERT INTO ixl_audit(scope_id,actor,operation,resource,result,correlation_id,changes,created_at)
    VALUES(?,?,?,?,?,?,?,UTC_TIMESTAMP(6))`, [actor.scope, actor.login, action, subject, result, adminToken(), changes])
}
