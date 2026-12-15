export type ModelRef = { providerID: string; id: string; variant?: string }
export type Entry = { model: ModelRef; ceiling: number; overflow: boolean }
export type Fallback = { model: ModelRef; onlyWhenCloudOff: boolean }
/**
 * `dropped`: entries of `models` the model registry check left out because the registry does
 * not list them. Set only by that check, and only when there are any.
 */
export type Tier = { name: string; models: Entry[]; fallback?: Fallback; dropped?: ModelRef[] }
export type Options = {
  cloud: boolean
  overflow: { provider: string; dailyCapUSD: number }
  cooldownMinutes: number
  codexHome: string
  tiers: Record<string, Tier>
}
export type ProviderState = {
  kind: "local" | "cloud"
  state: "ok" | "exhausted" | "unknown" | "down" // "down" is local only
  hasLogin: boolean // always true for local
  usedPct?: number // 0..100, cloud only
  scoped?: Record<string, number> // per-model caps, key lower-case, e.g. { fable: 6 }
  resetsAt?: number
  spendTodayUSD?: number
  running: number
  detail: string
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

/** Provider, id and variant all equal. */
export const sameModel = (a: ModelRef, b: ModelRef): boolean =>
  a.providerID === b.providerID && a.id === b.id && a.variant === b.variant

/** "provider/id#variant", or "provider/id" without a variant. */
export const formatModel = (m: ModelRef): string =>
  m.variant === undefined ? `${m.providerID}/${m.id}` : `${m.providerID}/${m.id}#${m.variant}`
