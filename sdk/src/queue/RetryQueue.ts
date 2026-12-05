/**
 * RetryQueue — resilient batch execution with exponential backoff.
 *
 * Wave task SD-H01. Wraps any async operation (typically a disbursement)
 * and retries it on failure with exponential backoff and optional jitter,
 * capped at `maxAttempts`. Per-item status is retained so callers can
 * build reports from the outcome set.
 */

export type SleepFn = (ms: number) => Promise<void>

/**
 * An error the queue must NOT retry — e.g. a pre-disbursement policy
 * hook (KYC/sanctions) rejected the payment. Retrying is pointless and
 * would re-run paid compliance checks.
 */
export class PermanentError extends Error {
  readonly permanent = true
  constructor(message: string) {
    super(message)
    this.name = 'PermanentError'
  }
}

export interface RetryQueueOptions {
  /** Maximum attempts per task, including the first. Default 5. */
  maxAttempts?: number
  /** First retry delay in ms. Default 500. */
  baseDelayMs?: number
  /** Upper bound for any single backoff delay. Default 30_000. */
  maxDelayMs?: number
  /** Backoff multiplier between attempts. Default 2. */
  backoffFactor?: number
  /** Add random jitter (±25%) to spread retries. Default true. */
  jitter?: boolean
  /** Injectable clock for tests. Defaults to a real setTimeout-based sleep. */
  sleepFn?: SleepFn
  /** Observability hook, called before every retry wait. */
  onRetry?: (key: string, attempt: number, delayMs: number, error: unknown) => void
}

export interface RetryTask<T> {
  /** Unique key identifying the task in results and logs. */
  key: string
  /** The operation to run. Rejects on failure. */
  execute: () => Promise<T>
}

export type RetryOutcome<T> =
  | { key: string; status: 'completed'; attempts: number; result: T }
  | { key: string; status: 'failed'; attempts: number; error: string }

const defaultSleep: SleepFn = (ms: number) =>
  new Promise(resolve => setTimeout(resolve, ms))

export class RetryQueue {
  private readonly opts: Required<Omit<RetryQueueOptions, 'sleepFn' | 'onRetry'>>
    & Pick<RetryQueueOptions, 'sleepFn' | 'onRetry'>

  constructor(options: RetryQueueOptions = {}) {
    const {
      maxAttempts = 5,
      baseDelayMs = 500,
      maxDelayMs = 30_000,
      backoffFactor = 2,
      jitter = true,
    } = options
    this.opts = {
      maxAttempts: Math.max(1, Math.floor(maxAttempts)),
      baseDelayMs,
      maxDelayMs,
      backoffFactor,
      jitter,
      sleepFn: options.sleepFn ?? defaultSleep,
      onRetry: options.onRetry,
    }
  }

  /** Run a single task with retries and backoff. */
  async runTask<T>(task: RetryTask<T>): Promise<RetryOutcome<T>> {
    let attempt = 0
    let lastError: unknown

    while (attempt < this.opts.maxAttempts) {
      attempt++
      try {
        const result = await task.execute()
        return { key: task.key, status: 'completed', attempts: attempt, result }
      } catch (err) {
        lastError = err
        if (err instanceof PermanentError) break
        if (attempt >= this.opts.maxAttempts) break

        const delay = this.delayFor(attempt)
        this.opts.onRetry?.(task.key, attempt, delay, err)
        await this.opts.sleepFn!(delay)
      }
    }

    return {
      key: task.key,
      status: 'failed',
      attempts: attempt,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    }
  }

  /** Run all tasks with bounded concurrency. */
  async run<T>(tasks: RetryTask<T>[], concurrency = 10): Promise<RetryOutcome<T>[]> {
    const outcomes: RetryOutcome<T>[] = []
    let cursor = 0

    const workers = Array.from(
      { length: Math.max(1, Math.min(concurrency, tasks.length || 1)) },
      async () => {
        while (cursor < tasks.length) {
          const task = tasks[cursor++]
          outcomes.push(await this.runTask(task))
        }
      },
    )

    await Promise.all(workers)
    return outcomes
  }

  /** Exponential backoff for the given (1-based) attempt that just failed. */
  private delayFor(attempt: number): number {
    const growth = Math.pow(this.opts.backoffFactor, attempt - 1)
    let delay = this.opts.baseDelayMs * growth
    delay = Math.min(delay, this.opts.maxDelayMs)
    if (this.opts.jitter) {
      // ±25% jitter to avoid thundering herds against rate limits.
      const spread = delay * 0.25
      delay = delay - spread + Math.random() * 2 * spread
    }
    return Math.max(0, Math.round(delay))
  }
}
