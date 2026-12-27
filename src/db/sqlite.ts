import fs from 'node:fs'
import path from 'node:path'
import { getDynamicRequire } from '../utils/runtime'

export type SqliteDriverName = 'better-sqlite3' | 'node:sqlite'

export interface SqliteRunResult {
  changes: number
  lastInsertRowid: number
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined
  all<T = Record<string, unknown>>(...params: unknown[]): T[]
}

interface RawStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface RawDatabase {
  prepare(sql: string): RawStatement
  exec(sql: string): unknown
  pragma?: (pragmaStr: string) => unknown
  backup?: (destPath: string) => Promise<unknown>
  close(): void
}

type DatabaseConstructor = new (dbPath: string) => RawDatabase

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

function normalizeParams(params: unknown[]): unknown[] {
  if (params.length === 0) return params
  return params.map(normalizeParam)
}

function cloneRow<T>(row: unknown): T | undefined {
  if (row === undefined || row === null) return undefined
  if (typeof row === 'object') {
    return { ...(row as Record<string, unknown>) } as T
  }
  return row as T
}

function tryChmod0600(filePath: string): void {
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // Ignore permission errors on filesystems that do not support POSIX chmod
  }
}

function openRawDatabase(dbPath: string): { raw: RawDatabase; driverName: SqliteDriverName } {
  const req = getDynamicRequire()
  let betterError: unknown

  try {
    const mod = req('better-sqlite3') as DatabaseConstructor | { default?: DatabaseConstructor }
    const BetterSqlite3 = typeof mod === 'function' ? mod : mod.default
    if (typeof BetterSqlite3 === 'function') {
      const raw = new BetterSqlite3(dbPath)
      return { raw, driverName: 'better-sqlite3' }
    }
    betterError = new Error('better-sqlite3 module did not export a constructor')
  } catch (err) {
    betterError = err
  }

  try {
    // Dynamic require avoids static top-level import so CJS/ESM bundles load on Node 20
    const mod = req('node:sqlite') as { DatabaseSync?: DatabaseConstructor }
    if (typeof mod?.DatabaseSync === 'function') {
      const raw = new mod.DatabaseSync(dbPath)
      return { raw, driverName: 'node:sqlite' }
    }
    throw new Error('node:sqlite did not export DatabaseSync')
  } catch (fallbackError) {
    const msg = [
      'Failed to open SQLite database with both better-sqlite3 and node:sqlite.',
      `better-sqlite3 error: ${betterError instanceof Error ? betterError.message : String(betterError)}`,
      `node:sqlite error: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
    ].join(' ')
    throw new Error(msg)
  }
}

export class SqliteDatabase {
  public readonly driverName: SqliteDriverName
  public readonly dbPath: string
  private readonly raw: RawDatabase
  private readonly stmtCache = new Map<string, RawStatement>()
  private readonly maxStmtCache = 200
  private txDepth = 0
  private savepointSeq = 0
  private closed = false

  get isClosed(): boolean {
    return this.closed
  }

  constructor(dbPath: string) {
    this.dbPath = dbPath
    const isMemory = dbPath === ':memory:'

    if (!isMemory) {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }

    const { raw, driverName } = openRawDatabase(dbPath)
    this.raw = raw
    this.driverName = driverName

    if (!isMemory) {
      tryChmod0600(dbPath)
    }

    // auto_vacuum must be set BEFORE journal_mode = WAL initializes the DB header
    this.pragma('auto_vacuum = INCREMENTAL')
    this.pragma('journal_mode = WAL')
    this.pragma('synchronous = NORMAL')
    this.pragma('cache_size = -16000')
    this.pragma('busy_timeout = 5000')
    this.pragma('foreign_keys = ON')
  }

  prepare(sql: string): SqliteStatement {
    let stmt = this.stmtCache.get(sql)
    if (!stmt) {
      stmt = this.raw.prepare(sql)
      if (this.stmtCache.size >= this.maxStmtCache) {
        const oldestKey = this.stmtCache.keys().next().value
        if (oldestKey !== undefined) {
          this.stmtCache.delete(oldestKey)
        }
      }
      this.stmtCache.set(sql, stmt)
    }
    return {
      run: (...params: unknown[]): SqliteRunResult => {
        const res = stmt.run(...normalizeParams(params))
        return {
          changes: Number(res.changes),
          lastInsertRowid: Number(res.lastInsertRowid),
        }
      },
      get: <T = Record<string, unknown>>(...params: unknown[]): T | undefined => {
        return cloneRow<T>(stmt.get(...normalizeParams(params)))
      },
      all: <T = Record<string, unknown>>(...params: unknown[]): T[] => {
        const rows = stmt.all(...normalizeParams(params))
        return rows.map((row) => cloneRow<T>(row) as T)
      },
    }
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  pragma(pragmaStr: string): unknown[] {
    if (this.driverName === 'better-sqlite3' && typeof this.raw.pragma === 'function') {
      const result = this.raw.pragma(pragmaStr)
      if (Array.isArray(result)) {
        return result.map((row) => cloneRow(row))
      }
      return result === undefined ? [] : [result]
    }
    const rows = this.raw.prepare(`PRAGMA ${pragmaStr}`).all()
    return rows.map((row) => cloneRow(row))
  }

  transaction<T>(fn: () => T): () => T {
    return () => {
      if (this.txDepth === 0) {
        this.raw.exec('BEGIN IMMEDIATE')
        this.txDepth = 1
        try {
          const result = fn()
          this.raw.exec('COMMIT')
          return result
        } catch (err) {
          try {
            this.raw.exec('ROLLBACK')
          } catch {
            // Preserve original error if rollback fails
          }
          throw err
        } finally {
          this.txDepth = 0
        }
      }

      const spName = `iridium_sp_${++this.savepointSeq}`
      this.raw.exec(`SAVEPOINT ${spName}`)
      this.txDepth += 1
      try {
        const result = fn()
        this.raw.exec(`RELEASE SAVEPOINT ${spName}`)
        return result
      } catch (err) {
        try {
          this.raw.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
          this.raw.exec(`RELEASE SAVEPOINT ${spName}`)
        } catch {
          // Preserve original error if rollback fails
        }
        throw err
      } finally {
        this.txDepth -= 1
      }
    }
  }

  checkpoint(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): unknown[] {
    return this.pragma(`wal_checkpoint(${mode})`)
  }

  incrementalVacuum(pages?: number): void {
    if (pages !== undefined && pages > 0) {
      this.pragma(`incremental_vacuum(${Math.trunc(pages)})`)
      return
    }
    this.pragma('incremental_vacuum')
  }

  async backup(destPath: string): Promise<void> {
    const resolvedDest = path.resolve(destPath)
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true })

    if (this.driverName === 'better-sqlite3' && typeof this.raw.backup === 'function') {
      await this.raw.backup(resolvedDest)
    } else {
      if (fs.existsSync(resolvedDest)) {
        fs.unlinkSync(resolvedDest)
      }
      const escaped = resolvedDest.replace(/'/g, "''")
      this.raw.exec(`VACUUM INTO '${escaped}'`)
    }

    tryChmod0600(resolvedDest)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmtCache.clear()
    this.raw.close()
  }
}
