import { RetryQueue, RetryOutcome, RetryTask, PermanentError } from '../src/queue/RetryQueue'

const noSleep = async () => {}

describe('RetryQueue', () => {
  function failing<T>(times: number, value: T, then?: () => void) {
    let calls = 0
    return {
      fn: async () => {
        calls++
        if (calls <= times) {
          then?.()
          throw new Error(`boom ${calls}`)
        }
        return value
      },
      get calls() {
        return calls
      },
    }
  }

  it('completes on first attempt when the task succeeds', async () => {
    const q = new RetryQueue({ sleepFn: noSleep })
    const outcome = await q.runTask({ key: 'a', execute: async () => 42 })
    expect(outcome).toEqual({ key: 'a', status: 'completed', attempts: 1, result: 42 })
  })

  it('retries until success', async () => {
    const q = new RetryQueue({ sleepFn: noSleep, jitter: false })
    const f = failing(2, 'ok')
    const outcome = await q.runTask({ key: 'b', execute: f.fn })
    expect(outcome.status).toBe('completed')
    expect(f.calls).toBe(3)
  })

  it('gives up after maxAttempts and reports the error', async () => {
    const q = new RetryQueue({ sleepFn: noSleep, maxAttempts: 3 })
    const f = failing(99, 'never')
    const outcome = await q.runTask({ key: 'c', execute: f.fn })
    expect(outcome).toEqual({
      key: 'c',
      status: 'failed',
      attempts: 3,
      error: 'boom 3',
    })
    expect(f.calls).toBe(3)
  })

  it('uses exponential backoff with a cap', async () => {
    const delays: number[] = []
    const sleep = async (ms: number) => {
      delays.push(ms)
    }
    const q = new RetryQueue({
      sleepFn: sleep,
      baseDelayMs: 100,
      backoffFactor: 2,
      maxDelayMs: 250,
      jitter: false,
      maxAttempts: 5,
    })
    const outcome = await q.runTask({ key: 'd', execute: failing(99, 'x').fn })
    expect(outcome.status).toBe('failed')
    expect(delays).toEqual([100, 200, 250, 250])
  })

  it('applies jitter within ±25% of the base delay', async () => {
    for (let i = 0; i < 50; i++) {
      const delays: number[] = []
      const q = new RetryQueue({
        sleepFn: async ms => {
          delays.push(ms)
        },
        baseDelayMs: 200,
        backoffFactor: 2,
        jitter: true,
        maxAttempts: 2,
      })
      await q.runTask({ key: `j${i}`, execute: failing(99, 'x').fn })
      const [d] = delays
      expect(d).toBeGreaterThanOrEqual(150)
      expect(d).toBeLessThanOrEqual(250)
    }
  })

  it('invokes onRetry with context before each wait', async () => {
    const seen: Array<[string, number, number]> = []
    const q = new RetryQueue({
      sleepFn: noSleep,
      jitter: false,
      onRetry: (key, attempt, delay) => seen.push([key, attempt, delay]),
    })
    await q.runTask({ key: 'e', execute: failing(2, 'ok').fn })
    expect(seen).toEqual([
      ['e', 1, 500],
      ['e', 2, 1000],
    ])
  })

  it('runs batches with bounded concurrency and returns one outcome per task', async () => {
    const q = new RetryQueue({ sleepFn: noSleep, maxAttempts: 2 })
    const tasks: RetryTask<string | number>[] = [1, 2, 3, 4, 5].map(n => ({
      key: `t${n}`,
      execute:
        n % 2 === 0 ? failing(99, 'no').fn : (async () => n),
    }))
    const outcomes = await q.run(tasks, 2)
    expect(outcomes).toHaveLength(5)
    const byStatus = outcomes.reduce<Record<string, RetryOutcome<unknown>[]>>((acc, o) => {
      (acc[o.status] ??= []).push(o)
      return acc
    }, {})
    expect(byStatus.completed.map(o => o.key).sort()).toEqual(['t1', 't3', 't5'])
    expect(byStatus.failed.map(o => o.key).sort()).toEqual(['t2', 't4'])
  })

  it('honours a single attempt when maxAttempts is 1', async () => {
    const q = new RetryQueue({ sleepFn: noSleep, maxAttempts: 1 })
    const f = failing(99, 'no')
    const outcome = await q.runTask({ key: 'f', execute: f.fn })
    expect(outcome).toEqual({ key: 'f', status: 'failed', attempts: 1, error: 'boom 1' })
  })
})

  it('does not retry PermanentError', async () => {
    const q = new RetryQueue({ sleepFn: noSleep, maxAttempts: 5 })
    const attempts: number[] = []
    const outcome = await q.runTask({
      key: 'p',
      execute: async () => {
        attempts.push(1)
        throw new PermanentError('policy blocked')
      },
    })
    expect(outcome).toEqual({
      key: 'p',
      status: 'failed',
      attempts: 1,
      error: 'policy blocked',
    })
    expect(attempts).toHaveLength(1)
  })
