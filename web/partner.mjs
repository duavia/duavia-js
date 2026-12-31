import {readFileSync} from 'node:fs'
import {fail, requestObject, send, work} from './common.mjs'
import {pageLimit, queryParam} from './exports.mjs'

const assets = new Map([
  ['index.html', 'text/html'], ['style.css', 'text/css'], ['app.mjs', 'text/javascript'],
  ['views.mjs', 'text/javascript'], ['labels.mjs', 'text/javascript']
])

export function partnerRoute({req, res}, path, origin) {
  if (path !== '/api/mcp' && path !== '/api/portal' && !path.startsWith('/api/portal/')) return false
  if (req.headers.origin !== undefined && req.headers.origin !== origin) fail(403, 'origin')
  if (path === '/api/mcp' && req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    fail(405, 'http-error')
  }
  if (req.method !== 'GET') return false
  const file = path.slice('/api/portal/'.length) || 'index.html'
  if (!assets.has(file)) return false
  const body = readFileSync(new URL('../portal/' + file, import.meta.url))
  res.writeHead(200, {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer', 'Content-Type': assets.get(file) + '; charset=utf-8'
  })
  res.end(body)
  return true
}

export async function partnerApi(ctx, client, path, raw) {
  const {req, res} = ctx
  if (req.method === 'POST') {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      fail(415, 'unsupported-media-type')
    }
    if (path === '/api/mcp') {
      const {headers} = req
      const meta = {version: headers['mcp-protocol-version'], method: headers['mcp-method'], name: headers['mcp-name']}
      const {status, body} = await work('mcp', [client, meta, raw.toString('base64')])
      if (status !== 202) return send(ctx, body, status)
      res.writeHead(202)
      return res.end()
    }
    if (path === '/api/portal/sandbox' || path === '/api/portal/tests') {
      return send(ctx, await work('portal', [client, path.split('/').at(-1), requestObject(raw)]))
    }
  }
  if (req.method === 'GET') {
    if (path === '/api/portal/history') {
      const page = {limit: pageLimit(ctx), cursor: queryParam(ctx, 'cursor')}
      return send(ctx, await work('portal', [client, 'history', page]))
    }
    if (path === '/api/portal/operations') return send(ctx, await work('portal', [client, 'operations', null]))
    const sdk = /^\/api\/portal\/sdk\/([a-z]+)$/.exec(path)
    if (sdk) {
      const file = await work('portal', [client, 'sdk', sdk[1]])
      res.writeHead(200, {'Content-Disposition': 'attachment; filename="' + file.filename + '"',
        'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'})
      return res.end(file.content)
    }
  }
  fail(404, 'not-found')
}
