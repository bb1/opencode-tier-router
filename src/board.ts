import { randomBytes } from "node:crypto"
import { TIER_PROVIDER, type ModelRef, type ProviderState, type Snapshot, type UsageWindow } from "./types.ts"
import { committedByProvider, holdingSessions, pruneContexts, sharedContexts, type ContextSizes } from "./contexts.ts"
import type { HostReading, HostStatusSource } from "./hoststatus.ts"
import type { InflightCounts } from "./eventstream.ts"
import type { BusyEndReason, HistoryHooks } from "./history.ts"
import { PLACEMENT_MS, runningOn, type Placement, type Placements, type SessionRecord, type SessionSource } from "./sessions.ts"
import { sameWindowInstance } from "./burn.ts"

/** A live in-flight event stream for one local provider (see `src/eventstream.ts`). */
export interface StreamSource { readonly providerID: string; counts(): InflightCounts | undefined }

/** What a cloud limit source reports for its provider. */
export type SourceReading = {
  state: "ok" | "exhausted" | "unknown"
  usedPct?: number; scoped?: Record<string, number>; resetsAt?: number; spendTodayUSD?: number
  windows?: UsageWindow[]; creditLimitUSD?: number; creditRemainingUSD?: number
  /** The claude usage-credit pool is out; the credit-gated models (fable) are unavailable. */
  creditsExhausted?: boolean
  /** The provider's plan identity when the source reports one: recorded for calibration's plan-change decay. */
  planKey?: string
  detail: string
}
/** A cloud provider's usage reader. Its reading is cached for `ttlMs`. */
export interface LimitSource { readonly providerID: string; readonly ttlMs: number; read(now: number): Promise<SourceReading> }
/** A local provider's liveness check. Its answer is cached for 30 s. */
export interface LocalProbe { readonly providerID: string; alive(): Promise<boolean> }

const PROBE_TTL_MS = 30_000
const DEFAULT_MIN_MARK_MS = 15 * 60_000
const DEFAULT_MAX_RUNNING_MS = 120 * 60_000
const ERROR_RETRY_MS = 30_000
const MAX_ERROR_TEXT = 120
const BASELINE_MIN_AGE_MS = 15 * 60_000 // a window baseline must be at least this old (B4)

/** A cached value with its read time, expiry and the read currently running, if any. */
type Cell<T> = { value?: T; readAt: number; expiresAt: number; inflight?: Promise<T>; previous?: { value: T; readAt: number } }
type Probed = { alive: boolean; detail: string }
type Mark = { untilMs: number; detail: string; setAt: number }
/** A session counted as running: where, when it was last marked (`started`), its busy role and its open history interval. */
type Counted = { providerID: string; markedAt: number; role: "subagent" | "primary"; intervalId: string }

/**
 * Assembles snapshots of every provider: cloud providers from their limit
 * sources, local providers from their probes and live event streams, overlaid
 * with exhaustion marks and the count of running sessions — OpenCode's own
 * session record, the router's fresh placements and the counted turns. Time
 * comes only from `now`.
 */
export class LimitBoard {
  private readonly sources: LimitSource[]
  private readonly probes: LocalProbe[]
  private readonly hostStatus: HostStatusSource[]
  private readonly streams: StreamSource[]
  private readonly hasLogin: (providerID: string) => Promise<boolean>
  private readonly now: () => number
  private readonly active: (providerID: string) => boolean
  private readonly quiet: (providerID: string, at: number) => boolean
  private readonly minMarkMs: number
  private readonly maxRunningMs: number
  private readonly contexts: ContextSizes
  private readonly kvHoldMs: number
  private readonly log: (line: string) => void
  private readonly readings = new Map<string, Cell<SourceReading>>()
  private readonly probed = new Map<string, Cell<Probed>>()
  private readonly marks = new Map<string, Mark>()
  private readonly contradictions = new Map<string, { sinceMs: number; usedPct: number }>()
  private readonly own = new Map<string, Counted>() // sessionID → where it runs: the history count, and the fallback while the record is unreadable
  private readonly history: HistoryHooks | undefined
  private readonly sessionSource: SessionSource | undefined
  private readonly placements: Placements
  /** The last good session list, and the time its read started. A failed read stores nothing. */
  private sessionRecord: SessionRecord | undefined
  private sessionReadAt = 0
  /** Read numbering: a good result is stored only if no later-started read has been stored. */
  private sessionReadSeq = 0
  private storedReadSeq = 0
  /** provider → window name → the last fresh reading: the window-baseline bookkeeping (B4). In memory only. */
  private readonly windowPrev = new Map<string, Map<string, { usedPct: number; readAtMs: number; resetsAt?: number }>>()

