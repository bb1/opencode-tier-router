import type { BurnEstimate } from "./burn.ts"
import type { HostStatusKind } from "./hoststatus.ts"

export type ModelRef = { providerID: string; id: string; variant?: string }
/** An equal in a tier's `models`. `weight` (> 0, default 1) scales a cloud entry's headroom. */
export type Entry = { model: ModelRef; ceiling: number; overflow: boolean; weight: number }
/** One step of a tier's ordered fallback list; local or cloud. `ceiling` as for an entry (default 100). */
export type Fallback = { model: ModelRef; onlyWhenCloudOff: boolean; ceiling: number }
/**
 * `fallback`: ordered, tried only when nothing in `models` is eligible; empty when there is none.
 * `requireLocal`: whether the tier must hold a local model (default true); a tier with `false`
 * and no local model refuses while cloud is off.
 * `dropped`: entries of `models` or `fallback` the model registry check left out because the
 * registry does not list them. Set only by that check, and only when there are any.
 */
export type Tier = { name: string; models: Entry[]; fallback: Fallback[]; requireLocal: boolean; dropped?: ModelRef[] }
/** A local provider's host busy endpoint: where to read it and how to read it. See src/hoststatus.ts. Polled kinds come from `POLL_BACKENDS`; `events` is the streamed special case. */
export type HostStatusConfig = { url: string; kind: HostStatusKind | "events" }
export type Options = {
  cloud: boolean
  overflow: { provider: string; dailyCapUSD: number }
  cooldownMinutes: number
  /**
   * A session OpenCode calls running is ignored after this long without activity (`updated`), not
   * since its last prompt — each model step counts as activity. Also the age at which a counted
   * turn with no idle event is dropped from the history count.
   */
  maxRunningMinutes: number
  /**
   * How long a primary session keeps holding its provider's KV after its turn
   * ends (`idle`). A whole number >= 0; 0 turns that hold off. See src/contexts.ts.
   */
  kvHoldSeconds: number
  codexHome: string
  /** The consumption-history DB: where the calibration store lives (src/history.ts). Validated like `codexHome`. */
  historyPath: string
  /**
   * Concurrent-session limit per local provider: a whole number, or "auto" for admission by the
   * live KV occupancy the host reports; a provider not listed is unlimited.
   */
  slots: Record<string, number | "auto">
  /**
   * Per-provider host busy endpoints, so sessions the router never routed (hermes, manual clients,
   * other OpenCode instances) count against the slot caps. The host number never raises a cap.
   * See src/hoststatus.ts.
   */
  hostStatus: Record<string, HostStatusConfig>
  /**
   * Per-provider local-time windows "HH:MM-HH:MM" (may cross midnight) during which nothing
   * touches the provider's host: no probes, no assignments; a session on it leaves at its next
   * prompt. See src/quiet.ts.
   */
  quietHours: Record<string, string>
  /**
   * The daily local-time window "HH:MM-HH:MM" (may cross midnight) in which this machine is normally
   * off; absent when it never is. Advisory: pacing and runway leave these hours out, routing does
   * not read it. See src/offhours.ts.
   */
  offHours?: string
  tiers: Record<string, Tier>
}
/**
 * One usage window of a cloud provider, as its usage source reports it: e.g. "5-hour", "weekly",
 * or a per-model cap ("fable cap", `scope` = the lower-cased key the policy matches against model ids).
 * `lengthMs` only when the answer states it or the provider's window length is a known constant.
 */
