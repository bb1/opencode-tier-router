import { expect, test } from "bun:test"
import { BURN, calibrate, type BusyRow, type BurnInput, type ReadingRow } from "../src/burn.ts"

const HOUR = 3_600_000
const NOW = Date.parse("2026-12-15T12:00:00Z")
const SEEDS = { weekly: 3, fiveHour: 8 }

const row = (atMs: number, usedPct: number, over: Partial<ReadingRow> = {}): ReadingRow =>
  ({ readAtMs: atMs, provider: "openai", window: "weekly", usedPct, state: "ok", ...over })
const row5 = (atMs: number, usedPct: number, over: Partial<ReadingRow> = {}) =>
  row(atMs, usedPct, { window: "5-hour", ...over })
const busy = (startMs: number, endMs: number | undefined, role: "subagent" | "primary" = "subagent", provider = "openai"): BusyRow =>
  ({ provider, role, startMs, endMs })
const inp = (readings: ReadingRow[], busyRows: BusyRow[], over: Partial<BurnInput> = {}): BurnInput =>
  ({ readings, busy: busyRows, now: NOW, maxRunningMs: 2 * HOUR, seeds: SEEDS, ...over })

// The weekly convergence fixture: 16 hourly segments at 2%/h, one subagent busy through it all.
// Hand-derived (HALF_LIFE_BUSY_H weekly = 10): SB = Σ_{k=0..15} 2^(−k/10) = (1−2^−1.6)/(1−2^−0.1) = 10.0067;
// SU = 2·SB = 20.0134; Q_meas = (SU + PRIOR_BUSY_H·seed)/(SB + PRIOR_BUSY_H) = (20.0134+6)/(10.0067+2) = 2.1666.
const convWeekly = () => {
  const readings: ReadingRow[] = []
  for (let i = 0; i <= 16; i++) readings.push(row(NOW - 16 * HOUR + i * HOUR, 2 * i))
  return inp(readings, [busy(NOW - 16 * HOUR, NOW)])
}

test("converges within 10% of a known Q on synthetic chained readings", () => {
  // weekly: Q_true 2 → hand-derived Q_meas 2.1666 (the gap is the prior pulling toward seed 3); |Q−2| = 0.167 ≤ 0.2
  const weekly = calibrate(convWeekly())["openai"]!.weekly!
  expect(weekly.source).toBe("measured")
  expect(weekly.pctPerSubagentH).toBeGreaterThan(0)
  expect(Math.abs(weekly.pctPerSubagentH - 2)).toBeLessThanOrEqual(0.2)
  expect(weekly.basisH).toBeGreaterThan(9)
  // 5-hour: Q5_true 6, 6 hourly segments; HALF_LIFE 4 → SB = Σ_{k=0..5} 2^(−k/4) = (1−2^−1.5)/(1−2^−0.25) = 4.0630;
  // Q_meas = (6·4.0630 + 1·8)/(4.0630+1) = 32.378/5.063 = 6.395; |6.395−6| = 0.395 ≤ 0.6 (10%)
  const readings: ReadingRow[] = []
  for (let i = 0; i <= 6; i++) readings.push(row5(NOW - 6 * HOUR + i * HOUR, 6 * i))
  const fh = calibrate(inp(readings, [busy(NOW - 6 * HOUR, NOW)]))["openai"]!.fiveHour!
  expect(fh.source).toBe("measured")
  expect(Math.abs(fh.pctPerSubagentH - 6)).toBeLessThanOrEqual(0.6)
})

test("counts only role=subagent intervals in the denominator", () => {
  const alone = calibrate(convWeekly())["openai"]!.weekly!
  const doubled = calibrate(inp(convWeekly().readings, [busy(NOW - 16 * HOUR, NOW), busy(NOW - 16 * HOUR, NOW, "primary")]))["openai"]!.weekly!
  // Primary time is never in the denominator: B unchanged → identical estimate.
  expect(doubled.pctPerSubagentH).toBe(alone.pctPerSubagentH)
  expect(doubled.basisH).toBe(alone.basisH)
})

test("interleaves rows from two instances and sums busy time across them", () => {
  // One segment (dUsed 3, dT 1h) at seed 3/prior 2: Q = (3 + 2·3)/(B + 2).
  // One busy hour (B=1): Q = 9/3 = 3. Two overlapping subagent intervals (two instances' sessions): B=2 → Q = 9/4 = 2.25.
  const rows = [row(NOW - HOUR, 0), row(NOW, 3)]
  const one = calibrate(inp(rows, [busy(NOW - HOUR, NOW)]))["openai"]!.weekly!
  expect(one.pctPerSubagentH).toBeCloseTo(3, 9)
  const two = calibrate(inp(rows, [busy(NOW - HOUR, NOW), busy(NOW - HOUR, NOW)]))["openai"]!.weekly!
  expect(two.pctPerSubagentH).toBeCloseTo(2.25, 9)
})

