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
  const {language, tables} = body
  if (!shape(body, ['language', 'tables']) || !['en', 'ro', 'de', 'fr', 'it', 'es'].includes(language) ||
      !strings(tables) || tables.length > 8 || new Set(tables).size !== tables.length) fail(422, 'ai-selection')
  const catalog = JSON.parse(decrypt(readFileSync(join(home, 'metadata'))))
  const selected = tables.map(name => {
    const table = catalog.tables.find(item => item.name === name)
    if (!table || /^ixl_/i.test(name)) fail(422, 'ai-selection')
    const columns = table.columns.map(({name, type, nullable}) => {
      if (!text(name) || !text(type)) fail(422, 'ai-selection')
      return {name, type, nullable: nullable === true || nullable === 'YES'}
    })
    const indexes = table.indexes.filter(i => !i.partial && text(i.name) && strings(i.columns))
      .map(({name, unique, columns}) => ({name, unique: Boolean(unique), columns}))
    const foreignKeys = table.foreignKeys.filter(f => f.local && tables.includes(f.target) &&
      text(f.name) && strings(f.columns) && strings(f.references))
      .map(({name, target, columns, references}) => ({name, target, columns, references}))
    return {name, columns, indexes, foreignKeys}
  })
  return JSON.stringify({language, tables: selected})
}

function proposal(raw) {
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
  if (!shape(value, ['key', 'label', 'identity', 'relations', 'fields']) ||
      !text(value.key) || !/^[a-z][a-z0-9_]{0,37}$/.test(value.key) || !text(value.label) || !strings(value.identity) ||
      !Array.isArray(value.relations) || !Array.isArray(value.fields) ||
      !value.relations.every(r => shape(r, ['parent', 'foreignKey']) && text(r.parent) && text(r.foreignKey)) ||
      !value.fields.every(f => shape(f, ['key', 'source']) && text(f.key) && text(f.source))) fail(422, 'ai-response')
  return value
}

async function suggest(db, body) {
  if (!existsSync(keyFile)) fail(422, 'ai-config')
  const apiKey = decrypt(readFileSync(keyFile))
  if (!validKey(apiKey)) fail(422, 'ai-config')
  const request = JSON.parse(readFileSync(contract, 'utf8'))
  if (request.store !== false || request.text?.format?.type !== 'json_schema' ||
      request.text.format.strict !== true) fail(503, 'ai-config')
  request.input = selection(body)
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
  const result = proposal(Buffer.concat(chunks).toString('utf8'))
  const existing = await rows(db, 'SELECT 1 FROM ixl_objects WHERE object_key=?', [result.key])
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
