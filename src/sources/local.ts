import type { LocalProbe } from "../board.ts"
import { bounded, discard } from "./bounded.ts"

type Fetch = typeof fetch

const DEFAULT_TIMEOUT_MS = 2_000

/**
 * Liveness of a local OpenAI-compatible endpoint: `GET <baseURL>/models` answers
 * 2xx within the timeout. `baseURL` is resolved on every check, inside the same
 * timeout, so a base URL that becomes known later heals the probe; one that
 * cannot be resolved (undefined, empty, rejected) is not alive. Never throws.
 */
export function localProbe(deps: { fetch: Fetch; providerID: string; baseURL: () => Promise<string | undefined>; timeoutMs?: number }): LocalProbe {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    providerID: deps.providerID,
    async alive(): Promise<boolean> {
      try {
        const ok = await bounded(timeoutMs, async (signal) => {
          const base = await deps.baseURL()
          if (typeof base !== "string" || base === "") return false
          const res = await deps.fetch(`${base.replace(/\/+$/, "")}/models`, { method: "GET", signal })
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
