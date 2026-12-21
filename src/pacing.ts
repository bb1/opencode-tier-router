/**
 * Pacing: what the subscriptions can afford right now. Pure — a snapshot and the options go in,
 * a report comes out; nothing here changes eligibility (`choose()` in policy.ts stays the only
 * routing authority) and nothing is fetched. Recommendations name destinations via `choose()`.
 *
 * The weekly window ramps a target from 0% to 80% over its first six days (owner decision: 20
 * points are reserved for the final day), then from 80% to 100% across the last 24 hours; on the
 * final day the conserve band tapers to 0 at the reset. The 5-hour window is conserve at the
 * provider's 5-hour cap (policy.ts) or when a previous reading projects exhaustion before the
 * reset. Unreliable readings degrade to blocked/unavailable/unknown and never to acceleration.
 *
 * Per-provider cloud slots are the capacity the windows can carry, limited by the pace allowance
 * and gated by the mode — measured from the consumption DB: clamp(min(C5, A_W), 1, 15), where C5
 * spends the 5-hour room evenly up to its reset and A_W is the burn that puts the weekly budget
 * back on its landing curve. A capped landing limit (claude's 80 reserve) releases to 100% in the
 * weekly window's last 3 hours; nothing aims at the released limit before the frame (owner
 * 2026-12-21). §A4–§A6 of the burst-pacing design stay.
 * See docs/superpowers/specs/2026-12-21-capacity-scaling-design.md.
 */
import { choose, fiveHourBuffer, fiveHourCapFor, formatReset } from "./policy.ts"
import { formatModel, isCloud, type Options, type ProviderState, type Snapshot, type Tier, type UsageWindow } from "./types.ts"

const DAY = 86_400_000
const HOUR = 3_600_000
const WEEK = 7 * DAY
const STALE_MS = 10 * 60_000
const TARGET_PCT = 80
const RAMP_DAYS = 6

// Per-provider cloud slots (owner 2026-12-21): clamp(min(C5, A_W), 1, MAX_SLOTS) —
// docs/superpowers/specs/2026-12-21-capacity-scaling-design.md §2. Every constant is an initial
// value to tune live; Q and Q5 are calibrated from the consumption DB (st.burn), with the manual
// override maps winning over both (they also flow into calibrate via the wiring — same values).
const MAX_SLOTS = 15 // hard ceiling: "more than 15 probably makes no sense" (owner)
export const DEFAULT_PCT_PER_SLOT_H = 3 // Q seed: weekly %-points one busy subagent burns per hour
export const WEEKLY_PCT_PER_SLOT_H: Record<string, number> = {} // per-provider Q overrides, once measured
export const DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H = 8 // Q5 seed: the 5-hour analogue
export const FIVE_HOUR_PCT_PER_SLOT_H: Record<string, number> = {} // per-provider Q5 overrides
export const PACE_WAVE_H = 1 // the weekly allowance horizon: A_W asks "what does the next wave need"
const LANDING_TOLERANCE_H = 0.5 // horizon floor = the owner's ±30m; caps the end-of-window burst
const CONSERVE_BAND_PCT = 5 // the weekly conserve band, tapering to 0 at the reset on the final day
const DEFAULT_LANDING_LIMIT = 100 // where a provider's weekly landing aims
const WEEKLY_LANDING_PCT: Record<string, number> = { "claude-agent": 80 } // claude's architect reserve; others land at 100
const WEEKLY_RELEASE_H = 3 // owner 2026-12-21: a capped landing limit releases to 100% in the weekly window's last hours
const BASELINE_MIN_AGE_MS = 15 * 60_000 // the board exposes baselines this old or older; fiveHourPace re-checks (it is pure)

export type PaceMode = "normal" | "conserve" | "burst"

export type WindowPace = {
  name: string
  usedPct: number
  resetsAt?: number
  targetPct: number
  mode: PaceMode
  daysLeft?: number
  allowancePerDayPct?: number
  /** The window's stated length; the weekly landing curve needs it to place the ramp's start. */
  lengthMs?: number
}

export type ProviderPace =
  | { status: "blocked"; detail: string }
  | { status: "unavailable"; detail: string }
  | { status: "unknown"; detail: string }
  | { status: "paced"; mode: PaceMode; windows: WindowPace[]; advice: string; contradiction?: { sinceMs: number; usedPct: number } }

export type TierPace = { tier: string; destination: string; advisory: string }

export type PacingReport = {
  providers: Record<string, ProviderPace>
  /** Per-provider cloud slots (0 for a provider that is not paced — blocked, unavailable or unknown). */
  slots: Record<string, number>
  /** The orchestrator's total cloud dispatch budget: the sum of the per-provider slots, capped at MAX_SLOTS. */
  cloudSlotsTotal: number
  tiers: TierPace[]
}

