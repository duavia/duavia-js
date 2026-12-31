import {fail, parseData, requestObject, rows, send, work} from './common.mjs'
import {principal, verifyWebhook} from './client.mjs'
import {cursorFor, exportsApi, pageLimit, pageResult, queryParam} from './exports.mjs'

function expectedHeader(ctx) {
  const value = ctx.req.headers['ixl-expected']
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) fail(400, 'bad-expected')
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  if (base64.includes('=') && base64.length % 4 !== 0 || base64.length % 4 === 1) fail(400, 'bad-expected')
  return requestObject(Buffer.from(base64, 'base64'))
}

function accepted(ctx, result) {
  ctx.res.setHeader('Location', '/api/requests/' + result.request_id)
  ctx.res.setHeader('Retry-After', '3')
  return send(ctx, result, 202)
}

function queryJson(value) {
  if (!value) return null
  try {
    return parseData(value)
  } catch {
    fail(400, 'invalid-json')
  }
}

async function listObjects(ctx, client, key) {
  const filters = queryParam(ctx, 'filters')
  const sort = queryParam(ctx, 'sort')
  const context = [...client, key, filters, sort]
  const page = await work('scan', [...client, key, queryJson(filters), queryJson(sort), cursorFor(ctx, context), pageLimit(ctx)])
  return pageResult(ctx, context, page.items, page.next)
}

async function requestStatus(ctx, db, client, id) {
  const [row] = await rows(db, `SELECT i.result,i.status FROM ixl_inbox i JOIN ixl_permissions p
    USING(scope_id,connection_id,object_key,operation) WHERE i.scope_id=? AND i.connection_id=?
    AND i.request_id=? AND p.direction='inbound'`, [...client, id])
  if (!row) fail(404, 'not-found')
  return send(ctx, row.result ? parseData(row.result) : {request_id: id, status: row.status})
}

async function writeObject(ctx, client, method, key, id, idem, raw) {
  const op = new Map([['POST', 'create'], ['PATCH', 'update'], ['DELETE', 'delete']]).get(method)
  if (!op || (id === null) !== (op === 'create')) fail(405, 'http-error')
  let data, expected
  if (op === 'delete') {
    if (raw.length) fail(400, 'invalid-body')
    data = {}
    expected = expectedHeader(ctx)
  } else {
    const obj = requestObject(raw)
    const allowed = ['data', op === 'create' ? 'external_id' : 'expected']
    if (obj.data == null || Object.keys(obj).some(name => !allowed.includes(name))) fail(422, 'invalid-document')
    data = obj.data
    expected = obj.expected
    if (op === 'create') id = obj.external_id ?? null
  }
  const result = await work('receive', [...client, idem, key, op, id, data, expected ?? {}])
  return accepted(ctx, result)
}

export async function publicApi(ctx, db, path, method, raw) {
  const client = await principal(ctx, db)
  if (method === 'GET') {
    if (path === '/api/openapi.json') return send(ctx, await work('contract', client))
    const status = /^\/api\/requests\/([^/]+)$/.exec(path)
    if (status) return requestStatus(ctx, db, client, status[1])
    const batch = /^\/api\/exports(?:\/([^/]+)(\/items)?)?$/.exec(path)
    if (batch) return exportsApi(ctx, db, client, batch[1], batch[2])
  }
  const idem = ctx.req.headers['idempotency-key']
  if (method !== 'GET' && (typeof idem !== 'string' || !idem || idem.includes(','))) fail(400, 'idempotency-key')
  if (method === 'POST' && path === '/api/webhooks/inbound') {
    await verifyWebhook(ctx, db, client, raw, idem)
    return accepted(ctx, await work('event', [...client, idem, requestObject(raw)]))
  }
  const mapped = /^\/api\/mapped\/([^/]+)\/([^/]+)$/.exec(path)
  if (method === 'POST' && mapped && ['create', 'update', 'delete'].includes(mapped[2])) {
    const media = ctx.req.headers['content-type']
    if (!media || media.includes(',') || ctx.req.headersDistinct['content-type'].length !== 1) {
      fail(422, 'invalid-document')
    }
    const payload = [client, mapped[1], mapped[2], idem, expectedHeader(ctx), raw.toString('base64'), media]
    return accepted(ctx, await work('map', payload))
  }
  const object = /^\/api\/objects\/([^/]+)(?:\/([^/]+))?$/.exec(path)
  if (!object) fail(404, 'not-found')
  const [, key, id = null] = object
  if (method === 'GET') {
    if (id === null) return listObjects(ctx, client, key)
    return send(ctx, await work('one', [...client, key, id]))
  }
  return writeObject(ctx, client, method, key, id, idem, raw)
}
