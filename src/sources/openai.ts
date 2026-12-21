import type { LimitSource, SourceReading } from "../board.ts"
import type { UsageWindow } from "../types.ts"
import { bounded, discard, errorName, TIMEOUT } from "./bounded.ts"
import type { CodexToken } from "./codex-auth.ts"
import { PLAN_KEY_PATTERN } from "../history.ts"

type Fetch = typeof fetch

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
const USER_AGENT = "codex_cli_rs/0.177.4"
const TTL_MS = 180_000
const DEFAULT_TIMEOUT_MS = 10_000
const WINDOWS = ["primary_window", "secondary_window"] as const

type Window = { pct: number; resetsAt?: number; lengthMs?: number }

const HOUR_MS = 3_600_000

/** "5-hour", "weekly", "<n>-hour"; without a stated length, the field's own name. */
function windowName(field: (typeof WINDOWS)[number], lengthMs: number | undefined): string {
  if (lengthMs === undefined) return field === "primary_window" ? "primary" : "secondary"
  if (lengthMs === 7 * 24 * HOUR_MS) return "weekly"
  return `${Math.round(lengthMs / HOUR_MS)}-hour`
}

const unknown = (detail: string): SourceReading => ({ state: "unknown", detail })

/**
 * Reads a `GET /backend-api/wham/usage` body. `usedPct` is the fuller of the
 * primary (5 h) and secondary (7 d) windows, `resetsAt` that window's reset (on
 * a tie the later one). Exhausted when `limit_reached` is true or `allowed` is
 * false; then `resetsAt` is the latest reset among full windows. Anything
 * malformed yields "unknown"; never throws.
 */
export function parseWhamUsage(body: unknown): SourceReading {
  try {
    const reading = parse(body)
    // The plan identity (calibration decays evidence when it changes): pattern-checked, else absent.
    if (isRecord(body) && typeof body.plan_type === "string" && PLAN_KEY_PATTERN.test(body.plan_type)) reading.planKey = body.plan_type
    return reading
  } catch {
    return unknown("openai usage: unreadable response")
  }
}

function parse(body: unknown): SourceReading {
  if (!isRecord(body) || !isRecord(body.rate_limit)) return unknown("openai usage: unexpected response")
  const limit = body.rate_limit
  const windows: Window[] = []
  const named: UsageWindow[] = []
  for (const name of WINDOWS) {
    const w = limit[name]
    if (w === null || w === undefined) continue
    const read = isRecord(w) ? readWindow(w.used_percent, w.reset_at, w.limit_window_seconds) : undefined
    if (read === undefined) return unknown(`openai usage: unreadable ${name}`)
    windows.push(read)
    const entry: UsageWindow = { name: windowName(name, read.lengthMs), usedPct: read.pct }
    if (read.resetsAt !== undefined) entry.resetsAt = read.resetsAt
    if (read.lengthMs !== undefined) entry.lengthMs = read.lengthMs
    named.push(entry)
  }
  if (windows.length === 0) return unknown("openai usage: no usage windows")

  const later = (a: Window, b: Window) => ((b.resetsAt ?? -Infinity) > (a.resetsAt ?? -Infinity) ? b : a)
  const top = windows.reduce((a, b) => (b.pct > a.pct ? b : b.pct === a.pct ? later(a, b) : a))

  if (limit.limit_reached === true || limit.allowed === false) {
    const full = windows.filter((w) => w.pct >= 100)
    const until = full.length > 0 ? full.reduce(later) : top
    const reading: SourceReading = { state: "exhausted", usedPct: top.pct, windows: named, detail: "openai plan limit reached" }
    if (until.resetsAt !== undefined) reading.resetsAt = until.resetsAt
    return reading
  }
  const reading: SourceReading = { state: "ok", usedPct: top.pct, windows: named, detail: `openai ${top.pct}% used` }
  if (top.resetsAt !== undefined) reading.resetsAt = top.resetsAt
  return reading
}

/**
 * ChatGPT plan usage with the plugin's own Codex login. Without a token the
 * reading is "unknown, login needed" and nothing is requested. Failures report
 * only an HTTP status or an error class name, never token material.
 */
export function openaiSource(deps: { fetch: Fetch; token: () => Promise<CodexToken | undefined>; timeoutMs?: number }): LimitSource {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: "openai",
    ttlMs: TTL_MS,
    async read(): Promise<SourceReading> {
      let token: CodexToken | undefined
      try {
        token = await deps.token()
      } catch {
        token = undefined
      }
      if (token === undefined) return unknown("openai usage: login needed")
      const { accessToken, accountId } = token

      let result: { status: number } | { text: string } | typeof TIMEOUT
      try {
        result = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(USAGE_URL, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "chatgpt-account-id": accountId,
              Accept: "application/json",
              "User-Agent": USER_AGENT,
            },
            redirect: "error", // the token must never follow a redirect to another host
            signal,
          })
          if (!res.ok) {
            discard(res)
            return { status: res.status }
          }
          return { text: await res.text() }
        })
      } catch (err) {
        return unknown(`openai usage: request failed (${errorName(err)})`)
      }
      if (result === TIMEOUT) return unknown("timeout")
      if ("status" in result) return unknown(`openai usage: HTTP ${result.status}`)
      let body: unknown
      try {
        body = JSON.parse(result.text)
      } catch {
        return unknown("openai usage: response is not JSON")
      }
      return parseWhamUsage(body)
    },
  }
}

function readWindow(pct: unknown, resetAt: unknown, lengthSeconds?: unknown): Window | undefined {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return undefined
  const w: Window = { pct }
  if (typeof resetAt === "number" && Number.isFinite(resetAt)) w.resetsAt = resetAt * 1000
  if (typeof lengthSeconds === "number" && Number.isFinite(lengthSeconds) && lengthSeconds > 0) w.lengthMs = lengthSeconds * 1000
  return w
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
