import {rows} from './common.mjs'

function sqlTime(time) {
  return new Date(time).toISOString().slice(0, 19).replace('T', ' ')
}

export async function dashboard(db, scope, state) {
  const metrics = {
    runtime: Boolean(state.running), cdc: state.cdc, lag: Number(state.cdc_lag_ms),
    paused: Boolean(state.paused), exclusive: Boolean(state.exclusive)
  }
  const run = (sql, params = [scope]) => rows(db, sql, params)
  const minute = 60000
  const start = (Math.floor(Date.now() / minute) - 59) * minute
  const since = sqlTime(start)
  const until = sqlTime(start + 60 * minute)
  const history = Array.from({length: 60}, (_, i) => ({
    time: new Date(start + i * minute).toISOString(), inbox: 0, outbox: 0
  }))
  const stream = []
  for (const table of ['connections', 'inbox', 'deliveries', 'exports']) {
    const counts = await run(`SELECT status,COUNT(*) AS total FROM ixl_${table} WHERE scope_id=? GROUP BY status`)
    metrics[table] = counts.map(({status, total}) => ({status, total: Number(total)}))
  }
  const [unplanned] = await run(`SELECT COUNT(*) AS total,UNIX_TIMESTAMP()-UNIX_TIMESTAMP(MIN(created_at)) AS oldest
    FROM ixl_outbox WHERE scope_id=? AND planned_at IS NULL`)
  metrics.outbox = {total: Number(unplanned.total), oldest: unplanned.oldest === null ? null : Number(unplanned.oldest)}
  const [expired] = await run(`SELECT COUNT(*) AS amount FROM ixl_deliveries WHERE scope_id=? AND status='processing'
    AND lease_until<UTC_TIMESTAMP(6)`)
  metrics.expired = Number(expired.amount)
  metrics.position = await run(`SELECT planned_at,cdc_position FROM ixl_outbox WHERE scope_id=? AND planned_at IS NOT NULL
    ORDER BY planned_at DESC LIMIT 1`)
  metrics.activity = await run(`SELECT actor,operation,resource,result,created_at,correlation_id FROM ixl_audit
    WHERE scope_id=? ORDER BY created_at DESC LIMIT 7`)
  for (const table of ['inbox', 'outbox']) {
    const points = await run(`SELECT FLOOR((UNIX_TIMESTAMP(created_at)-UNIX_TIMESTAMP(?))/60) AS bucket,COUNT(*) AS amount
      FROM ixl_${table} WHERE scope_id=? AND created_at>=? AND created_at<? GROUP BY bucket`,
    [since, scope, since, until])
    for (const {bucket, amount} of points) history[Number(bucket)][table] = Number(amount)
    const status = table === 'inbox' ? 'status' : "IF(planned_at IS NULL,'pending','planned') AS status"
    const items = await run(`SELECT created_at,object_key,operation,correlation_id,${status}
      FROM ixl_${table} WHERE scope_id=? ORDER BY created_at DESC LIMIT 8`)
    for (const item of items) {
      stream.push({...item, view: table, created_at: item.created_at.replace(' ', 'T') + 'Z'})
    }
  }
  stream.sort((a, b) => b.created_at.localeCompare(a.created_at))
  metrics.stream = stream.slice(0, 8)
  metrics.history = history
  const queues = state.queue_metrics
  return {metrics, queues: queues && Object.hasOwn(queues, scope) ? {...queues[scope]} : {}}
}
