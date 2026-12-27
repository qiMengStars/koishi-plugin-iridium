const WINDOW_MS = 60_000

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason
  }
  const message =
    typeof reason === 'string' && reason.trim()
      ? reason
      : reason instanceof Error && reason.message
        ? reason.message
        : 'RpmLimiter acquire aborted'
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export class RpmLimiter {
  private readonly rpmLimit: number
  private readonly now: () => number
  private readonly timestamps: number[] = []
  private readonly waiters: Waiter[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(rpmLimit: number, now: () => number = () => Date.now()) {
    this.rpmLimit = Math.floor(rpmLimit)
    this.now = now
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (this.rpmLimit <= 0) {
      return Promise.resolve()
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason))
    }

    const current = this.now()
    this.prune(current)

    if (this.waiters.length === 0 && this.timestamps.length < this.rpmLimit) {
      this.timestamps.push(current)
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal }
      if (signal) {
        const onAbort = () => {
          this.removeWaiter(waiter)
          reject(createAbortError(signal.reason))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
      this.scheduleDrain()
    })
  }

  dispose(): void {
    this.clearTimer()
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      this.detachAbortListener(waiter)
      waiter.reject(createAbortError('RpmLimiter disposed'))
    }
  }

  private prune(current: number): void {
    while (this.timestamps.length > 0 && current - this.timestamps[0] >= WINDOW_MS) {
      this.timestamps.shift()
    }
  }

  private detachAbortListener(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
  }

  private removeWaiter(waiter: Waiter): void {
    const idx = this.waiters.indexOf(waiter)
    if (idx !== -1) {
      this.waiters.splice(idx, 1)
    }
    this.detachAbortListener(waiter)
    if (this.waiters.length === 0) {
      this.clearTimer()
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleDrain(): void {
    if (this.timer !== null || this.waiters.length === 0) {
      return
    }
    const current = this.now()
    this.prune(current)
    const oldest = this.timestamps[0]
    const delayMs = oldest === undefined ? 0 : Math.max(1, WINDOW_MS - (current - oldest))
    this.timer = setTimeout(() => {
      this.timer = null
      this.drain()
    }, delayMs)
  }

  private drain(): void {
    const current = this.now()
    this.prune(current)

    while (this.waiters.length > 0 && this.timestamps.length < this.rpmLimit) {
      const waiter = this.waiters.shift()!
      this.detachAbortListener(waiter)
      if (waiter.signal?.aborted) {
        waiter.reject(createAbortError(waiter.signal.reason))
        continue
      }
      this.timestamps.push(current)
      waiter.resolve()
    }

    if (this.waiters.length > 0) {
      this.scheduleDrain()
    }
  }
}