export function pacingReport(snap: Snapshot, opts: Options): PacingReport {
  const providers: Record<string, ProviderPace> = {}
  for (const [id, st] of Object.entries(snap.providers)) {
    if (!isCloud(id)) continue
    providers[id] = providerPace(st, snap, id)
  }
  const slots: Record<string, number> = {}
  for (const [id, p] of Object.entries(providers)) slots[id] = slotsFor(snap.providers[id]!, p, id, snap.at, opts)
  const cloudSlotsTotal = Math.min(MAX_SLOTS, Object.values(slots).reduce((sum, n) => sum + n, 0))
  const tiers = Object.keys(opts.tiers)
    .sort()
    .map((name) => tierPace(name, opts.tiers[name]!, snap, opts, providers))
  return { providers, slots, cloudSlotsTotal, tiers }
}

function providerPace(st: ProviderState, snap: Snapshot, providerID: string): ProviderPace {
  if (st.state === "exhausted" || st.markedAtMs !== undefined) return { status: "blocked", detail: st.detail === "" ? "exhausted" : st.detail }
  if (!snap.cloud) return { status: "unavailable", detail: "cloud off" }
  if (!st.hasLogin) return { status: "unavailable", detail: "no login" }
  const windows = st.windows ?? []
  if (windows.length === 0) return { status: "unknown", detail: "no usage windows" }
  if (st.readAtMs !== undefined && snap.at - st.readAtMs > STALE_MS) return { status: "unknown", detail: "reading is stale" }
  const paced = (st.windows ?? []).map((w) => windowPace(w, st, snap.at, providerID)).filter((w): w is WindowPace => w !== undefined)
  if (paced.length === 0) return { status: "unknown", detail: "no usable windows" }
  let mode: PaceMode = paced.some((w) => w.mode === "conserve") ? "conserve" : paced.some((w) => w.mode === "burst") ? "burst" : "normal"
  if (st.contradiction !== undefined && mode === "burst") mode = "conserve"
  const advice =
    (mode === "conserve" ? "conserve: essential work first" : mode === "burst" ? "burst: spend the remainder before the reset" : "normal pace") +
    (st.contradiction !== undefined ? "; recovery unverified" : "")
  const out: ProviderPace = { status: "paced", mode, windows: paced, advice }
  if (st.contradiction !== undefined) out.contradiction = st.contradiction
  return out
}

export function windowPace(w: UsageWindow, st: ProviderState, at: number, providerID: string): WindowPace | undefined {
  const used = w.usedPct
  if (!Number.isFinite(used)) return undefined
  const weekly = w.name === "weekly" || w.lengthMs === WEEK
  const fiveHour = w.lengthMs === 5 * HOUR || w.name === "5-hour"
  if (weekly && w.resetsAt !== undefined) return weeklyPace(w, used, at)
  if (fiveHour && w.resetsAt !== undefined) return fiveHourPace(w, used, at, st, providerID)
  return undefined // a scoped cap or an unknown shape: not a pacing window
}

/** The weekly ramp target at instant τ: 0→80 over days 1–6, 80→100 across the final day, 100 at/past the reset. */
function weeklyTargetAt(resetsAt: number, lengthMs: number | undefined, tau: number): number {
  const leftMs = resetsAt - tau
  if (leftMs <= 0) return 100
  if (leftMs < DAY) return TARGET_PCT + (100 - TARGET_PCT) * ((DAY - leftMs) / DAY)
  const elapsedDays = Math.max(0, (tau - (resetsAt - (lengthMs ?? WEEK))) / DAY)
  return TARGET_PCT * Math.min(1, elapsedDays / RAMP_DAYS)
}

function weeklyPace(w: UsageWindow, used: number, at: number): WindowPace {
  const resetsAt = w.resetsAt!
  const leftMs = resetsAt - at
  const days = Math.max(1, Math.ceil(leftMs / DAY))
  const finalDay = leftMs < DAY
  const target = weeklyTargetAt(resetsAt, w.lengthMs, at)
  const allowance = finalDay ? undefined : Math.max(0, TARGET_PCT - used) / days
  // The conserve band tapers to 0 at the reset on the final day, so the conserve line meets 100%
  // exactly at the reset instead of letting a provider run out ~6 hours early (§A5).
  const band = CONSERVE_BAND_PCT * Math.min(1, Math.max(0, leftMs / HOUR) / 24)
  let mode: PaceMode = used > target + band ? "conserve" : "normal"
  if (mode === "normal" && finalDay && used < 100) mode = "burst"
  return { name: w.name, usedPct: used, resetsAt, targetPct: target, mode, daysLeft: days, ...(allowance === undefined ? {} : { allowancePerDayPct: allowance }), ...(w.lengthMs === undefined ? {} : { lengthMs: w.lengthMs }) }
}

