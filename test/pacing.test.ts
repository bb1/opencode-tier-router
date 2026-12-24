import { expect, test } from "bun:test"
import { parseOptions } from "../src/options.ts"
import { pacingReport, pacingText, type PacingReport } from "../src/pacing.ts"
import type { Options, ProviderState, Snapshot, UsageWindow } from "../src/types.ts"

const AT = Date.parse("2026-12-15T12:00:00Z")
const DAY = 86_400_000
const HOUR = 3_600_000
const WEEK = 7 * DAY

const cloud = (over: Partial<ProviderState> = {}): ProviderState => ({ kind: "cloud", state: "ok", hasLogin: true, running: 0, detail: "", ...over })
const win = (name: string, usedPct: number, resetsInMs: number | null, lengthMs?: number): UsageWindow => ({
  name, usedPct, ...(resetsInMs === null ? {} : { resetsAt: AT + resetsInMs }), ...(lengthMs === undefined ? {} : { lengthMs }),
})
const weekly = (usedPct: number, resetsInMs: number | null) => win("weekly", usedPct, resetsInMs, WEEK)
const five = (usedPct: number, resetsInMs: number | null) => win("5-hour", usedPct, resetsInMs, 5 * HOUR)
const snap = (providers: Record<string, ProviderState>, over: Partial<Snapshot> = {}): Snapshot => ({ at: AT, cloud: true, providers, ...over })

const baseOpts = parseOptions({ tiers: {} }).options
const report = (providers: Record<string, ProviderState>, opts: Options = baseOpts, over: Partial<Snapshot> = {}): PacingReport =>
  pacingReport(snap(providers, over), opts)

// ---- weekly linear target ----

test("weekly target is linear 0 to 80 over days 1-6 and 80 to 100 on the final day", () => {
  const t = (resetsInMs: number) => report({ openai: cloud({ usedPct: 0, windows: [weekly(0, resetsInMs)] }) }).providers["openai"]!
  const w = (p: ReturnType<typeof t>) => (p.status === "paced" ? p.windows[0]! : fail())
  // window just started (7d left): target 0
  expect(w(t(WEEK)).targetPct).toBeCloseTo(0, 5)
  // 1d left = end of day 6: target 80
  expect(w(t(DAY)).targetPct).toBeCloseTo(80, 5)
  // 3d left: elapsed 4d of 6 → 80 * 4/6
  expect(w(t(3 * DAY)).targetPct).toBeCloseTo((80 * 4) / 6, 5)
  // final day, 12h left: 80 + 20 * 12/24
  expect(w(t(12 * HOUR)).targetPct).toBeCloseTo(90, 5)
  // final day, 1h left: 80 + 20 * 23/24
  expect(w(t(1 * HOUR)).targetPct).toBeCloseTo(80 + (20 * 23) / 24, 5)
  // daysLeft and allowance
  const p = t(3 * DAY)
  const win3 = w(p)
  expect(win3.daysLeft).toBe(3)
  expect(win3.allowancePerDayPct).toBeCloseTo(80 / 3, 5)
  // final day has no per-day allowance
  expect(w(t(12 * HOUR)).allowancePerDayPct).toBeUndefined()
})

function fail(): never { throw new Error("expected paced") }

// ---- modes ----

test("mode flips to conserve more than 5 points ahead of target", () => {
  const mode = (usedPct: number) => {
    const p = report({ openai: cloud({ usedPct, windows: [weekly(usedPct, DAY)] }) }).providers["openai"]!
    return p.status === "paced" ? p.windows[0]!.mode : "none"
  }
  expect(mode(80)).toBe("normal") // target 80, used 80 → at target
  expect(mode(85)).toBe("normal") // exactly target+5
  expect(mode(85.5)).toBe("conserve") // over target+5
})

test("final day: the conserve band tapers to the reset, so only the on-curve case is burst", () => {
  const mode = (usedPct: number) => {
    const p = report({ openai: cloud({ usedPct, windows: [weekly(usedPct, 12 * HOUR)] }) }).providers["openai"]!
    return p.status === "paced" ? p.windows[0]!.mode : "none"
  }
  // 12h left: target 90, band = 5 × 12/24 = 2.5, so conserve above 92.5 (the old flat +5 said 95 was fine)
  expect(mode(92)).toBe("burst") // on the curve → normal → final day → burst
  expect(mode(95)).toBe("conserve") // 95 > 92.5
  expect(mode(96)).toBe("conserve")
  expect(mode(100)).not.toBe("burst") // spent: 100 > 92.5 → conserve, and used < 100 never bursts
})

test("5-hour at 80 is conserve; 79 is normal (buffered providers)", () => {
  const at80 = report({ "claude-agent": cloud({ usedPct: 80, windows: [five(80, 2 * HOUR)] }) }).providers["claude-agent"]!
  expect(at80.status === "paced" && at80.windows[0]!.mode).toBe("conserve")
  const at79 = report({ "claude-agent": cloud({ usedPct: 79, windows: [five(79, 2 * HOUR)] }) }).providers["claude-agent"]!
  expect(at79.status === "paced" && at79.windows[0]!.mode).toBe("normal")
})

test("the 5-hour conserve threshold is 100 by default and 80 for claude-agent (headroom reserve)", () => {
  const modeOf = (id: string, pct: number) => {
    const pr = report({ [id]: cloud({ usedPct: pct, windows: [five(pct, 2 * HOUR)] }) }).providers[id]!
    return pr.status === "paced" ? pr.windows[0]!.mode : "none"
  }
  expect(modeOf("claude-agent", 79)).toBe("normal") // 79 < 80: the reserve
  expect(modeOf("claude-agent", 80)).toBe("conserve") // 80 >= 80
  expect(modeOf("openrouter", 90)).toBe("normal") // flipped default: 90 < 100
  expect(modeOf("openai", 99)).toBe("normal") // 99 < 100: the default target
  expect(modeOf("openai", 100)).toBe("conserve") // 100 >= 100
})

