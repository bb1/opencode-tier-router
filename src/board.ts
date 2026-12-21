import type { ProviderState, Snapshot, UsageWindow } from "./types.ts"
import type { HostStatusSource } from "./hoststatus.ts"
import type { InflightCounts } from "./eventstream.ts"

/** A live in-flight event stream for one local provider (see `src/eventstream.ts`). */
export interface StreamSource { readonly providerID: string; counts(): InflightCounts | undefined }

/** What a cloud limit source reports for its provider. */
export type SourceReading = {
  state: "ok" | "exhausted" | "unknown"
  usedPct?: number; scoped?: Record<string, number>; resetsAt?: number; spendTodayUSD?: number
  windows?: UsageWindow[]; creditLimitUSD?: number; creditRemainingUSD?: number
  /** The claude usage-credit pool is out; the credit-gated models (fable) are unavailable. */
  creditsExhausted?: boolean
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

/** A cached value with its read time, expiry and the read currently running, if any. */
type Cell<T> = { value?: T; readAt: number; expiresAt: number; inflight?: Promise<T>; previous?: { value: T; readAt: number } }
type Probed = { alive: boolean; detail: string }
type Mark = { untilMs: number; detail: string; setAt: number }
/** A session counted as running: where, and when it was last marked (`started`). */
type Counted = { providerID: string; markedAt: number }

/**
 * Assembles snapshots of every provider: cloud providers from their limit
 * sources, local providers from their probes, overlaid with exhaustion marks
 * and the board's own count of running sessions. Time comes only from `now`.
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
  private readonly log: (line: string) => void
  private readonly readings = new Map<string, Cell<SourceReading>>()
  private readonly probed = new Map<string, Cell<Probed>>()
  private readonly marks = new Map<string, Mark>()
  private readonly contradictions = new Map<string, { sinceMs: number; usedPct: number }>()
  private readonly sessions = new Map<string, Counted>() // sessionID → where it runs

  /**
   * `active` (default: every provider) is asked on each snapshot; a provider it
   * answers false for is left out and nothing about it is called.
   * `minMarkMs` (default 15 min): how long a mark lives before an "ok" reading can end it.
   * `maxRunningMs` (default 120 min): a session counted as running this long with no new `started`
   * is dropped from the count on the next read, with one `log` line (session id, provider, age).
   */
  constructor(deps: {
    sources: LimitSource[]; probes: LocalProbe[]; hasLogin: (providerID: string) => Promise<boolean>; now: () => number
    /** Host busy sources for local providers; merged into the running count on every recount. */
    hostStatus?: HostStatusSource[]
    /** Live event streams for local providers: their `ours` count caps the router's own sessions. */
    streams?: StreamSource[]
    active?: (providerID: string) => boolean
    /** A provider it answers true for is inside its quiet window: not probed, reads down "quiet hours". */
    quiet?: (providerID: string, at: number) => boolean
    minMarkMs?: number
    maxRunningMs?: number
    log?: (line: string) => void
  }) {
    this.sources = deps.sources
    this.probes = deps.probes
    this.hostStatus = deps.hostStatus ?? []
    this.streams = deps.streams ?? []
    this.hasLogin = deps.hasLogin
    this.now = deps.now
    this.active = deps.active ?? (() => true)
    this.quiet = deps.quiet ?? (() => false)
    this.minMarkMs = deps.minMarkMs ?? DEFAULT_MIN_MARK_MS
    this.maxRunningMs = deps.maxRunningMs ?? DEFAULT_MAX_RUNNING_MS
    this.log = deps.log ?? (() => {})
  }

  /**
   * With `cloud` false, cloud providers are left out and nothing about them is called.
   * With `only`, so is every provider not in it: a caller asks for what it needs.
   */
  async snapshot(cloud: boolean, only?: ReadonlySet<string>): Promise<Snapshot> {
    const at = this.now()
    for (const [id, mark] of this.marks) if (at >= mark.untilMs) this.marks.delete(id)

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
   * takes time; a caller that chooses by running counts and then calls `started`
   * without awaiting in between sees every session started meanwhile. Sessions past `maxRunningMs`
   * are dropped first.
   */
  recount(snap: Snapshot): Snapshot {
    this.expire()
    const running = new Map<string, number>()
    for (const { providerID } of this.sessions.values()) running.set(providerID, (running.get(providerID) ?? 0) + 1)
    const providers: Record<string, ProviderState> = {}
    for (const [id, st] of Object.entries(snap.providers)) {
      const internal = running.get(id) ?? 0
      const hostBusy = st.hostBusy
      const hasHost = this.hostStatus.some((h) => h.providerID === id) || this.streams.some((s) => s.providerID === id)
      providers[id] = {
        ...st,
        running: hostBusy !== undefined ? Math.max(hostBusy, internal) : internal,
        ...(hasHost ? { source: hostBusy !== undefined ? ("host" as const) : ("sessions" as const) } : {}),
      }
    }
    return { ...snap, providers }
  }

  /**
   * The provider reports "exhausted" with `resetsAt = untilMs` and this detail while `now() < untilMs`,
   * or until a usage reading says "ok" that was taken once the mark had lived `minMarkMs`: a source
   * that over-reports headroom must not end the mark at once and send the next session into the same
   * limit. A cached reading older than the mark is re-read no later than 30 s after the mark. A later
   * mark replaces an earlier one.
   */
  markExhausted(providerID: string, untilMs: number, detail: string): void {
    this.marks.set(providerID, { untilMs, detail, setAt: this.now() })
  }

  /**
   * Counts the session as running on the provider, marked now. Idempotent apart from the mark;
   * a session started on another provider moves there.
   */
  started(sessionID: string, providerID: string): void {
    this.sessions.set(sessionID, { providerID, markedAt: this.now() })
  }

  /**
   * A quota error contradicts the provider's reading when the reading is fresh (within 10 minutes)
   * and showed headroom (under 80%). The first contradiction per provider wins; `noteSuccess`
   * clears it. A provider with no reading yet, a stale one, or one over 80% records nothing.
   */
  noteQuotaError(providerID: string, at: number): void {
    if (this.contradictions.has(providerID)) return
    const cell = this.readings.get(providerID)
    if (cell === undefined || cell.value === undefined) return
    if (at - cell.readAt > 10 * 60_000) return
    const pct = cell.value.usedPct
    if (pct === undefined || !(pct < 80)) return
    this.contradictions.set(providerID, { sinceMs: at, usedPct: pct })
  }

  /** Real work succeeded on the provider: any unverified recovery is confirmed. */
  noteSuccess(providerID: string): void {
    this.contradictions.delete(providerID)
  }

  /** The provider the session counts as running on, or undefined when it is not counted (or expired). */
  counted(sessionID: string): string | undefined {
    this.expire()
    return this.sessions.get(sessionID)?.providerID
  }

  /**
   * Drops sessions marked more than `maxRunningMs` ago: a turn whose idle event never came (an
   * aborted turn) must not hold a slot for ever. One log line each, with no user content.
   */
  private expire(): void {
    const at = this.now()
    for (const [sessionID, c] of this.sessions) {
      const age = at - c.markedAt
      if (!(age > this.maxRunningMs)) continue
      this.sessions.delete(sessionID)
      this.log(`[tier-router] running count expired: session ${sessionID} on ${c.providerID} after ${Math.floor(age / 60_000)} min`)
    }
  }

  /** The session no longer counts as running. Unknown sessions are ignored. */
  finished(sessionID: string): void {
    this.sessions.delete(sessionID)
  }

  private async localState(probe: LocalProbe, at: number): Promise<Omit<ProviderState, "running">> {
    if (this.quiet(probe.providerID, at)) return { kind: "local", state: "down", hasLogin: true, detail: "quiet hours" }
    const hostBusy = this.readHostBusy(probe.providerID) // the host's own busy count, read in parallel with the liveness probe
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
    const busy = await hostBusy
    const st: Omit<ProviderState, "running"> = !probed.alive
      ? { kind: "local", state: "down", hasLogin: true, detail: probed.detail, readAtMs: cell.readAt }
      : this.withMark(probe.providerID, at, { kind: "local", state: "ok", hasLogin: true, detail: probed.detail, readAtMs: cell.readAt })
    if (busy !== undefined) st.hostBusy = busy
    const streamCounts = this.readStreamCounts(probe.providerID)
    if (streamCounts !== undefined) {
      st.hostBusy = streamCounts.total
      st.ours = streamCounts.ours // the cap counts these; other clients' load never does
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

  /** The provider's host busy count, or undefined when it has no host source, the read fails, or it is quiet. */
  private async readHostBusy(providerID: string): Promise<number | undefined> {
    const src = this.hostStatus.find((h) => h.providerID === providerID)
    if (src === undefined) return undefined
    try {
      return await src.busy()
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
    // An "ok" reading taken once the mark had lived `minMarkMs` ends it; the same mark, not a later one.
    const current = this.marks.get(source.providerID)
    if (current !== undefined && reading.state === "ok" && cell.readAt > current.setAt && cell.readAt - current.setAt >= this.minMarkMs) {
      this.marks.delete(source.providerID)
    }
    return this.withMark(source.providerID, at, st)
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