  /**
   * `active` (default: every provider) is asked on each snapshot; a provider it
   * answers false for is left out and nothing about it is called.
   * `minMarkMs` (default 15 min): how long a mark lives before an "ok" reading can end it.
   * `maxRunningMs` (default 120 min): a session OpenCode calls running is ignored once its last
   * activity is older than this; a counted turn without an idle event is dropped this long after
   * its last `started`, with one `log` line (session id, provider, age).
   */
  constructor(deps: {
    sources: LimitSource[]; probes: LocalProbe[]; hasLogin: (providerID: string) => Promise<boolean>; now: () => number
    /** Host busy sources for local providers; merged into the running count on every recount. */
    hostStatus?: HostStatusSource[]
    /** Live event streams for local providers: their counts set `hostBusy` and the in-flight half of `used` on every recount. */
    streams?: StreamSource[]
    /** OpenCode's own record of running sessions (src/sessions.ts), read last on every snapshot that covers a local host; absent, the own count and the placements carry. */
    sessions?: SessionSource
    /** sessionID → the router's own fresh placements; default a new map. Share one (globalThis) so two locations see each other's decisions. */
    placements?: Placements
    /** sessionID → last known context size (src/contexts.ts); default the process-shared map. */
    contexts?: ContextSizes
    /** How long a primary session keeps holding its provider's KV after its turn ends; default 45 s, 0 turns that hold off. */
    kvHoldSeconds?: number
    active?: (providerID: string) => boolean
    /** A provider it answers true for is inside its quiet window: not probed, reads down "quiet hours". */
    quiet?: (providerID: string, at: number) => boolean
    minMarkMs?: number
    maxRunningMs?: number
    /** Consumption-history hooks: every emission is wrapped — a missing or throwing hook never breaks the board. */
    history?: HistoryHooks
    log?: (line: string) => void
  }) {
    this.sources = deps.sources
    this.probes = deps.probes
    this.hostStatus = deps.hostStatus ?? []
    this.streams = deps.streams ?? []
    this.sessionSource = deps.sessions
    this.placements = deps.placements ?? new Map()
    this.hasLogin = deps.hasLogin
    this.now = deps.now
    this.active = deps.active ?? (() => true)
    this.quiet = deps.quiet ?? (() => false)
    this.minMarkMs = deps.minMarkMs ?? DEFAULT_MIN_MARK_MS
    this.maxRunningMs = deps.maxRunningMs ?? DEFAULT_MAX_RUNNING_MS
    this.contexts = deps.contexts ?? sharedContexts()
    this.kvHoldMs = (deps.kvHoldSeconds ?? 45) * 1_000
    this.history = deps.history
    this.log = deps.log ?? (() => {})
  }

  /** Every history emission goes through here: a missing or throwing hook never breaks the board. */
  private emit(fn: (h: HistoryHooks) => void): void {
    const h = this.history
    if (h === undefined) return
    try { fn(h) } catch { /* the recorder is best effort */ }
  }