test("ends an open interval at min(now, startMs + maxRunningMs)", () => {
  // Segment [NOW−5h, NOW−4h] (dUsed 2). An open interval started NOW−6h with maxRunningMs=1h ends
  // NOW−5h → zero overlap → the segment is background (B=0) → SB=0 → seed. Without the cap the
  // interval would overlap 1h and the estimate would be measured.
  const rows = [row(NOW - 5 * HOUR, 0), row(NOW - 4 * HOUR, 2)]
  const r = calibrate(inp(rows, [busy(NOW - 6 * HOUR, undefined)], { maxRunningMs: HOUR }))["openai"]!.weekly!
  expect(r.source).toBe("seed")
  expect(r.pctPerSubagentH).toBeCloseTo(3, 9)
  expect(r.basisH).toBe(0)
})

test("drops a segment across a window reset", () => {
  // s1 (dUsed 5, dT 1h, B=1) kept; s2 crosses a 7d reset jump → dropped.
  // Q = (5 + 2·3)/(1+2) = 11/3 = 3.6667. If s2 survived: SU = 5 + 5·2^−0.1 = 9.665, SB = 1.933 → Q = 3.983.
  const R = NOW + 24 * HOUR
  const rows = [row(NOW - 3 * HOUR, 0, { resetsAtMs: R }), row(NOW - 2 * HOUR, 5, { resetsAtMs: R }), row(NOW - 1 * HOUR, 10, { resetsAtMs: R + 7 * 24 * HOUR })]
  const r = calibrate(inp(rows, [busy(NOW - 3 * HOUR, NOW)]))["openai"]!.weekly!
  expect(r.pctPerSubagentH).toBeCloseTo(11 / 3, 6)
  expect(r.basisH).toBeCloseTo(1, 9)
})

test("drops a segment on a negative Δused", () =>
{
  // r1→r2: Δused −5 → dropped. r2→r3: dUsed 3, dT 1h, B=1 → Q = (3+6)/(1+2) = 3.
  // If the negative pair survived: SU = −5·2^−0.1 + 3 = −1.665, net = max(0.25·SU, SU) < 0 → Q = 1.42.
  const rows = [row(NOW - 3 * HOUR, 10), row(NOW - 2 * HOUR, 5), row(NOW - 1 * HOUR, 8)]
  const r = calibrate(inp(rows, [busy(NOW - 3 * HOUR, NOW - HOUR)]))["openai"]!.weekly!
  expect(r.pctPerSubagentH).toBeCloseTo(3, 9)
  expect(r.basisH).toBeCloseTo(1, 9)
})

test("orders rows by readAtMs before pairing (an unsorted input still segments)", () => {
  // The Δt<0 guard is unreachable through the sort (rows are ordered by read_at_ms, spec §1.6.1);
  // the reachable clock-jump symptom is unsorted input, which must still segment identically.
  const iv = [busy(NOW - 2 * HOUR, NOW)]
  const unsorted = calibrate(inp([row(NOW, 2), row(NOW - 2 * HOUR, 0), row(NOW - HOUR, 1)], iv))["openai"]!.weekly!
  const sorted = calibrate(inp([row(NOW - 2 * HOUR, 0), row(NOW - HOUR, 1), row(NOW, 2)], iv))["openai"]!.weekly!
  expect(unsorted.pctPerSubagentH).toBeCloseTo(sorted.pctPerSubagentH, 12)
  expect(unsorted.basisH).toBeCloseTo(sorted.basisH, 12)
})

test("gives the same Q within quantization on throttled (sparser) rows", () => {
  // Dense: 16 hourly segments (Q = 2.1666 hand-derived above). Sparse: the same 16h span in 4h
  // segments — dUsed 8, dT 4h, B 4h each. Weights 2^−1.2, 2^−0.8, 2^−0.4, 1 (later-B sums 12,8,4,0):
  // SB = 4·2.76749 = 11.06996; SU = 22.1399; Q = 28.1399/13.07 = 2.1530. |2.153 − 2.1666| = 0.014.
  const dense = calibrate(convWeekly())["openai"]!.weekly!
  const rows: ReadingRow[] = []
  for (let i = 0; i <= 4; i++) rows.push(row(NOW - 16 * HOUR + i * 4 * HOUR, 8 * i))
  const sparse = calibrate(inp(rows, [busy(NOW - 16 * HOUR, NOW)]))["openai"]!.weekly!
  expect(Math.abs(sparse.pctPerSubagentH - dense.pctPerSubagentH)).toBeLessThanOrEqual(0.1)
})

