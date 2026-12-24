/**
 * Burn calibration: Q (weekly) and Q5 (5-hour) as percentage points per subagent-busy-hour,
 * computed from the recorded consumption rows. Pure — no I/O, no clock reads; `now` is always
 * passed in. Session ids never reach this module (revision 3): busy time is provider + role only.
 * See docs/superpowers/specs/2026-12-21-capacity-scaling-design.md §1.6.
 */

export type ReadingRow = { readAtMs: number; provider: string; window: string; usedPct?: number; resetsAtMs?: number; state: "ok" | "exhausted" | "unknown"; planKey?: string }
export type BusyRow = { provider: string; role: "subagent" | "primary"; startMs: number; endMs?: number } // endMs undefined = open
export type BurnEstimate = { pctPerSubagentH: number; basisH: number; backgroundPctH: number; source: "measured" | "seed" | "override" }
export type Calibration = Record<string, { weekly?: BurnEstimate; fiveHour?: BurnEstimate }> // keyed by providerID; a provider with no usable rows gets no entry
/** The last observation before a reboot that cut off a subagent on the provider. */
export type Cut = { provider: string; atMs: number }
export type BurnInput = {
  readings: ReadingRow[]
  busy: BusyRow[]
  cuts?: Cut[]
  now: number
  maxRunningMs: number
  seeds: { weekly: number; fiveHour: number }
  overrides?: { weekly?: Record<string, number>; fiveHour?: Record<string, number> }
}

export const BURN = {
  HALF_LIFE_BUSY_H: { weekly: 10, fiveHour: 4 },
  PRIOR_BUSY_H: { weekly: 2, fiveHour: 1 },
  HALF_LIFE_BG_H: 72, // hours; background decay is by wall time
  MIN_BG_H: 2, // the shortest idle stretch that teaches a background rate
  Q_MIN: { weekly: 0.05, fiveHour: 0.2 },
  Q_MAX: { weekly: 50, fiveHour: 200 },
  PLAN_CHANGE_KEEP: 0.1, // a plan-key change decays older evidence to this share
  CALIBRATION_LOOKBACK_DAYS: 14,
}

const HOUR = 3_600_000
const DAY = 86_400_000
const SAME_INSTANCE_MS = 2 * 60_000 // §1.3: the same window instance = resets within 2 minutes (Claude's timestamps jitter by microseconds)
const NET_FLOOR_SHARE = 0.25 // background correction never removes more than three quarters of the raw sum

type Kind = "weekly" | "fiveHour"
const KIND_OF_WINDOW: Record<string, Kind> = { weekly: "weekly", "5-hour": "fiveHour" }

type Span = { start: number; end: number }
type Segment = { t0: number; t1: number; dUsed: number; dTH: number; B: number; planStale: boolean }

export function calibrate(input: BurnInput): Calibration {
  const { readings, busy, cuts = [], now, maxRunningMs, seeds, overrides } = input
  const cut = now - BURN.CALIBRATION_LOOKBACK_DAYS * DAY

  // Usable rows only: inside the lookback, a pacing window (scoped caps and other window names
  // never calibrate), and a readable percentage.
  const groups = new Map<string, ReadingRow[]>()
  for (const r of readings) {
    if (r.readAtMs < cut) continue
    const kind = KIND_OF_WINDOW[r.window]
    if (kind === undefined || r.usedPct === undefined) continue
    const key = `${r.provider}\u0000${kind}`
    let list = groups.get(key)
    if (list === undefined) groups.set(key, (list = []))
    list.push(r)
  }

  // The provider's subagent spans. An open interval ends at min(now, start + maxRunningMs) — the
  // crash bound of §1.4; overlapping intervals sum (two concurrent subagents = 2 busy-hours/hour).
  const spans = new Map<string, Span[]>()
  for (const b of busy) {
    if (b.role !== "subagent") continue
    const end = Math.max(b.startMs, b.endMs ?? Math.min(now, b.startMs + maxRunningMs))
    let list = spans.get(b.provider)
    if (list === undefined) spans.set(b.provider, (list = []))
    list.push({ start: b.startMs, end })
  }

  const out: Calibration = {}
  for (const [key, rows] of groups) {
    const sep = key.indexOf("\u0000")
    const provider = key.slice(0, sep)
    const kind = key.slice(sep + 1) as Kind
    rows.sort((a, b) => a.readAtMs - b.readAtMs) // stable: equal timestamps keep their input order
    const segments = formSegments(rows, spans.get(provider) ?? [], cuts.filter((c) => c.provider === provider), latestPlanChangeAt(rows))
    let entry = out[provider]
    if (entry === undefined) out[provider] = entry = {}
    entry[kind] = estimate(segments, kind, provider, now, seeds, overrides)
  }
  return out
}

