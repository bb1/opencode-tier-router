import type { LimitBoard } from "./board.ts"
import { choose } from "./policy.ts"
import { formatModel, type ModelRef, type Options } from "./types.ts"

export type SessionView = { id: string; parentID?: string; model: ModelRef }
export type RouterDeps = {
  getSession(id: string): Promise<SessionView>
  switchModel(id: string, model: ModelRef): Promise<void>
  store: { get(key: string): Promise<unknown>; set(key: string, v: unknown): Promise<void>; remove(key: string): Promise<void> }
  board: Pick<LimitBoard, "snapshot" | "markExhausted" | "started" | "finished">
  now: () => number
}
export type RetryEvent = { model: ModelRef; error: { type?: string; message?: string; status?: number }; decision: { retry: boolean; delay?: number } }

/** What the router stores per tier-managed session under `session/<id>`. */
type SessionRecord = { tier: string; current: ModelRef; via: "models" | "fallback" }

/** The placeholder provider whose model ids are tier names. */
const TIER_PROVIDER = "tier"
/** `rate_limit_exceeded` is a short rate limit, so it is excluded. */
const QUOTA = /usage[ _]limit|quota|(?<!rate_)limit_exceeded|insufficient_quota/i
/** Routing lines not taken (primary sessions have no subagent tool result) are dropped oldest first past this. */
const MAX_LINES = 256

const keyOf = (sessionID: string) => `session/${sessionID}`

/** OpenCode reports a model chosen without a variant as variant "default". */
const variantOf = (m: ModelRef): string | undefined => (m.variant === "default" ? undefined : m.variant)

/** `sameModel`, except that a missing variant and "default" are equal. */
const sameSessionModel = (a: ModelRef, b: ModelRef): boolean =>
  a.providerID === b.providerID && a.id === b.id && variantOf(a) === variantOf(b)

/** A 429 whose type or message names a usage limit or quota; short rate limits are not. */
export function isQuotaError(e: RetryEvent["error"]): boolean {
  if (typeof e !== "object" || e === null || e.status !== 429) return false
  return QUOTA.test(`${e.type ?? ""} ${e.message ?? ""}`)
}

/**
 * Routes tier-managed sessions. `getOptions` is read on every prompt and retry,
 * so a changed config applies from the next one.
 */
export function createRouter(getOptions: () => Options, deps: RouterDeps) {
  const chains = new Map<string, Promise<void>>() // sessionID → tail of its prompt chain
  const lines = new Map<string, string>()
  let cloudOverride: boolean | undefined

  const cloud = (): boolean => cloudOverride ?? getOptions().cloud

  function remember(sessionID: string, line: string): void {
    lines.delete(sessionID)
    lines.set(sessionID, line)
    if (lines.size > MAX_LINES) lines.delete(lines.keys().next().value!)
  }

  async function route(sessionID: string): Promise<void> {
    lines.delete(sessionID) // a refused or failed attempt must not leave an earlier turn's line behind
    const options = getOptions()
    const session = await deps.getSession(sessionID)
    const key = keyOf(sessionID)

    let tierName: string
    let current: ModelRef | undefined
    if (session.model.providerID === TIER_PROVIDER) {
      tierName = session.model.id
      if (!Object.hasOwn(options.tiers, tierName)) throw new Error(`unknown tier "${tierName}"`)
    } else {
      const record = await deps.store.get(key)
      if (!isSessionRecord(record)) return
      if (!sameSessionModel(session.model, record.current)) {
        await deps.store.remove(key) // the user picked a model by hand
        return
      }
      if (!Object.hasOwn(options.tiers, record.tier)) {
        await deps.store.remove(key) // tier gone from the config: release the session where it is
        return
      }
      tierName = record.tier
      current = record.via === "models" ? record.current : undefined
    }

    const on = cloudOverride ?? options.cloud
    const snap = await deps.board.snapshot(on)
    const decision = choose(options.tiers[tierName]!, snap, { ...options, cloud: on }, current)
    if (decision.kind === "refuse") throw new Error(decision.message)

    if (!sameSessionModel(decision.model, session.model)) await deps.switchModel(sessionID, decision.model)
    const next: SessionRecord = { tier: tierName, current: decision.model, via: decision.via }
    await deps.store.set(key, next)
    deps.board.started(sessionID, decision.model.providerID)
    remember(sessionID, `[router] ${tierName} → ${formatModel(decision.model)} (${decision.reason})`)
  }

  return {
    /** Serialised per session: a prompt starts only after the previous one for the same session settled. */
    onPrompt(sessionID: string): Promise<void> {
      const run = (chains.get(sessionID) ?? Promise.resolve()).then(() => route(sessionID))
      const tail = run.then(noop, noop)
      chains.set(sessionID, tail)
      void tail.then(() => {
        if (chains.get(sessionID) === tail) chains.delete(sessionID)
      })
      return run
    },

    onIdle(sessionID: string): void {
      try {
        deps.board.finished(sessionID)
      } catch {
        // never throws
      }
    },

    /** Vetoes retries of an unresolved tier model and of quota errors; the latter also marks the provider exhausted. */
    onRetry(e: RetryEvent): void {
      try {
        if (e.model.providerID === TIER_PROVIDER) {
          veto(e.decision)
          return
        }
        if (!isQuotaError(e.error)) return
        veto(e.decision) // first, so a failure below cannot leave the retry enabled
        const until = deps.now() + getOptions().cooldownMinutes * 60_000
        deps.board.markExhausted(e.model.providerID, until, `quota error (429) on ${formatModel(e.model)}`)
      } catch {
        // never throws
      }
    },

    takeRoutingLine(sessionID: string): string | undefined {
      const line = lines.get(sessionID)
      lines.delete(sessionID)
      return line
    },

    setCloud(on: boolean): void {
      cloudOverride = on
    },

    cloud,
  }
}

const noop = () => {}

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
