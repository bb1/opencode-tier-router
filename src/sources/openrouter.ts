import type { LimitSource, SourceReading } from "../board.ts"
import { bounded, discard, errorName, TIMEOUT } from "./bounded.ts"

type Fetch = typeof fetch

const KEY_URL = "https://openrouter.ai/api/v1/key"
const TTL_MS = 60_000
const DEFAULT_TIMEOUT_MS = 10_000

const unknown = (detail: string): SourceReading => ({ state: "unknown", detail })

/**
 * Reads a `GET /api/v1/key` body. `spendTodayUSD` is `data.usage_daily`;
 * `usedPct` is `usage / limit` as a percentage when the key has a limit, else 0;
 * "exhausted" when `limit_remaining` is a number not above 0. The key's own
 * credit limit and remaining credit, when it has them, as `creditLimitUSD` and
 * `creditRemainingUSD`. Anything malformed yields "unknown"; never throws.
 */
export function parseOpenRouterKey(body: unknown): SourceReading {
  try {
    return parse(body)
  } catch {
    return unknown("openrouter key: unreadable response")
  }
}

function parse(body: unknown): SourceReading {
  const data = isRecord(body) ? body.data : undefined
  if (!isRecord(data)) return unknown("openrouter key: unexpected response")

  const spend = data.usage_daily
  if (!isAmount(spend)) return unknown("openrouter key: unreadable usage_daily")

  let usedPct = 0
  const { limit, usage, limit_remaining: remaining } = data
  if (limit !== null && limit !== undefined) {
    if (!isAmount(limit) || !isAmount(usage)) return unknown("openrouter key: unreadable limit")
    usedPct = limit > 0 ? (usage / limit) * 100 : 100
  }
  if (remaining !== null && remaining !== undefined && typeof remaining !== "number") return unknown("openrouter key: unreadable limit_remaining")
  const exhausted = typeof remaining === "number" && !(remaining > 0) // NaN counts as none left

  const reading: SourceReading = {
    state: exhausted ? "exhausted" : "ok",
    usedPct,
    spendTodayUSD: spend,
    detail: exhausted ? "openrouter key limit reached" : `openrouter $${spend.toFixed(2)} spent today`,
  }
  if (isAmount(limit)) reading.creditLimitUSD = limit
  if (typeof remaining === "number" && Number.isFinite(remaining)) reading.creditRemainingUSD = remaining
  return reading
}

/** Usage of the OpenRouter API key returned by `key()`. No key, no request. */
export function openRouterSource(deps: { fetch: Fetch; key: () => Promise<string | undefined>; timeoutMs?: number }): LimitSource {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: "openrouter",
    ttlMs: TTL_MS,
    async read(_now: number): Promise<SourceReading> {
      let key: string | undefined
      try {
        key = await deps.key()
      } catch (err) {
        return unknown(`openrouter key unavailable (${errorName(err)})`)
      }
      if (key === undefined || key === "") return unknown("no openrouter key")

      let result: { status: number } | { text: string } | typeof TIMEOUT
      try {
        result = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(KEY_URL, {
            method: "GET",
            headers: { Authorization: `Bearer ${key}` },
            redirect: "error", // the key must never follow a redirect to another host
            signal,
          })
          if (!res.ok) {
            discard(res)
            return { status: res.status }
          }
          return { text: await res.text() }
        })
      } catch (err) {
        return unknown(`openrouter key: request failed (${errorName(err)})`)
      }
      if (result === TIMEOUT) return unknown("timeout")
      if ("status" in result) return unknown(`openrouter key: HTTP ${result.status}`)
      let body: unknown
      try {
        body = JSON.parse(result.text)
      } catch {
        return unknown("openrouter key: response is not JSON")
      }
      return parseOpenRouterKey(body)
    },
  }
}

const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
