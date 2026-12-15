import type { LimitSource, SourceReading } from "../board.ts"
import { bounded, discard, errorName, TIMEOUT } from "./bounded.ts"

type Fetch = typeof fetch

const USAGE_URL = "https://claude.ai/api/oauth/usage"
const USER_AGENT = "claude-cli/2.1.330"
const TTL_MS = 180_000
const DEFAULT_TIMEOUT_MS = 10_000

type Window = { pct: number; resetsAt?: number }
type Credentials = { accessToken: string; expiresAt?: number }

const unknown = (detail: string): SourceReading => ({ state: "unknown", detail })

/**
 * Reads a `GET /api/oauth/usage` body. `usedPct` is the fullest of the 5-hour,
 * 7-day and non-scoped `limits[]` windows, `resetsAt` that window's reset (on a
 * tie the later one). Scoped weekly caps go to `scoped`, keyed by lower-cased
 * `scope_key`. Anything malformed yields "unknown"; never throws.
 */
export function parseClaudeUsage(body: unknown): SourceReading {
  try {
    return parse(body)
  } catch {
    return unknown("claude usage: unreadable response")
  }
}

function parse(body: unknown): SourceReading {
  if (!isRecord(body)) return unknown("claude usage: unexpected response")
  const windows: Window[] = []
  const scoped: Record<string, number> = {}

  for (const name of ["five_hour", "seven_day"] as const) {
    const w = body[name]
    if (w === null || w === undefined) continue
    const read = isRecord(w) ? readWindow(w.utilization, w.resets_at) : undefined
    if (read === undefined) return unknown(`claude usage: unreadable ${name}`)
    windows.push(read)
  }

  const limits = body.limits ?? []
  if (!Array.isArray(limits)) return unknown("claude usage: unreadable limits")
  for (const item of limits) {
    if (!isRecord(item)) return unknown("claude usage: unreadable limits")
    if (item.kind === "weekly_scoped") {
      const key = item.scope_key
      if (typeof key !== "string" || key === "" || !isPct(item.percent)) return unknown("claude usage: unreadable scoped limit")
      const k = key.toLowerCase()
      scoped[k] = Math.max(scoped[k] ?? 0, item.percent)
      continue
    }
    const read = readWindow(item.percent, item.resets_at)
    if (read === undefined) return unknown("claude usage: unreadable limits")
    windows.push(read)
  }

  if (windows.length === 0) return unknown("claude usage: no usage windows")
  const top = windows.reduce((a, b) => (b.pct > a.pct || (b.pct === a.pct && (b.resetsAt ?? -Infinity) > (a.resetsAt ?? -Infinity)) ? b : a))

  const reading: SourceReading = {
    state: top.pct >= 100 ? "exhausted" : "ok",
    usedPct: top.pct,
    scoped,
    detail: `claude ${top.pct}% used`,
  }
  if (top.resetsAt !== undefined) reading.resetsAt = top.resetsAt
  return reading
}

/** Usage for claude.ai with the Claude Code OAuth token, read-only. Never refreshes or writes the credentials. */
export function claudeSource(deps: { fetch: Fetch; credentialsPath: string; readFile: (p: string) => Promise<string>; timeoutMs?: number }): LimitSource {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: "claude-agent",
    ttlMs: TTL_MS,
    async read(now: number): Promise<SourceReading> {
      const creds = await readCredentials(deps.readFile, deps.credentialsPath)
      if (creds === undefined) return unknown("claude credentials unreadable")
      if (creds.expiresAt !== undefined && creds.expiresAt <= now) return unknown("claude token expired")

      let result: { status: number } | { text: string } | typeof TIMEOUT
      try {
        result = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(USAGE_URL, {
            method: "GET",
            headers: { Authorization: `Bearer ${creds.accessToken}`, "User-Agent": USER_AGENT, Accept: "application/json" },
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
        return unknown(`claude usage: request failed (${errorName(err)})`)
      }
      if (result === TIMEOUT) return unknown("timeout")
      if ("status" in result) return unknown(`claude usage: HTTP ${result.status}`)
      let body: unknown
      try {
        body = JSON.parse(result.text)
      } catch {
        return unknown("claude usage: response is not JSON")
      }
      return parseClaudeUsage(body)
    },
  }
}

/** True when the credentials file holds an access token, expired or not. Never throws. */
export async function claudeHasLogin(readFile: (p: string) => Promise<string>, credentialsPath: string): Promise<boolean> {
  return (await readCredentials(readFile, credentialsPath)) !== undefined
}

/** The token and its expiry, or undefined when the file is missing or malformed. Never throws. */
async function readCredentials(readFile: (p: string) => Promise<string>, path: string): Promise<Credentials | undefined> {
  try {
    const oauth: unknown = (JSON.parse(await readFile(path)) as { claudeAiOauth?: unknown })?.claudeAiOauth
    if (!isRecord(oauth)) return undefined
    const { accessToken, expiresAt } = oauth
    if (typeof accessToken !== "string" || accessToken === "") return undefined
    if (expiresAt === undefined || expiresAt === null) return { accessToken }
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined
    return { accessToken, expiresAt }
  } catch {
    return undefined
  }
}

function readWindow(pct: unknown, resetsAt: unknown): Window | undefined {
  if (!isPct(pct)) return undefined
  const w: Window = { pct }
  if (typeof resetsAt === "string") {
    const t = Date.parse(resetsAt)
    if (Number.isFinite(t)) w.resetsAt = t
  }
  return w
}

const isPct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
