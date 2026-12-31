import {fail, md5, rows, work} from './common.mjs'
import {adminAudit} from './audit.mjs'
import {adminPublish} from './events.mjs'

const columns = ['object_key', 'direction', 'operation', 'method', 'path', 'fields', 'format', 'root']
const inputs = new Set([...columns, 'connection_id', 'schema', 'remove', 'connector', 'transforms'])
const extras = data => Object.fromEntries(['connector', 'transforms'].filter(k => Object.hasOwn(data, k)).map(k => [k, data[k]]))
const where = 'scope_id=? AND connection_id=? AND object_key=? AND direction=? AND operation=?'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validatePath(path, placeholder) {
  if (!path.startsWith('/') || path.includes('//')) fail(422, 'invalid-path')
  if (path === '/') return
  for (const part of path.slice(1).replace(/\/$/, '').split('/')) {
    if (placeholder && part === '{id}') {
      placeholder = false
      continue
    }
    if (!/^[A-Za-z0-9._~!$&'()*+,=:@-]+$/.test(part.replace(/%[0-9a-f]{2}/gi, 'a'))) fail(422, 'invalid-path')
    let text
    try {
      text = decodeURIComponent(part)
    } catch {
      fail(422, 'invalid-path')
    }
    if (text === '.' || text === '..' || /[\/\\{}?#%\p{C}\p{Z}]/u.test(text.replaceAll(' ', ''))) {
      fail(422, 'invalid-path')
    }
  }
}

function validateRoute(route, map) {
  if (route.channel !== 'https' && (!['aws', 'cloudflare'].includes(route.channel) || !route.queue_url)) {
    fail(422, 'invalid-endpoint')
  }
  const base = route.destination
  if (typeof base !== 'string' || !/^https:\/\/[!-~]+$/.test(base) || /[?#\\]/.test(base)) fail(422, 'invalid-endpoint')
  const split = base.indexOf('/', 8)
  const authority = split === -1 ? base.slice(8) : base.slice(8, split)
  if (!authority || authority.includes('@') || !URL.canParse(base)) fail(422, 'invalid-endpoint')
  const url = new URL(base)
  if (!url.hostname || url.port) fail(422, 'invalid-endpoint')
  if (split !== -1) validatePath(base.slice(split), false)
  const {path, method, operation, fields} = map
  if (path.length > 1024 || base.replace(/\/$/, '').length + path.length > 2048) fail(422, 'invalid-path')
  validatePath(path, true)
  const methods = operation === 'delete' ? ['POST', 'DELETE'] : ['POST', 'PUT', 'PATCH']
  if (!methods.includes(method) || method === 'DELETE' && (!path.includes('{id}') || Object.keys(fields).length)) {
    fail(422, 'invalid-mapping')
  }
}

function allowedFields(map, ops, route) {
  const op = map.operation
  if (map.direction === 'outbound') {
    validateRoute(route, map)
    const allowed = ops.read?.fields ?? []
    const exported = new Set(ops.export?.fields ?? [])
    return new Set(op === 'export' ? allowed.filter(key => exported.has(key)) : allowed)
  }
  if (map.method !== 'POST' || map.path !== '') fail(422, 'invalid-mapping')
  const rule = ops[op]
  if (!rule) fail(422, 'invalid-operation')
  const allowed = op === 'delete' ? [] : rule.fields ?? []
  const mapped = key => Object.hasOwn(map.fields, key)
  const expected = map.format === 'ixl' ? rule.expected ?? [] : []
  if (!(rule.required ?? []).every(mapped) || !expected.every(mapped) ||
      op !== 'create' && !mapped('id') || op === 'update' && !allowed.some(mapped)) fail(422, 'invalid-fields')
  return new Set([...allowed, ...expected, 'id'])
}

async function compile(map, allowed) {
  const {fields, format, method, root, path} = map
  const keys = Object.keys(fields)
  if ((!keys.length && method !== 'DELETE') || keys.some(k => !allowed.has(k))) fail(422, 'invalid-fields')
  if (format === 'xml') {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,95}$/.test(root)) fail(422, 'invalid-xml-root')
  } else if (root !== '') fail(422, 'unexpected-root')
  const tree = Object.create(null)
  const segments = Object.create(null)
  for (const [field, target] of Object.entries(fields)) {
    if (typeof target !== 'string' || target.length > 512) fail(422, 'invalid-fields')
    const parts = target.split('.')
    if (parts.length > 16) fail(422, 'invalid-fields')
    segments[field] = parts
    let node = tree
    for (const [i, part] of parts.entries()) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(part)) fail(422, 'invalid-fields')
      if (format === 'xml' && part.length > 96) fail(422, 'invalid-xml-field')
      if (i === parts.length - 1) {
        if (Object.hasOwn(node, part)) fail(422, 'invalid-fields')
        node[part] = field
      } else {
        node[part] ??= Object.create(null)
        node = node[part]
        if (!record(node)) fail(422, 'invalid-fields')
      }
    }
  }
  if (format === 'ixl') {
    if (fields.id !== 'id' || Object.values(fields).some(value => !allowed.has(value))) fail(422, 'invalid-fields')
  } else if (!['xml', 'json', 'msgpack'].includes(format)) {
    if (method === 'DELETE') fail(422, 'invalid-format')
    await work('validateProfile', [map])
  }
  const stored = {paths: fields, compiled: {tree, segments, route: path.split('{id}')}}
  if ('connector' in map || 'transforms' in map) {
    if (format !== 'json') fail(422, 'invalid-format')
    await work('validateProfile', [map])
    Object.assign(stored, extras(map))
  }
  if (format === 'ngds') stored.schema = map.schema
  return JSON.stringify(stored)
}

async function snapshot(db, ids) {
  const [row] = await rows(db, `SELECT connection_id,object_key,direction,operation,method,path,format,root,fields
    FROM ixl_rest_mappings WHERE ${where}`, ids)
  if (!row) return null
  const data = JSON.parse(row.fields)
  row.fields = row.format === 'ngds' || record(data.compiled) ? data.paths : data
  if (record(data.compiled)) Object.assign(row, extras(data))
  if (row.format === 'ngds') row.schema_id = md5(data.schema).toString('hex')
  return row
}

async function saveMapping(db, body, ids, route) {
  const map = Object.fromEntries(columns.map(key => [key, body[key]]))
  Object.assign(map, extras(body))
  if (Array.isArray(map.fields) && !map.fields.length) map.fields = {}
  if (columns.some(key => key === 'fields' ? !record(map.fields) : typeof map[key] !== 'string')) {
    fail(422, 'invalid-mapping')
  }
  if (map.format === 'ngds') {
    if (typeof body.schema !== 'string' || Buffer.byteLength(body.schema) > 524288) fail(422, 'invalid-ngds-schema')
    map.schema = body.schema
  } else if (Object.hasOwn(body, 'schema')) fail(422, 'invalid-format')
  const [object] = await rows(db, "SELECT definition FROM ixl_objects WHERE object_key=? AND status='active' FOR SHARE",
    [map.object_key])
  if (!object?.definition) fail(404, 'not-found')
  const allowed = allowedFields(map, JSON.parse(object.definition).operations, route)
  const stored = await compile(map, allowed)
  await rows(db, `INSERT INTO ixl_rest_mappings(scope_id,connection_id,${columns.join(',')})
    VALUES(?,?,?,?,?,?,?,?,?,?) AS fresh ON DUPLICATE KEY UPDATE method=fresh.method,
    path=fresh.path,fields=fresh.fields,format=fresh.format,root=fresh.root`,
  [...ids, map.method, map.path, stored, map.format, map.root])
  return map
}

export async function saveRest(db, actor, body) {
  if (!actor.roles.includes('Admin')) fail(403, 'permission')
  if (Object.keys(body).some(key => !inputs.has(key))) fail(422, 'invalid-document')
  const {connection_id: connection, object_key: key, direction, operation: op} = body
  if (typeof connection !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(connection)) fail(422, 'invalid-id')
  if (typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) fail(422, 'invalid-name')
  if (!['inbound', 'outbound'].includes(direction) || Object.hasOwn(body, 'remove') && typeof body.remove !== 'boolean') {
    fail(422, 'invalid-mapping')
  }
  if (!['create', 'update', 'delete'].includes(op) && !(op === 'export' && direction === 'outbound')) {
    fail(422, 'invalid-operation')
  }
  const ids = [actor.scope, connection, key, direction, op]
  await db.beginTransaction()
  try {
    const [route] = await rows(db, `SELECT channel,destination,queue_url FROM ixl_connections
      WHERE scope_id=? AND connection_id=? FOR UPDATE`, [actor.scope, connection])
    if (!route) fail(404, 'connection')
    const before = await snapshot(db, ids)
    let result = []
    if (body.remove) {
      if (!before) fail(404, 'not-found')
      await rows(db, `DELETE FROM ixl_rest_mappings WHERE ${where}`, ids)
    } else {
      result = await saveMapping(db, body, ids, route)
    }
    await adminAudit(db, actor, 'restMapping', connection, 'ok', before, await snapshot(db, ids))
    await db.commit()
    return result
  } catch (error) {
    await db.rollback()
    await adminAudit(db, actor, 'restMapping', connection, 'denied')
    throw error
  } finally {
    adminPublish(actor.scope)
  }
}