test("learns background from idle segments and removes it", () => {
  // r1 NOW−10h used 0; r2 NOW−6h used 4 → idle segment (dUsed 4, dT 4h, B=0; no interval before NOW−6h).
  // r3 NOW−3h used 10, r4 NOW used 22 → busy segments dUsed 6/12, dT 3h, B 3h each (interval [NOW−6h, NOW]).
  // Background: w = 2^(−6/72) = 0.94387 → SUbg = STbg = 3.7755 → b = 1.0 exactly (weights cancel), STbg ≥ MIN_BG_H.
  // Busy: w1 = 2^−0.3 = 0.81225 (later B 3), w2 = 1 → SU = 16.8735, SB = ST = 5.43676.
  // net = 16.8735 − 1·5.43676 = 11.4367 → Q = 17.4367/7.43676 = 2.3447.
  // Without correction (b=0): Q = 22.8735/7.43676 = 3.076 — the correction is what makes Q approach the true 2/h.
  const rows = [row(NOW - 10 * HOUR, 0), row(NOW - 6 * HOUR, 4), row(NOW - 3 * HOUR, 10), row(NOW, 22)]
  const r = calibrate(inp(rows, [busy(NOW - 6 * HOUR, NOW)]))["openai"]!.weekly!
  expect(r.backgroundPctH).toBeCloseTo(1.0, 6)
  expect(r.pctPerSubagentH).toBeCloseTo(2.3447, 3)
})

test("returns the seed with no rows", () => {
  expect(calibrate(inp([], []))).toEqual({})
  // Rows but no busy time: the single segment is background → SB=0 → seed.
  const r = calibrate(inp([row(NOW - 2 * HOUR, 0), row(NOW, 5)], []))["openai"]!.weekly!
  expect(r.source).toBe("seed")
  expect(r.pctPerSubagentH).toBeCloseTo(3, 9)
  expect(r.basisH).toBe(0)
})

test("follows a step change in Q within about 2 half-lives", () => {
  // Era 1: 10 hourly segments at 2%/h; era 2: 20 hourly segments at 6%/h; one interval through it all (B=1/segment).
  // w_i = 2^(−(30−i)/10). SB = Σ_{k=0..29} 2^(−k/10) = (1−2^−3)/(1−2^−0.1) = 0.875/0.066967 = 13.0662.
  // Era-1 weights Σ_{k=20..29} = 2^−2·Σ_{j=0..9} 2^(−j/10) = 0.25·7.4663 = 1.8666 → SU_era1 = 2·1.8666 = 3.7332.
  // Era-2 weights Σ_{k=0..19} = (1−2^−2)/0.066967 = 11.1996 → SU_era2 = 6·11.1996 = 67.1976.
  // SU = 70.9308 → Q = (70.9308+6)/(13.0662+2) = 76.9308/15.0662 = 5.106: after 2 half-lives of new
  // busy-hours the estimate has moved from 2 toward 6 (era-1 weight share 1.8666/13.0662 = 14.3%).
  const readings: ReadingRow[] = []
  for (let i = 1; i <= 31; i++) {
    const used = i <= 11 ? 2 * (i - 1) : 20 + 6 * (i - 11)
    readings.push(row(NOW - 30 * HOUR + (i - 1) * HOUR, used))
  }
  const r = calibrate(inp(readings, [busy(NOW - 30 * HOUR, NOW)]))["openai"]!.weekly!
  expect(r.pctPerSubagentH).toBeGreaterThanOrEqual(4.6)
  expect(r.pctPerSubagentH).toBeLessThanOrEqual(5.4)
})

