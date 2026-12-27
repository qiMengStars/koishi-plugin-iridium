import type { JobRecord, JobType } from '../types'

export interface JobStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint }
  get(...params: any[]): any
}

export interface JobQueueDatabase {
  prepare(sql: string): JobStatement
  readonly isClosed?: boolean
}

export interface JobQueueLogger {
  debug?(...args: unknown[]): void
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

export type JobHandler<TPayload = any> = (
  payload: TPayload,
  job: JobRecord,
  signal?: AbortSignal,
) => Promise<void> | void

export interface EnqueueOptions {
  priority?: number
  delayMs?: number
  dedupe?: boolean
}

export interface JobQueueOptions {
  db: JobQueueDatabase
  concurrency?: number
  maxAttempts?: number
  pollIntervalMs?: number
  baseBackoffMs?: number
  handlers: Partial<Record<JobType, JobHandler<any>>>
  logger?: JobQueueLogger
  now?: () => number
}

export class PermanentJobError extends Error {
  readonly code?: number

  constructor(message: string, code?: number) {
    super(message)
    this.name = 'PermanentJobError'
    this.code = code
  }
}

const PERMANENT_HTTP_CODES = new Set([403, 404, 410])
const PERMANENT_MESSAGE_PATTERNS = [
  /\bHTTP(?:\s+status)?\s*[:=]?\s*(?:403|404|410)\b/i,
  /\bstatus(?:\s*code)?\s*[:=]?\s*(?:403|404|410)\b/i,
  /\b(?:forbidden|not found|resource gone)\b/i,
  /消息不存在|资源不存在|已失效/,
]

export function isPermanentError(err: unknown): boolean {
  if (err instanceof PermanentJobError) return true
  if (typeof err === 'object' && err !== null) {
    const obj = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown }
    for (const candidate of [obj.status, obj.statusCode, obj.code]) {
      if (typeof candidate === 'number' && PERMANENT_HTTP_CODES.has(candidate)) {
        return true
      }
      if (typeof candidate === 'string' && PERMANENT_HTTP_CODES.has(Number(candidate))) {
        return true
      }
    }
    if (typeof obj.message === 'string') {
      return PERMANENT_MESSAGE_PATTERNS.some((re) => re.test(obj.message as string))
    }
  }
  if (typeof err === 'string') {
    return PERMANENT_MESSAGE_PATTERNS.some((re) => re.test(err))
  }
  return false
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

export class JobQueue {
  private readonly db: JobQueueDatabase
  private readonly concurrency: number
  private readonly maxAttempts: number
  private readonly pollIntervalMs: number
  private readonly baseBackoffMs: number
  private readonly handlers: Partial<Record<JobType, JobHandler<any>>>
  private readonly logger?: JobQueueLogger
  private readonly now: () => number

  private readonly active = new Set<Promise<void>>()
  private readonly drainWaiters: Array<() => void> = []
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private immediateScheduled = false
  private running = false
  private stopping = false
  private stopController = new AbortController()

