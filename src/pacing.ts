/**
 * Pacing: what the subscriptions can afford right now. Pure — a snapshot and the options go in,
 * a report comes out; nothing here changes eligibility (`choose()` in policy.ts stays the only
 * routing authority) and nothing is fetched. Recommendations name destinations via `choose()`.
 *
 * The weekly window ramps a target from 0% to 80% over its first six days (owner decision: 20
 * points are reserved for the final day), then from 80% to 100% across the last 24 hours. The
 * 5-hour window is conserve at 80% used (the owner's buffer rule, enforced in policy.ts) or when
 * a previous reading projects exhaustion before the reset. Unreliable readings degrade to
 * blocked/unavailable/unknown and never to acceleration.
 */
import { choose, fiveHourCapFor, formatReset } from "./policy.ts"
import { formatModel, isCloud, type Options, type ProviderState, type Snapshot, type Tier, type UsageWindow } from "./types.ts"

const DAY = 86_400_000
const HOUR = 3_600_000
const WEEK = 7 * DAY
const STALE_MS = 10 * 60_000
const TARGET_PCT = 80
const RAMP_DAYS = 6

// Per-provider cloud slots (owner 2026-12-21, approach c — time-aware demand shaping). Headroom to
// the binding hard cap buys a base number of slots; a provider behind its weekly target as the reset
// nears gets a catch-up boost toward the ceiling. All constants are initial values to tune live.
const ROOM_PER_SLOT = 13 // headroom points that buy one slot
const MAX_SLOTS = 15 // hard ceiling: "more than 15 probably makes no sense" (owner)
const CATCHUP_WINDOW_H = 24 // the boost only operates inside the weekly window's last day
const WEEKLY_RELEASE_H = 3 // final-burst release: inside the last 3 hours the weekly target is 100
const DEFICIT_PER_SLOT = 4 // points of weekly deficit that buy one catch-up slot
const URGENCY_PER_SLOT_H = 4 // hours of reset proximity that buy one catch-up slot

export type PaceMode = "normal" | "conserve" | "burst"

export type WindowPace = {
  name: string
  usedPct: number
  resetsAt?: number
  targetPct: number
  mode: PaceMode
  daysLeft?: number
  allowancePerDayPct?: number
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
  for (const [id, p] of Object.entries(providers)) slots[id] = slotsFor(p, id, snap.at)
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

function weeklyPace(w: UsageWindow, used: number, at: number): WindowPace {
  const resetsAt = w.resetsAt!
  const leftMs = resetsAt - at
  const days = Math.max(1, Math.ceil(leftMs / DAY))
  const finalDay = leftMs < DAY
  const elapsedDays = Math.max(0, (at - (resetsAt - (w.lengthMs ?? WEEK))) / DAY)
  const target = finalDay ? TARGET_PCT + (100 - TARGET_PCT) * ((DAY - leftMs) / DAY) : TARGET_PCT * Math.min(1, elapsedDays / RAMP_DAYS)
  const allowance = finalDay ? undefined : Math.max(0, TARGET_PCT - used) / days
  let mode: PaceMode = used > target + 5 ? "conserve" : "normal"
  if (mode === "normal" && finalDay && used < 100) mode = "burst"
  return { name: w.name, usedPct: used, resetsAt, targetPct: target, mode, daysLeft: days, ...(allowance === undefined ? {} : { allowancePerDayPct: allowance }) }
}

function fiveHourPace(w: UsageWindow, used: number, at: number, st: ProviderState, providerID: string): WindowPace {
  const resetsAt = w.resetsAt!
  let mode: PaceMode = used >= fiveHourCapFor(providerID) ? "conserve" : "normal"
  const prev = st.prev
  if (mode === "normal" && prev !== undefined && prev.usedPct !== undefined && resetsAt > at && at > prev.readAtMs) {
    const perMs = (used - prev.usedPct) / (at - prev.readAtMs)
    if (perMs > 0 && used + perMs * (resetsAt - at) >= 100) mode = "conserve"
  }
  return { name: w.name, usedPct: used, resetsAt, targetPct: 100, mode }
}

/**
 * Per-provider cloud slots (owner 2026-12-21, approach c — time-aware demand shaping). Headroom to
 * the binding hard cap — the tighter of the 5-hour cap and the weekly room — buys a base; a
 * catch-up boost lifts a provider that is behind its weekly target as the weekly reset nears, toward
 * the 15 ceiling. A blocked / unavailable / unknown provider gets 0: nothing may be dispatched there.
 */
function slotsFor(p: ProviderPace, providerID: string, at: number): number {
  if (p.status !== "paced") return 0
  const five = p.windows.find((w) => w.name === "5-hour")
  const weekly = p.windows.find((w) => w.name === "weekly")
  const used5h = five?.usedPct ?? 0
  const usedW = weekly?.usedPct ?? 0
  const room = Math.min(Math.max(0, fiveHourCapFor(providerID) - used5h), Math.max(0, 100 - usedW))
  const base = Math.min(MAX_SLOTS, Math.max(1, Math.ceil(room / ROOM_PER_SLOT)))
  let boost = 0
  if (weekly?.resetsAt !== undefined) {
    const hoursLeft = Math.max(0, (weekly.resetsAt - at) / HOUR)
    if (hoursLeft <= CATCHUP_WINDOW_H) {
      // Final-burst release: inside the last WEEKLY_RELEASE_H hours the weekly target is 100 — spend it all.
      const targetW = hoursLeft <= WEEKLY_RELEASE_H ? 100 : weekly.targetPct
      const deficit = Math.max(0, targetW - usedW)
      if (deficit > 0) {
        boost = Math.min(MAX_SLOTS - 1, Math.ceil(deficit / DEFICIT_PER_SLOT) + Math.ceil((CATCHUP_WINDOW_H - hoursLeft) / URGENCY_PER_SLOT_H))
      }
    }
  }
  return Math.min(MAX_SLOTS, Math.max(1, base + boost))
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