// B4: the 5-hour projection reads `windowBaselines` (the board's same-window, same-instance
// baselines, ≥15 min old) — never `st.prev`, which can be a reading of a different window.
const base5 = (usedPct: number, ageMs: number) => ({ "5-hour": { usedPct, readAtMs: AT - ageMs } })
const paceMode = (st: Partial<ProviderState>) => {
  const p = report({ openai: cloud(st) }).providers["openai"]!
  return p.status === "paced" ? p.windows[0]!.mode : "none"
}

test("a 5-hour baseline ≥15 min old in the same instance projecting exhaustion flags conserve", () => {
  // 50% two hours ago, 80% now, reset in 2h → 15%/h → 80 + 15×1.5 = 102.5 ≥ 100: conserve.
  expect(paceMode({ usedPct: 80, readAtMs: AT, windowBaselines: base5(50, 2 * HOUR), windows: [five(80, 2 * HOUR)] })).toBe("conserve")
  // 70% → 75% now, reset in 2h → 2.5%/h → 78.75 projected: normal.
  expect(paceMode({ usedPct: 75, readAtMs: AT, windowBaselines: base5(70, 2 * HOUR), windows: [five(75, 2 * HOUR)] })).toBe("normal")
  // no baseline: no projection, 79% stays normal.
  expect(paceMode({ usedPct: 79, windows: [five(79, 2 * HOUR)] })).toBe("normal")
})

test("the projection ignores st.prev entirely — a prev from another window cannot drive it", () => {
  // prev would project 30 → 80 in 2h = 25%/h → 117.5: the old bug said conserve. The 5-hour
  // baseline (60 → 80 = 10%/h → 95) says the window is fine, and prev must not change that.
  const st = { usedPct: 80, readAtMs: AT, prev: { usedPct: 30, readAtMs: AT - 2 * HOUR }, windowBaselines: base5(60, 2 * HOUR), windows: [five(80, 2 * HOUR)] }
  expect(paceMode(st)).toBe("normal")
  // prev alone (no baseline): still no projection — prev is no longer read here at all.
  expect(paceMode({ usedPct: 80, readAtMs: AT, prev: { usedPct: 30, readAtMs: AT - 2 * HOUR }, windows: [five(80, 2 * HOUR)] })).toBe("normal")
})

test("a baseline younger than 15 minutes gives no projection", () => {
  // 10 minutes old: the board would never have exposed it; fiveHourPace re-checks the age floor.
  expect(paceMode({ usedPct: 80, readAtMs: AT, windowBaselines: base5(50, 10 * 60_000), windows: [five(80, 2 * HOUR)] })).toBe("normal")
})

test("projected exhaustion within 30 minutes of the reset is not conserve", () => {
  // 76% an hour ago, 88% now, reset in 1h → 12%/h → 88 + 12×(1 − 0.5) = 94 < 100: normal
  // (without the 30-minute margin it would be 88 + 12×1 = 100: conserve).
  expect(paceMode({ usedPct: 88, readAtMs: AT, windowBaselines: base5(76, HOUR), windows: [five(88, HOUR)] })).toBe("normal")
  // The same rate with 2h left: 88 + 12×1.5 = 106 ≥ 100 → conserve.
  expect(paceMode({ usedPct: 88, readAtMs: AT, windowBaselines: base5(76, HOUR), windows: [five(88, 2 * HOUR)] })).toBe("conserve")
})

// ---- unreliable readings ----

test("a mark blocks whatever the percentages say", () => {
  // The 2026-12-16 case: Claude refused with "out of usage credits" while its source read 40%.
  const p = report({
    "claude-agent": cloud({ state: "exhausted", usedPct: 40, detail: "quota error 429 on claude-agent/opus#high", windows: [five(40, 2 * HOUR)] }),
  }).providers["claude-agent"]!
  expect(p.status).toBe("blocked")
  if (p.status === "blocked") expect(p.detail).toContain("quota error")
  const marked = report({
    "claude-agent": cloud({ markedAtMs: AT - 1000, usedPct: 40, windows: [five(40, 2 * HOUR)] }),
  }).providers["claude-agent"]!
  expect(marked.status).toBe("blocked")
})

test("after the mark lifts, a contradiction caps advice at conserve and says recovery unverified", () => {
  const p = report({
    "claude-agent": cloud({
      usedPct: 90,
      windows: [weekly(90, 6 * HOUR)], // final day, would be burst
      contradiction: { sinceMs: AT - HOUR, usedPct: 40 },
    }),
  }).providers["claude-agent"]!
  expect(p.status).toBe("paced")
  if (p.status === "paced") {
    expect(p.mode).toBe("conserve")
    expect(p.advice).toContain("recovery unverified")
    expect(p.contradiction).toEqual({ sinceMs: AT - HOUR, usedPct: 40 })
  }
})

test("no login is unavailable; cloud off is unavailable; no windows is unknown; stale reading is unknown", () => {
  expect(report({ "claude-agent": cloud({ hasLogin: false, windows: [five(10, HOUR)] }) }).providers["claude-agent"]!.status).toBe("unavailable")
  const off = report({ "claude-agent": cloud({ windows: [five(10, HOUR)] }) }, baseOpts, { cloud: false })
  expect(off.providers["claude-agent"]!.status).toBe("unavailable")
  expect(report({ openai: cloud({ usedPct: 10 }) }).providers["openai"]!.status).toBe("unknown")
  const stale = report({ openai: cloud({ usedPct: 10, readAtMs: AT - 11 * 60_000, windows: [five(10, HOUR)] }) })
  expect(stale.providers["openai"]!.status).toBe("unknown")
})