function fiveHourPace(w: UsageWindow, used: number, at: number, st: ProviderState, providerID: string): WindowPace {
  const resetsAt = w.resetsAt!
  let mode: PaceMode = used >= fiveHourCapFor(providerID) ? "conserve" : "normal"
  // B4: project from the board's same-window, same-instance baseline (≥15 min old) — never from
  // `st.prev`, which can be a reading of a different window. Conserve only when exhaustion falls
  // more than 30 minutes before the reset.
  const base = st.windowBaselines?.["5-hour"]
  if (mode === "normal" && base !== undefined && resetsAt > at && at - base.readAtMs >= BASELINE_MIN_AGE_MS) {
    const rate = (used - base.usedPct) / ((at - base.readAtMs) / HOUR) // %-points per hour
    if (rate > 0 && used + rate * ((resetsAt - at) / HOUR - 0.5) >= 100) mode = "conserve"
  }
  return { name: w.name, usedPct: used, resetsAt, targetPct: 100, mode }
}

/**
 * The weekly landing limit: a provider's reserve (below 100) releases to 100 once the last
 * WEEKLY_RELEASE_H hours of the weekly window begin (owner 2026-12-21: "even with Claude I'll allow
 * exhausting the consumption to 100% within the last 3 hours. But we should not aim towards this
 * before that frame."). Gated on the hours left NOW, so nothing aims at the released limit before
 * the frame.
 */
const landingLimitFor = (providerID: string, hoursLeft: number): number => {
  const base = WEEKLY_LANDING_PCT[providerID] ?? DEFAULT_LANDING_LIMIT
  return base < DEFAULT_LANDING_LIMIT && hoursLeft <= WEEKLY_RELEASE_H ? DEFAULT_LANDING_LIMIT : base
}

/** Q resolution: manual override → measured burn → seed (the overrides also flow into calibrate). */
const weeklyQ = (providerID: string, st: ProviderState): number =>
  WEEKLY_PCT_PER_SLOT_H[providerID] ?? st.burn?.weekly?.pctPerSubagentH ?? DEFAULT_PCT_PER_SLOT_H
const fiveHourQ = (providerID: string, st: ProviderState): number =>
  FIVE_HOUR_PCT_PER_SLOT_H[providerID] ?? st.burn?.fiveHour?.pctPerSubagentH ?? DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H

/** The 5-hour window the state carries (the same lookup fiveHourBuffer makes), or undefined. */
const fiveHourWindowOf = (st: ProviderState): UsageWindow | undefined =>
  (st.windows ?? []).find((w) => w.lengthMs === 5 * HOUR || w.name === "5-hour")

/**
 * C5 (§2.1, folds B1/B2): the 5-hour capacity — the room to the cap spent evenly up to the reset.
 * used5 = the 5-hour window's %, or 0 when absent (no active window: it starts fresh at first
 * use); T5 = clamp(hours to its reset — 5 when the window or its reset is absent — 0.5, 5).
 */
function capacity5(st: ProviderState, providerID: string, at: number): number {
  const w = fiveHourWindowOf(st)
  // A window whose usage is not a finite number is treated as absent — windowPace drops it too —
  // so used5 = 0 and the 5-hour horizon stands; a missing or non-finite reset leaves the horizon.
  const usable = w !== undefined && Number.isFinite(w.usedPct)
  const used5 = usable ? w!.usedPct : 0
  const hours = usable && w!.resetsAt !== undefined && Number.isFinite(w!.resetsAt) ? (w!.resetsAt! - at) / HOUR : 5
  const t5 = Math.min(Math.max(hours, LANDING_TOLERANCE_H), 5)
  return Math.floor(Math.max(0, fiveHourCapFor(providerID) - used5) / (fiveHourQ(providerID, st) * t5))
}

/**
 * The conserve line at τ (§2.2): the ramp plus the tapering band (§A5 kept), capped at the
 * provider's landing limit — gated on the hours left NOW, so the reserve release never aims early.
 */
function landingLine(weekly: WindowPace, providerID: string, hoursLeftNow: number, tau: number): number {
  const band = CONSERVE_BAND_PCT * Math.min(1, Math.max(0, (weekly.resetsAt! - tau) / HOUR) / 24)
  return Math.min(landingLimitFor(providerID, hoursLeftNow), weeklyTargetAt(weekly.resetsAt!, weekly.lengthMs, tau) + band)
}

