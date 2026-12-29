/**
 * The record of running sessions: OpenCode's own session list, read at every routing decision so
 * the slot caps count sessions instead of requests in flight. `busy > idle` means running — both
 * are written in the same transaction as the start and end events, and success, error and a user
 * stop all set `idle`. A session OpenCode calls running is ignored once its `updated` is older
 * than `maxIdleMs`: the limit catches a stale record (a script worker whose process died).
 */
import { bounded, TIMEOUT } from "./sources/bounded.ts"
import { describeError } from "./board.ts"
import { TIER_PROVIDER } from "./types.ts"

/** One session of the list, as far as the count is concerned. `providerID` is the model's provider: `tier` when the client re-sent the tier model. `parentID` is set for a subagent, to its parent session. */
export type SessionRow = { id: string; providerID: string; parentID?: string; busy?: number; idle?: number; updated: number }
/** sessionID → row. `undefined` from `read` means the list could not be read at all. */
export type SessionRecord = ReadonlyMap<string, SessionRow>
/** One page of `ctx.session.list`: newest `updated` first. */
export type SessionPage = { data: readonly unknown[]; cursor?: { next?: string | null } }

export interface SessionSource {
  /** Undefined when the list could not be read. Never rejects. */
  read(): Promise<SessionRecord | undefined>
  /** The last finished read failed. */
  failing(): boolean
}

const PAGE = 100
const TIMEOUT_MS = 2_000

/**
 * Reads the list newest-first, 100 per page, until a row is older than `maxIdleMs`, the cursor
 * ends, or the cursor repeats the one just used. The whole read is bounded to `timeoutMs` (2 s by
 * default): no further page is requested once it runs out, even one already in the air. It never
 * throws: a rejection, a timeout or a wrong-shaped envelope falls back to `undefined`, and one log
 * line names an outage — a read that failed behind a newer success says nothing, the list works
 * again. Rows without an id, a model or a usable `updated` are skipped; a bad row never fails the read.
 */
export function sessionSource(deps: {
  list(input: { limit: number; order: "desc"; cursor?: string }): Promise<SessionPage>
  now(): number
  maxIdleMs: number
  timeoutMs?: number
  log(line: string): void
}): SessionSource {
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS
  let failed = false
  let readSeq = 0
  let lastSuccess = 0 // the sequence of the last read that succeeded: a failure behind it is no outage
  return {
    async read(): Promise<SessionRecord | undefined> {
      const seq = ++readSeq
      let detail: string
      let record: SessionRecord | undefined
      try {
        const outcome = await bounded(timeoutMs, (signal) => load(deps, signal))
        if (outcome === TIMEOUT) detail = `no answer within ${timeoutMs / 1000} s`
        else {
          record = outcome
          detail = ""
        }
      } catch (err) {
        detail = describeError(err)
      }
      if (record === undefined) {
        // One line per outage, not per prompt: while the fallback carries the count, the gap stays named.
        if (seq > lastSuccess) {
          if (!failed) deps.log(`[tier-router] session list not readable: ${detail}; slots use the last good list for up to 60 s, then the router's own count`)
          failed = true
        }
        return undefined
      }
      failed = false
      lastSuccess = Math.max(lastSuccess, seq)
      return record
    },
    failing: () => failed,
  }
}

async function load(deps: {
  list(input: { limit: number; order: "desc"; cursor?: string }): Promise<SessionPage>
  now(): number
  maxIdleMs: number
}, signal: AbortSignal): Promise<SessionRecord> {
  const record = new Map<string, SessionRow>()
  const cutoff = deps.now() - deps.maxIdleMs
  let cursor: string | undefined
  for (;;) {
    if (signal.aborted) return record // the read is over: no further page
    const page = await deps.list({ limit: PAGE, order: "desc", ...(cursor === undefined ? {} : { cursor }) })
    if (signal.aborted) return record // the answer came after the timeout: nothing more is read
    if (!Array.isArray(page?.data)) throw new Error("the session list page has no data array")
    let stale = false
    for (const raw of page.data) {
      const row = parseRow(raw)
      if (row === undefined) continue
      record.set(row.id, row)
      if (row.updated < cutoff) stale = true // newest first: everything after this row is older still
    }
    const next = page.cursor?.next
    if (stale || next === undefined || next === null || next === cursor) return record
    cursor = next
  }
}

