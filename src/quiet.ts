/**
 * Quiet hours: per-provider local-time windows during which the plugin must not touch the
 * provider's host at all — no liveness probes, no routing assignments. A request to the host
 * could restart its model and interrupt work already running there (owner ruling, 2026-12-16:
 * corridor-inference is off-limits daily 22:50–01:00).
 *
 * A window is `"HH:MM-HH:MM"` in the machine's local time; `from > to` crosses midnight;
 * equal ends are a config error (no window).
 */
const WINDOW = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

/** A window's ends as minutes of the day, or undefined when the text is no window (equal ends included). */
export function parseWindow(text: string): { from: number; to: number } | undefined {
  const match = WINDOW.exec(text)
  if (match === null) return undefined
  const from = Number(match[1]) * 60 + Number(match[2])
  const to = Number(match[3]) * 60 + Number(match[4])
  return from === to ? undefined : { from, to }
}

/** Parses the `quietHours` map; malformed entries are reported in `errors` and skipped. */
export function parseQuietHours(raw: unknown, errors: string[]): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push("\"quietHours\" must be an object of provider to \"HH:MM-HH:MM\"; ignored")
    return {}
  }
  const kept: [string, string][] = []
  for (const [providerID, value] of Object.entries(raw)) {
    const match = typeof value === "string" ? WINDOW.exec(value) : null
    if (match === null) {
      errors.push(`"quietHours.${providerID}": must be "HH:MM-HH:MM" in local time; ignored`)
    } else if (match[1] === match[3] && match[2] === match[4]) {
      errors.push(`"quietHours.${providerID}": the window starts and ends at the same time; ignored`)
    } else {
      kept.push([providerID, value])
    }
  }
  return Object.fromEntries(kept)
}

/**
 * The provider's quiet window string when `at` (epoch ms, read as machine-local time) falls inside
 * it, else undefined. A stored value that does not parse is treated as quiet all day: the rule is
 * that nothing reaches the host, so an unreadable window fails closed.
 */
export function quietWindow(providerID: string, at: number, quietHours: Record<string, string>): string | undefined {
  if (!Object.hasOwn(quietHours, providerID)) return undefined
  const text = quietHours[providerID]
  const match = WINDOW.exec(text)
  if (match === null) return text // unreadable window: fail closed, quiet all day
  const from = Number(match[1]) * 60 + Number(match[2])
  const to = Number(match[3]) * 60 + Number(match[4])
  const local = new Date(at)
  const now = local.getHours() * 60 + local.getMinutes()
  const inside = from > to ? now >= from || now < to : now >= from && now < to
  return inside ? text : undefined
}