/**
 * A_W (§2.2): the weekly allowance — the whole slots whose burn puts the provider back on its
 * landing line over the next wave (h clamped to [0.5, PACE_WAVE_H]; mid-week it is the ramp slope
 * plus any deficit, inside the last hour it is exactly "what is left ÷ the time left").
 */
function weeklyAllowance(weekly: WindowPace, st: ProviderState, providerID: string, at: number): number {
  const hoursLeft = Math.max(0, (weekly.resetsAt! - at) / HOUR)
  const h = Math.min(Math.max(hoursLeft, LANDING_TOLERANCE_H), PACE_WAVE_H)
  const line = landingLine(weekly, providerID, hoursLeft, at + h * HOUR)
  return Math.floor(Math.max(0, line - weekly.usedPct) / (weeklyQ(providerID, st) * h))
}

const clampSlots = (n: number): number => Math.min(MAX_SLOTS, Math.max(1, n))

/**
 * Per-provider cloud slots (owner 2026-12-21): clamp(min(C5, A_W), 1, MAX_SLOTS) — §2.3. A
 * blocked / unavailable / unknown provider or the paid overflow gets 0; a 5-hour buffer block gets
 * 0 (B3: no phantom slot); a contradiction, an expired weekly reading or the conserve gate gets 1;
 * a 5-hour-only provider is paced by C5 alone.
 */
function slotsFor(st: ProviderState, p: ProviderPace, providerID: string, at: number, opts: Options): number {
  if (p.status !== "paced") return 0
  if (providerID === opts.overflow.provider) return 0 // paid overflow is never a consumption target
  if (fiveHourBuffer(st, at, providerID) !== undefined) return 0 // B3: at the cap, no phantom slot
  if (p.contradiction !== undefined) return 1 // never accelerate an unverified recovery
  const weekly = p.windows.find((w) => w.name === "weekly")
  if (weekly !== undefined && weekly.resetsAt !== undefined && weekly.resetsAt <= at) return 1 // an expired reading: never accelerate on it
  if (p.mode === "conserve") return 1 // the gate
  const c5 = capacity5(st, providerID, at)
  if (weekly === undefined) return clampSlots(c5)
  return clampSlots(Math.min(c5, weeklyAllowance(weekly, st, providerID, at)))
}

function tierPace(name: string, tier: Tier, snap: Snapshot, opts: Options, providers: Record<string, ProviderPace>): TierPace {
  const d = choose(tier, snap, opts)
  if (d.kind === "refuse") return { tier: name, destination: `refuses: ${d.message}`, advisory: "" }
  const p = providers[d.model.providerID]
  return { tier: name, destination: formatModel(d.model), advisory: p === undefined ? "local" : p.status === "paced" ? p.mode : p.status }
}

/** The text block `router_status` appends; the shape is the design's example. */
export function pacingText(report: PacingReport, snap: Snapshot): string {
  const paced = Object.values(report.providers).filter((p): p is Extract<ProviderPace, { status: "paced" }> => p.status === "paced")
  const all = Object.values(report.providers)
  const header =
    paced.length === 0
      ? all.some((p) => p.status === "blocked")
        ? "BLOCKED"
        : all.some((p) => p.status === "unavailable")
          ? "UNAVAILABLE"
          : "UNKNOWN"
      : paced.some((p) => p.mode === "conserve")
        ? "CONSERVE"
        : paced.some((p) => p.mode === "burst")
          ? "BURST"
          : "NORMAL"
  const lines = [`PACE: ${header}`]
  for (const [id, p] of Object.entries(report.providers)) {
    if (p.status === "paced") {
      const ws = p.windows
        .map((w) => `${w.name} ${Math.round(w.usedPct)}% used${w.resetsAt === undefined ? "" : ` (resets ${formatReset(w.resetsAt, snap.at)})`}${w.mode === "normal" ? "" : ` — ${w.mode}`}`)
        .join(", ")
      const n = report.slots[id] ?? 0
      lines.push(`${id}: ${ws}${p.contradiction === undefined ? "" : "; recovery unverified"} — ${n} slot${n === 1 ? "" : "s"}.`)
    } else {
      lines.push(`${id}: ${p.status} — ${p.detail}.`)
    }
  }
  const total = report.cloudSlotsTotal
  lines.push(`Cloud-bound work: dispatch up to ${total} cloud subagent${total === 1 ? "" : "s"} in total; essential work first.`)
  if (header === "CONSERVE") lines.push("Defer optional cloud-bound work while the CONSERVE pace holds; local lanes keep running.")
  lines.push("Recheck after this wave or any quota failure.")
  return lines.join("\n")
}