  /**
   * With `cloud` false, cloud providers are left out and nothing about them is called.
   * With `only`, so is every provider not in it: a caller asks for what it needs.
   */
  async snapshot(cloud: boolean, only?: ReadonlySet<string>): Promise<Snapshot> {
    const at = this.now()
    const expiredMarks: string[] = []
    for (const [id, mark] of this.marks) if (at >= mark.untilMs) { this.marks.delete(id); expiredMarks.push(id) }
    for (const id of expiredMarks) this.emit((h) => h.onEvent(id, "mark_expired", at))

    const ids: string[] = []
    const kinds: boolean[] = [] // local?
    const pending: Promise<Omit<ProviderState, "running">>[] = []
    const wanted = (providerID: string) => this.active(providerID) && (only === undefined || only.has(providerID))
    for (const probe of this.probes) {
      if (!wanted(probe.providerID)) continue
      ids.push(probe.providerID)
      kinds.push(true)
      pending.push(this.localState(probe, at))
    }
    if (cloud) {
      for (const source of this.sources) {
        if (!wanted(source.providerID)) continue
        ids.push(source.providerID)
        kinds.push(false)
        pending.push(this.cloudState(source, at))
      }
    }
    const settled = await Promise.allSettled(pending)

    // The session record is read last, after the usage reads and probes, so it is fresh at the
    // decision — and only when the snapshot covers a local host: a tier of cloud models never
    // waits for it. Reads are numbered at their start; a good result is stored only if no
    // later-started read has been stored, so an older read never brings back an ended session.
    // A failed read stores nothing and advances nothing: the last good list stays, until it is
    // 60 s old and the own count takes over.
    if (this.sessionSource !== undefined && kinds.includes(true)) {
      const seq = ++this.sessionReadSeq
      const startedAt = this.now()
      const record = await this.sessionSource.read()
      if (record !== undefined && seq >= this.storedReadSeq) {
        this.storedReadSeq = seq
        this.sessionRecord = record
        this.sessionReadAt = startedAt
      }
    }

    const providers: Record<string, ProviderState> = {}
    settled.forEach((result, i) => {
      const id = ids[i]
      const local = kinds[i]
      const base: Omit<ProviderState, "running"> = result.status === "fulfilled"
        ? result.value
        : { kind: local ? "local" : "cloud", state: local ? "down" : "unknown", hasLogin: local, detail: describeError(result.reason) }
      providers[id] = { ...base, running: 0 }
    })
    return this.recount({ at, cloud, providers })
  }

  /**
   * A copy of `snap` with the running counts as they are now. Reading a snapshot
   * takes time; a caller that chooses by running counts and then calls `place` and `started`
   * without awaiting in between sees every session started meanwhile. Sessions past `maxRunningMs`
   * are dropped first. A stream provider's counts are read again here — the snapshot's may be
   * stale by the decision, and a stream that dropped in between must not leave an in-flight number
   * behind. Sessions that count: the last good list and the placements while it is under 60 s old,
   * else the counted turns and fresh placements (src/sessions.ts).
   */
  recount(snap: Snapshot): Snapshot {
    this.expire()
    const at = this.now()
    const running = this.runningBySession()
    const record = this.usableRecord()
    const holders = holdingSessions(record, running, at, this.kvHoldMs)
    // Prune only against a record this board actually read: without one the holder
    // set is just the in-turn sessions, and pruning the shared map against it would
    // erase another board's held contexts (e.g. a cloud-only snapshot, which never
    // reads the session list). With no usable record, holders stay running-only
    // (holdingSessions with an undefined record) and nothing is pruned.
    if (record !== undefined) pruneContexts(this.contexts, holders, at, this.maxRunningMs)
    const committed = committedByProvider(record, running, holders, this.contexts)
    const sessions = new Map<string, number>()
    for (const providerID of running.values()) sessions.set(providerID, (sessions.get(providerID) ?? 0) + 1)
    const providers: Record<string, ProviderState> = {}
    for (const [id, st] of Object.entries(snap.providers)) {
      const count = sessions.get(id) ?? 0
      let hostBusy = st.hostBusy
      let used = st.used
      if (this.streams.some((s) => s.providerID === id)) {
        const counts = this.quiet(id, at) ? undefined : this.readStreamCounts(id)
        if (counts !== undefined) {
          hostBusy = counts.total
          used = Math.max(count, counts.ours) // the sessions and the in-flight requests, whichever is higher
        } else {
          hostBusy = undefined
          used = undefined
        }
      }
      const hasHost = this.hostStatus.some((h) => h.providerID === id) || this.streams.some((s) => s.providerID === id)
      const out: ProviderState = {
        ...st,
        running: hostBusy !== undefined ? Math.max(hostBusy, count) : count,
        ...(hasHost ? { source: hostBusy !== undefined ? ("host" as const) : ("sessions" as const) } : {}),
        ...(st.kvUsed !== undefined && st.kvBudget !== undefined ? { kvCommitted: committed.get(id) ?? 0 } : {}),
      }
      if (hostBusy === undefined) delete out.hostBusy
      else out.hostBusy = hostBusy
      if (used === undefined) delete out.used
      else out.used = used
      if (st.kvUsed === undefined || st.kvBudget === undefined) delete out.kvCommitted
      providers[id] = out
    }
    return { ...snap, providers }
  }

  /**
   * The router's own fresh decision for the session: written right after `choose()`, with no await
   * in between, so parallel launches see each other before OpenCode records anything as running.
   * Returns the placement it replaced, so a failed route can put it back.
   */
  place(sessionID: string, providerID: string): Placement | undefined {
    const previous = this.placements.get(sessionID)
    this.placements.set(sessionID, { providerID, at: this.now() })
    return previous
  }

