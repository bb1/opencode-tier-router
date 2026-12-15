/** What `bounded` returns when its time runs out. */
export const TIMEOUT: unique symbol = Symbol("timeout")

/**
 * Runs `work` with an abort signal that fires after `timeoutMs`, and settles
 * by then even when `work` ignores the signal. A rejection of `work` is passed
 * on; one that comes after the timeout is swallowed.
 */
export async function bounded<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof TIMEOUT> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMEOUT) // settle first, so the race sees the timeout before any abort rejection
      controller.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([work(controller.signal), expired])
  } finally {
    clearTimeout(timer)
  }
}

/** Discards a response body we do not read, so the connection is released. */
export function discard(res: Response): void {
  res.body?.cancel().catch(() => {})
}

/** The error's class name only: messages may echo URLs or headers. */
export function errorName(err: unknown): string {
  return err instanceof Error ? err.name || "Error" : "non-Error thrown"
}