export type UsageWindow = { name: string; usedPct: number; resetsAt?: number; lengthMs?: number; scope?: string }
export type ProviderState = {
  kind: "local" | "cloud"
  state: "ok" | "exhausted" | "unknown" | "down" // "down" is local only
  hasLogin: boolean // always true for local
  usedPct?: number // 0..100, cloud only
  scoped?: Record<string, number> // per-model caps, key lower-case, e.g. { fable: 6 }
  resetsAt?: number
  spendTodayUSD?: number
  windows?: UsageWindow[] // every window the source reports; informational, not used for routing
  creditLimitUSD?: number // the OpenRouter key's own credit limit, when it has one
  creditRemainingUSD?: number
  /** The claude usage-credit pool is out; the credit-gated models (fable) are unavailable. Set by the claude source; opus/sonnet are unaffected. */
  creditsExhausted?: boolean
  /** The provider's plan identity when its source reports one (openai `plan_type`, the claude credentials tier): calibration decays evidence when it changes. Set by the sources (task 4). */
  planKey?: string
  /** Measured burn rates (Q weekly, Q5 5-hour), attached from the history calibration cache; absent until the first recompute. */
  burn?: { weekly?: BurnEstimate; fiveHour?: BurnEstimate }
  /** Per-window baseline readings at least 15 minutes old in the same window instance — the 5-hour projection input (B4). In-memory only, never persisted. */
  windowBaselines?: Record<string, { usedPct: number; readAtMs: number; resetsAt?: number }>
  running: number
  /** The host-reported busy count for this snapshot, when the provider has a host status source; merged into `running` by max(). */
  hostBusy?: number
  /** Live from the host: tokens resident in the KV cache. */
  kvUsed?: number
  /** Live from the host: the smallest live `n_ctx` — the KV budget. */
  kvBudget?: number
  /**
   * The last known context sizes of the sessions holding this provider, summed.
   * Set by `LimitBoard.recount` only when both `kvUsed` and `kvBudget` are present.
   */
  kvCommitted?: number
  /** Live from the host: the server's slot count. */
  kvSlots?: number
  /**
   * The slots the cap counts for a provider with a live event stream: the sessions running there
   * and the in-flight requests from OpenCode (User-Agent `opencode/...`), whichever is higher.
   * Requests stay in the formula for OpenCode on other machines, which the session record cannot
   * see; other clients' load never consumes the budget. `slotsUsed` reads this and `running`.
   */
  used?: number
  /** Where `running` came from: the host's reading (`"host"`) or the router's session count (`"sessions"`). */
  source?: "host" | "sessions"
  detail: string
  /** When the reading or probe behind this state was taken. */
  readAtMs?: number
  /** The reading this one replaced (cloud only), for pacing projections. */
  prev?: { usedPct: number; readAtMs: number }
  /** When the exhaustion mark that overrides this state was set. */
  markedAtMs?: number
  /** A quota error contradicted a healthy reading of this provider; trust stays unverified until real work succeeds. */
  contradiction?: { sinceMs: number; usedPct: number }
}
export type Snapshot = { at: number; cloud: boolean; providers: Record<string, ProviderState> }
/** Today's overflow spend and the daily cap, in USD. */
export type OverflowSpend = { spendUSD: number; capUSD: number }
/**
 * `reason` is the text for the routing line. The typed facts behind it: `sticky` (the current model
 * was kept), `fallbackWhy` (only on a fallback: `reason` without its `fallback: ` prefix) and
 * `overflow` (only on a paid overflow entry).
 */
export type Decision =
  | { kind: "route"; model: ModelRef; via: "models" | "fallback"; reason: string; sticky: boolean; fallbackWhy?: string; overflow?: OverflowSpend }
  | { kind: "refuse"; message: string }

/** The placeholder provider whose model ids are tier names. */
export const TIER_PROVIDER = "tier"

/** Providers that have a limit source. Every other provider is local. */
export const CLOUD_PROVIDERS = ["claude-agent", "openai", "openrouter"] as const

export const isCloud = (providerID: string): boolean =>
  (CLOUD_PROVIDERS as readonly string[]).includes(providerID)

/** Whether any entry of `models` or of the fallback list is on a local provider. */
export const hasLocalModel = (models: readonly Entry[], fallback: readonly Fallback[]): boolean =>
  models.some((e) => !isCloud(e.model.providerID)) || fallback.some((f) => !isCloud(f.model.providerID))

/** Provider, id and variant all equal. */
export const sameModel = (a: ModelRef, b: ModelRef): boolean =>
  a.providerID === b.providerID && a.id === b.id && a.variant === b.variant

/** "provider/id#variant", or "provider/id" without a variant. */
export const formatModel = (m: ModelRef): string =>
  m.variant === undefined ? `${m.providerID}/${m.id}` : `${m.providerID}/${m.id}#${m.variant}`

/** The provider's concurrent-session limit (a whole number, or "auto" for live-KV admission), or undefined when it has none (unlimited). */
export const slotsOf = (opts: Pick<Options, "slots">, providerID: string): number | "auto" | undefined =>
  opts.slots !== undefined && Object.hasOwn(opts.slots, providerID) ? opts.slots[providerID] : undefined