  /**
   * Drops the session's placement. With `previous` — what `place` replaced — it is put back with
   * its old time: a failed route must not erase the link a `tier/*` row has to its host. Without
   * it (the idle hook) the placement is removed.
   */
  unplace(sessionID: string, previous?: Placement): void {
    if (previous !== undefined) this.placements.set(sessionID, previous)
    else this.placements.delete(sessionID)
  }

  /** The provider the session counts as running on now — its placement, else the record, else its counted turn — or undefined. */
  holds(sessionID: string): string | undefined {
    return this.runningBySession().get(sessionID)
  }

  /**
   * The providers the session is currently charged on: the one it holds, resolved
   * as in `committedByProvider` — its running provider, else its record row's
   * provider when that is not the `tier` placeholder. Empty when it holds nothing,
   * its provider is unknown, or it has no positive recorded context size: only a
   * session whose own context is actually charged on the provider is exempt from
   * the KV gate (the running-session exemption via `held` in policy is separate).
   */
  charges(sessionID: string): ReadonlySet<string> {
    const at = this.now()
    const running = this.runningBySession()
    const record = this.usableRecord()
    if (!holdingSessions(record, running, at, this.kvHoldMs).has(sessionID)) return new Set()
    const size = this.contexts.get(sessionID)
    if (size === undefined || !(size.tokens > 0)) return new Set()
    let providerID = running.get(sessionID)
    if (providerID === undefined) {
      const row = record?.get(sessionID)
      if (row !== undefined && row.providerID !== TIER_PROVIDER) providerID = row.providerID
    }
    return providerID === undefined ? new Set() : new Set([providerID])
  }

  /**
   * The last good list while it is under 60 s old — counted from the start of its read, the 60 s
   * of a placement on purpose: a session started after that list was read still has its placement,
   * so nothing is lost between the two. After that: undefined, and the own count carries.
   */
  private usableRecord(): SessionRecord | undefined {
    if (this.sessionRecord === undefined) return undefined
    return this.now() - this.sessionReadAt < PLACEMENT_MS ? this.sessionRecord : undefined
  }

  /** The age of the last good list in ms, or undefined when no list is usable. */
  recordAgeMs(): number | undefined {
    if (this.sessionRecord === undefined) return undefined
    const age = this.now() - this.sessionReadAt
    return age < PLACEMENT_MS ? age : undefined
  }

  /** sessionID → provider for every session that counts as running now (src/sessions.ts `runningOn`). */
  private runningBySession(): Map<string, string> {
    const own = new Map<string, string>()
    for (const [sessionID, c] of this.own) own.set(sessionID, c.providerID)
    return runningOn(this.usableRecord(), own, this.placements, this.now(), this.maxRunningMs)
  }

  /**
   * The provider reports "exhausted" with `resetsAt = untilMs` and this detail while `now() < untilMs`,
   * or until a usage reading says "ok" that was taken once the mark had lived `minMarkMs`: a source
   * that over-reports headroom must not end the mark at once and send the next session into the same
   * limit. A cached reading older than the mark is re-read no later than 30 s after the mark. A later
   * mark replaces an earlier one.
   */
  markExhausted(providerID: string, untilMs: number, detail: string): void {
    const at = this.now()
    this.marks.set(providerID, { untilMs, detail, setAt: at })
    this.emit((h) => h.onEvent(providerID, "mark_set", at))
  }

  /**
   * Counts the session as running on the provider, marked now. Idempotent apart from the mark;
   * a session started on another provider moves there: its busy interval closes as "moved" and a
   * new one opens carrying the same session id. `subagent` marks the busy role for calibration;
   * `model` is forwarded on the open emit for the consumption history and never interpreted here
   * (revision 4 — attribution at open time: a same-provider re-start keeps the opening model).
   */
  started(sessionID: string, providerID: string, opts?: { subagent?: boolean; model?: ModelRef }): void {
    const at = this.now()
    const existing = this.own.get(sessionID)
    if (existing !== undefined) {
      if (existing.providerID === providerID) {
        existing.markedAt = at // an idempotent re-start: the interval stays open, as the count is
        return
      }
      const moved = existing
      this.emit((h) => h.onBusy({ kind: "close", id: moved.intervalId, atMs: at, reason: "moved" }))
    }
    const intervalId = randomBytes(8).toString("hex")
    const role: "subagent" | "primary" = opts?.subagent === true ? "subagent" : "primary"
    this.own.set(sessionID, { providerID, markedAt: at, role, intervalId })
    this.emit((h) => h.onBusy({ kind: "open", id: intervalId, sessionID, providerID, role, atMs: at, model: opts?.model }))
  }

