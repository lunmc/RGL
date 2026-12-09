import fs from 'node:fs'
import path from 'node:path'
import { launcherDataDir } from './paths'

const MAX_BYTES = 4 * 1024 * 1024
let stream: fs.WriteStream | null = null

function logFile(): string {
  const d = path.join(launcherDataDir(), 'logs')
  fs.mkdirSync(d, { recursive: true })
  return path.join(d, `launcher-${new Date().toISOString().slice(0, 10)}.log`)
}

function write(level: string, args: unknown[]): void {
  const line = `[${new Date().toISOString()}] [${level}] ${args
    .map((a) => (typeof a === 'string' ? a : safeJson(a)))
    .join(' ')}\n`
  try {
    if (!stream) stream = fs.createWriteStream(logFile(), { flags: 'a' })
    stream.write(line)
    // 简单轮转
    const f = logFile()
    if (fs.existsSync(f) && fs.statSync(f).size > MAX_BYTES) {
      stream.end()
      stream = null
      fs.renameSync(f, f.replace('.log', '.1.log'))
    }
  } catch {
    /* ignore */
  }
  if (process.env.NODE_ENV !== 'production') {
    // eslint-disable-next-line no-console
    console.log(line.trimEnd())
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export const log = {
  info: (...a: unknown[]) => write('INFO', a),
  warn: (...a: unknown[]) => write('WARN', a),
  error: (...a: unknown[]) => write('ERROR', a),
  debug: (...a: unknown[]) => write('DEBUG', a)
}
