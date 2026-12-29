import { describeError, type LimitBoard } from "./board.ts"
import { choose, isCreditGated } from "./policy.ts"
import type { Placement } from "./sessions.ts"
import { formatModel, TIER_PROVIDER, type ModelRef, type Options, type OverflowSpend, type Tier } from "./types.ts"

export type SessionView = { id: string; parentID?: string; model: ModelRef; agent?: string }
export type RouterDeps = {
  getSession(id: string): Promise<SessionView>
  switchModel(id: string, model: ModelRef): Promise<void>
  removeSession(id: string): Promise<void>
  /**
   * Whether the session holds any stored message other than `admittedMessageID`, the prompt now
   * being admitted. Used only before removing a session; a rejection means "do not remove".
   */
  hasHistory(id: string, admittedMessageID?: string): Promise<boolean>
  /**
   * The model registry check behind `getOptions`. `refresh` is awaited before options are read for
   * a tier session or a session with a valid record, never for others; it must not throw.
   * `missing(tier)` is true for a tier that is configured but has no checked entries right now
   * (registry not read yet, or its entries not listed).
   */
  registry: { refresh(): Promise<void>; missing(tier: string): boolean }
  store: { get(key: string): Promise<unknown>; set(key: string, v: unknown): Promise<void>; remove(key: string): Promise<void> }
  board: Pick<LimitBoard, "snapshot" | "recount" | "markExhausted" | "noteQuotaError" | "started" | "finished" | "counted" | "place" | "unplace" | "holds" | "charges">
  now: () => number
  /** One complete log line. Never given a secret. */
  log: (line: string) => void
}
export type RetryEvent = { model: ModelRef; error: { type?: string; message?: string; status?: number; retryAfterMs?: number }; decision: { retry: boolean; delay?: number } }

/** The router's own answer, to be shown as is: a policy refusal or `unknown tier "<x>"`. */
export class RouterRefusal extends Error {
  override name = "RouterRefusal"
}

/**
 * Any other failure while routing a session whose model was on provider `tier`
 * when the prompt arrived. Such a session must not run unresolved. The original
 * error is the `cause`.
 */
export class RouterFault extends Error {
  override name = "RouterFault"
  constructor(cause: unknown) {
    super("routing a tier session failed", { cause })
  }
}

/**
 * A prompt the router routed: its routing line, whether the session is a primary one (no parent),
 * whether the route was sticky (same model, nothing to announce), and the typed facts of the route.
 */
export type Routed = {
  kind: "routed"; line: string; primary: boolean; sticky: boolean
  tier: string; model: ModelRef; via: "models" | "fallback"; reason: string
  fallbackWhy?: string; overflow?: OverflowSpend; agent?: string
}
/** The router stopped managing the session on this prompt (model picked by hand, tier removed). */
export type Released = { kind: "released"; primary: boolean; reason: string }
/** A capped session that a prompt had already moved to another model: only the retry is left to do. */
export type Moved = { kind: "moved" }
/** What a prompt came to; undefined for a session the router leaves alone. */
export type PromptOutcome = Routed | Released

/** What the router stores per tier-managed session under `session/<id>`. */
type SessionRecord = { tier: string; current: ModelRef; via: "models" | "fallback" }

