/**
 * Off-hours: the daily local-time window in which the dev machine is normally off (owner,
 * 2026-12-24: about 23:00-08:00, "not hard enforced"). Nothing runs then, cloud work included, so
 * a forecast must count the hours the machine is on. Advisory only: pacing, the runway report and
 * the wind-down line read it, routing never does. Unlike `quietHours` (src/quiet.ts, a hard "never
 * touch this host"), an unreadable window means no off-hours.
 *
 * Pure: every instant is a parameter (epoch ms, read as machine-local time). Windows are built from
 * local dates, so a night with a clock change has its real length.
 * See docs/superpowers/specs/2026-12-24-off-hours-design.md.
 */
import { parseWindow } from "./quiet.ts"

const DAY = 86_400_000
const WIND_DOWN_MS = 60 * 60_000
/** Nights are walked one by one up to here. No usage window is longer; a reading with an absurd reset must not stall the process. */
const MAX_WALK_MS = 60 * DAY

type Span = { start: number; end: number }

/** The off-hours window that begins on the local date of `day` plus `offset` days. */
function spanOn(day: Date, offset: number, w: { from: number; to: number }): Span {
  const [y, m, d] = [day.getFullYear(), day.getMonth(), day.getDate() + offset]
  return {
    start: new Date(y, m, d, 0, w.from).getTime(),
    end: new Date(y, m, d + (w.from > w.to ? 1 : 0), 0, w.to).getTime(),
  }
}

/**
 * The off-hours windows ending after `from`, in order, without the one containing `awakeAt`. Endless.
 * They never overlap or run backwards: an end in the hour a clock change skips moves by that hour,
 * so a window begins no earlier than the previous one ended, and one left without length is dropped.
 */
function* spansAfter(from: number, off: string | undefined, awakeAt?: number): Generator<Span> {
  const w = off === undefined ? undefined : parseWindow(off)
  if (w === undefined || !Number.isFinite(from)) return
  const day = new Date(from)
  let previousEnd = -Infinity
  for (let i = -2; ; i++) {
    const s = spanOn(day, i, w)
    if (Number.isNaN(s.start) || Number.isNaN(s.end)) return // past the last representable date
    s.start = Math.max(s.start, previousEnd)
    if (s.end <= s.start) continue
    previousEnd = s.end
    if (s.end <= from) continue
    if (awakeAt !== undefined && s.start <= awakeAt && awakeAt < s.end) continue
    yield s
  }
}

/** The off-hours window containing `at` (its start included, its end not), or undefined. */
function spanAt(at: number, off: string | undefined): Span | undefined {
  const s = spansAfter(at, off).next().value as Span | undefined
  return s !== undefined && s.start <= at ? s : undefined
}

/**
 * The time from `a` to `b` in which the machine is on, in ms; 0 when `b` is not after `a`.
 * With `awakeAt`, the off-hours window containing it counts as on: code running then proves it.
 */
export function activeMs(a: number, b: number, off: string | undefined, awakeAt?: number): number {
  if (!(b > a)) return 0
  let ms = b - a
  for (const s of spansAfter(a, off, awakeAt)) {
    if (s.start >= b || s.start - a > MAX_WALK_MS) break
    ms -= Math.min(b, s.end) - Math.max(a, s.start)
  }
  return ms
}

/** The instant at which `ms` of active time have passed since `at`; `awakeAt` as for `activeMs`. */
export function addActive(at: number, ms: number, off: string | undefined, awakeAt?: number): number {
  if (!(ms <= MAX_WALK_MS)) return at + ms
  let t = at
  let left = ms
  for (const s of spansAfter(at, off, awakeAt)) {
    if (s.start > t) {
      if (left <= s.start - t) break
      left -= s.start - t
    }
    t = s.end
  }
  return t + left
}

/** The last instant at or before `t` at which the machine is on: a reset at 03:00 is last usable at 23:00. */
export function lastUsable(t: number, off: string | undefined): number {
  const s = spanAt(t - 1, off) // the instant before `t`: a reset at the very end of the night is no use either
  return s === undefined ? t : s.start
}

const hhmm = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

/** The status line's advice from an hour before the off-hours and during them, else undefined. */
export function windDownLine(at: number, off: string | undefined): string | undefined {
  const s = spansAfter(at, off).next().value as Span | undefined // the one under way, else the next
  if (s === undefined || s.start - at > WIND_DOWN_MS) return undefined
  const head = s.start > at ? `Off-hours start at ${hhmm(s.start)}` : `Off-hours since ${hhmm(s.start)}`
  return `${head}: the machine is normally off until ${hhmm(s.end)}. Start only short tasks; leave the rest for after ${hhmm(s.end)}.`
}
