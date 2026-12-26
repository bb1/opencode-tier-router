import { bounded, TIMEOUT } from "./sources/bounded.ts"

/** How a host reports its busy count: `slots` counts `is_processing` in an array, `queue` reads `running`/`waiting` in an object. */
export type HostStatusKind = "slots" | "queue"

/**
 * One host poll's reading: the busy count, plus KV totals for `slots` hosts when the body reported
 * complete per-slot data. `kvUsed` is the sum of `ctx_used`, `kvBudget` the smallest `n_ctx`, and
 * `kvSlots` the live slot count; `queue` hosts report `busy` only.
 */
export type HostReading = { busy: number; kvUsed?: number; kvBudget?: number; kvSlots?: number }

/** A host busy source for one local provider. Its reading is merged into the board's running count. */
export interface HostStatusSource {
  readonly providerID: string
  /** The host's current reading, or `undefined` when unknown (unreachable, wrong-shaped, timed out, or quiet). Never throws. */
  read(): Promise<HostReading | undefined>
}

const DEFAULT_TIMEOUT_MS = 2_000

/**
 * Reads one local host's own busy count so sessions the router never routed (hermes, manual
 * clients, other OpenCode instances) are seen. `kind: "slots"` expects a JSON **array**: it counts
 * entries whose `is_processing` is exactly `true`, reports the array length as `kvSlots`, and sums
 * `ctx_used`/`n_ctx` into `kvUsed`/`kvBudget` only when every entry carries complete, finite data
 * (see `parseSlots`); `kind: "queue"` expects a JSON **object** and maps `running`/`waiting` to a
 * count. Anything else — non-2xx, timeout, unparseable or wrong-shaped body — yields `undefined` and
 * the board falls back to its internal session counts; this never throws and never marks the host down.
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
    async read(): Promise<HostReading | undefined> {
      if (quiet()) return undefined
      try {
        const reading = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(deps.url, { method: "GET", signal })
          if (!res.ok) return undefined
          const body = await res.json()
          return deps.kind === "slots" ? parseSlots(body) : queueBusy(body)
        })
        if (reading === TIMEOUT) return undefined
        if (quiet()) return undefined // crossed into the quiet window while in flight: discard
        return reading
      } catch {
        return undefined
      }
    },
  }
}

/**
 * Parses a slots array body: `busy` counts entries whose `is_processing` is exactly `true` (the
 * original semantics — non-object entries are ignored, never thrown on), `kvSlots` is the array
 * length, and `kvUsed`/`kvBudget` come from `kvTotals`, which omits them unless every entry is an
 * object with finite `ctx_used >= 0` and finite `n_ctx > 0`. A non-array body is a wrong shape →
 * `undefined`.
 */
function parseSlots(body: unknown): HostReading | undefined {
  if (!Array.isArray(body)) return undefined
  let busy = 0
  for (const entry of body) {
    if (typeof entry === "object" && entry !== null && (entry as { is_processing?: unknown }).is_processing === true) busy++
  }
  const kv = kvTotals(body)
  return { busy, kvSlots: body.length, ...(kv ?? {}) }
}

/**
 * Sums `ctx_used` and takes the smallest `n_ctx` across every entry — but only when **every** entry
 * is an object with a finite `ctx_used >= 0` and a finite `n_ctx > 0`, and the array is non-empty.
 * A partial, corrupt, or empty report yields `undefined` so the reading carries no KV fields and
 * the consumer fails closed on them instead of guessing 0.
 */
function kvTotals(body: unknown[]): { kvUsed: number; kvBudget: number } | undefined {
  if (body.length === 0) return undefined
  let kvUsed = 0
  let kvBudget = Infinity
  for (const entry of body) {
    if (typeof entry !== "object" || entry === null) return undefined
    const o = entry as { ctx_used?: unknown; n_ctx?: unknown }
    if (typeof o.ctx_used !== "number" || !Number.isFinite(o.ctx_used) || o.ctx_used < 0) return undefined
    if (typeof o.n_ctx !== "number" || !Number.isFinite(o.n_ctx) || o.n_ctx <= 0) return undefined
    kvUsed += o.ctx_used
    if (o.n_ctx < kvBudget) kvBudget = o.n_ctx
  }
  return { kvUsed, kvBudget }
}

/**
 * Maps a queue object `{ running, waiting }` to a busy count. A non-object (or array) body is a wrong
 * shape → `undefined`. A negative `waiting` is a corrupt reading → `undefined` (fall back to internal
 * counts); a `waiting` of another non-number type (e.g. a string) is simply not counted.
 */
function queueBusy(body: unknown): HostReading | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined
  const o = body as Record<string, unknown>
  if (typeof o.waiting === "number" && Number.isFinite(o.waiting) && o.waiting < 0) return undefined
  const running = o.running === true ? 1 : 0
  const queued = typeof o.waiting === "number" && Number.isFinite(o.waiting) && o.waiting > 0 ? o.waiting : 0
  return { busy: running + queued }
}