  /**
   * A quota error contradicts the provider's reading when the reading is fresh (within 10 minutes)
   * and showed headroom (under 80%). The first contradiction per provider wins; `noteSuccess`
   * clears it. A provider with no reading yet, a stale one, or one over 80% records nothing.
   */
  noteQuotaError(providerID: string, at: number): void {
    this.emit((h) => h.onEvent(providerID, "quota_error", at)) // the entry event: every quota error is logged
    if (this.contradictions.has(providerID)) return
    const cell = this.readings.get(providerID)
    if (cell === undefined || cell.value === undefined) return
    if (at - cell.readAt > 10 * 60_000) return
    const pct = cell.value.usedPct
    if (pct === undefined || !(pct < 80)) return
    this.contradictions.set(providerID, { sinceMs: at, usedPct: pct })
    this.emit((h) => h.onEvent(providerID, "contradiction_set", at))
  }

  /** Real work succeeded on the provider: any unverified recovery is confirmed. */
  noteSuccess(providerID: string): void {
    if (this.contradictions.delete(providerID)) this.emit((h) => h.onEvent(providerID, "recovery_verified", this.now()))
  }

  /** The provider the session counts as running on, or undefined when it is not counted (or expired). */
  counted(sessionID: string): string | undefined {
    this.expire()
    return this.own.get(sessionID)?.providerID
  }

  /**
   * Drops sessions marked more than `maxRunningMs` ago: a turn whose idle event never came (an
   * aborted turn) must not linger. The session record decides the slots now; this bounds the
   * fallback count and closes the history interval. One log line each, with no user content.
   */
  private expire(): void {
    const at = this.now()
    for (const [sessionID, c] of this.own) {
      const age = at - c.markedAt
      if (!(age > this.maxRunningMs)) continue
      this.own.delete(sessionID)
      const { intervalId, markedAt } = c
      // The interval ends when the board stopped counting the session, not when the sweep ran.
      this.emit((h) => h.onBusy({ kind: "close", id: intervalId, atMs: markedAt + this.maxRunningMs, reason: "expired" }))
      this.log(`[tier-router] busy interval expired: session ${sessionID} on ${c.providerID} after ${Math.floor(age / 60_000)} min`)
    }
  }

  /** The session no longer counts as running. Unknown sessions are ignored. */
  finished(sessionID: string, reason: BusyEndReason = "idle"): void {
    const c = this.own.get(sessionID)
    this.own.delete(sessionID)
    if (c === undefined) return
    const { intervalId } = c
    this.emit((h) => h.onBusy({ kind: "close", id: intervalId, atMs: this.now(), reason }))
  }

  /** Closes every open busy interval with `reason` (plugin unload, `/router cloud off`); the counted sessions stay. */
  closeOpenIntervals(reason: BusyEndReason): void {
    const at = this.now()
    for (const c of this.own.values()) {
      const { intervalId } = c
      this.emit((h) => h.onBusy({ kind: "close", id: intervalId, atMs: at, reason }))
    }
  }

  private async localState(probe: LocalProbe, at: number): Promise<Omit<ProviderState, "running">> {
    if (this.quiet(probe.providerID, at)) return { kind: "local", state: "down", hasLogin: true, detail: "quiet hours" }
    const hostReading = this.readHost(probe.providerID) // the host's own reading, read in parallel with the liveness probe
    const cell = this.cell(this.probed, probe.providerID)
    const fresh = cell.value !== undefined && at < cell.expiresAt
    const probed = fresh ? cell.value! : await this.refresh<Probed>(cell, at, async () => {
      try {
        const alive = await probe.alive()
        return [{ alive, detail: alive ? "alive" : "not responding" }, PROBE_TTL_MS]
      } catch (err) {
        return [{ alive: false, detail: describeError(err) }, PROBE_TTL_MS]
      }
    })
    const reading = await hostReading
    const st: Omit<ProviderState, "running"> = !probed.alive
      ? { kind: "local", state: "down", hasLogin: true, detail: probed.detail, readAtMs: cell.readAt }
      : this.withMark(probe.providerID, at, { kind: "local", state: "ok", hasLogin: true, detail: probed.detail, readAtMs: cell.readAt })
    if (reading !== undefined) {
      st.hostBusy = reading.busy
      if (reading.kvUsed !== undefined) st.kvUsed = reading.kvUsed
      if (reading.kvBudget !== undefined) st.kvBudget = reading.kvBudget
      if (reading.kvSlots !== undefined) st.kvSlots = reading.kvSlots
    }
    const streamCounts = this.readStreamCounts(probe.providerID)
    if (streamCounts !== undefined) {
      st.hostBusy = streamCounts.total
      st.used = streamCounts.ours // recount merges this with the session count; other clients' load never counts
    }
    return st
  }