/** The read time of the provider's latest plan-key transition among the (sorted) rows, or undefined. */
function latestPlanChangeAt(rows: ReadingRow[]): number | undefined {
  let at: number | undefined
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!.planKey
    const cur = rows[i]!.planKey
    if (prev !== undefined && cur !== undefined && prev !== cur) at = rows[i]!.readAtMs
  }
  return at
}

function formSegments(rows: ReadingRow[], spans: Span[], cuts: Cut[], changeAt: number | undefined): Segment[] {
  const segs: Segment[] = []
  for (let i = 0; i + 1 < rows.length; i++) {
    const a = rows[i]!
    const b = rows[i + 1]!
    const dUsed = b.usedPct! - a.usedPct!
    const dT = b.readAtMs - a.readAtMs
    // A glitch or a clock jump drops the pair; the next pair still forms from b (the anchor restarts, §1.3).
    if (dT < 0 || dUsed < 0) continue
    if (!sameWindowInstance(a.resetsAtMs, b.resetsAtMs)) continue
    const t0 = a.readAtMs
    const t1 = b.readAtMs
    // A subagent cut off by a reboot in here worked on for an unknown time after the last
    // observation: the use is real, the busy time is not on record, so it would teach a wrong rate.
    if (cuts.some((c) => c.atMs >= t0 && c.atMs < t1)) continue
    segs.push({ t0, t1, dUsed, dTH: dT / HOUR, B: busyHours(spans, t0, t1), planStale: changeAt !== undefined && t1 < changeAt })
  }
  return segs
}

/** Two readings belong to the same window instance when their resets agree within 2 minutes; two missing resets are no evidence of a reset. One missing is unverifiable: not the same instance. */
export function sameWindowInstance(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === undefined && b === undefined
  return Math.abs(a - b) <= SAME_INSTANCE_MS
}

function busyHours(spans: Span[], t0: number, t1: number): number {
  let ms = 0
  for (const s of spans) {
    const overlap = Math.min(t1, s.end) - Math.max(t0, s.start)
    if (overlap > 0) ms += overlap
  }
  return ms / HOUR
}

function estimate(segments: Segment[], kind: Kind, provider: string, now: number, seeds: BurnInput["seeds"], overrides: BurnInput["overrides"]): BurnEstimate {
  // suffixBusy[i] = the busy hours of all segments after i — the decay base of §1.6.3, exactly
  // equivalent to the incremental recurrence SU ← λ·SU + Δused with λ = 2^(−B/HALF_LIFE_BUSY_H).
  const suffixBusy = new Array<number>(segments.length + 1).fill(0)
  for (let i = segments.length - 1; i >= 0; i--) suffixBusy[i] = suffixBusy[i + 1]! + segments[i]!.B
  let SU = 0, SB = 0, ST = 0, SUbg = 0, STbg = 0
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!
    const stale = s.planStale ? BURN.PLAN_CHANGE_KEEP : 1
    if (s.B > 0) {
      const w = stale * Math.pow(2, -suffixBusy[i + 1]! / BURN.HALF_LIFE_BUSY_H[kind])
      SU += w * s.dUsed
      SB += w * s.B
      ST += w * s.dTH
    } else {
      const w = stale * Math.pow(2, -Math.max(0, now - s.t1) / (BURN.HALF_LIFE_BG_H * HOUR))
      SUbg += w * s.dUsed
      STbg += w * s.dTH
    }
  }
  const b = STbg >= BURN.MIN_BG_H ? SUbg / STbg : 0
  const net = Math.max(NET_FLOOR_SHARE * SU, SU - b * ST)
  const seed = seeds[kind]
  const prior = BURN.PRIOR_BUSY_H[kind]
  const qMeas = (net + prior * seed) / (SB + prior) // shrunk toward the seed: no cliff when data starts
  const override = overrides?.[kind]?.[provider]
  const q = override ?? Math.min(BURN.Q_MAX[kind], Math.max(BURN.Q_MIN[kind], qMeas))
  return {
    pctPerSubagentH: q,
    basisH: SB,
    backgroundPctH: b,
    source: override !== undefined ? "override" : SB === 0 ? "seed" : "measured",
  }
}