/** One row; a row without an id, a model or a usable `time.updated` is skipped, never fatal. */
function parseRow(raw: unknown): SessionRow | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const r = raw as { id?: unknown; parentID?: unknown; model?: unknown; time?: unknown }
  const model = (typeof r.model === "object" && r.model !== null ? r.model : undefined) as Record<string, unknown> | undefined
  const time = (typeof r.time === "object" && r.time !== null ? r.time : undefined) as Record<string, unknown> | undefined
  if (typeof r.id !== "string" || r.id === "") return undefined
  if (model === undefined || typeof model.providerID !== "string" || model.providerID === "") return undefined
  if (time === undefined || typeof time.updated !== "number") return undefined
  return {
    id: r.id,
    providerID: model.providerID,
    ...(typeof r.parentID === "string" && r.parentID !== "" ? { parentID: r.parentID } : {}),
    ...(typeof time.busy === "number" ? { busy: time.busy } : {}),
    ...(typeof time.idle === "number" ? { idle: time.idle } : {}),
    updated: time.updated,
  }
}

/** The router's own fresh decision: where a session was just routed, until OpenCode records it as running. */
export type Placement = { providerID: string; at: number }
export type Placements = Map<string, Placement>
/** A placement covers the gap until OpenCode marks the session running (11–17 ms live); after that the record takes over. */
export const PLACEMENT_MS = 60_000

const PLACEMENT_KEY = Symbol.for("opencode-tier-router/placements/v1")

/**
 * One map for the whole process: every location in an OpenCode server shares it, and it survives a
 * plugin reload — a module-level map would not. Plugin storage cannot do this job: it is async.
 */
export function sharedPlacements(): Placements {
  const g = globalThis as { [key: symbol]: Placements | undefined }
  let placements = g[PLACEMENT_KEY]
  if (!(placements instanceof Map)) {
    placements = new Map<string, Placement>()
    g[PLACEMENT_KEY] = placements
  }
  return placements
}

/**
 * sessionID → provider for every session that counts as running now, each exactly once. A session
 * runs on:
 * 1. its placement's provider, while that is under 60 s old and the session has not ended since
 *    (`idle` ≥ placement time) — also when the record has no row for it yet;
 * 2. else, if the record says it is running, the provider of its model — a `tier/*` model (the
 *    client re-sent it with a prompt) counts on its last placement, however old, and nowhere
 *    without one;
 * 3. else nowhere.
 * A row without activity for more than `maxIdleMs` is a stale record and does not count. An expired
 * placement of a session that is not running is dropped; one of a running session stays (a
 * `tier/*` row needs it). With no record — no good list under 60 s old — the router's own count
 * carries the fallback and fresh placements win over it; nothing is dropped then.
 */
export function runningOn(
  record: SessionRecord | undefined,
  own: ReadonlyMap<string, string>,
  placements: Placements,
  now: number,
  maxIdleMs: number,
): Map<string, string> {
  const running = new Map<string, string>()
  if (record === undefined) {
    for (const [sessionID, providerID] of own) running.set(sessionID, providerID)
    for (const [sessionID, p] of placements) if (now - p.at < PLACEMENT_MS) running.set(sessionID, p.providerID)
    return running
  }
  for (const [sessionID, row] of record) {
    const placement = placements.get(sessionID)
    if (placement !== undefined && now - placement.at < PLACEMENT_MS && !(row.idle !== undefined && row.idle >= placement.at)) {
      running.set(sessionID, placement.providerID)
      continue
    }
    if (!isRunning(row, now, maxIdleMs)) continue
    if (row.providerID !== TIER_PROVIDER) running.set(sessionID, row.providerID)
    else if (placement !== undefined) running.set(sessionID, placement.providerID)
  }
  for (const [sessionID, p] of placements) {
    if (now - p.at >= PLACEMENT_MS) {
      if (!running.has(sessionID)) placements.delete(sessionID)
    } else if (!record.has(sessionID)) {
      running.set(sessionID, p.providerID) // the list was read before this session existed: a launch at the same time
    }
  }
  return running
}

/** `busy > idle` means running; a row without activity for more than `maxIdleMs` does not count. */
function isRunning(row: SessionRow, now: number, maxIdleMs: number): boolean {
  return row.busy !== undefined && row.busy > (row.idle ?? 0) && now - row.updated <= maxIdleMs
}