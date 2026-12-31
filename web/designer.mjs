import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {decrypt, fail, home, rows} from './common.mjs'
import {adminAudit} from './audit.mjs'
import {adminPublish} from './events.mjs'

const objectKey = key => typeof key === 'string' && /^[a-z][a-z0-9_]{0,37}$/.test(key)
const fieldKey = key => typeof key === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const emptyList = value => Array.isArray(value) && !value.length
const operations = ['create', 'delete', 'export', 'read', 'update']

function authorize(actor) {
  if (actor.scope !== 'default' || !actor.roles.some(role => role === 'Admin' || role === 'Designer')) {
    fail(403, 'permission')
  }
}

function readObject(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    fail(503, 'unavailable')
  }
  if (!record(value)) fail(503, 'unavailable')
  return value
}

export async function designer(db, actor, body) {
  authorize(actor)
  const key = body.object_key ?? null
  if (key !== null && !objectKey(key)) fail(422, 'object-key')
  const [entry] = await rows(db, 'SELECT draft,definition,status FROM ixl_objects WHERE object_key=?', [key])
  if (entry) {
    for (const name of ['draft', 'definition']) {
      if (entry[name] === null) continue
      const item = readObject(entry[name])
      delete item.execution
      entry[name] = JSON.stringify(item)
    }
  }
  const objects = await rows(db, 'SELECT object_key,definition FROM ixl_objects WHERE definition IS NOT NULL ORDER BY object_key')
  const references = objects.map(row => ({key: row.object_key, table: readObject(row.definition).root}))
  const raw = await readFile(join(home, 'metadata'), 'utf8').catch(() => fail(503, 'unavailable'))
  const catalog = readObject(await decrypt(raw))
  return {catalog, entry: entry ?? {}, references}
}

function objectPath(value) {
  if (typeof value !== 'string') fail(422, 'invalid-source')
  const parts = value.split('.')
  if (parts.length !== 2 || !parts.every(fieldKey) || /^ixl_/i.test(parts[0])) fail(422, 'invalid-source')
  return parts
}

export function compileObject(definition) {
  if (!objectKey(definition.key)) fail(422, 'object-key')
  if (typeof definition.label !== 'string' || !/^.{1,160}$/su.test(definition.label)) fail(422, 'invalid-label')
  const fields = definition.fields ?? []
  if (!Array.isArray(fields)) fail(422, 'invalid-fields')
  const plan = Object.create(null)
  const used = new Set()
  for (const field of fields) {
    if (!record(field)) fail(422, 'invalid-fields')
    if (emptyList(field.calc)) field.calc = {}
    const name = field.key ?? ''
    if (name === '') continue
    if (!fieldKey(name) || used.has(name.toLowerCase())) fail(422, 'invalid-fields')
    used.add(name.toLowerCase())
    const step = {}
    if (field.source != null && field.source !== '') step.read = objectPath(field.source)
    if (field.target != null && field.target !== '') step.write = objectPath(field.target)
    if (field.calc != null) {
      const args = field.calc.args ?? []
      if (!record(field.calc) || !Array.isArray(args)) fail(422, 'invalid-fields')
      step.args = []
      for (const path of args) {
        if (path === '') {
          step.args = []
          break
        }
        step.args.push(objectPath(path))
      }
    }
    plan[name] = step
  }
  for (const group of ['identity', 'operations']) {
    if (definition[group] == null) continue
    if (emptyList(definition[group])) definition[group] = {}
    if (!record(definition[group])) fail(422, 'invalid')
  }
  if (emptyList(definition.identity?.tenant)) definition.identity.tenant = {}
  for (const [op, rule] of Object.entries(definition.operations ?? {})) {
    if (emptyList(rule)) definition.operations[op] = {}
  }
  return {...definition, execution: {fields: plan}}
}

export async function readDraft(db, key) {
  if (!objectKey(key)) fail(422, 'object-key')
  const [row] = await rows(db, 'SELECT draft FROM ixl_objects WHERE object_key=? AND draft IS NOT NULL', [key])
  if (!row) fail(409, 'draft')
  const definition = readObject(row.draft)
  if (definition.key !== key) fail(409, 'draft')
  return compileObject(definition)
}

async function draftSnapshot(db, key) {
  const [row] = await rows(db, 'SELECT status,draft,definition FROM ixl_objects WHERE object_key=? FOR UPDATE', [key])
  if (!row) return null
  const snapshot = {status: row.status}
  for (const group of ['draft', 'definition']) {
    if (row[group] === null) continue
    const item = readObject(row[group])
    if (!Array.isArray(item.fields) || !record(item.operations)) continue
    snapshot[group] = {
      fields: item.fields.map(field => field?.key).filter(fieldKey),
      operations: operations.filter(op => Object.hasOwn(item.operations, op))
    }
  }
  return snapshot
}

export async function saveDraft(db, actor, body) {
  const key = typeof body.object_key === 'string' ? body.object_key : ''
  let active = false
  try {
    authorize(actor)
    const {definition, createOnly = false} = body
    if (typeof createOnly !== 'boolean') fail(422, 'invalid')
    if (!record(definition) || definition.key !== key) fail(422, 'object-key')
    const draft = JSON.stringify(compileObject(definition))
    await db.beginTransaction()
    active = true
    const before = await draftSnapshot(db, key)
    if (!before || createOnly) {
      await rows(db, 'INSERT INTO ixl_objects(object_key,label,draft,updated_at) VALUES(?,?,?,UTC_TIMESTAMP(6))',
        [key, definition.label, draft])
    } else {
      await rows(db, 'UPDATE ixl_objects SET draft=?,label=IF(definition IS NULL,?,label),updated_at=UTC_TIMESTAMP(6) WHERE object_key=?',
        [draft, definition.label, key])
    }
    await adminAudit(db, actor, 'draft', key, 'ok', before, await draftSnapshot(db, key))
    await db.commit()
  } catch (error) {
    if (active) await db.rollback()
    await adminAudit(db, actor, 'draft', key, 'denied')
    if (error.sqlState === '23000') fail(409, 'conflict')
    throw error
  } finally {
    adminPublish(actor.scope)
  }
  return []
}