  /** The in-flight counts from a provider's live event stream, or undefined when it has none or is disconnected. */
  private readStreamCounts(providerID: string): InflightCounts | undefined {
    const src = this.streams.find((s) => s.providerID === providerID)
    if (src === undefined) return undefined
    try {
      return src.counts()
    } catch {
      return undefined
    }
  }

  /** The provider's host reading, or undefined when it has no host source, the read fails, or it is quiet. */
  private async readHost(providerID: string): Promise<HostReading | undefined> {
    const src = this.hostStatus.find((h) => h.providerID === providerID)
    if (src === undefined) return undefined
    try {
      return await src.read()
    } catch {
      return undefined
    }
  }

  private async cloudState(source: LimitSource, at: number): Promise<Omit<ProviderState, "running">> {
    let login: boolean
    try {
      login = await this.hasLogin(source.providerID)
    } catch (err) {
      return { kind: "cloud", state: "unknown", hasLogin: false, detail: `login check failed: ${describeError(err)}` }
    }
    if (!login) return { kind: "cloud", state: "unknown", hasLogin: false, detail: "no login" }

    const cell = this.cell(this.readings, source.providerID)
    const mark = this.marks.get(source.providerID)
    const fresh = isFresh(cell, at) && !(mark !== undefined && cell.readAt <= mark.setAt && at >= mark.setAt + ERROR_RETRY_MS)
    const wasFresh = fresh // only a real read is an observation for the history (spec §1.5)
    const reading = fresh ? cell.value! : await this.refresh<SourceReading>(cell, at, async () => {
      try {
        const reading = await source.read(at)
        const retrySoon = reading.state === "unknown" || isStaleExhausted(reading, at)
        return [reading, retrySoon ? Math.min(source.ttlMs, ERROR_RETRY_MS) : source.ttlMs]
      } catch (err) {
        return [{ state: "unknown", detail: describeError(err) }, ERROR_RETRY_MS]
      }
    })
    const st: Omit<ProviderState, "running"> = { kind: "cloud", state: reading.state, hasLogin: true, detail: reading.detail, readAtMs: cell.readAt }
    if (reading.usedPct !== undefined) st.usedPct = reading.usedPct
    const prev = cell.previous
    if (prev !== undefined && prev.value.usedPct !== undefined) st.prev = { usedPct: prev.value.usedPct, readAtMs: prev.readAt }
    const contradiction = this.contradictions.get(source.providerID)
    if (contradiction !== undefined) st.contradiction = { ...contradiction }
    if (reading.scoped !== undefined) st.scoped = reading.scoped
    if (reading.resetsAt !== undefined) st.resetsAt = reading.resetsAt
    if (reading.spendTodayUSD !== undefined) st.spendTodayUSD = reading.spendTodayUSD
    if (reading.windows !== undefined) st.windows = reading.windows
    if (reading.creditLimitUSD !== undefined) st.creditLimitUSD = reading.creditLimitUSD
    if (reading.creditRemainingUSD !== undefined) st.creditRemainingUSD = reading.creditRemainingUSD
    if (reading.creditsExhausted !== undefined) st.creditsExhausted = reading.creditsExhausted
    if (reading.planKey !== undefined) st.planKey = reading.planKey
    // An "ok" reading taken once the mark had lived `minMarkMs` ends it; the same mark, not a later one.
    const current = this.marks.get(source.providerID)
    if (current !== undefined && reading.state === "ok" && cell.readAt > current.setAt && cell.readAt - current.setAt >= this.minMarkMs) {
      this.marks.delete(source.providerID)
      this.emit((h) => h.onEvent(source.providerID, "mark_cleared", at))
    }
    const out = this.withMark(source.providerID, at, st)
    if (this.history !== undefined) {
      try {
        const burn = this.history.calibration()?.[source.providerID]
        if (burn !== undefined) out.burn = burn
      } catch { /* the calibration read never breaks the snapshot */ }
    }
    if (!wasFresh) {
      this.rollBaselines(source.providerID, reading.windows, cell.readAt, out)
      const recorded = out
      this.emit((h) => h.onReading(source.providerID, recorded, cell.readAt))
    }
    return out
  }

