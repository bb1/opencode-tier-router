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

test("final day with remaining capacity is burst", () => {
  const p = report({ openai: cloud({ usedPct: 95, windows: [weekly(95, 12 * HOUR)] }) }).providers["openai"]!
  expect(p.status === "paced" && p.windows[0]!.mode).toBe("burst") // target 90, used 95 = target+5 → normal → final day → burst
  const over = report({ openai: cloud({ usedPct: 96, windows: [weekly(96, 12 * HOUR)] }) }).providers["openai"]!
  expect(over.status === "paced" && over.windows[0]!.mode).toBe("conserve") // over target+5 on the final day stays conserve
  const spent = report({ openai: cloud({ usedPct: 100, windows: [weekly(100, 12 * HOUR)] }) }).providers["openai"]!
  expect(spent.status === "paced" && spent.windows[0]!.mode).not.toBe("burst")
})

test("5-hour at 80 is conserve; 79 is normal (buffered providers)", () => {
  const at80 = report({ "claude-agent": cloud({ usedPct: 80, windows: [five(80, 2 * HOUR)] }) }).providers["claude-agent"]!
  expect(at80.status === "paced" && at80.windows[0]!.mode).toBe("conserve")
  const at79 = report({ "claude-agent": cloud({ usedPct: 79, windows: [five(79, 2 * HOUR)] }) }).providers["claude-agent"]!
  expect(at79.status === "paced" && at79.windows[0]!.mode).toBe("normal")
})

test("the 5-hour conserve threshold is 100 for openai and 80 for everyone else (claude included)", () => {
  const modeOf = (id: string, pct: number) => {
    const pr = report({ [id]: cloud({ usedPct: pct, windows: [five(pct, 2 * HOUR)] }) }).providers[id]!
    return pr.status === "paced" ? pr.windows[0]!.mode : "none"
  }
  expect(modeOf("claude-agent", 79)).toBe("normal") // 79 < 80
  expect(modeOf("claude-agent", 80)).toBe("conserve") // 80 >= 80
  expect(modeOf("openai", 99)).toBe("normal") // 99 < 100: OAI spends its full window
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

test("slots: a tight 5-hour provider gets 1 even with an empty weekly", () => {
  // claude-agent: 5h 80% (cap 80 → room5h 0) → room 0 → base 1; weekly reset far off → no boost
  const r = report({ "claude-agent": cloud({ usedPct: 80, windows: [five(80, 2 * HOUR), weekly(52, 5 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(1)
})

test("slots: a healthy claude gets 3 (5h 33 cap 80, weekly 62, mid-week)", () => {
  const r = report({ "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(3) // room = min(47, 38) = 38 → ceil(38/13) = 3; no boost
})

test("slots: a behind-schedule provider near the weekly reset approaches the cap", () => {
  // final day: weekly target ≈ 95, used 70 → deficit 25; 6h left; boost drives it to the cap
  const r = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(r.slots["claude-agent"]!).toBeGreaterThanOrEqual(10)
  expect(r.slots["claude-agent"]!).toBeLessThanOrEqual(15)
})

test("slots: an empty provider gets a base (7 buffered, 8 for openai), 0 for a blocked one", () => {
  const buffered = report({ "claude-agent": cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(buffered.slots["claude-agent"]).toBe(7) // room = min(80, 100) = 80 → ceil(80/13) = 7
  const oai = report({ openai: cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(oai.slots["openai"]).toBe(8) // room = min(100, 100) = 100 → ceil(100/13) = 8
  const blocked = report({ "claude-agent": cloud({ state: "exhausted", windows: [five(99, HOUR)] }) })
  expect(blocked.slots["claude-agent"]).toBe(0)
})

test("slots: the final-burst release (last 3 hrs of the weekly window) drives a behind provider to the cap", () => {
  // 2h to the weekly reset (inside the 3-hour release): the weekly target is 100, the deficit is
  // large, and the catch-up boost takes the provider to the 15 ceiling — spend it all before reset.
  const r = report({ "claude-agent": cloud({ usedPct: 60, windows: [five(40, 2 * HOUR), weekly(60, 2 * HOUR)] }) })
  expect(r.slots["claude-agent"]).toBe(15)
})

test("cloudSlotsTotal sums the per-provider slots, capped at 15", () => {
  const r = report({
    "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }), // 3
    openai: cloud({ usedPct: 10, windows: [five(10, 2 * HOUR), weekly(10, 5 * DAY)] }), // room min(90,90)=90 → ceil(90/13)=7
  })
  expect(r.slots["claude-agent"]).toBe(3)
  expect(r.cloudSlotsTotal).toBe(10) // 3 + 7, under the cap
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
