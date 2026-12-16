import { expect, test } from "bun:test"
import { parseQuietHours, quietWindow } from "../src/quiet.ts"

/** Epoch ms for a local wall-clock time (the runner's own timezone, like the plugin reads it). */
const at = (year: number, month: number, day: number, hh: number, min: number): number =>
  new Date(year, month - 1, day, hh, min, 0, 0).getTime()

const WINDOW = { "corridor-inference": "22:50-01:00" }

test("a midnight-crossing window: inside at 22:50, 23:30 and 00:30; outside at 22:49 and 01:00", () => {
  expect(quietWindow("corridor-inference", at(2026, 12, 16, 22, 50), WINDOW)).toBe("22:50-01:00")
  expect(quietWindow("corridor-inference", at(2026, 12, 16, 23, 30), WINDOW)).toBe("22:50-01:00")
  expect(quietWindow("corridor-inference", at(2026, 12, 17, 0, 30), WINDOW)).toBe("22:50-01:00")
  expect(quietWindow("corridor-inference", at(2026, 12, 16, 22, 49), WINDOW)).toBeUndefined()
  expect(quietWindow("corridor-inference", at(2026, 12, 17, 1, 0), WINDOW)).toBeUndefined()
  expect(quietWindow("corridor-inference", at(2026, 12, 17, 12, 0), WINDOW)).toBeUndefined()
})

test("a same-day window: start inclusive, end exclusive", () => {
  const w = { basalt: "09:00-17:00" }
  expect(quietWindow("basalt", at(2026, 12, 16, 9, 0), w)).toBe("09:00-17:00")
  expect(quietWindow("basalt", at(2026, 12, 16, 16, 59), w)).toBe("09:00-17:00")
  expect(quietWindow("basalt", at(2026, 12, 16, 17, 0), w)).toBeUndefined()
  expect(quietWindow("basalt", at(2026, 12, 16, 8, 59), w)).toBeUndefined()
})

test("providers without a window are never quiet", () => {
  expect(quietWindow("openai", at(2026, 12, 16, 23, 0), WINDOW)).toBeUndefined()
  expect(quietWindow("corridor-inference", at(2026, 12, 16, 23, 0), {})).toBeUndefined()
})

test("an unreadable stored window fails closed: quiet all day", () => {
  // parseQuietHours would have rejected this; if one slips through, nothing reaches the host.
  expect(quietWindow("corridor-inference", at(2026, 12, 16, 12, 0), { "corridor-inference": "garbage" })).toBe("garbage")
})

test("parseQuietHours keeps valid windows and reports each bad one", () => {
  const errors: string[] = []
  const kept = parseQuietHours({ "corridor-inference": "22:50-01:00", basalt: "09:00-17:00", bad: "25:00-26:00", same: "08:00-08:00", num: 5 }, errors)
  expect(kept).toEqual({ "corridor-inference": "22:50-01:00", basalt: "09:00-17:00" })
  expect(errors).toHaveLength(3)
  expect(errors.every((e) => e.includes("quietHours"))).toBe(true)
})
