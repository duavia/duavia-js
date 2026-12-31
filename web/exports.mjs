import {readFileSync} from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {decrypt, fail, parseData, rows, seal, send, work} from './common.mjs'

export function queryParam(ctx, key) {
  const params = ctx.url.searchParams
  for (const name of params.keys()) {
    if (name.startsWith(key + '[')) fail(400, 'invalid-request')
  }
  return params.getAll(key).at(-1) ?? null
}

export function pageLimit(ctx) {
  const limit = queryParam(ctx, 'limit') ?? '50'
  if (!/^[0-9]+$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) fail(400, 'invalid-limit')
  return Number(limit)
}

export function cursorFor(ctx, context) {
  const value = queryParam(ctx, 'cursor')
  if (!value) return null
  let cursor
  try {
    cursor = parseData(decrypt(value))
  } catch {
    fail(400, 'invalid-cursor')
  }
  if (!Array.isArray(cursor) || cursor.length !== 2 || !isDeepStrictEqual(cursor[0], context)) {
    fail(400, 'invalid-cursor')
  }
  return cursor[1]
}

export function pageResult(ctx, context, items, next) {
  const nextCursor = next === null ? null : seal(JSON.stringify([context, next]))
  return send(ctx, {items, next_cursor: nextCursor})
}

async function deliveryStats(db, client, batches) {
  if (!batches.length) return []
  const ids = batches.map(batch => batch.batch_id)
  const totals = await rows(db, `SELECT o.batch_id,
    COUNT(CASE WHEN d.status='accepted' THEN 1 END) AS accepted,
    COUNT(CASE WHEN d.status='published' THEN 1 END) AS published,
    COUNT(CASE WHEN d.status IN ('blocked','failed','abandoned') THEN 1 END) AS failed
    FROM ixl_outbox o JOIN ixl_deliveries d ON d.event_id=o.event_id AND d.scope_id=o.scope_id
    WHERE o.scope_id=? AND d.destination_id=? AND o.batch_id IN (${ids.map(() => '?').join(',')})
    GROUP BY o.batch_id`, [...client, ...ids])
  const byBatch = new Map(totals.map(item => [item.batch_id, item]))
  return batches.map(batch => {
    const stats = byBatch.get(batch.batch_id)
    const captured = Number(batch.captured)
    const accepted = Number(stats?.accepted ?? 0)
    const published = Number(stats?.published ?? 0)
    const failed = Number(stats?.failed ?? 0)
    return {...batch, captured, accepted, published, failed, pending: captured - accepted - published - failed}
  })
}

const sql = JSON.parse(readFileSync(new URL('../contracts/export-access.json', import.meta.url), 'utf8')).authorized

function visibleExport(record) {
  if (!record) return false
  const {operations} = JSON.parse(record.definition)
  const grants = [operations.read?.fields, operations.export?.fields,
    ...[record.read_fields, record.export_fields, record.out_fields].map(value => JSON.parse(value))]
  if (!grants.every(fields => Array.isArray(fields) && fields.includes('id'))) return false
  const {batch_id, object_key, status, captured} = record
  return {batch_id, object_key, status, captured}
}

export async function exportsApi(ctx, db, client, batch, itemsRoute) {
  const limit = pageLimit(ctx)

  if (!batch) {
    const context = [...client, 'export-list']
    const after = cursorFor(ctx, context) ?? ''
    const records = await rows(db, sql + `AND e.batch_id>? ORDER BY e.batch_id LIMIT ${limit + 1}`, [...client, after])
    const items = await deliveryStats(db, client, records.slice(0, limit).map(visibleExport).filter(Boolean))
    return pageResult(ctx, context, items, records.length > limit ? records[limit - 1].batch_id : null)
  }
  const [record] = await rows(db, sql + 'AND e.batch_id=?', [...client, batch])
  const entry = visibleExport(record)
  if (!entry) fail(404, 'not-found')
  if (!itemsRoute) {
    const [stats] = await deliveryStats(db, client, [entry])
    return send(ctx, stats)
  }
  const context = [...client, 'items', batch]
  const after = cursorFor(ctx, context) ?? ''
  const records = await rows(db, `SELECT local_key,data FROM ixl_export_items
    WHERE scope_id=? AND connection_id=? AND batch_id=? AND local_key>? ORDER BY local_key LIMIT ${limit + 1}`,
  [...client, batch, Buffer.from(after, 'utf8')])
  const selected = records.slice(0, limit).map(row => ({local_key: row.local_key.toString('utf8'), data: row.data}))
  const items = await work('project', [...client, entry.object_key, selected])
  return pageResult(ctx, context, items, records.length > limit ? selected.at(-1).local_key : null)
}
