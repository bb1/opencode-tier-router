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

test("projection from a previous reading flags exhaustion before reset", () => {
  // 50% two hours ago, 80% now, reset in 2h → 15%/h → 110% projected: conserve.
  const projected = report({
    openai: cloud({ usedPct: 80, readAtMs: AT, prev: { usedPct: 50, readAtMs: AT - 2 * HOUR }, windows: [five(80, 2 * HOUR)] }),
  }).providers["openai"]!
  expect(projected.status === "paced" && projected.windows[0]!.mode).toBe("conserve")
  // 70% → 75% now, reset in 2h → 2.5%/h → 90% projected: normal.
  const fine = report({
    openai: cloud({ usedPct: 75, readAtMs: AT, prev: { usedPct: 70, readAtMs: AT - 2 * HOUR }, windows: [five(75, 2 * HOUR)] }),
  }).providers["openai"]!
  expect(fine.status === "paced" && fine.windows[0]!.mode).toBe("normal")
  // no previous reading: no projection, 79% stays normal.
  const noPrev = report({ openai: cloud({ usedPct: 79, windows: [five(79, 2 * HOUR)] }) }).providers["openai"]!
  expect(noPrev.status === "paced" && noPrev.windows[0]!.mode).toBe("normal")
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

// Slots = min(weekly landing demand, 5-hour absorption), floored at 1 and capped at 15 — see
// docs/superpowers/specs/2026-12-21-burst-pacing-design.md. The burn factor Q is seeded at 3.

test("slots: a tight 5-hour provider gets 1 even with an empty weekly", () => {
  // claude-agent: 5h 80% (cap 80 → absorb 0) → floor 1; the weekly is far under its own curve too
  const r = report({ "claude-agent": cloud({ usedPct: 80, windows: [five(80, 2 * HOUR), weekly(52, 5 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(1)
})

test("slots: an on-curve claude mid-week gets what the curve needs (1)", () => {
  const r = report({ "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(1) // need = (69.4 − 62)/5 = 1.49 → ceil(1.49/3) = 1; absorb 4
})

test("slots: a behind provider near the reset is bounded by absorption, not raced to the cap", () => {
  // final day, 6h left, weekly 70: openai's landing needs 2 (absorb 5); claude's reserve (L=80) needs 1
  const oai = report({ openai: cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(2)
  const cl = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(1)
})

test("slots: an empty provider at week start gets 1 (the curve needs only the slope), 0 for a blocked one", () => {
  const buffered = report({ "claude-agent": cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(buffered.slots["claude-agent"]).toBe(1) // need = ramp slope 0.56/h → ceil(0.56/3) = 1
  const oai = report({ openai: cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(oai.slots["openai"]).toBe(1)
  const blocked = report({ "claude-agent": cloud({ state: "exhausted", windows: [five(99, HOUR)] }) })
  expect(blocked.slots["claude-agent"]).toBe(0)
})

test("cloudSlotsTotal sums the per-provider slots, capped at 15", () => {
  const r = report({
    "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }), // 1
    openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 5 * DAY)] }), // need 3.88/h → ceil(3.88/3) = 2
  })
  expect(r.slots["claude-agent"]).toBe(1)
  expect(r.cloudSlotsTotal).toBe(3) // 1 + 2, under the cap
})

// ---- absorption bounds and guards (burst-pacing design §A3, §A8) ----

test("slots I1 (5-hour absorption): a 2h-out behind provider is capped by its 5-hour room, not its demand", () => {
  // openai 5h 40 (absorb ceil(60/13)=5), weekly 60 @2h → demand 7, absorb 5 → 5 (the old formula said 15)
  const oai = report({ openai: cloud({ usedPct: 60, windows: [five(40, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(5)
  // claude 5h 75 (absorb ceil(5/13)=1), weekly 60 @2h → demand 4, absorb 1 → 1
  const cl = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(75, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(1)
})

test("slots I2 (weekly absorption): demand never exceeds what the remaining weekly budget can fund", () => {
  // openai 5h 10, weekly 98 @2h → only 2 points left → need 1/h → 1
  const r = report({ openai: cloud({ usedPct: 98, windows: [five(10, 2 * HOUR), weekly(98, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(1)
})

test("slots: the horizon floors at 30 minutes, capping the end-of-window burst", () => {
  // openai 5h 10, weekly 97 @20min → h floored at 0.5 → need 6/h → 2 (without the floor it would be 3)
  const r = report({ openai: cloud({ usedPct: 97, windows: [five(10, 20 * 60_000), weekly(97, 20 * 60_000)] }) })
  expect(r.slots["openai"]).toBe(2)
})

test("slots I3 (no cliffs): equal slots either side of the old 24h and 3h marks", () => {
  const at = (weeklyUsed: number, resetsInMs: number) =>
    report({ openai: cloud({ usedPct: weeklyUsed, windows: [five(10, 2 * HOUR), weekly(weeklyUsed, resetsInMs)] }) }).slots["openai"]
  // straddle the old 24h boost mark: weekly 70 → 1 at 24h05m and 23h55m (the old formula gave 3 and 7)
  expect(at(70, 24 * HOUR + 5 * 60_000)).toBe(1)
  expect(at(70, 24 * HOUR - 5 * 60_000)).toBe(1)
  // straddle the old 3h release mark: weekly 85 → 2 at 3h05m and 2h55m
  expect(at(85, 3 * HOUR + 5 * 60_000)).toBe(2)
  expect(at(85, 3 * HOUR - 5 * 60_000)).toBe(2)
})

test("slots: Claude's general slots pace to the 80 reserve; openai to 100", () => {
  // 10h out, weekly 70: claude's landing limit is 80 → need (80−70)/5 = 2 → 1; openai's is 100 → 2
  const cl = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(10, 2 * HOUR), weekly(70, 10 * HOUR)] }) })
  expect(cl.slots["claude-agent"]).toBe(1)
  const oai = report({ openai: cloud({ usedPct: 70, windows: [five(10, 2 * HOUR), weekly(70, 10 * HOUR)] }) })
  expect(oai.slots["openai"]).toBe(2)
  // claude already above its 80 landing limit → need 0 → floor 1
  const over = report({ "claude-agent": cloud({ usedPct: 82, windows: [five(10, 2 * HOUR), weekly(82, 10 * HOUR)] }) })
  expect(over.slots["claude-agent"]).toBe(1)
})

test("slots: Claude's reserve releases in the last 3 hours — aims at 100 inside the frame, never before it", () => {
  // Owner 2026-12-21: "even with Claude I'll allow exhausting the consumption to 100% within the last
  // 3 hours. But we should not aim towards this before that frame."
  // Before the frame (3h05m out): L stays 80 → need (80−60)/3.083 = 6.49/h → ceil(6.49/3) = 3
  const before = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(0, 5 * HOUR), weekly(60, 3 * HOUR + 5 * 60_000)] }) })
  expect(before.slots["claude-agent"]).toBe(3)
  // At the boundary (3h00m out, inclusive): L releases to 100 → need (100−60)/3 = 13.33/h → ceil(13.33/3) = 5
  const atFrame = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(0, 5 * HOUR), weekly(60, 3 * HOUR)] }) })
  expect(atFrame.slots["claude-agent"]).toBe(5)
  // Inside the frame (2h55m out): need (100−60)/2.917 = 13.71/h → 5
  const inside = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(0, 5 * HOUR), weekly(60, 3 * HOUR - 5 * 60_000)] }) })
  expect(inside.slots["claude-agent"]).toBe(5)
  // Inside the frame and past the reserve: 85 used, 2h out → need (100−85)/2 = 7.5/h → 3 (the old formula floored at 1)
  const past = report({ "claude-agent": cloud({ usedPct: 85, windows: [five(0, 5 * HOUR), weekly(85, 2 * HOUR)] }) })
  expect(past.slots["claude-agent"]).toBe(3)
  // The absorption ceiling still binds inside the frame: 5h at 79 → absorb ceil(1/13) = 1
  const capped = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(79, 5 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(capped.slots["claude-agent"]).toBe(1)
})

test("slots: a contradicted (recovery unverified) provider never accelerates", () => {
  const r = report({ openai: cloud({ usedPct: 60, contradiction: { sinceMs: AT - HOUR, usedPct: 40 }, windows: [five(10, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(1) // without the contradiction this state demands 7
})

test("slots: the paid overflow provider is never a consumption target", () => {
  // openrouter is the default overflow provider (options.ts): paid, so never paced for consumption
  const r = report({ openrouter: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 2 * DAY)] }) })
  expect(r.slots["openrouter"]).toBe(0)
})

test("slots: an expired weekly reading (reset already past) floors at 1, never accelerates", () => {
  const r = report({ openai: cloud({ usedPct: 60, windows: [five(10, 2 * HOUR), weekly(60, -60_000)] }) })
  expect(r.slots["openai"]).toBe(1)
})

test("slots: a 5-hour-only provider keeps today's absorption behaviour", () => {
  // openai with only a 5-hour window at 10% → absorb ceil(90/13) = 7 (no weekly to pace against)
  const r = report({ openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR)] }) })
  expect(r.slots["openai"]).toBe(7)
})

test("cloudSlotsTotal reaches the 15 cap with claude + openai at the reset", () => {
  // 1h out, both empty: claude absorb 7 + openai absorb 8 = 15
  const r = report({
    "claude-agent": cloud({ usedPct: 0, windows: [five(0, 2 * HOUR), weekly(0, 1 * HOUR)] }),
    openai: cloud({ usedPct: 0, windows: [five(0, 2 * HOUR), weekly(0, 1 * HOUR)] }),
  })
  expect(r.slots["claude-agent"]).toBe(7)
  expect(r.slots["openai"]).toBe(8)
  expect(r.cloudSlotsTotal).toBe(15)
})

test("slots invariants I1/I2/I4 hold over a grid of states (burst-pacing design §A3)", () => {
  const cap = (id: string) => (id === "openai" ? 100 : 80) // fiveHourCapFor
  const landing = (id: string, hoursLeft: number) => (id === "openai" ? 100 : hoursLeft <= 3 ? 100 : 80) // L: claude's reserve releases to 100 in the last 3h (owner 2026-12-21)
  const Q = 3
  for (const id of ["claude-agent", "openai"]) {
    for (const used5h of [0, 40, 79, 80, 100]) {
      for (const usedW of [0, 40, 70, 85, 98, 100]) {
        for (const hoursLeft of [0.5, 2, 6, 24, 168]) {
          const r = report({ [id]: cloud({ usedPct: usedW, windows: [five(used5h, 5 * HOUR), weekly(usedW, hoursLeft * HOUR)] }) })
          const slots = r.slots[id]!
          const absorb = Math.ceil(Math.max(0, cap(id) - used5h) / 13)
          // I4: a paced, non-overflow provider is always within [1, 15]
          expect(slots).toBeGreaterThanOrEqual(1)
          expect(slots).toBeLessThanOrEqual(15)
          // I1: never more than the 5-hour window can absorb (or the floor of 1)
          expect(slots).toBeLessThanOrEqual(Math.max(1, absorb))
          // I2: never more than the remaining weekly budget can fund over the ±30m floor
          expect(slots).toBeLessThanOrEqual(Math.max(1, Math.ceil((landing(id, hoursLeft) - usedW) / (Q * 0.5))))
        }
      }
    }
  }
})

test("landing simulation: the final day lands at the reset within the owner's tolerance (§A10)", () => {
  const RESET = AT + 24 * HOUR
  const STEP_MS = 10 * 60_000
  const STEP_H = STEP_MS / HOUR
  // openai over the final 24h, 5-hour window held at 0% (not binding). Each step reads the slots and
  // weekly mode the model advertises, then burns slots × Q_true × step into `used`. Q (the model's
  // assumption) is 3; Q_true is the actual burn, so a mismatch stresses the feedback control.
  const simulate = (startUsed: number, qTrue: number) => {
    let used = startUsed
    let exhaustedAt: number | undefined
    for (let at = RESET - 24 * HOUR; at <= RESET; at += STEP_MS) {
      const r = pacingReport(snap({ openai: cloud({ usedPct: used, windows: [five(0, 5 * HOUR), weekly(used, 24 * HOUR)] }) }, { at }), baseOpts)
      const p = r.providers["openai"]!
      const weeklyMode = p.status === "paced" ? p.windows.find((w) => w.name === "weekly")?.mode : undefined
      if (weeklyMode !== "conserve") used = Math.min(100, used + r.slots["openai"]! * qTrue * STEP_H)
      if (used >= 100 && exhaustedAt === undefined) exhaustedAt = at
    }
    return { exhaustedAt, finalUsed: used }
  }
  const MIN = 60_000
  // A slow actual burn (Q_true 1.5 < Q 3) from a high start: lands at the reset, exhausted in the last 30m.
  for (const start of [80, 65]) {
    const s = simulate(start, 1.5)
    expect(s.finalUsed).toBeGreaterThanOrEqual(98) // every case: the budget is spent at the reset
    if (s.exhaustedAt !== undefined) {
      expect(s.exhaustedAt).toBeGreaterThanOrEqual(RESET - 30 * MIN) // not more than 30m early
      expect(s.exhaustedAt).toBeLessThanOrEqual(RESET)
    }
  }
  // A matched burn (Q_true = Q = 3): single-slot granularity, exhausted no earlier than reset − 60m.
  const matched = simulate(80, 3)
  expect(matched.finalUsed).toBeGreaterThanOrEqual(98)
  if (matched.exhaustedAt !== undefined) expect(matched.exhaustedAt).toBeGreaterThanOrEqual(RESET - 60 * MIN)
  // A fast actual burn (Q_true 6 > Q 3) from a low start: no earlier than reset − 2h (§A10 granularity).
  const fast = simulate(50, 6)
  expect(fast.finalUsed).toBeGreaterThanOrEqual(98)
  if (fast.exhaustedAt !== undefined) expect(fast.exhaustedAt).toBeGreaterThanOrEqual(RESET - 2 * HOUR)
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