test("decay-by-rows equals the incremental λ form on the same data", () =>
{
  // The convergence fixture (16 segments, B=1, dUsed=2 each) through the incremental recurrence:
  // SU ← λ·SU + Δused, SB ← λ·SB + B, λ = 2^(−B/HALF_LIFE_BUSY_H) = 2^−0.1, oldest first.
  // b = 0 (no background), net = SU → Q_inc = (SU + 6)/(SB + 2) must equal calibrate's Q.
  let SU = 0
  let SB = 0
  const lambda = Math.pow(2, -1 / 10)
  for (let i = 0; i < 16; i++) {
    SU = lambda * SU + 2
    SB = lambda * SB + 1
  }
  const Q_inc = (SU + BURN.PRIOR_BUSY_H.weekly * SEEDS.weekly) / (SB + BURN.PRIOR_BUSY_H.weekly)
  const r = calibrate(convWeekly())["openai"]!.weekly!
  expect(r.pctPerSubagentH).toBeCloseTo(Q_inc, 9)
})

test("weights segments before a plan-key change by 0.1", () => {
  // r1..r3 planKey "plus" (used 0,4,8 @NOW−6h..NOW−4h), r4..r6 planKey "max" (used 12,13,14 @NOW−3h..NOW−1h).
  // Transition T = NOW−3h. s1,s2 end before T → ×0.1; s3 ends AT T → not before → no decay. Interval [NOW−6h, NOW−1h] → B=1 each.
  // Weights (later-B 4,3,2,1,0): 0.75786, 0.81225, 0.87055, 0.93303, 1.
  // With decay:  SU = 0.1·4·(0.75786+0.81225) + 4·0.87055 + 1·(0.93303+1) = 0.62804+3.4822+1.93303 = 6.04327
  //              SB = 0.1·(0.75786+0.81225) + 0.87055 + 0.93303 + 1 = 2.96059 → Q = 12.04327/4.96059 = 2.4278.
  // Without:     SU = 11.69567, SB = 4.37369 → Q = 17.69567/6.37369 = 2.7764. The decay moves the estimate toward the new plan's 1/h.
  const mk = (withKeys: boolean): ReadingRow[] => {
    const rows = [
      row(NOW - 6 * HOUR, 0, { planKey: "plus" }), row(NOW - 5 * HOUR, 4, { planKey: "plus" }), row(NOW - 4 * HOUR, 8, { planKey: "plus" }),
      row(NOW - 3 * HOUR, 12, { planKey: "max" }), row(NOW - 2 * HOUR, 13, { planKey: "max" }), row(NOW - 1 * HOUR, 14, { planKey: "max" }),
    ]
    return withKeys ? rows : rows.map((r) => ({ ...r, planKey: undefined }))
  }
  const withDecay = calibrate(inp(mk(true), [busy(NOW - 6 * HOUR, NOW - HOUR)]))["openai"]!.weekly!
  const without = calibrate(inp(mk(false), [busy(NOW - 6 * HOUR, NOW - HOUR)]))["openai"]!.weekly!
  expect(withDecay.pctPerSubagentH).toBeCloseTo(2.4278, 3)
  expect(withDecay.pctPerSubagentH).toBeLessThan(without.pctPerSubagentH - 0.2)
})

test("clamps Q to Q_MAX when the measurement is absurd", () => {
  // One segment dUsed 600, B=1 → Q_meas = (600+6)/3 = 202 → clamped to Q_MAX.weekly = 50.
  const r = calibrate(inp([row(NOW - HOUR, 0), row(NOW, 600)], [busy(NOW - HOUR, NOW)]))["openai"]!.weekly!
  expect(r.pctPerSubagentH).toBe(BURN.Q_MAX.weekly)
})

test("applies overrides over the measurement and stamps source 'override'", () => {
  const base = convWeekly()
  const o7 = calibrate(inp(base.readings, base.busy, { overrides: { weekly: { openai: 7 } } }))["openai"]!.weekly!
  expect(o7.pctPerSubagentH).toBe(7)
  expect(o7.source).toBe("override")
  expect(o7.basisH).toBeGreaterThan(9) // the computed basis is still reported
  // Overrides are the emergency knob: they bypass the clamp (spec §1.6.5).
  const o999 = calibrate(inp(base.readings, base.busy, { overrides: { weekly: { openai: 999 } } }))["openai"]!.weekly!
  expect(o999.pctPerSubagentH).toBe(999)
})

