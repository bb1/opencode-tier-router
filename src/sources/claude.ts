import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import type { LimitSource, SourceReading } from "../board.ts"
import type { UsageWindow } from "../types.ts"
import { bounded, discard, errorName, TIMEOUT } from "./bounded.ts"
import { PLAN_KEY_PATTERN } from "../history.ts"

type Fetch = typeof fetch

const USAGE_URL = "https://claude.ai/api/oauth/usage"
const USER_AGENT = "claude-cli/2.1.330"
const TTL_MS = 180_000
const DEFAULT_TIMEOUT_MS = 10_000
const HOUR_MS = 3_600_000
/** Claude's window lengths are fixed and not stated in the answer. */
const LENGTH_MS: Record<string, number> = { "5-hour": 5 * HOUR_MS, weekly: 7 * 24 * HOUR_MS }
const NAME: Record<string, string> = { five_hour: "5-hour", seven_day: "weekly" }

type Window = { pct: number; resetsAt?: number }
type Credentials = { accessToken: string; expiresAt?: number; planKey?: string }

const unknown = (detail: string): SourceReading => ({ state: "unknown", detail })

/**
 * Reads a `GET /api/oauth/usage` body. `usedPct` is the fullest of the 5-hour,
 * 7-day and non-scoped `limits[]` windows, `resetsAt` that window's reset (on a
 * tie the later one). Scoped weekly caps go to `scoped`, keyed by lower-cased
 * `scope_key`. `windows` lists each window by name (5-hour, weekly, any other `limits[]` kind once,
 * and each scoped cap as "<key> cap" with `scope`), with the known lengths. Anything malformed
 * yields "unknown"; never throws.
 */
export function parseClaudeUsage(body: unknown): SourceReading {
  try {
    return parse(body)
  } catch {
    return unknown("claude usage: unreadable response")
  }
}

/**
 * The usage-credit pool is out when `extra_usage` or `spend` reports
 * `disabled_reason: "out_of_credits"`. Fable is the credit-gated model (owner
 * 2026-12-21); the resulting flag blocks only it, never the plan windows that
 * opus/sonnet ride, and never marks the provider exhausted.
 */
function creditsOutOf(body: Record<string, unknown>): boolean {
  const out = (o: unknown): boolean => isRecord(o) && o.disabled_reason === "out_of_credits"
  return out(body.extra_usage) || out(body.spend)
}

function parse(body: unknown): SourceReading {
  if (!isRecord(body)) return unknown("claude usage: unexpected response")
  const windows: Window[] = []
  const scoped: Record<string, number> = {}
  const named: UsageWindow[] = []
  const addNamed = (name: string, w: Window, scope?: string) => {
    const at = named.findIndex((n) => n.name === name)
    if (at >= 0 && (scope === undefined || named[at]!.usedPct >= w.pct)) return // a window is listed once (a scoped key: its fullest)
    const entry: UsageWindow = { name, usedPct: w.pct }
    if (w.resetsAt !== undefined) entry.resetsAt = w.resetsAt
    const length = LENGTH_MS[scope === undefined ? name : "weekly"]
    if (length !== undefined) entry.lengthMs = length
    if (scope !== undefined) entry.scope = scope
    if (at >= 0) named[at] = entry
    else named.push(entry)
  }

  for (const name of ["five_hour", "seven_day"] as const) {
    const w = body[name]
    if (w === null || w === undefined) continue
    const read = isRecord(w) ? readWindow(pickPrecise(w, "utilization", "utilization_precise"), w.resets_at) : undefined
    if (read === undefined) return unknown(`claude usage: unreadable ${name}`)
    windows.push(read)
    addNamed(NAME[name]!, read)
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
      addNamed(`${k} cap`, readWindow(item.percent, item.resets_at)!, k)
      continue
    }
    const read = readWindow(pickPrecise(item, "percent", "percent_precise"), item.resets_at)
    if (read === undefined) return unknown("claude usage: unreadable limits")
    windows.push(read)
    if (typeof item.kind === "string" && item.kind !== "") addNamed(item.kind.replace(/_all$/, ""), read)
  }

  if (windows.length === 0) return unknown("claude usage: no usage windows")
  const top = windows.reduce((a, b) => (b.pct > a.pct || (b.pct === a.pct && (b.resetsAt ?? -Infinity) > (a.resetsAt ?? -Infinity)) ? b : a))

  const reading: SourceReading = {
    state: top.pct >= 100 ? "exhausted" : "ok",
    usedPct: top.pct,
    scoped,
    windows: named,
    detail: `claude ${top.pct}% used`,
  }
  if (top.resetsAt !== undefined) reading.resetsAt = top.resetsAt
  if (creditsOutOf(body)) reading.creditsExhausted = true
  return reading
}

