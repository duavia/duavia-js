import {createServer, STATUS_CODES} from 'node:http'
import {randomBytes} from 'node:crypto'
import {existsSync, readFileSync, rmSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {database, decrypt, equal, fail, home, locked, requestObject, send, work} from './common.mjs'
import {adminAudit} from './audit.mjs'
import {adminAccess} from './auth.mjs'
import {compileObject, designer, readDraft, saveDraft} from './designer.mjs'
import {saveRest} from './rest.mjs'
import {openai, aiPlanRequest} from './openai.mjs'
import {publicApi} from './api.mjs'
import {partnerRoute} from './partner.mjs'

const socket = join(home, 'web.sock')
const settings = join(home, 'config')
const local = new Set(['https://localhost:8080', 'https://127.0.0.1:8080'])
const planning = new Set(['plan', 'apply', 'partnerPlan', 'partnerApply', 'integrationPlan', 'integrationApply'])
const edits = new Set(['draft', ...planning, 'objectState', 'refreshSchema'])
const page = readFileSync(new URL('../static/index.html', import.meta.url))

async function installation(ctx, path, raw, origin) {
  const match = /^\/setup\/(cli\/)?([a-z]+)$/.exec(path)
  if (!match || !(local.has(origin) || local.has(origin + ':8080'))) fail(404, 'not-found')
  const {headers, method} = ctx.req
  if (method !== 'POST') fail(405, 'http-error')
  const data = requestObject(raw)
  if (match[1]) {
    const key = join(home, 'cli')
    if (headers.origin !== undefined || !existsSync(key) ||
        !equal(readFileSync(key, 'utf8').trim(), headers['x-duavia-cli'])) fail(403, 'invalid-cli')
    return send(ctx, await work('maintenance', [match[2], data]))
  }
  const token = join(home, 'token')
  if (existsSync(settings) || !existsSync(token)) fail(404, 'not-found')
  if (headers.origin !== origin) fail(403, 'invalid-origin')
  if (!equal(readFileSync(token, 'utf8').trim(), data.token)) fail(403, 'invalid-token')
  if (Date.now() - statSync(token).mtimeMs > 900000) fail(403, 'expired-token')
  delete data.token
  send(ctx, await work('install', [match[2], data]))
}

async function manage(db, actor, action, body) {
  if (action === 'network') {
    if (actor.scope !== 'default' || !actor.roles.includes('Admin')) fail(403, 'permission')
    const params = [actor, body]
    if (body.op === 'suggest') {
      const file = join(home, 'openai')
      if (!existsSync(file)) fail(422, 'network-ai')
      params.push(decrypt(readFileSync(file, 'utf8').trim()))
    }
    const result = await work('network', params)
    if (!['status', 'directory', 'preview', 'contract'].includes(body.op)) {
      await adminAudit(db, actor, 'network.' + body.op, 'Network', 'ok')
    }
    return result
  }
  if (action === 'aiSettings' || action === 'aiSuggest') return openai(db, actor, action, body)
  if (action === 'integrationPlan' || action === 'integrationApply') {
    return work('manage', [actor, action, await aiPlanRequest(actor, action, body)])
  }
  if (action === 'draft') return saveDraft(db, actor, body)
  if (action === 'designer') return designer(db, actor, body)
  if (action === 'restMapping') return saveRest(db, actor, body)
  delete body.compiledObject
  if (action === 'partnerPlan') {
    const {partner, ownership, definition, user, password} = body
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) fail(422, 'object-key')
    const compiledObject = compileObject(definition)
    body = {partner, ownership, object_key: compiledObject.key, compiledObject, user, password}
  } else if (action === 'partnerApply') {
    const {object_key, ticket, confirmed, user, password} = body
    body = {object_key, ticket, confirmed, user, password}
  } else if (planning.has(action)) {
    if (typeof body.object_key !== 'string') fail(422, 'object-key')
    body.compiledObject = await readDraft(db, body.object_key)
  }
  return work('manage', [actor, action, body])
}

async function route(req, res) {
  const {method, headers} = req
  if (headers['content-encoding'] !== undefined) fail(415, 'unsupported-encoding')
  const origin = 'https://' + headers.host
  if (!req.url.startsWith('/') || req.url.startsWith('//')) fail(400, 'invalid-request')
  const url = new URL(req.url, origin)
  let path
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    fail(400, 'invalid-request')
  }
  const ctx = {req, res, url}
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 1048576) fail(413, 'limit')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks)
  if (path.startsWith('/setup/')) return installation(ctx, path, raw, origin)
  const setup = path === '/setup'
  const api = path.startsWith('/api/')
  let config
  if (setup) {
    if (!local.has(origin) || existsSync(settings)) {
      if (method !== 'GET') fail(404, 'not-found')
      res.writeHead(404, {'Content-Type': 'text/html; charset=utf-8'})
      return res.end(page.toString().replace('<body>', '<body data-setup-blocked>'))
    }
  } else {
    if (!existsSync(settings)) fail(404, 'not-found')
    config = JSON.parse(decrypt(readFileSync(settings)))
    if (origin !== config[api ? 'apiOrigin' : 'adminOrigin']) fail(404, 'not-found')
    if (api && partnerRoute(ctx, path, origin)) return
  }
  if (method === 'GET' && (setup || path === '/admin' || path === '/admin/')) {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
    return res.end(page)
  }
  const match = /^\/admin\/service\/([A-Za-z]{1,48})$/.exec(path)
  if (!api && !match) fail(404, 'not-found')
  const db = await database(config)
  try {
    if (api) return await publicApi(ctx, db, path, method, raw)
    const action = match[1]
    const body = action === 'events' ? {} : requestObject(raw)
    const actor = await adminAccess(ctx, db, config, action, body)
    if (!actor) return
    if (planning.has(action) && (actor.scope !== 'default' || !actor.roles.includes('Admin'))) fail(403, 'permission')
    const run = () => manage(db, actor, action, body)
    send(ctx, await (edits.has(action) ? locked('editor', run) : run()))
  } finally {
    await db.end()
  }
}

function problem(res, error) {
  if (res.headersSent || res.destroyed) return res.destroy()
  const conflict = error.sqlState === '23000'
  const status = error.problem ? error.status : conflict ? 409 : 503
  const code = error.problem ? error.code : conflict ? 'constraint' : 'unavailable'
  if ((status === 503 || status === 429) && !res.hasHeader('Retry-After')) res.setHeader('Retry-After', '3')
  res.writeHead(status, {'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store'})
  res.end(JSON.stringify({type: '/problems/' + code, status, code, title: STATUS_CODES[status],
    detail: code.replaceAll('-', ' '), instance: '/api/problems/' + randomBytes(16).toString('hex')}))
}

process.umask(0o077)
rmSync(socket, {force: true})
const server = createServer((req, res) => route(req, res).catch(error => problem(res, error)))
server.listen(socket)
process.once('SIGTERM', () => {
  server.close()
  server.closeAllConnections()
})
