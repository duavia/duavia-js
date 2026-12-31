import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

const binary = new Set(['local_key', 'public_key', 'credential_id', 'verifier', 'invite', 'recovery'])
const numbers = new Set(['amount', 'hits', 'total', 'oldest', 'bucket', 'retry_after', 'signature_count'])
const encode = value => Buffer.from(value).toString('hex')
const parameter = value => value == null ? 'N' : Number.isSafeInteger(value) ? 'D' + value : 'X' + encode(value)

function decode(name, value) {
  if (value === '-') return null
  const data = Buffer.from(value, 'hex')
  if (binary.has(name)) return data
  return numbers.has(name) ? Number(data.toString()) : data.toString()
}

export async function connectOdbc({mysqlDsn, runtime, database}) {
  if (!/^[\w$.-]+$/.test(database)) throw new Error('database')
  const child = spawn(fileURLToPath(new URL('../web-odbc', import.meta.url)), [], {stdio: ['pipe', 'pipe', 'ignore']})
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity})
  const iterator = lines[Symbol.asyncIterator]()
  const end = () => {
    lines.close()
    child.stdin.destroy()
    child.kill()
  }
  child.once('error', end)
  child.stdin.once('error', end)

  async function execute(sql, params = []) {
    child.stdin.write([encode(sql), ...params.map(parameter)].join('\t') + '\n')
    let fields
    const rows = []
    for (;;) {
      const {value, done} = await iterator.next()
      if (done) throw new Error('odbc')
      const data = value.slice(1)
      switch (value[0]) {
        case '!': throw Object.assign(new Error('odbc'), {sqlState: data})
        case '@': fields = data.split('\t'); break
        case '+': {
          const values = data.split('\t')
          if (values.length !== fields.length) throw new Error('odbc')
          rows.push(Object.fromEntries(fields.map((key, index) => [key, decode(key, values[index])])))
          break
        }
        case '.': return [fields ? rows : {affectedRows: Number(data)}]
        default: throw new Error('odbc')
      }
    }
  }

  try {
    child.stdin.write([mysqlDsn, runtime.user, runtime.password].map(encode).join('\t') + '\n')
    await execute('USE ' + String.fromCharCode(96) + database + String.fromCharCode(96))
    return {execute, query: execute, end, destroy: end, beginTransaction: () => execute('BEGIN'),
      commit: () => execute('COMMIT'), rollback: () => execute('ROLLBACK')}
  } catch (error) {
    end()
    throw error
  }
}