test("ignores rows whose window is neither 5-hour nor weekly", () => {
  // "fable cap" and "overall" rows with absurd deltas must not create estimates nor perturb the real ones.
  const clean = [row(NOW - 2 * HOUR, 0), row(NOW - HOUR, 1), row(NOW, 2)]
  const rows5: ReadingRow[] = [row5(NOW - 2 * HOUR, 10), row5(NOW - HOUR, 15), row5(NOW, 20)]
  const dirty = [
    ...clean, ...rows5,
    row(NOW - HOUR, 0, { window: "fable cap" }), row(NOW, 99, { window: "fable cap" }),
    row(NOW, 0, { window: "overall" }), row(NOW - 2 * HOUR, 50, { window: "overall" }),
  ]
  const a = calibrate(inp(clean, [busy(NOW - 2 * HOUR, NOW)]))["openai"]!
  const b = calibrate(inp(dirty, [busy(NOW - 2 * HOUR, NOW)]))["openai"]!
  expect(Object.keys(b).sort()).toEqual(["fiveHour", "weekly"])
  expect(b.weekly!.pctPerSubagentH).toBeCloseTo(a.weekly!.pctPerSubagentH, 12)
  expect(b.fiveHour!.pctPerSubagentH).toBeCloseTo(calibrate(inp(rows5, [busy(NOW - 2 * HOUR, NOW)]))["openai"]!.fiveHour!.pctPerSubagentH, 12)
  // Provider isolation: a second provider whose rows are all ignorable-window gets no entry.
  const two = calibrate(inp([...dirty, row(NOW - HOUR, 0, { provider: "claude-agent", window: "fable cap" }), row(NOW, 50, { provider: "claude-agent", window: "overall" })], [busy(NOW - 2 * HOUR, NOW)]))["claude-agent"]
  expect(two).toBeUndefined() // claude-agent has only ignorable-window rows → no entry
})

test("ignores rows outside the 14-day lookback", () => {
  // An old row (NOW−20d) must not anchor: only the in-lookback pair segments.
  const old = row(NOW - 20 * 24 * HOUR, 50)
  const fresh = [row(NOW - HOUR, 0), row(NOW, 2)]
  const withOld = calibrate(inp([old, ...fresh], [busy(NOW - 20 * 24 * HOUR, NOW)]))["openai"]!.weekly!
  const without = calibrate(inp(fresh, [busy(NOW - 20 * 24 * HOUR, NOW)]))["openai"]!.weekly!
  expect(withOld.pctPerSubagentH).toBeCloseTo(without.pctPerSubagentH, 12)
  // The busy interval [NOW−20d, NOW] still overlaps the fresh segment (B=1h): same as `without`.
})

test("calibrates providers independently", () => {
  const rows = [row(NOW - 2 * HOUR, 0), row(NOW - HOUR, 2), row(NOW, 4)]
  const rowsClaude = [row5(NOW - 2 * HOUR, 0, { provider: "claude-agent" }), row5(NOW - HOUR, 3, { provider: "claude-agent" }), row5(NOW, 6, { provider: "claude-agent" })]
  const c = calibrate(inp([...rows, ...rowsClaude], [busy(NOW - 2 * HOUR, NOW), busy(NOW - 2 * HOUR, NOW, "subagent", "claude-agent")]))
  expect(Object.keys(c).sort()).toEqual(["claude-agent", "openai"])
  expect(c["openai"]!.weekly).toBeDefined()
  expect(c["claude-agent"]!.fiveHour).toBeDefined()
  expect(c["claude-agent"]!.weekly).toBeUndefined()
})
test("the segment in which a reboot cut off a subagent teaches nothing, and no other segment is lost", () => {
  // One subagent at 2%/h from -16h; last observation at -12h; the burn after it shows up in the
  // morning's reading. The recorded end is the crash bound (-14h), not the cut.
  const evening = [row(NOW - 16 * HOUR, 0), row(NOW - 15 * HOUR, 2), row(NOW - 14 * HOUR, 4), row(NOW - 12 * HOUR, 4)]
  const morning = [row(NOW - HOUR, 10), row(NOW, 10)]
  const b = [busy(NOW - 16 * HOUR, NOW - 14 * HOUR)]
  const r = calibrate(inp([...evening, ...morning], b, { cuts: [{ provider: "openai", atMs: NOW - 12 * HOUR }] }))["openai"]!.weekly!
  expect(r.backgroundPctH).toBe(0)
  expect(r.basisH).toBeCloseTo(1 + Math.pow(2, -0.1), 9) // both evening segments count
  expect(calibrate(inp([...evening, ...morning], b))["openai"]!.weekly!.backgroundPctH).toBeGreaterThan(0.3)
  const other = calibrate(inp([...evening, ...morning], b, { cuts: [{ provider: "claude-agent", atMs: NOW - 12 * HOUR }] }))
  expect(other["openai"]!.weekly!.backgroundPctH).toBeGreaterThan(0.3) // a cut on another provider says nothing here
})
