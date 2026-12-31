export function addressBytes(ip) {
  if (!ip.includes(':')) return Buffer.from(ip.split('.').map(Number))
  const host = new URL('http://[' + ip + ']/').hostname.slice(1, -1)
  const [a, b] = host.split('::')
  const left = a ? a.split(':') : []
  const right = b ? b.split(':') : []
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  const bytes = Buffer.from(groups.map(x => x.padStart(4, '0')).join(''), 'hex')
  return bytes.subarray(0, 12).toString('hex') === '00000000000000000000ffff' ? bytes.subarray(12) : bytes
}

export function legacySql(db, sql) {
  const utc = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const now = db.mysqlVersion < 40103 ? "'" + utc + "'" : 'UTC_TIMESTAMP()'
  return sql.replaceAll('UTC_TIMESTAMP(6)', now).replaceAll(' FOR SHARE', ' LOCK IN SHARE MODE')
}