test("unknown never recommends acceleration", () => {
  const text = pacingText(report({ openai: cloud({ usedPct: 10 }) }), snap({ openai: cloud({ usedPct: 10 }) }))
  expect(text).not.toContain("burst")
  expect(text).not.toContain("BURST")
})

// ---- per-provider cloud slots and tiers ----

// Slots = clamp(min(C5, A_W), 1, 15): the 5-hour capacity the window can carry (C5, the burn that
// spends the 5-hour room evenly up to its reset) limited by the weekly pace allowance (A_W, the
// burn that puts the weekly budget back on its landing curve), gated by the mode — seeds Q = 3,
// Q5 = 8; a fixture's `burn` overrides them. See docs/superpowers/specs/2026-12-21-capacity-scaling-design.md §2.
const burnOf = (q: number, q5: number) => ({
  weekly: { pctPerSubagentH: q, basisH: 24, backgroundPctH: 0, source: "measured" as const },
  fiveHour: { pctPerSubagentH: q5, basisH: 24, backgroundPctH: 0, source: "measured" as const },
})

test("slots: a 5-hour window at the cap blocks the provider — no phantom slot (B3)", () => {
  // claude-agent 5h at 80 = its cap: fiveHourBuffer blocks until 15 min before the reset → 0,
  // whatever the weekly says (the old absorption formula floored this at 1).
  const r = report({ "claude-agent": cloud({ usedPct: 80, windows: [five(80, 2 * HOUR), weekly(52, 5 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(0)
})

test("slots: an on-curve claude mid-week gets what the curve needs (2)", () => {
  // C5 = floor((80 − 33)/(8 × 2)) = floor(47/16) = 2; A_W: h = 1, line = min(80, 67.22 + 5) = 72.22
  // → floor((72.22 − 62)/3) = 3; min(2, 3) = 2.
  const r = report({ "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(2)
})

test("slots: a behind provider near the reset is bounded by its 5-hour capacity, not raced to the cap", () => {
  // final day, 6h left, weekly 70, 5h 40 @2h: openai C5 = floor(60/16) = 3, A_W = floor((96.88 − 70)/3) = 8 → 3;
  // claude C5 = floor(40/16) = 2, its landing line is the 80 reserve → A_W = floor(10/3) = 3 → 2.
  const oai = report({ openai: cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(3)
  const cl = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(2)
})

test("slots: an empty provider at week start gets 1 (the curve needs only the slope), 0 for a blocked one", () => {
  // line at week start +1h = target 0.56 + band 5 = 5.56 → A_W = floor(5.56/3) = 1; C5 = 2 (claude) / 2 (openai).
  const buffered = report({ "claude-agent": cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(buffered.slots["claude-agent"]).toBe(1)
  const oai = report({ openai: cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(oai.slots["openai"]).toBe(1)
  const blocked = report({ "claude-agent": cloud({ state: "exhausted", windows: [five(99, HOUR)] }) })
  expect(blocked.slots["claude-agent"]).toBe(0)
})

test("cloudSlotsTotal sums the per-provider slots, capped at 15", () => {
  const r = report({
    "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }), // 2
    openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 5 * DAY)] }), // C5 = floor(90/16) = 5; A_W = floor((27.22 + 5 − 10)/3) = 7 → 5
  })
  expect(r.slots["claude-agent"]).toBe(2)
  expect(r.slots["openai"]).toBe(5)
  expect(r.cloudSlotsTotal).toBe(7) // 2 + 5, under the cap
})

// ---- capacity bounds and guards (capacity-scaling spec §2.3) ----

test("slots I1 (5-hour capacity): a 2h-out behind provider is capped by its 5-hour room, not its demand", () => {
  // openai 5h 40 (C5 = floor(60/16) = 3), weekly 60 @2h → A_W = floor((99.38 − 60)/3) = 13 → 3.
  const oai = report({ openai: cloud({ usedPct: 60, windows: [five(40, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(3)
  // claude 5h 75 (C5 = floor(5/16) = 0), weekly 60 @2h → A_W = 13 → the floor of 1.
  const cl = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(75, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(1)
})

test("slots I2 (weekly allowance): demand never exceeds what the remaining weekly budget can fund", () => {
  // openai 5h 10, weekly 98 @2h → line 99.38 → A_W = floor((99.38 − 98)/3) = 0 → the floor of 1.
  const r = report({ openai: cloud({ usedPct: 98, windows: [five(10, 2 * HOUR), weekly(98, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(1)
})

test("slots: the wave horizon floors at 30 minutes, capping the end-of-window burst", () => {
  // openai 5h 10 @20min, weekly 97 @20min → h = 0.5, line = 100 → A_W = floor(3/(3 × 0.5)) = 2.
  const r = report({ openai: cloud({ usedPct: 97, windows: [five(10, 20 * 60_000), weekly(97, 20 * 60_000)] }) })
  expect(r.slots["openai"]).toBe(2)
})

test("slots I3 (no cliffs): equal slots either side of the day boundary and the release frame", () => {
  const at = (weeklyUsed: number, resetsInMs: number) =>
    report({ openai: cloud({ usedPct: weeklyUsed, windows: [five(10, 2 * HOUR), weekly(weeklyUsed, resetsInMs)] }) }).slots["openai"]
  // straddle the day boundary: weekly 70 → 5 at 24h05m (line 85.57) and 23h55m (line 85.68).
  expect(at(70, 24 * HOUR + 5 * 60_000)).toBe(5)
  expect(at(70, 24 * HOUR - 5 * 60_000)).toBe(5)
  // straddle the 3h frame (openai's landing limit is 100 either side): weekly 85 → 4 at 3h05m and 2h55m.
  expect(at(85, 3 * HOUR + 5 * 60_000)).toBe(4)
  expect(at(85, 3 * HOUR - 5 * 60_000)).toBe(4)
})

test("slots: Claude's general slots pace to the 80 reserve; openai to 100", () => {
  // 10h out, weekly 70, 5h 10 @2h: claude's landing line is the 80 reserve → A_W = floor(10/3) = 3 (C5 = 4);
  // openai's line is target+band = 94.38 → A_W = floor(24.38/3) = 8, C5 = 5 → 5.
  const cl = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(10, 2 * HOUR), weekly(70, 10 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(3)
  const oai = report({ openai: cloud({ usedPct: 70, windows: [five(10, 2 * HOUR), weekly(70, 10 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(5)
  // claude already above its 80 landing limit → A_W = 0 → the floor of 1.
  const over = report({ "claude-agent": cloud({ usedPct: 82, windows: [five(10, 2 * HOUR), weekly(82, 10 * HOUR)] }) })
  expect(over.slots["claude-agent"]).toBe(1)
})

test("slots: Claude's reserve releases in the last 3 hours — aims at 100 inside the frame, never before it", () => {
  // Owner 2026-12-21: "even with Claude I'll allow exhausting the consumption to 100% within the last
  // 3 hours. But we should not aim towards this before that frame."
  // Q5 = 0.2 so C5 (80 at a fresh 5h window) never binds: the numbers are pure A_W.
  const burn = { fiveHour: { pctPerSubagentH: 0.2, basisH: 50, backgroundPctH: 0, source: "measured" as const } }
  const slotsWith = (usedW: number, resetsInMs: number, used5 = 0) =>
    report({ "claude-agent": cloud({ usedPct: usedW, burn, windows: [five(used5, 5 * HOUR), weekly(usedW, resetsInMs)] }) }).slots["claude-agent"]
  // Before the frame (3h05m out): L stays 80 → A_W = floor((80 − 60)/3) = 6.
  expect(slotsWith(60, 3 * HOUR + 5 * 60_000)).toBe(6)
  // At the boundary (3h00m out, inclusive): L releases to 100 → line 98.75 → A_W = floor(38.75/3) = 12.
  expect(slotsWith(60, 3 * HOUR)).toBe(12)
  // Inside the frame (2h55m out): line 98.80 → A_W = 12.
  expect(slotsWith(60, 3 * HOUR - 5 * 60_000)).toBe(12)
  // Inside the frame and past the reserve: 85 used, 2h out → line 99.38 → A_W = floor(14.38/3) = 4.
  expect(slotsWith(85, 2 * HOUR)).toBe(4)
  // The 5-hour capacity still binds inside the frame: 5h at 79 → C5 = floor(1/(0.2 × 5)) = 1.
  expect(slotsWith(60, 2 * HOUR, 79)).toBe(1)
})

test("slots: a contradicted (recovery unverified) provider never accelerates", () => {
  const r = report({ openai: cloud({ usedPct: 60, contradiction: { sinceMs: AT - HOUR, usedPct: 40 }, windows: [five(10, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(1) // without the contradiction this state takes 5 (C5 = floor(90/16))
})

test("slots: the paid overflow provider is never a consumption target — not even with measured burn", () => {
  // openrouter is the default overflow provider (options.ts): paid, so never paced for consumption.
  const r = report({ openrouter: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 2 * DAY)] }) })
  expect(r.slots["openrouter"]).toBe(0)
  // Review focus 3: even a measured burn that would fund many slots leaves the overflow at 0.
  const rich = report({ openrouter: cloud({ usedPct: 10, burn: burnOf(0.25, 0.5), windows: [five(10, 2 * HOUR), weekly(10, 2 * DAY)] }) })
  expect(rich.slots["openrouter"]).toBe(0)
})

test("slots: an expired weekly reading (reset already past) floors at 1, never accelerates", () => {
  const r = report({ openai: cloud({ usedPct: 60, windows: [five(10, 2 * HOUR), weekly(60, -60_000)] }) })
  expect(r.slots["openai"]).toBe(1)
})

test("slots: a 5-hour-only provider is paced by its 5-hour capacity", () => {
  // openai with only a 5-hour window at 10%, reset in 2h → C5 = floor(90/(8 × 2)) = 5.
  const r = report({ openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(5)
})

test("slots: a non-finite 5-hour usage is treated as window-absent, never as NaN", () => {
  // windowPace drops a window with a non-finite usedPct; capacity5 must guard it too, or a NaN
  // would propagate into slots and the PACE block. The broken window counts as absent: used5 = 0,
  // 5-hour horizon → C5 = floor(100/(8 × 5)) = 2; A_W = floor((27.22 + 5 − 10)/3) = 7 → 2.
  const r = report({ openai: cloud({ usedPct: 10, windows: [five(NaN, 2 * HOUR), weekly(10, 5 * DAY)] }) })
  expect(Number.isFinite(r.slots["openai"]!)).toBe(true)
  expect(r.slots["openai"]).toBe(2)
})

test("cloudSlotsTotal reaches the 15 cap when both providers are at the reset", () => {
  // 30min out, both empty: claude C5 = floor(80/(8 × 0.5)) = 20, openai C5 = floor(100/4) = 25;
  // A_W = floor(100/(3 × 0.5)) = 66 for both → each clamps to 15, the total caps at 15.
  const r = report({
    "claude-agent": cloud({ usedPct: 0, windows: [five(0, 30 * 60_000), weekly(0, 30 * 60_000)] }),
    openai: cloud({ usedPct: 0, windows: [five(0, 30 * 60_000), weekly(0, 30 * 60_000)] }),
  })
  expect(r.slots["claude-agent"]).toBe(15)
  expect(r.slots["openai"]).toBe(15)
  expect(r.cloudSlotsTotal).toBe(15)
})

test("plan scaling (the owner's acceptance test): a bigger subscription funds more slots — 1 / 2 / 8", () => {
  // Identical readings (claude, mid-week on curve: weekly 46% with 84h left, fresh 5h window),
  // three measured burn fixtures. C5 = floor(80/(Q5 × 5)): 0 / 2 / 8; A_W = floor(6.22/Q) ≥ the
  // C5 values for every plan, so the capacity term is what scales: clamp(min(C5, A_W), 1, 15).
  const slotsWith = (burn: ProviderState["burn"]) =>
    report({ "claude-agent": cloud({ usedPct: 46, burn, windows: [five(0, 5 * HOUR), weekly(46, 3.5 * DAY)] }) }).slots["claude-agent"]
  expect(slotsWith({ weekly: { pctPerSubagentH: 5, basisH: 24, backgroundPctH: 0, source: "measured" }, fiveHour: { pctPerSubagentH: 40, basisH: 24, backgroundPctH: 0, source: "measured" } })).toBe(1) // small: C5 = 0 → the floor
  expect(slotsWith({ weekly: { pctPerSubagentH: 1, basisH: 24, backgroundPctH: 0, source: "measured" }, fiveHour: { pctPerSubagentH: 8, basisH: 24, backgroundPctH: 0, source: "measured" } })).toBe(2) // 5×: C5 = 2
  expect(slotsWith({ weekly: { pctPerSubagentH: 0.25, basisH: 24, backgroundPctH: 0, source: "measured" }, fiveHour: { pctPerSubagentH: 2, basisH: 24, backgroundPctH: 0, source: "measured" } })).toBe(8) // 20×: C5 = 8
  // No burn at all: the seeds (Q 3, Q5 8) → C5 = floor(80/40) = 2, A_W = floor(6.22/3) = 2 → 2.
  expect(slotsWith(undefined)).toBe(2)
  // An override-sourced estimate reaches the formula the same way a measured one does.
  expect(slotsWith({ weekly: { pctPerSubagentH: 0.25, basisH: 24, backgroundPctH: 0, source: "override" }, fiveHour: { pctPerSubagentH: 2, basisH: 24, backgroundPctH: 0, source: "override" } })).toBe(8)
})

test("slots invariants I1/I2/I4/I5/I6 hold over a grid of states (capacity-scaling spec Part 3)", () => {
  const cap = (id: string) => (id === "claude-agent" ? 80 : 100) // fiveHourCapFor
  const landing = (id: string, hoursLeft: number) => (id === "claude-agent" && hoursLeft > 3 ? 80 : 100) // L: claude's reserve releases to 100 in the last 3h
  const plans: Array<[number, number]> = [[5, 40], [3, 8], [1, 4], [0.25, 2]] // Q, Q5 — decreasing along the array
  const slotsOf = (id: string, used5h: number, usedW: number, hoursLeft: number, q: number, q5: number) => {
    const r = report({ [id]: cloud({ usedPct: usedW, burn: burnOf(q, q5), windows: [five(used5h, 5 * HOUR), weekly(usedW, hoursLeft * HOUR)] }) })
    return { slots: r.slots[id]!, pace: r.providers[id]! }
  }
  for (const id of ["claude-agent", "openai"]) {
    for (const used5h of [0, 40, 79, 80, 100]) {
      for (const usedW of [0, 40, 70, 85, 98, 100]) {
        for (const hoursLeft of [0.5, 2, 6, 24, 168]) {
          for (const [q, q5] of plans) {
            const { slots, pace } = slotsOf(id, used5h, usedW, hoursLeft, q, q5)
            const c5 = Math.floor(Math.max(0, cap(id) - used5h) / (q5 * 5)) // the grid's 5h window resets in 5h → T5 = 5
            const i2 = Math.floor(Math.max(0, landing(id, hoursLeft) - usedW) / (q * 0.5))
            const bufferBlocked = used5h >= cap(id)
            // I4: a paced, not-buffer-blocked provider is always within [1, 15]; a buffer block or
            // an unpaced provider gets 0
            if (pace.status === "paced" && !bufferBlocked) {
              expect(slots).toBeGreaterThanOrEqual(1)
              expect(slots).toBeLessThanOrEqual(15)
            } else {
              expect(slots).toBe(0)
            }
            // I1: never more than the 5-hour capacity can carry (or the floor of 1)
            expect(slots).toBeLessThanOrEqual(Math.max(1, c5))
            // I2: never more than the remaining weekly budget can fund over the ±30m floor
            expect(slots).toBeLessThanOrEqual(Math.max(1, i2))
            // I6: a buffer-blocked provider gets 0; conserve caps at 1
            if (bufferBlocked) expect(slots).toBe(0)
            else if (pace.status === "paced" && pace.mode === "conserve") expect(slots).toBeLessThanOrEqual(1)
          }
          // I5: plan monotonicity — for fixed readings, slots never decrease as Q or Q5 decrease
          const seq = plans.map(([q, q5]) => slotsOf(id, used5h, usedW, hoursLeft, q, q5).slots)
          for (let i = 1; i < seq.length; i++) expect(seq[i]!).toBeGreaterThanOrEqual(seq[i - 1]!)
        }
      }
    }
  }
})

test("landing simulation: the final day lands at the reset within the owner's tolerance (§A10)", () => {
  const RESET = AT + 24 * HOUR
  const STEP_MS = 10 * 60_000
  const STEP_H = STEP_MS / HOUR
  // openai over the final 24h, 5-hour window held at 0% with Q5 = 0.2 so C5 never binds. Each
  // step reads the slots and weekly mode the model advertises, then burns slots × qTrue × step
  // into `used`. qSet is the model's assumption (via `burn`), qTrue the actual burn, so a mismatch
  // stresses the feedback control.
  // Modelling choice (review finding, kept deliberately — the plan's harness specifies it):
  // conserve is modelled as "cloud burn stops". In production a conserve provider still gets 1
  // slot, so real burn during conserve is slightly higher and these landing bounds are the
  // optimistic ones; the A_W feedback and the 1-slot gate bound the real effect.
  const simulate = (startUsed: number, qTrue: number, qSet: number) => {
    const burn = burnOf(qSet, 0.2)
    let used = startUsed
    let exhaustedAt: number | undefined
    for (let at = RESET - 24 * HOUR; at <= RESET; at += STEP_MS) {
      const r = pacingReport(snap({ openai: cloud({ usedPct: used, burn, windows: [five(0, 5 * HOUR), weekly(used, 24 * HOUR)] }) }, { at }), baseOpts)
      const p = r.providers["openai"]!
      const weeklyMode = p.status === "paced" ? p.windows.find((w) => w.name === "weekly")?.mode : undefined
      if (weeklyMode !== "conserve") used = Math.min(100, used + r.slots["openai"]! * qTrue * STEP_H)
      if (used >= 100 && exhaustedAt === undefined) exhaustedAt = at
    }
    return { exhaustedAt, finalUsed: used }
  }
  const MIN = 60_000
  // A slow actual burn (qTrue 1.5 < qSet 3) from a high start: lands at the reset, exhausted in the last 30m.
  for (const start of [80, 65]) {
    const s = simulate(start, 1.5, 3)
    expect(s.finalUsed).toBeGreaterThanOrEqual(98) // every case: the budget is spent at the reset
    if (s.exhaustedAt !== undefined) {
      expect(s.exhaustedAt).toBeGreaterThanOrEqual(RESET - 30 * MIN) // not more than 30m early
      expect(s.exhaustedAt).toBeLessThanOrEqual(RESET)
    }
  }
  // A matched burn (qTrue = qSet = 3): single-slot granularity, exhausted no earlier than reset − 60m.
  const matched = simulate(80, 3, 3)
  expect(matched.finalUsed).toBeGreaterThanOrEqual(98)
  if (matched.exhaustedAt !== undefined) expect(matched.exhaustedAt).toBeGreaterThanOrEqual(RESET - 60 * MIN)
  // A fast actual burn (qTrue 6 > qSet 3) from a low start: no earlier than reset − 2h (§A10 granularity).
  const fast = simulate(50, 6, 3)
  expect(fast.finalUsed).toBeGreaterThanOrEqual(98)
  if (fast.exhaustedAt !== undefined) expect(fast.exhaustedAt).toBeGreaterThanOrEqual(RESET - 2 * HOUR)
  // A large plan (qSet = qTrue = 0.25) from 65: the small-Q landing is precise too — exhausted
  // within [reset − 30m, reset], or not before the reset with the budget spent (used ≥ 98).
  const large = simulate(65, 0.25, 0.25)
  expect(large.finalUsed).toBeGreaterThanOrEqual(98)
  if (large.exhaustedAt !== undefined) {
    expect(large.exhaustedAt).toBeGreaterThanOrEqual(RESET - 30 * MIN)
    expect(large.exhaustedAt).toBeLessThanOrEqual(RESET)
  }
  // A mis-measured plan (qSet 1.5, qTrue 3 — the model underestimates its burn): no earlier than
  // reset − 1h; the allowance formula's floor of 1 keeps feeding the window until it lands.
  const mis = simulate(80, 3, 1.5)
  expect(mis.finalUsed).toBeGreaterThanOrEqual(98)
  if (mis.exhaustedAt !== undefined) expect(mis.exhaustedAt).toBeGreaterThanOrEqual(RESET - HOUR)
})

test("5-hour simulation: a fresh window spends its room evenly and never hits the cap early (B1)", () => {
  // claude (cap 80), Q5 = 4, fresh 5h window, weekly Q tiny so A_W never binds: C5 = 4 (~16%/h)
  // while T5 ≥ 0.5, then the T5 floor of 0.5 shrinks C5. 5-minute steps, the baseline fed from the
  // simulation's own history. Hand-derived: 16%/h → 72% at reset − 30m, ≈76% at reset − 15m,
  // never 80 before the reset.
  const RESET = AT + 5 * HOUR
  const STEP_MS = 5 * 60_000
  const STEP_H = STEP_MS / HOUR
  const burn = { fiveHour: { pctPerSubagentH: 4, basisH: 24, backgroundPctH: 0, source: "measured" as const }, weekly: { pctPerSubagentH: 0.01, basisH: 24, backgroundPctH: 0, source: "measured" as const } }
  let used = 0
  let maxC5BeforeLastHalfHour = 0
  let usedAt15: number | undefined
  let hitCapEarly = false
  const history: Array<{ at: number; used: number }> = [] // the simulation's own reading history
  for (let at = AT; at <= RESET; at += STEP_MS) {
    // The board exposes the most recent reading at least 15 minutes old, same instance.
    const past = [...history].reverse().find((s) => at - s.at >= 15 * 60_000)
    const r = pacingReport(snap({ "claude-agent": cloud({ usedPct: used, burn, ...(past === undefined ? {} : { windowBaselines: { "5-hour": { usedPct: past.used, readAtMs: past.at, resetsAt: RESET } } }), windows: [five(used, 5 * HOUR), weekly(0, 5 * 24 * HOUR)] }) }, { at }), baseOpts)
    const slots = r.slots["claude-agent"]!
    if (RESET - at > 30 * 60_000) maxC5BeforeLastHalfHour = Math.max(maxC5BeforeLastHalfHour, slots)
    if (used >= 80 && at < RESET - 30 * 60_000) hitCapEarly = true
    if (Math.abs(RESET - at - 15 * 60_000) < STEP_MS / 2) usedAt15 = used
    history.push({ at, used })
    used = Math.min(80, used + slots * 4 * STEP_H) // the actual burn: Q5_true = 4, matched
  }
  expect(maxC5BeforeLastHalfHour).toBe(4) // C5 stays 4 (~16%/h) until the last half hour
  // ≈76% at reset − 15m: the continuous ideal is 76 (16%/h × 4.75h), the discrete reading at this
  // step is 75 (T5 floors at 0.5, so the last half hour spends slower than 16%/h), and floor
  // quantization loses up to 1/3 per rounded-down step — the band covers it (observed 74.67).
  expect(usedAt15).toBeGreaterThanOrEqual(74)
  expect(usedAt15).toBeLessThanOrEqual(77)
  expect(hitCapEarly).toBe(false) // the cap is not reached before reset − 30m
  expect(used).toBeLessThanOrEqual(80) // and never beyond it
})

test("tiers name choose() destinations; overflow is never recommended", () => {
  const opts = parseOptions({
    tiers: {
      junior: { models: ["basalt/q"] },
      rich: { models: [{ model: "openrouter/x", overflow: true }], fallback: [], requireLocal: false },
    },
  }).options
  const s = snap({ basalt: { kind: "local", state: "ok", hasLogin: true, running: 0, detail: "" }, openrouter: cloud({ usedPct: 0 }) }, {})
  const r = pacingReport(s, opts)
  expect(r.tiers.find((t) => t.tier === "junior")!.destination).toBe("basalt/q")
  const rich = r.tiers.find((t) => t.tier === "rich")!
  // openrouter entry is not eligible (spend unknown) → the tier refuses; nothing recommends it.
  expect(rich.destination).toContain("refuses")
  expect(pacingText(r, s)).not.toContain("openrouter/x")
})

// ---- text ----

test("CONSERVE defers optional cloud-bound work only; local lanes keep running", () => {
  const s = snap({
    openai: cloud({ usedPct: 85, windows: [weekly(85, 6 * DAY)] }),
    basalt: { kind: "local", state: "ok", hasLogin: true, running: 0, detail: "" },
  })
  const text = pacingText(pacingReport(s, baseOpts), s)
  expect(text).toContain("PACE: CONSERVE")
  expect(text).toContain("Defer optional cloud-bound work while the CONSERVE pace holds")
  expect(text).toContain("local lanes keep running")
  expect(text).not.toContain("Defer optional work while") // the unscoped phrasing read as "stop"
})

test("pacingText contains the PACE header, one line per provider, and the concurrency line", () => {
  const s = snap({
    "claude-agent": cloud({ state: "exhausted", detail: "quota error 429", windows: [five(40, HOUR)] }),
    openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 3 * DAY)] }),
    basalt: { kind: "local", state: "ok", hasLogin: true, running: 0, detail: "" },
  })
  const r = pacingReport(s, baseOpts)
  const text = pacingText(r, s)
  expect(text).toContain("PACE:")
  expect(text).toContain("claude-agent:")
  expect(text).toContain("openai:")
  expect(text).toContain("Cloud-bound work:")
  expect(text).toContain("Recheck")
  expect(text).not.toContain("basalt:") // local providers are not consumption lines
})

// ---- off-hours: the machine is off 23:00-08:00 (docs/superpowers/specs/2026-12-24-off-hours-design.md) ----

const nightOpts = parseOptions({ offHours: "23:00-08:00", tiers: {} }).options
/** Local time in December 2026; the 29th is a Tuesday. */
const local = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime()
const TUE_3 = local(29, 3) // Claude's real weekly reset: Tue 03:00, last usable Mon 23:00
const weeklyTo = (usedPct: number, resetsAt: number): UsageWindow => ({ name: "weekly", usedPct, resetsAt, lengthMs: WEEK })
const fiveTo = (usedPct: number, resetsAt: number): UsageWindow => ({ name: "5-hour", usedPct, resetsAt, lengthMs: 5 * HOUR })
const nightly = (id: string, st: Partial<ProviderState>, at: number, opts: Options = nightOpts) =>
  pacingReport(snap({ [id]: cloud({ readAtMs: at, ...st }) }, { at }), opts)
const weeklyOf = (r: PacingReport, id: string) => {
  const p = r.providers[id]!
  return p.status === "paced" ? p.windows.find((w) => w.name === "weekly")! : fail()
}

test("off-hours: the weekly target is flat overnight, 80 a day before the last usable hour and 100 there", () => {
  const target = (at: number) => weeklyOf(nightly("openai", { windows: [weeklyTo(0, TUE_3)] }, at), "openai").targetPct
  expect(target(local(24, 23))).toBeCloseTo(target(local(25, 8)), 9)
  expect(target(local(25, 3))).toBeCloseTo(target(local(25, 8)), 9)
  expect(target(local(27, 23))).toBeCloseTo(80, 9)
  expect(target(local(28, 8))).toBeCloseTo(80, 9)
  expect(target(local(28, 15, 30))).toBeCloseTo(90, 9) // half of the final day's 15 hours
  expect(target(local(28, 23))).toBe(100)
  expect(target(local(29, 1))).toBe(100)
  // Mid-ramp: S = Tue 22nd 03:00; 5 active days and 15 h to Sun 27th 23:00 = 90 active hours.
  expect(target(local(24, 8))).toBeCloseTo((80 * 30) / 90, 9)
})

test("off-hours: daysLeft and burst follow the last usable hour, not the reset", () => {
  const w = (at: number) => weeklyOf(nightly("openai", { windows: [weeklyTo(50, TUE_3)] }, at), "openai")
  expect(w(local(27, 22)).daysLeft).toBe(2)
  expect(w(local(27, 22)).mode).toBe("normal")
  expect(w(local(27, 23, 30)).daysLeft).toBe(1) // 27.5 h to the reset, but the last day has begun
  expect(w(local(27, 23, 30)).mode).toBe("burst")
  expect(w(local(28, 8)).daysLeft).toBe(1)
  expect(w(local(28, 8)).mode).toBe("burst")
})

test("off-hours: claude's reserve releases in the last 3 usable hours, not at 00:00 with the machine off", () => {
  // Q = 1 and a tiny Q5, so the weekly allowance alone sets the slots; 79% used, landing limit 80.
  const slots = (at: number, opts: Options) =>
    nightly("claude-agent", { usedPct: 79, burn: burnOf(1, 0.2), windows: [fiveTo(0, at + 5 * HOUR), weeklyTo(79, TUE_3)] }, at, opts).slots["claude-agent"]
  expect(slots(local(28, 19, 59), nightOpts)).toBe(1) // (80 − 79) / 1
  expect(slots(local(28, 20), nightOpts)).toBeGreaterThan(10)
  expect(slots(local(28, 20), baseOpts)).toBe(1) // today: still 7 hours to the reset
})

test("off-hours: a 5-hour window that runs into the night spends its room in the hours left", () => {
  // claude cap 80, Q5 = 20, fresh window 22:20-03:20: 40 usable minutes → floor(80 / (20 × 2/3)) = 6; on the wall clock 0 → 1.
  const at = local(28, 22, 20)
  const st = { usedPct: 0, burn: burnOf(0.01, 20), windows: [fiveTo(0, local(29, 3, 20)), weeklyTo(0, TUE_3)] }
  expect(nightly("claude-agent", st, at).slots["claude-agent"]).toBe(6)
  expect(nightly("claude-agent", st, at, baseOpts).slots["claude-agent"]).toBe(1)
  // Without an active window one would start now: at 21:00 only 2 of its 5 hours are usable → floor(80 / 40) = 2.
  const none = { usedPct: 0, burn: burnOf(0.01, 20), windows: [weeklyTo(0, TUE_3)] }
  expect(nightly("claude-agent", none, local(28, 21)).slots["claude-agent"]).toBe(2)
})

test("off-hours: the 5-hour projection looks no further than the usable hours", () => {
  // 40% at 21:00 rising 20%/h, reset 01:00: 4 h → 110 (conserve); only 2 h are usable → 70.
  const at = local(24, 21)
  const st = { usedPct: 40, windows: [fiveTo(40, local(25, 1))], windowBaselines: { "5-hour": { usedPct: 30, readAtMs: at - HOUR / 2, resetsAt: local(25, 1) } } }
  const mode = (opts: Options) => { const p = nightly("openai", st, at, opts).providers["openai"]!; return p.status === "paced" ? p.mode : fail() }
  expect(mode(baseOpts)).toBe("conserve")
  expect(mode(nightOpts)).toBe("normal")
})

test("off-hours: late work is paced as before, never blocked and never handed the whole window at once", () => {
  // 23:30, window 22:20-03:20: the machine is evidently on, so C5 uses the 3h50 to the reset: floor(80 / (4 × 3.83)) = 5.
  const at = local(24, 23, 30)
  const st = (weeklyUsed: number) => ({ usedPct: weeklyUsed, burn: burnOf(0.01, 4), windows: [fiveTo(0, local(25, 3, 20)), weeklyTo(weeklyUsed, TUE_3)] })
  expect(nightly("claude-agent", st(0), at).slots["claude-agent"]).toBe(5)
  for (const used of [0, 20, 40, 60, 79]) {
    for (let h = 0; h <= 9; h += 0.25) {
      expect(nightly("claude-agent", st(used), local(24, 23) + h * HOUR).slots["claude-agent"]).toBeGreaterThanOrEqual(1)
    }
  }
})

test("off-hours simulation: a week with the nights off lands at the last usable hour", () => {
  // openai (landing 100), resetting Tue 03:00. 10-minute steps, burning only while the machine is on.
  const STEP = 10 * 60_000
  const simulate = (q: number) => {
    let used = 0
    let exhaustedAt: number | undefined
    for (let at = local(22, 8); at < local(28, 23); at += STEP) {
      const h = new Date(at).getHours()
      if (h >= 23 || h < 8) continue
      const r = nightly("openai", { usedPct: used, burn: burnOf(q, 0.2), windows: [fiveTo(0, at + 5 * HOUR), weeklyTo(used, TUE_3)] }, at)
      if (weeklyOf(r, "openai").mode !== "conserve") used = Math.min(100, used + r.slots["openai"]! * q * (STEP / HOUR))
      if (used >= 100 && exhaustedAt === undefined) exhaustedAt = at
    }
    return { used, exhaustedAt }
  }
  for (const q of [0.25, 1, 3]) {
    const s = simulate(q)
    expect(s.used).toBeGreaterThanOrEqual(98)
    if (s.exhaustedAt !== undefined) expect(s.exhaustedAt).toBeGreaterThanOrEqual(local(28, 22))
  }
})

test("off-hours: between the last usable hour and the reset, late work spends the rest over the real time left", () => {
  // Tue 00:30, reset 03:00, 90% used, Q = 2: over the next hour floor(10 / (2 × 1)) = 5, not 10 on the half-hour floor.
  const at = local(29, 0, 30)
  const r = nightly("openai", { usedPct: 90, burn: burnOf(2, 0.2), windows: [fiveTo(0, at + 5 * HOUR), weeklyTo(90, TUE_3)] }, at)
  expect(r.slots["openai"]).toBe(5)
})

test("off-hours: the 5-hour projection during late work looks to the real reset", () => {
  // 40% at 23:30 rising 20%/h, reset 03:30: 4 h → over 100.
  const at = local(24, 23, 30)
  const st = { usedPct: 40, windows: [fiveTo(40, local(25, 3, 30))], windowBaselines: { "5-hour": { usedPct: 30, readAtMs: at - HOUR / 2, resetsAt: local(25, 3, 30) } } }
  const p = nightly("openai", st, at).providers["openai"]!
  expect(p.status === "paced" && p.mode).toBe("conserve")
})