  /**
   * Keeps, per provider+window, the last fresh reading, and exposes as `windowBaselines` the
   * previous one when it is at least 15 minutes old and from the same window instance — the
   * same-window projection input of the 5-hour pace (B4). In memory only, never persisted.
   */
  private rollBaselines(providerID: string, windows: UsageWindow[] | undefined, readAtMs: number, st: Omit<ProviderState, "running">): void {
    if (windows === undefined || windows.length === 0) return
    let per = this.windowPrev.get(providerID)
    if (per === undefined) this.windowPrev.set(providerID, (per = new Map()))
    const baselines: Record<string, { usedPct: number; readAtMs: number; resetsAt?: number }> = {}
    let any = false
    for (const w of windows) {
      const prev = per.get(w.name)
      if (prev !== undefined && readAtMs - prev.readAtMs >= BASELINE_MIN_AGE_MS && sameWindowInstance(prev.resetsAt, w.resetsAt)) {
        baselines[w.name] = prev
        any = true
      }
      per.set(w.name, { usedPct: w.usedPct, readAtMs, ...(w.resetsAt === undefined ? {} : { resetsAt: w.resetsAt }) })
    }
    if (any) st.windowBaselines = baselines
  }

  /** A mark active at `at` (`at < untilMs`) overrides state, reset time and detail; usage figures stay. */
  private withMark(providerID: string, at: number, st: Omit<ProviderState, "running">): Omit<ProviderState, "running"> {
    const mark = this.marks.get(providerID)
    if (mark === undefined || !(at < mark.untilMs)) return st
    return { ...st, state: "exhausted", resetsAt: mark.untilMs, detail: mark.detail, markedAtMs: mark.setAt }
  }

  private cell<T>(cells: Map<string, Cell<T>>, providerID: string): Cell<T> {
    let cell = cells.get(providerID)
    if (cell === undefined) {
      cell = { readAt: 0, expiresAt: 0 }
      cells.set(providerID, cell)
    }
    return cell
  }

  /** Runs `load` once at a time per cell; concurrent callers share the read in flight. `load` must not reject. */
  private refresh<T>(cell: Cell<T>, at: number, load: () => Promise<[T, number]>): Promise<T> {
    if (cell.inflight !== undefined) return cell.inflight
    const inflight = load().then(([value, ttlMs]) => {
      if (cell.value !== undefined) cell.previous = { value: cell.value, readAt: cell.readAt }
      cell.value = value
      cell.readAt = at
      cell.expiresAt = at + ttlMs
      cell.inflight = undefined
      return value
    })
    cell.inflight = inflight
    return inflight
  }
}

/** An "exhausted" reading whose reset time is not after `at`. */
function isStaleExhausted(r: SourceReading, at: number): boolean {
  return r.state === "exhausted" && r.resetsAt !== undefined && r.resetsAt <= at
}

/**
 * A cached reading is used until its ttl runs out, except an "exhausted"
 * reading whose reset has passed since it was read: that is re-read at once.
 * A reading that was already past its reset when read is cached only for
 * min(ttl, 30 s) (set when it is stored), so a source that lags after a reset
 * is retried soon but not read on every snapshot.
 */
function isFresh(cell: Cell<SourceReading>, at: number): boolean {
  const r = cell.value
  if (r === undefined || at >= cell.expiresAt) return false
  if (isStaleExhausted(r, at) && r.resetsAt! > cell.readAt) return false
  return true
}

/** Error class name and a short message, with URLs and bearer tokens removed. Also used for log lines. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return "non-Error thrown"
  const name = err.constructor?.name || err.name || "Error"
  const message = (err.message.split("\n")[0] ?? "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .trim()
  const short = message.length > MAX_ERROR_TEXT ? `${message.slice(0, MAX_ERROR_TEXT)}…` : message
  return short === "" ? name : `${name}: ${short}`
}
