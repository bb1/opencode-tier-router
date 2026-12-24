import { expect, test } from "bun:test"
import { activeMs, addActive, lastUsable, windDownLine } from "../src/offhours.ts"

const H = 3_600_000
const MIN = 60_000
const NIGHT = "23:00-08:00"
/** Local time in December 2026 (the 28th is a Monday). */
const at = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime()

test("activeMs: without off-hours it is the wall clock, never negative", () => {
  expect(activeMs(at(28, 20), at(29, 3), undefined)).toBe(7 * H)
  expect(activeMs(at(29, 3), at(28, 20), undefined)).toBe(0)
  expect(activeMs(at(29, 3), at(28, 20), NIGHT)).toBe(0)
})

test("activeMs: a midnight-crossing window is left out, whole or in part", () => {
  expect(activeMs(at(28, 22, 20), at(29, 3, 20), NIGHT)).toBe(40 * MIN)
  expect(activeMs(at(28, 8), at(29, 8), NIGHT)).toBe(15 * H)
  expect(activeMs(at(28, 0), at(28, 9), NIGHT)).toBe(1 * H) // the window that began the evening before
  expect(activeMs(at(29, 0), at(29, 5), NIGHT)).toBe(0)
  expect(activeMs(at(22, 3), at(29, 3), NIGHT)).toBe(7 * 15 * H)
})

test("activeMs: a daytime window is left out too", () => {
  expect(activeMs(at(28, 8), at(28, 20), "12:00-14:00")).toBe(10 * H)
})

test("activeMs: the window containing awakeAt counts as on, the other nights do not", () => {
  expect(activeMs(at(28, 23, 30), at(29, 3, 20), NIGHT, at(28, 23, 30))).toBe(3 * H + 50 * MIN)
  expect(activeMs(at(28, 22), at(30, 8), NIGHT, at(29, 1))).toBe((1 + 9 + 15) * H)
  expect(activeMs(at(28, 22, 20), at(29, 3, 20), NIGHT, at(28, 22, 30))).toBe(40 * MIN) // awake outside: no effect
})

test("activeMs: clock-change nights are 8 or 10 hours long, never miscounted", () => {
  // Compared with the wall clock, so it holds in any zone the tests run in.
  for (const [y, mo, d] of [[2027, 2, 27], [2026, 9, 24]] as const) {
    const from = new Date(y, mo, d, 12).getTime()
    const to = new Date(y, mo, d + 1, 12).getTime()
    const night = new Date(y, mo, d + 1, 8).getTime() - new Date(y, mo, d, 23).getTime()
    expect(activeMs(from, to, NIGHT)).toBe(to - from - night)
  }
})

test("addActive: skips the nights and inverts activeMs", () => {
  expect(addActive(at(28, 22), 30 * MIN, NIGHT)).toBe(at(28, 22, 30))
  expect(addActive(at(28, 22), 2 * H, NIGHT)).toBe(at(29, 9))
  expect(addActive(at(28, 22), 1 * H, NIGHT)).toBe(at(28, 23)) // exactly the last hour: tonight, not tomorrow
  expect(addActive(at(29, 2), 1 * H, NIGHT)).toBe(at(29, 9))
  expect(addActive(at(29, 2), 1 * H, NIGHT, at(29, 2))).toBe(at(29, 3))
  expect(addActive(at(28, 22), 2 * H, undefined)).toBe(at(29, 0))
  for (const h of [0.5, 7, 40, 100]) {
    const end = addActive(at(28, 9, 15), h * H, NIGHT)
    expect(activeMs(at(28, 9, 15), end, NIGHT)).toBe(h * H)
  }
})

test("addActive: a huge amount answers at once, far in the future", () => {
  const t0 = performance.now()
  expect(addActive(at(28, 9), 1e15, NIGHT)).toBeGreaterThan(at(28, 9) + 365 * 24 * H)
  expect(addActive(at(28, 9), Infinity, NIGHT)).toBe(Infinity)
  expect(performance.now() - t0).toBeLessThan(50)
})

test("lastUsable: a reset inside the off-hours, or at either end, is last usable when they start", () => {
  expect(lastUsable(at(29, 3), NIGHT)).toBe(at(28, 23))
  expect(lastUsable(at(28, 23, 30), NIGHT)).toBe(at(28, 23))
  expect(lastUsable(at(29, 8), NIGHT)).toBe(at(28, 23))
  expect(lastUsable(at(28, 23), NIGHT)).toBe(at(28, 23))
  expect(lastUsable(at(29, 8, 1), NIGHT)).toBe(at(29, 8, 1))
  expect(lastUsable(at(29, 3), undefined)).toBe(at(29, 3))
})

test("windDownLine: from an hour before the off-hours, and during them", () => {
  expect(windDownLine(at(28, 21, 59), NIGHT)).toBeUndefined()
  expect(windDownLine(at(28, 22), NIGHT)).toContain("Off-hours start at 23:00")
  expect(windDownLine(at(28, 22), NIGHT)).toContain("08:00")
  expect(windDownLine(at(28, 23), NIGHT)).toContain("Off-hours since 23:00")
  expect(windDownLine(at(29, 2), NIGHT)).toContain("Off-hours since 23:00")
  expect(windDownLine(at(29, 8), NIGHT)).toBeUndefined()
  expect(windDownLine(at(28, 22), undefined)).toBeUndefined()
})

test("activeMs: a reset absurdly far away answers at once", () => {
  const t0 = performance.now()
  expect(activeMs(at(28, 9), at(28, 9) * 1000, NIGHT)).toBeGreaterThan(365 * 24 * H)
  expect(performance.now() - t0).toBeLessThan(50)
})

test("windows with an end in the hour a clock change skips never overlap or invert", () => {
  // In whatever zone the tests run (bun defaults to UTC; use TZ=Europe/Berlin): 2027's days, one by one, for windows ending or starting between 02:00 and 03:00.
  for (const off of ["03:00-02:30", "02:30-03:00", "02:30-02:00", "23:00-02:30"]) {
    for (let d = 0; d < 365; d++) {
      const a = new Date(2027, 0, 1 + d, 12).getTime()
      const b = new Date(2027, 0, 2 + d, 12).getTime()
      let minutes = 0 // counted half hour by half hour
      for (let t = a; t < b; t += 30 * MIN) if (lastUsable(t + 1, off) === t + 1) minutes += 30
      expect(activeMs(a, b, off)).toBe(minutes * MIN)
    }
  }
  const bad = "02:30-03:00" // on the spring night in Berlin this half hour does not exist
  if (Intl.DateTimeFormat().resolvedOptions().timeZone === "Europe/Berlin") {
    expect(activeMs(new Date(2027, 2, 28, 0).getTime(), new Date(2027, 2, 28, 12).getTime(), bad)).toBe(11 * H)
  }
})

test("windDownLine: a window shorter than an hour is announced until it starts", () => {
  for (const m of [35, 59]) expect(windDownLine(at(28, 11, m), "12:00-12:30")).toContain("Off-hours start at 12:00")
  expect(windDownLine(at(28, 10, 59), "12:00-12:30")).toBeUndefined()
})
