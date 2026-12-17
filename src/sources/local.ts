import type { LocalProbe } from "../board.ts"
import { bounded, discard } from "./bounded.ts"

type Fetch = typeof fetch

const DEFAULT_TIMEOUT_MS = 2_000

/**
 * Liveness of a local OpenAI-compatible endpoint: `GET <baseURL>/models` answers
 * 2xx within the timeout. `baseURL` is resolved on every check, inside the same
 * timeout, so a base URL that becomes known later heals the probe; one that
 * cannot be resolved (undefined, empty, rejected) is not alive. Never throws.
 *
 * Quiet-hours gate: when a `quiet` predicate is given it is checked before the base URL is
 * resolved, again right before the request is sent, and once more before the answer is used.
 * Inside the window — or if the window opens while the base URL is resolving or the request is
 * in flight — the probe answers `false` (not alive) and sends nothing, so no request reaches the
 * host during its quiet window even if the caller's own check was a moment stale.
 */
export function localProbe(deps: { fetch: Fetch; providerID: string; baseURL: () => Promise<string | undefined>; timeoutMs?: number; quiet?: () => boolean }): LocalProbe {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const quiet = deps.quiet ?? (() => false)
  return {
    providerID: deps.providerID,
    async alive(): Promise<boolean> {
      if (quiet()) return false
      try {
        const ok = await bounded(timeoutMs, async (signal) => {
          const base = await deps.baseURL()
          if (typeof base !== "string" || base === "") return false
          if (quiet()) return false
          const res = await deps.fetch(`${base.replace(/\/+$/, "")}/models`, { method: "GET", signal })
          discard(res)
          if (quiet()) return false
          return res.ok
        })
        return ok === true
      } catch {
        return false
      }
    },
  }
}