/**
 * Usage for claude.ai with the Claude Code OAuth token. The credentials file is
 * only read, never written: an expired token first goes through `deps.refresh`
 * (production: `claude doctor`, which lets the CLI refresh the login), then the
 * file is re-read. A failed refresh is still just an expired token.
 */
export function claudeSource(deps: { fetch: Fetch; credentialsPath: string; readFile: (p: string) => Promise<string>; timeoutMs?: number; refresh?: () => Promise<void> }): LimitSource {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: "claude-agent",
    ttlMs: TTL_MS,
    async read(now: number): Promise<SourceReading> {
      // At most one refresh per read: an expiry refresh that then meets a 401
      // must not run doctor again (worst case two 30 s timeouts per read).
      let refreshedOnce = false
      const refreshOnce = async () => {
        if (refreshedOnce) return
        refreshedOnce = true
        try { await deps.refresh?.() } catch { /* a failed refresh is still just an expired token */ }
      }
      let creds = await readCredentials(deps.readFile, deps.credentialsPath)
      if (creds === undefined) return unknown("claude credentials unreadable")
      if (creds.expiresAt !== undefined && creds.expiresAt <= now) {
        await refreshOnce()
        creds = await readCredentials(deps.readFile, deps.credentialsPath)
        if (creds === undefined) return unknown("claude credentials unreadable")
        if (creds.expiresAt !== undefined && creds.expiresAt <= now) return unknown("claude token expired")
      }

      const usage = async (token: Credentials): Promise<{ kind: "reading"; reading: SourceReading } | { kind: "http"; status: number } | { kind: "timeout" } | { kind: "not-json" } | { kind: "error"; name: string }> => {
        let result: { status: number } | { text: string } | typeof TIMEOUT
        try {
          result = await bounded(timeoutMs, async (signal) => {
            const res = await deps.fetch(USAGE_URL, {
              method: "GET",
              headers: { Authorization: `Bearer ${token.accessToken}`, "User-Agent": USER_AGENT, Accept: "application/json" },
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
          return { kind: "error", name: errorName(err) }
        }
        if (result === TIMEOUT) return { kind: "timeout" }
        if ("status" in result) return { kind: "http", status: result.status }
        let body: unknown
        try {
          body = JSON.parse(result.text)
        } catch {
          return { kind: "not-json" }
        }
        const reading = parseClaudeUsage(body)
        if (token.planKey !== undefined) reading.planKey = token.planKey
        return { kind: "reading", reading }
      }

      let attempt = await usage(creds)
      if (attempt.kind === "http" && attempt.status === 401) {
        // The token looked valid but was rejected (e.g. the CLI refreshed it
        // underneath us): refresh once and retry once, never a loop.
        await refreshOnce()
        const refreshed = await readCredentials(deps.readFile, deps.credentialsPath)
        // Retry only with a different, still-valid token: an unchanged file means
        // the refresh did nothing, and the same token would 401 again.
        if (refreshed !== undefined && refreshed.accessToken !== creds.accessToken && !(refreshed.expiresAt !== undefined && refreshed.expiresAt <= now)) {
          attempt = await usage(refreshed)
        }
      }
      if (attempt.kind === "reading") return attempt.reading
      if (attempt.kind === "timeout") return unknown("timeout")
      if (attempt.kind === "http") return unknown(`claude usage: HTTP ${attempt.status}`)
      if (attempt.kind === "not-json") return unknown("claude usage: response is not JSON")
      return unknown(`claude usage: request failed (${attempt.name})`)
    },
  }
}

/** Runs the Claude CLI once. `run` is injectable so tests never spawn a process. */
export type DoctorRun = (bin: string, args: readonly string[], opts: { timeout: number; cwd: string }) => Promise<void>

const DOCTOR_TIMEOUT_MS = 30_000

/**
 * Lets the Claude CLI refresh the stored login by running `claude doctor` — a
 * health check that sends no prompt and burns no tokens, but refreshes the
 * credentials file as part of its sign-in check. Fixed arguments, no shell,
 * output discarded. Never throws; a failed run simply leaves the file as it
 * was, and the caller re-reads it. When `claude` is not on PATH, one retry
 * at `~/.local/bin/claude` covers the usual install location.
 */
export async function refreshClaudeViaDoctor(deps: { bin?: string; timeoutMs?: number; cwd?: string; run?: DoctorRun }): Promise<void> {
  const run = deps.run ?? defaultDoctorRun
  const timeout = deps.timeoutMs ?? DOCTOR_TIMEOUT_MS
  const cwd = deps.cwd ?? homedir()
  const bin = deps.bin ?? "claude"
  try {
    await run(bin, ["doctor"], { timeout, cwd })
  } catch (err) {
    if (bin === "claude" && (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      try { await run(join(homedir(), ".local", "bin", "claude"), ["doctor"], { timeout, cwd }) } catch { /* the caller re-reads; a failed refresh is just an expired token */ }
    }
  }
}

const defaultDoctorRun: DoctorRun = (bin, args, opts) =>
  new Promise<void>((resolve, reject) => {
    execFile(bin, [...args], { timeout: opts.timeout, cwd: opts.cwd, killSignal: "SIGKILL" }, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })

/** True when the credentials file holds an access token, expired or not. Never throws. */
export async function claudeHasLogin(readFile: (p: string) => Promise<string>, credentialsPath: string): Promise<boolean> {
  return (await readCredentials(readFile, credentialsPath)) !== undefined
}

/** The token, its expiry and the plan identity, or undefined when the file is missing or malformed. Never throws; the file is never logged. */
async function readCredentials(readFile: (p: string) => Promise<string>, path: string): Promise<Credentials | undefined> {
  try {
    const oauth: unknown = (JSON.parse(await readFile(path)) as { claudeAiOauth?: unknown })?.claudeAiOauth
    if (!isRecord(oauth)) return undefined
    const { accessToken, expiresAt } = oauth
    if (typeof accessToken !== "string" || accessToken === "") return undefined
    const planKey = planKeyOf(oauth)
    const key = planKey === undefined ? {} : { planKey }
    if (expiresAt === undefined || expiresAt === null) return { accessToken, ...key }
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined
    return { accessToken, expiresAt, ...key }
  } catch {
    return undefined
  }
}

/** The plan identity when the credentials file carries one: subscriptionType, else rateLimitTier; pattern-checked, else absent. */
function planKeyOf(oauth: Record<string, unknown>): string | undefined {
  for (const field of ["subscriptionType", "rateLimitTier"]) {
    const v = oauth[field]
    if (typeof v === "string" && v !== "" && PLAN_KEY_PATTERN.test(v)) return v
  }
  return undefined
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

/** Prefer the precise percentage field when it holds a usable number; else the integer field (spec §1.8). */
const pickPrecise = (o: Record<string, unknown>, base: string, precise: string): unknown => {
  const p = o[precise]
  return isPct(p) ? p : o[base]
}

const isPct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