  constructor(options: JobQueueOptions) {
    this.db = options.db
    this.concurrency = Math.max(1, options.concurrency ?? 3)
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5)
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 500)
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 5000)
    this.handlers = options.handlers
    this.logger = options.logger
    this.now = options.now ?? (() => Date.now())
  }

  get isRunning(): boolean {
    return this.running
  }

  get activeCount(): number {
    return this.active.size
  }

  recoverRunning(): number {
    const res = this.db
      .prepare(`UPDATE jobs SET status = 'pending' WHERE status = 'running'`)
      .run()
    if (res.changes > 0) {
      this.logger?.info?.(`Recovered ${res.changes} interrupted job(s) back to pending`)
    }
    return res.changes
  }

  enqueue(type: JobType, payload: unknown, options?: EnqueueOptions): number {
    const priority = options?.priority ?? 0
    const delayMs = Math.max(0, options?.delayMs ?? 0)
    const runAfter = this.now() + delayMs
    const payloadJson = JSON.stringify(payload ?? null)

    if (options?.dedupe) {
      const existing = this.db
        .prepare(
          `SELECT id FROM jobs WHERE type = ? AND payload_json = ? AND status IN ('pending', 'running') LIMIT 1`,
        )
        .get(type, payloadJson) as { id?: number } | undefined
      if (existing && typeof existing.id === 'number') {
        return existing.id
      }
    }

    const res = this.db
      .prepare(
        `INSERT INTO jobs (priority, type, payload_json, status, attempts, run_after, last_error)
         VALUES (?, ?, ?, 'pending', 0, ?, NULL)`,
      )
      .run(priority, type, payloadJson, runAfter)

    if (this.running && !this.stopping) {
      this.scheduleWakeup(delayMs)
    }

    return Number(res.lastInsertRowid)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.stopping = false
    this.stopController = new AbortController()
    this.pump()
  }

  async stop(timeoutMs = 5000): Promise<void> {
    this.stopping = true
    this.running = false
    this.clearTimers()
    this.stopController.abort(new Error('JobQueue stopping'))

    if (this.active.size === 0) {
      this.resolveDrainWaiters()
      return
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    const allDone = Promise.allSettled(Array.from(this.active)).then(() => undefined)
    const timedOut = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(() => {
        this.logger?.warn?.(`JobQueue stop timed out after ${timeoutMs}ms with ${this.active.size} active job(s)`)
        resolve()
      }, Math.max(0, timeoutMs))
    })

    await Promise.race([allDone, timedOut])
    if (timeoutHandle) clearTimeout(timeoutHandle)
    this.resolveDrainWaiters()
  }

  async drain(timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs)

    while (true) {
      if (this.running && !this.stopping) {
        this.pump()
      }

      if (this.active.size === 0) {
        if (!this.running || this.stopping || !this.hasDuePendingJob()) {
          return
        }
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`JobQueue drain timed out after ${timeoutMs}ms`)
      }

      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, Math.min(remaining, this.pollIntervalMs))
        this.drainWaiters.push(done)
      })
    }
  }

  private hasDuePendingJob(): boolean {
    const row = this.db
      .prepare(`SELECT id FROM jobs WHERE status = 'pending' AND run_after <= ? LIMIT 1`)
      .get(this.now())
    return Boolean(row)
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    this.immediateScheduled = false
  }

  private scheduleWakeup(delayMs: number): void {
    if (delayMs > 0) {
      if (!this.pollTimer) {
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null
          if (this.running && !this.stopping) this.pump()
        }, Math.min(delayMs, this.pollIntervalMs))
      }
      return
    }

    if (this.immediateScheduled) return
    this.immediateScheduled = true
    queueMicrotask(() => {
      this.immediateScheduled = false
      if (this.running && !this.stopping) this.pump()
    })
  }

  private schedulePoll(): void {
    if (this.pollTimer || !this.running || this.stopping) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      if (this.running && !this.stopping) this.pump()
    }, this.pollIntervalMs)
  }

  private resolveDrainWaiters(): void {
    while (this.drainWaiters.length > 0) {
      const waiter = this.drainWaiters.shift()
      waiter?.()
    }
  }

  private pump(): void {
    if (!this.running || this.stopping) return

    const nowMs = this.now()
    const selectStmt = this.db.prepare(
      `SELECT id, priority, type, payload_json, status, attempts, run_after, last_error
       FROM jobs
       WHERE status = 'pending' AND run_after <= ?
       ORDER BY priority DESC, id ASC
       LIMIT 1`,
    )
    const claimStmt = this.db.prepare(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1 WHERE id = ? AND status = 'pending'`,
    )

    while (this.running && !this.stopping && this.active.size < this.concurrency) {
      const row = selectStmt.get(nowMs) as JobRecord | undefined
      if (!row) break

      const claim = claimStmt.run(row.id)
      if (claim.changes === 0) continue

      const claimedJob: JobRecord = {
        ...row,
        status: 'running',
        attempts: row.attempts + 1,
      }

      const task = this.executeJob(claimedJob).finally(() => {
        this.active.delete(task)
        if (this.running && !this.stopping) {
          this.pump()
        }
        if (this.active.size === 0) {
          this.resolveDrainWaiters()
        }
      })

      this.active.add(task)
    }

    if (this.running && !this.stopping && this.active.size < this.concurrency) {
      this.schedulePoll()
    }
  }

  private safeDbWrite(fn: () => void): void {
    if (this.db.isClosed) return
    try {
      fn()
    } catch (err) {
      if (this.stopping || this.db.isClosed) {
        this.logger?.debug?.(`Ignored job DB write error during shutdown: ${formatError(err)}`)
        return
      }
      this.logger?.warn?.(`Job DB write error: ${formatError(err)}`)
    }
  }

  private async executeJob(job: JobRecord): Promise<void> {
    try {
      const handler = this.handlers[job.type]
      if (!handler) {
        throw new PermanentJobError(`No handler registered for job type: ${job.type}`)
      }

      let payload: unknown
      try {
        payload = JSON.parse(job.payload_json)
      } catch (err) {
        throw new PermanentJobError(`Invalid JSON payload for job ${job.id}: ${formatError(err)}`)
      }

      await handler(payload, job, this.stopController.signal)

      this.safeDbWrite(() => {
        this.db
          .prepare(`UPDATE jobs SET status = 'done', last_error = NULL WHERE id = ?`)
          .run(job.id)
      })
    } catch (err) {
      const errorText = formatError(err)
      if (this.stopping && this.stopController.signal.aborted) {
        this.safeDbWrite(() => {
          this.db
            .prepare(
              `UPDATE jobs
               SET status = 'pending',
                   attempts = MAX(0, attempts - 1),
                   last_error = ?
               WHERE id = ?`,
            )
            .run(`Interrupted by shutdown: ${errorText}`, job.id)
        })
        return
      }
      if (isPermanentError(err)) {
        this.safeDbWrite(() => {
          this.db
            .prepare(`UPDATE jobs SET status = 'failed', last_error = ? WHERE id = ?`)
            .run(errorText, job.id)
        })
        this.logger?.warn?.(`Job #${job.id} (${job.type}) permanently failed: ${errorText}`)
        return
      }

      if (job.attempts >= this.maxAttempts) {
        this.safeDbWrite(() => {
          this.db
            .prepare(`UPDATE jobs SET status = 'failed', last_error = ? WHERE id = ?`)
            .run(errorText, job.id)
        })
        this.logger?.error?.(
          `Job #${job.id} (${job.type}) failed after ${job.attempts} attempt(s): ${errorText}`,
        )
        return
      }

      const backoffMs = this.baseBackoffMs * (2 ** (job.attempts - 1))
      const runAfter = this.now() + backoffMs
      this.safeDbWrite(() => {
        this.db
          .prepare(`UPDATE jobs SET status = 'pending', run_after = ?, last_error = ? WHERE id = ?`)
          .run(runAfter, errorText, job.id)
      })
      this.logger?.warn?.(
        `Job #${job.id} (${job.type}) failed (attempt ${job.attempts}/${this.maxAttempts}), retrying in ${backoffMs}ms: ${errorText}`,
      )
    }
  }
}
