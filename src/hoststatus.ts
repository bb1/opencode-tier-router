import { bounded, TIMEOUT } from "./sources/bounded.ts"

/** How a host reports its busy count: `slots` counts `is_processing` in an array, `queue` reads `running`/`waiting` in an object. */
export type HostStatusKind = "slots" | "queue"

/** A host busy source for one local provider. Its reading is merged into the board's running count. */
export interface HostStatusSource {
  readonly providerID: string
  /** Busy slots/queue now, or `undefined` when unknown (unreachable, wrong-shaped, timed out, or quiet). Never throws. */
  busy(): Promise<number | undefined>
}

const DEFAULT_TIMEOUT_MS = 2_000

/**
 * Reads one local host's own busy count so sessions the router never routed (hermes, manual
 * clients, other OpenCode instances) are seen. `kind: "slots"` expects a JSON **array** and counts
 * entries whose `is_processing` is exactly `true`; `kind: "queue"` expects a JSON **object** and maps
 * `running`/`waiting` to a count. Anything else — non-2xx, timeout, unparseable or wrong-shaped body —
 * yields `undefined` and the board falls back to its internal session counts; this never throws and
 * never marks the host down.
 *
 * When a `quiet` predicate is given it is checked before the request is sent **and** again right after
 * it resolves. If the provider is quiet at either point the result is discarded and `undefined` is
 * returned, so a fetch that crosses into a quiet-hours window never reports (the owner's hard rule).
 */
export function hostStatusSource(deps: {
  fetch: typeof fetch
  providerID: string
  url: string
  kind: HostStatusKind
  timeoutMs?: number
  quiet?: () => boolean
}): HostStatusSource {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const quiet = deps.quiet ?? (() => false)
  return {
    providerID: deps.providerID,
    async busy(): Promise<number | undefined> {
      if (quiet()) return undefined
      try {
        const count = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(deps.url, { method: "GET", signal })
          if (!res.ok) return undefined
          const body = await res.json()
          return deps.kind === "slots" ? countSlots(body) : queueBusy(body)
        })
        if (count === TIMEOUT) return undefined
        if (quiet()) return undefined // crossed into the quiet window while in flight: discard
        return count
      } catch {
        return undefined
      }
    },
  }
}

/** Counts entries of a slots array whose `is_processing` is exactly `true`. Non-object entries are ignored, never thrown on. */
function countSlots(body: unknown): number | undefined {
  if (!Array.isArray(body)) return undefined
  let n = 0
  for (const entry of body) {
    if (typeof entry === "object" && entry !== null && (entry as { is_processing?: unknown }).is_processing === true) n++
  }
  return n
}

/**
 * Maps a queue object `{ running, waiting }` to a busy count. A non-object (or array) body is a wrong
 * shape → `undefined`. A negative `waiting` is a corrupt reading → `undefined` (fall back to internal
 * counts); a `waiting` of another non-number type (e.g. a string) is simply not counted.
 */
function queueBusy(body: unknown): number | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined
  const o = body as Record<string, unknown>
  if (typeof o.waiting === "number" && Number.isFinite(o.waiting) && o.waiting < 0) return undefined
  const running = o.running === true ? 1 : 0
  const queued = typeof o.waiting === "number" && Number.isFinite(o.waiting) && o.waiting > 0 ? o.waiting : 0
  return running + queued
}
