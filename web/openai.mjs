import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {decrypt, fail, home, rows, work} from './common.mjs'
import {adminAudit} from './audit.mjs'
import {compileObject} from './designer.mjs'

const text = value => typeof value === 'string' && value.length > 0
const strings = list => Array.isArray(list) && list.length > 0 && list.every(text)
const shape = (item, keys) => item && typeof item === 'object' && !Array.isArray(item) &&
  Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key))

function selection(body) {
  const {language, description = '', tables} = body
  const manual = Object.hasOwn(body, 'tables')
  if (Object.keys(body).some(key => !['language', 'description', 'tables', 'integration'].includes(key)) ||
      !['en', 'ro', 'de', 'fr', 'it', 'es'].includes(language) || typeof description !== 'string' ||
      !/^.{0,3000}$/su.test(description) || (!manual && !description.trim()) ||
      (manual && (!strings(tables) || tables.length > 8 || new Set(tables).size !== tables.length))) {
    fail(422, 'ai-selection')
  }
  const catalog = JSON.parse(decrypt(readFileSync(join(home, 'metadata'))))
  const eligible = new Map()
  for (const table of catalog.tables) {
    if (text(table.name) && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(table.name) && !/^ixl_/i.test(table.name)) {
      eligible.set(table.name, table)
    }
  }
  const names = new Set(manual ? tables : eligible.keys())
  if (!names.size) fail(422, 'ai-no-match')
  const root = manual ? tables[0] : null
  const selected = Array.from(names, name => {
    const table = eligible.get(name)
    if (!table) fail(422, 'ai-selection')
    const columns = table.columns.map(({name, type, nullable, generated, autoIncrement, defaultValue}) => {
      if (!text(name) || !text(type)) fail(422, 'ai-selection')
      return {name, type, nullable: nullable === true || nullable === 'YES',
        generated: Boolean(generated), autoIncrement: Boolean(autoIncrement), hasDefault: defaultValue != null}
    })
    const indexes = table.indexes.filter(i => !i.partial && text(i.name) && strings(i.columns))
      .map(({name, unique, columns}) => ({name, unique: Boolean(unique), columns}))
    const foreignKeys = table.foreignKeys.filter(f => f.local && names.has(f.target) &&
      text(f.name) && strings(f.columns) && strings(f.references))
      .map(({name, target, columns, references}) => ({name, target, columns, references}))
    return {name, columns, indexes, foreignKeys}
  })
  const input = JSON.stringify({language, description, root, tables: selected})
  if (Buffer.byteLength(input) > 600 * 1024) fail(422, 'ai-catalog')
  return {input, names, root, description}
}

function mentions(description, phrase, verbatim = false) {
  const literal = Array.from(phrase, c => '\\u{' + c.codePointAt(0).toString(16) + '}').join('')
  const word = '[\\p{L}\\p{N}\\p{M}_]'
  return new RegExp('(?<!' + word + ')' + literal + '(?!' + word + ')', verbatim ? 'u' : 'iu').test(description)
}

function partnerScope({partner, ownership, fields}, names, description) {
  if (!shape(ownership, ['mode', 'source', 'lookup'])) fail(422, 'ai-response')
  const {mode, source, lookup} = ownership
  if (![mode, source, lookup].every(v => typeof v === 'string')) fail(422, 'ai-response')
  const empty = !source && !lookup
  if (!partner) return mode === 'none' && empty
  if (!fields.length || !/^(?!\s)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,96}(?<!\s)$/u.test(partner) ||
      !mentions(description, partner, true)) return false
  if (mode === 'all') {
    const scope = JSON.parse(readFileSync(new URL('../contracts/partner-scope.json', import.meta.url), 'utf8'))
    if (!strings(scope.across) || !strings(scope.restricted)) fail(503, 'ai-config')
    return empty && scope.across.some(term => mentions(description, term)) &&
      !scope.restricted.some(term => mentions(description, term))
  }
  const path = value => /^[A-Za-z][A-Za-z0-9_]{0,63}\.[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(value) &&
    names.has(value.split('.')[0])
  return mode === 'own' && path(source) && (!lookup || path(lookup)) &&
    fields.every(f => f.key.toLowerCase() !== 'duaviaowner' && f.source !== source && f.source !== lookup)
}

function proposal(value, {names, root, description}) {
  if (!shape(value, ['root', 'key', 'label', 'partner', 'ownership', 'identity', 'relations', 'fields']) ||
      ![value.root, value.key, value.label, value.partner].every(v => typeof v === 'string') ||
      !Array.isArray(value.identity) || !Array.isArray(value.fields) ||
      !Array.isArray(value.relations) || value.relations.length > 7) fail(422, 'ai-response')
  if (!value.identity.length && !value.fields.length) fail(422, 'ai-no-match')
  if (!names.has(value.root) || (root !== null && root !== value.root) ||
      !text(value.key) || !/^[a-z][a-z0-9_]{0,37}$/.test(value.key) || !text(value.label) || !strings(value.identity) ||
      !value.relations.every(r => shape(r, ['parent', 'foreignKey']) && text(r.parent) && text(r.foreignKey)) ||
      !value.fields.every(f => shape(f, ['key', 'source']) && text(f.key) && text(f.source))) fail(422, 'ai-response')
  if (!partnerScope(value, names, description)) fail(422, 'ai-no-match')
  return value
}

export async function openai(db, actor, action, body) {
  if (actor.scope !== 'default' || !actor.roles.includes('Admin')) fail(403, 'permission')
  if (action === 'aiSettings') return work('manage', [actor, action, body])
  try {
    const context = selection(body)
    const result = await work('manage', [actor, action, {input: context.input, integration: body.integration}])
    if (result.integration) return result
    const object = proposal(result.proposal, context)
    const existing = await rows(db, "SELECT 1 FROM ixl_objects WHERE object_key=? " +
      "AND (?=0 OR status<>'paused' OR draft IS NOT NULL OR definition IS NOT NULL)", [object.key, Number(!!object.partner)])
    if (existing.length) fail(422, 'ai-selection')
    return result
  } catch (error) {
    await adminAudit(db, actor, action, 'AI', 'denied')
    if (error.problem) throw error
    fail(503, 'ai-config')
  }
}

export function aiPlanRequest(actor, action, body) {
  if (actor.scope !== 'default' || !actor.roles.includes('Admin')) fail(403, 'permission')
  const {user, password, partner, destination, access, confirmed, ticket, token} = body
  if (action === 'integrationApply') return {user, password, confirmed, ticket, token}
  if (!Array.isArray(body.objects) || !body.objects.length || body.objects.length > 8) fail(422, 'ai-response')
  const objects = body.objects.map(entry => {
    if (!entry?.definition || typeof entry.definition !== 'object' || Array.isArray(entry.definition)) fail(422, 'ai-response')
    return {...entry, definition: compileObject(entry.definition)}
  })
  return {user, password, partner, destination, access, objects}
}