/** OpenCode's own types for a spent plan or quota. A ChatGPT cap arrives inside a 200 response, so the status says nothing. */
const CAP_TYPES = new Set(["provider.quota", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit"])
/** `rate_limit_exceeded` is a short rate limit, so it is excluded. */
const QUOTA = /usage[ _]limit|quota|(?<!rate_)limit_exceeded|insufficient_quota/i
/** Routing lines not taken (primary sessions have no subagent tool result) are dropped oldest first past this. */
const MAX_LINES = 256

const keyOf = (sessionID: string) => `session/${sessionID}`
/** Storage key of the `/router cloud on|off` switch; absent when it equals the configured value. */
const CLOUD_KEY = "cloud-override"
const LOG = "[tier-router]"

/** OpenCode reports a model chosen without a variant as variant "default". */
const variantOf = (m: ModelRef): string | undefined => (m.variant === "default" ? undefined : m.variant)

/** `sameModel`, except that a missing variant and "default" are equal. */
const sameSessionModel = (a: ModelRef, b: ModelRef): boolean =>
  a.providerID === b.providerID && a.id === b.id && variantOf(a) === variantOf(b)

/** A quota mark never lasts longer than this. */
const MAX_MARK_MS = 7 * 24 * 3_600_000

/** A stated wait longer than this makes a retry error a quota error. */
const QUOTA_RETRY_AFTER_MS = 5 * 60_000

/** A finite number greater than 0, else undefined. */
const positiveMs = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined)

/**
 * A quota error: one of OpenCode's cap types (`CAP_TYPES`) whatever its status, a 429 whose type or message names a usage limit or quota
 * (short rate limits are not), or any error stating a wait (`retryAfterMs`)
 * longer than 5 minutes.
 */
export function isQuotaError(e: RetryEvent["error"]): boolean {
  if (typeof e !== "object" || e === null) return false
  if (e.type !== undefined && CAP_TYPES.has(e.type)) return true
  if ((positiveMs(e.retryAfterMs) ?? 0) > QUOTA_RETRY_AFTER_MS) return true
  return e.status === 429 && QUOTA.test(`${e.type ?? ""} ${e.message ?? ""}`)
}

/**
 * Routes tier-managed sessions. `getOptions` is read on every prompt and retry,
 * so a changed config applies from the next one.
 */
export function createRouter(getOptions: () => Options, deps: RouterDeps) {
  const chains = new Map<string, Promise<void>>() // sessionID → tail of its prompt chain
  const lines = new Map<string, string>()
  const managed = new Set<string>() // sessions routed since load that still hold a record
  /** sessionID → the models that hit their cap since its last prompt or idle. */
  const capped = new Map<string, ModelRef[]>()
  let cloudOverride: boolean | undefined

  const cloud = (): boolean => cloudOverride ?? getOptions().cloud

  function remember(sessionID: string, line: string): void {
    lines.delete(sessionID)
    lines.set(sessionID, line)
    if (lines.size > MAX_LINES) lines.delete(lines.keys().next().value!)
  }

  /** The router stops managing a session: one log line with the recorded and the reported model. */
  function released(sessionID: string, reason: string, record: SessionRecord, session: SessionView): Released {
    managed.delete(sessionID)
    deps.log(`${LOG} released session ${sessionID}: ${reason} (recorded ${formatModel(record.current)}, session on ${formatModel(session.model)})`)
    return { kind: "released", primary: session.parentID === undefined, reason }
  }

  /**
   * Errors: `RouterRefusal` for a refusal or an unknown tier; `RouterFault` for
   * any other failure once the session is known to be on a tier model; anything
   * else (including a failing `getSession`) propagates unchanged.
   */
  async function route(sessionID: string, messageID?: string): Promise<PromptOutcome | undefined> {
    capped.delete(sessionID)
    lines.delete(sessionID) // a refused or failed attempt must not leave an earlier turn's line behind
    const session = await deps.getSession(sessionID)
    const onTier = session.model.providerID === TIER_PROVIDER
    try {
      return await routeSession(sessionID, session)
    } catch (err) {
      if (err instanceof RouterRefusal) {
        if (onTier && session.parentID !== undefined) await removeIfFresh(sessionID, messageID)
        throw err
      }
      if (!onTier) throw err
      throw new RouterFault(err)
    }
  }

  /**
   * A subagent's child refused before its first turn holds nothing and would only linger in the
   * session list. Removal cannot be undone, so it needs positive proof of freshness: no router
   * record and no stored message besides the prompt being admitted. Any failure keeps the session.
   * Never throws.
   */
  async function removeIfFresh(sessionID: string, messageID?: string): Promise<void> {
    try {
      if ((await deps.store.get(keyOf(sessionID))) !== undefined) return
      if (await deps.hasHistory(sessionID, messageID)) return
      await deps.removeSession(sessionID)
    } catch {
      // kept
    }
  }

  /**
   * The session's record when the router manages it and it is still on the recorded model. Unlike a
   * prompt, a caller of this never releases a session whose model was picked by hand: the next prompt does.
   */
  async function managedRecord(sessionID: string, session: SessionView): Promise<SessionRecord | undefined> {
    const record = await deps.store.get(keyOf(sessionID))
    return isSessionRecord(record) && sameSessionModel(session.model, record.current) ? record : undefined
  }

  /** Runs `work` after everything queued for the session has settled, whether it failed or not. */
  function enqueue<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
    const run = (chains.get(sessionID) ?? Promise.resolve()).then(work)
    const tail = run.then(noop, noop)
    chains.set(sessionID, tail)
    void tail.then(() => {
      if (chains.get(sessionID) === tail) chains.delete(sessionID)
    })
    return run
  }

  /**
   * Undefined when the session is not (or no longer) routed by the router.
   * `failed` (a cap in the middle of a turn): these models are not picked. The session's running count
   * moves with it, but one that is not counted stays so: only a turn begun by a prompt is counted.
   * `idle`: no turn is starting, so it is not counted as running, full slots alone do not move it off
   * its host, and the result is undefined when nothing changes.
   * With either, undefined also when the session's model changed meanwhile or `signal` aborted.
   */
  async function routeSession(sessionID: string, session: SessionView, how: { failed?: readonly ModelRef[]; idle?: boolean; signal?: AbortSignal } = {}): Promise<PromptOutcome | undefined> {
    const key = keyOf(sessionID)

    let tierName: string
    let current: ModelRef | undefined
    let previous: SessionRecord | undefined // the record to restore if the switch fails
    let options: Options
    if (session.model.providerID === TIER_PROVIDER) {
      tierName = session.model.id
      await deps.registry.refresh()
      options = getOptions()
      if (deps.registry.missing(tierName)) throw new RouterRefusal(notInRegistry(tierName))
      if (!Object.hasOwn(options.tiers, tierName)) throw new RouterRefusal(`unknown tier "${tierName}"`)
      // A client may send the tier model with every prompt: the session's own record keeps it sticky.
      // An unreadable record only costs stickiness for this prompt.
      const record: unknown = await deps.store.get(key).catch(() => undefined)
      if (isSessionRecord(record) && record.tier === tierName && record.via === "models") current = record.current
    } else {
      const record = await deps.store.get(key)
      if (!isSessionRecord(record)) return
      if (!sameSessionModel(session.model, record.current)) {
        await deps.store.remove(key) // the user picked a model by hand
        return released(sessionID, "model changed by hand", record, session)
      }
      await deps.registry.refresh()
      options = getOptions()
      // A short registry read must not unmanage the session: leave it on its model for this prompt.
      if (deps.registry.missing(record.tier)) return
      if (!Object.hasOwn(options.tiers, record.tier)) {
        await deps.store.remove(key) // tier gone from the config: release the session where it is
        return released(sessionID, `tier "${record.tier}" is no longer configured`, record, session)
      }
      tierName = record.tier
      current = record.via === "models" ? record.current : undefined
      previous = record
    }

    const on = cloudOverride ?? options.cloud
    const tier = options.tiers[tierName]!
    // Only the providers this tier names are read. Running counts as of now, and `place` with no
    // await in between: sessions routed at the same time see each other and spread over a local group.
    // `held`: the provider this session already runs on — its placement, else the record, else its
    // counted turn. Its slot check passes there, however full the host is.
    const read = await deps.board.snapshot(on, providersOf(tier))
    const midSession = how.failed !== undefined || how.idle === true
    if (midSession) {
      // The reads above can take seconds, and the user may have picked a model by hand meanwhile.
      const now = await deps.getSession(sessionID)
      if (how.signal?.aborted || !sameSessionModel(now.model, session.model)) return
    }
    const snap = deps.board.recount(read)
    const held = deps.board.holds(sessionID)
    const slots = { ...options.slots }
    if (how.idle === true) delete slots[session.model.providerID]
    // `count` decides whether a history interval is opened; a wake-up must still not open one, so
    // it reads the counted turns, not `held`. The two lookups must not be merged.
    const count = !midSession || (how.idle !== true && deps.board.counted(sessionID) !== undefined)
    const decision = choose(tier, snap, { ...options, cloud: on, slots }, current, held, how.failed, deps.board.charges(sessionID))
    if (decision.kind === "refuse") throw new RouterRefusal(decision.message)
    // Every route except the idle one places the session, right after the decision and before any
    // await: OpenCode records the session as running only after this hook returns, and the
    // placement covers the gap until it does. What it replaced comes back if the route fails.
    let placedBefore: Placement | undefined
    if (how.idle !== true) placedBefore = deps.board.place(sessionID, decision.model.providerID)
    if (how.idle === true && previous !== undefined && decision.via === previous.via && sameSessionModel(decision.model, previous.current)) return
    if (count) deps.board.started(sessionID, decision.model.providerID, { subagent: session.parentID !== undefined, model: decision.model })

    try {
      // The record first: if it cannot be written, the session is still on its tier model and is routed again.
      const next: SessionRecord = { tier: tierName, current: decision.model, via: decision.via }
      await deps.store.set(key, next)
      if (!sameSessionModel(decision.model, session.model)) {
        try {
          await deps.switchModel(sessionID, decision.model)
        } catch (err) {
          // Best effort: put back what was there; a failing rollback must not hide the switch error.
          await (previous ? deps.store.set(key, previous) : deps.store.remove(key)).catch(noop)
          if (!previous) managed.delete(sessionID)
          throw err
        }
      }
    } catch (err) {
      if (count) deps.board.finished(sessionID, "failed") // this prompt fails, so the session is not running
      // The route did not happen: put the replaced placement back with its old time — for a running
      // session whose row says `tier/*`, it is the only link to its host — or remove the new one.
      if (how.idle !== true) deps.board.unplace(sessionID, placedBefore)
      throw err
    }
    // The turn before may have ended while the route was at work — its `idle`, or its idle hook,
    // cancelled the first placement — but the turn that is about to start keeps its slot: the
    // placement is written again, with the time of this moment. A mid-turn fallback does not write
    // it again: no new turn follows, so a user stop in that moment must free the slot.
    if (!midSession) deps.board.place(sessionID, decision.model.providerID)
    managed.add(sessionID)
    const line = `[router] ${tierName} → ${formatModel(decision.model)} (${decision.reason})`
    remember(sessionID, line)
    const routed: Routed = {
      kind: "routed", line, primary: session.parentID === undefined, sticky: decision.sticky,
      tier: tierName, model: decision.model, via: decision.via, reason: decision.reason,
      ...(session.agent === undefined ? {} : { agent: session.agent }),
    }
    if (decision.fallbackWhy !== undefined) routed.fallbackWhy = decision.fallbackWhy
    if (decision.overflow !== undefined) routed.overflow = decision.overflow
    return routed
  }

  return {
    /**
     * Serialised per session: a prompt starts only after the previous one for the same session settled.
     * `messageID` is the prompt being admitted; it is never counted as the session's history.
     * Resolves with what was routed, or undefined for a session the router leaves alone.
     */
    onPrompt(sessionID: string, messageID?: string): Promise<PromptOutcome | undefined> {
      return enqueue(sessionID, () => route(sessionID, messageID))
    },

    onIdle(sessionID: string): void {
      capped.delete(sessionID)
      try {
        deps.board.finished(sessionID)
        deps.board.unplace(sessionID) // the record says the session ended; the placement must not outlive it
      } catch {
        // never throws
      }
    },

    /**
     * The session's model hit its cap in the middle of a turn: moves a managed session to the next
     * eligible model, as a prompt would. A result means "retry now"; undefined means the turn fails
     * (not managed, picked by hand, nothing eligible, or the switch failed). Never rejects.
     */
    async onCapped(sessionID: string, failed: ModelRef): Promise<Routed | Moved | undefined> {
      try {
        return await enqueue(sessionID, async () => {
          const session = await deps.getSession(sessionID)
          const record = await managedRecord(sessionID, session)
          if (record === undefined) return
          const before = capped.get(sessionID) ?? []
          const known = before.some((f) => sameSessionModel(f, failed))
          const all = known ? before : [...before, failed]
          capped.set(sessionID, all)
          if (!sameSessionModel(record.current, failed)) {
            // Asked again about a model the session has left: this request does not follow the session's
            // model (a compaction keeps the one it began with), so another retry would hit the same cap.
            return known ? undefined : { kind: "moved" as const }
          }
          const outcome = await routeSession(sessionID, session, { failed: all })
          return outcome?.kind === "routed" ? outcome : undefined
        })
      } catch (err) {
        deps.log(`${LOG} session ${sessionID}: no fallback after a cap on ${formatModel(failed)}: ${reasonOf(err)}`)
        return undefined
      }
    },

    /**
     * Routes a primary session again as it goes idle. What wakes it next may be a subagent's result,
     * which passes no prompt hook. Call it after `onIdle`. Resolves with the new route, or undefined
     * when nothing changed or `signal` aborted first. Never rejects; a refusal keeps the session where it is.
     */
    async onIdleRoute(sessionID: string, signal?: AbortSignal): Promise<Routed | undefined> {
      try {
        return await enqueue(sessionID, async () => {
          const session = await deps.getSession(sessionID)
          if (session.parentID !== undefined) return
          if ((await managedRecord(sessionID, session)) === undefined) return
          const outcome = await routeSession(sessionID, session, { idle: true, ...(signal === undefined ? {} : { signal }) })
          return outcome?.kind === "routed" ? outcome : undefined
        })
      } catch (err) {
        if (!(err instanceof RouterRefusal)) deps.log(`${LOG} session ${sessionID}: re-check at idle failed: ${reasonOf(err)}`)
        return undefined
      }
    },

    /**
     * Vetoes retries of an unresolved tier model and of quota errors. A quota
     * error also marks the provider exhausted for the stated `retryAfterMs`, or
     * else for `cooldownMinutes`, at most 7 days; the mark names the model.
     * True for a quota error on a real model: `onCapped` may then find another one.
     */
    onRetry(e: RetryEvent): boolean {
      try {
        if (e.model.providerID === TIER_PROVIDER) {
          veto(e.decision)
          return false
        }
        if (!isQuotaError(e.error)) return false
        veto(e.decision) // first, so a failure below cannot leave the retry enabled
        // A credit-gated model's (fable) quota error is a credit-pool signal, not a provider-health
        // signal. The proactive creditsExhausted block already removes it from routing, and the
        // provider stays guarded by its usage readings and by any opus/sonnet error; marking the
        // whole provider here would take opus/sonnet down with fable — exactly what fable isolation
        // forbids (owner 2026-12-21). The source's normal re-read re-checks the pool, so a
        // replenishment is picked up without holding a mark for the stated reset.
        if (isCreditGated(e.model)) return true
        deps.board.noteQuotaError(e.model.providerID, deps.now()) // a healthy reading would contradict this error
        const wait = Math.min(positiveMs(e.error.retryAfterMs) ?? getOptions().cooldownMinutes * 60_000, MAX_MARK_MS)
        const status = e.error.status === undefined ? "" : ` (${e.error.status})`
        deps.board.markExhausted(e.model.providerID, deps.now() + wait, `quota error${status} on ${formatModel(e.model)}`)
        return true
      } catch {
        return false // never throws
      }
    },

    /** Sessions the router holds a record for and has routed since load. */
    managedCount(): number {
      return managed.size
    },

    takeRoutingLine(sessionID: string): string | undefined {
      const line = lines.get(sessionID)
      lines.delete(sessionID)
      return line
    },

    /** Reads the stored cloud switch, if any. Never throws; a failure is logged and the configured value stays. */
    async load(): Promise<void> {
      try {
        const stored = await deps.store.get(CLOUD_KEY)
        if (typeof stored === "boolean") cloudOverride = stored
      } catch (err) {
        deps.log(`${LOG} could not read the cloud switch: ${describeError(err)}`)
      }
    },

    /**
     * Applies at once, then stores the switch so it survives a reload (removed when it equals the
     * configured value). Never throws; a storage failure is logged and the switch stays in memory.
     */
    async setCloud(on: boolean): Promise<void> {
      cloudOverride = on
      try {
        if (on === getOptions().cloud) await deps.store.remove(CLOUD_KEY)
        else await deps.store.set(CLOUD_KEY, on)
      } catch (err) {
        deps.log(`${LOG} could not save the cloud switch: ${describeError(err)}`)
      }
    },

    cloud,
  }
}

const noop = () => {}

/** A refusal's own text, which holds no secret; any other error shortened and redacted. */
const reasonOf = (err: unknown): string => (err instanceof RouterRefusal ? err.message : describeError(err))

/** The providers a tier names, in its entries and its fallback list. */
function providersOf(tier: Tier): Set<string> {
  const ids = new Set(tier.models.map((e) => e.model.providerID))
  for (const f of tier.fallback) ids.add(f.model.providerID)
  return ids
}

const notInRegistry = (tier: string) => `${tier} unavailable: its models are not in the model registry right now`

/** In place, so a caller holding either the event or the decision object sees it. */
function veto(decision: RetryEvent["decision"]): void {
  decision.retry = false
  delete decision.delay
}

function isSessionRecord(v: unknown): v is SessionRecord {
  if (typeof v !== "object" || v === null) return false
  const r = v as Record<string, unknown>
  const c = r.current as Record<string, unknown> | null | undefined
  return typeof r.tier === "string" && (r.via === "models" || r.via === "fallback") &&
    typeof c === "object" && c !== null && typeof c.providerID === "string" && typeof c.id === "string" &&
    (c.variant === undefined || typeof c.variant === "string")
}
