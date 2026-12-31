import {randomBytes} from 'node:crypto'
import {existsSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {decrypt, fail, home, rows, seal} from './common.mjs'
import {adminAudit} from './audit.mjs'
import {adminPublish} from './events.mjs'

const keyFile = join(home, 'openai')
const contract = new URL('../contracts/openai.json', import.meta.url)
const validKey = key => typeof key === 'string' && /^[A-Za-z0-9._~+\/=-]{1,2048}$/.test(key)
const text = value => typeof value === 'string' && value.length > 0
const strings = list => Array.isArray(list) && list.length > 0 && list.every(text)
const shape = (item, keys) => item && typeof item === 'object' && !Array.isArray(item) &&
  Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key))

function settings(body) {
  if (!Object.keys(body).length) return {connected: existsSync(keyFile)}
  const {apiKey} = body
  if (!shape(body, ['apiKey']) || (apiKey !== '' && !validKey(apiKey))) fail(422, 'ai-config')
  if (apiKey === '') {
    rmSync(keyFile, {force: true})
    return {connected: false}
  }
  const temporary = keyFile + '.' + randomBytes(16).toString('hex')
  try {
    writeFileSync(temporary, seal(apiKey), {flag: 'wx', mode: 0o600, flush: true})
    renameSync(temporary, keyFile)
  } finally {
    rmSync(temporary, {force: true})
  }
  return {connected: true}
}

function selection(body) {
  const {language, description = '', tables} = body
  const manual = Object.hasOwn(body, 'tables')
  if (Object.keys(body).some(key => !['language', 'description', 'tables'].includes(key)) ||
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
    const columns = table.columns.map(({name, type, nullable}) => {
      if (!text(name) || !text(type)) fail(422, 'ai-selection')
      return {name, type, nullable: nullable === true || nullable === 'YES'}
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

function proposal(raw, {names, root, description}) {
  let value
  try {
    const result = JSON.parse(raw)
    const messages = result.output.filter(item => item.type !== 'reasoning' || item.status && item.status !== 'completed')
    const message = messages[0]
    const item = message?.content?.[0]
    if (result.status !== 'completed' || result.error || result.incomplete_details ||
        messages.length !== 1 || message.type !== 'message' || message.role !== 'assistant' ||
        message.status !== 'completed' || message.content?.length !== 1 || item.type !== 'output_text' ||
        !text(item.text)) fail(422, 'ai-response')
    value = JSON.parse(item.text)
  } catch {
    fail(422, 'ai-response')
  }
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

async function suggest(db, body) {
  if (!existsSync(keyFile)) fail(422, 'ai-config')
  const apiKey = decrypt(readFileSync(keyFile))
  if (!validKey(apiKey)) fail(422, 'ai-config')
  const request = JSON.parse(readFileSync(contract, 'utf8'))
  if (request.store !== false || request.text?.format?.type !== 'json_schema' ||
      request.text.format.strict !== true) fail(503, 'ai-config')
  const context = selection(body)
  request.input = context.input
  const chunks = []
  let size = 0
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey},
      body: JSON.stringify(request)
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status)) fail(422, 'ai-config')
      fail(503, 'ai-request')
    }
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 1048576) fail(422, 'ai-response')
      chunks.push(chunk)
    }
  } catch (error) {
    if (error.problem) throw error
    fail(503, 'ai-request')
  }
  const result = proposal(Buffer.concat(chunks).toString('utf8'), context)
  const existing = await rows(db, "SELECT 1 FROM ixl_objects WHERE object_key=? " +
    "AND (?=0 OR status<>'paused' OR draft IS NOT NULL OR definition IS NOT NULL)", [result.key, Number(!!result.partner)])
  if (existing.length) fail(422, 'ai-selection')
  return {proposal: result}
}

export async function openai(db, actor, action, body) {
  let result
  try {
    if (actor.scope !== 'default' || !actor.roles.includes('Admin')) fail(403, 'permission')
    result = action === 'aiSettings' ? settings(body) : await suggest(db, body)
  } catch (error) {
    await adminAudit(db, actor, action, 'OpenAI', 'denied')
    if (error.problem) throw error
    fail(503, 'ai-config')
  }
  await adminAudit(db, actor, action, 'OpenAI', 'ok')
  if (action !== 'aiSettings' || Object.hasOwn(body, 'apiKey')) adminPublish(actor.scope)
  return result
}
