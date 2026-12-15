import type { LocalProbe } from "../board.ts"
import { bounded, discard } from "./bounded.ts"

type Fetch = typeof fetch

const DEFAULT_TIMEOUT_MS = 2_000

/** Liveness of a local OpenAI-compatible endpoint: `GET <baseURL>/models` answers 2xx within the timeout. Never throws. */
export function localProbe(deps: { fetch: Fetch; providerID: string; baseURL: string; timeoutMs?: number }): LocalProbe {
  const url = `${deps.baseURL.replace(/\/+$/, "")}/models`
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: deps.providerID,
    async alive(): Promise<boolean> {
      try {
        const ok = await bounded(timeoutMs, async (signal) => {
          const res = await deps.fetch(url, { method: "GET", signal })
          discard(res)
          return res.ok
        })
        return ok === true
      } catch {
        return false
      }
    },
  }
}
