/**
 * Held-KV accounting: the last known context size of each session, written on
 * `session.step.ended` and read when a routing decision charges a provider.
 * The size is the step's own usage summed over all five fields — `input +
 * cache.read + cache.write + output + reasoning` — which tracks the next
 * step's `cache.read` minus one in the Task 1 spikes. The last step wins, so
 * a compaction shrinks the size. No I/O, no logging.
 */
import type { SessionRecord } from "./sessions.ts"
import { TIER_PROVIDER } from "./types.ts"

/** The last step's context size for one session, and when it was recorded. */
export type ContextSize = { tokens: number; at: number }
/** sessionID → last recorded context size. */
export type ContextSizes = Map<string, ContextSize>

const CONTEXTS_KEY = Symbol.for("opencode-tier-router/contexts/v1")

/**
 * One map for the whole process: every location in an OpenCode server shares
 * it, and it survives a plugin reload — a module-level map would not.
 * Mirrors `sharedPlacements` in `src/sessions.ts`.
 */
export function sharedContexts(): ContextSizes {
  const g = globalThis as { [key: symbol]: ContextSizes | undefined }
  let contexts = g[CONTEXTS_KEY]
  if (!(contexts instanceof Map)) {
    contexts = new Map<string, ContextSize>()
    g[CONTEXTS_KEY] = contexts
  }
  return contexts
}

/**
 * The context size after a step, from its `data.tokens`: `input + cache.read
 * + cache.write + output + reasoning`. Undefined unless every field used is a
 * finite number `>= 0` — a malformed step must not overwrite a good size.
 */
export function contextTokensFromStep(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const tokens = (data as { tokens?: unknown }).tokens
  if (typeof tokens !== "object" || tokens === null) return undefined
  const t = tokens as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: unknown }
  const cache = typeof t.cache === "object" && t.cache !== null ? (t.cache as { read?: unknown; write?: unknown }) : undefined
  if (cache === undefined) return undefined
  const fields = [t.input, t.output, t.reasoning, cache.read, cache.write]
  if (fields.some((f) => typeof f !== "number" || !Number.isFinite(f) || f < 0)) return undefined
  return (fields as number[]).reduce((sum, f) => sum + f, 0)
}

/**
 * Records one `session.step.ended` event: on a well-formed event stores
 * `{ tokens, at }` under `data.sessionID` (last step wins) and returns true.
 * Anything else changes nothing and returns false. Never throws.
 *
 * A total of 0 (all five fields zero) is well-formed but carries no size:
 * it preserves any previous entry (a host that stops reporting usage must
 * not erase a known-good size) and returns false. Individual zero fields
 * are fine, and a smaller positive total (compaction) still overwrites.
 */
export function recordStepEvent(contexts: ContextSizes, event: unknown, at: number): boolean {
  if (typeof event !== "object" || event === null) return false
  const data = (event as { data?: unknown }).data
  if (typeof data !== "object" || data === null) return false
  const sessionID = (data as { sessionID?: unknown }).sessionID
  if (typeof sessionID !== "string" || sessionID === "") return false
  const tokens = contextTokensFromStep(data)
  if (tokens === undefined || tokens === 0) return false
  contexts.set(sessionID, { tokens, at })
  return true
}

/**
 * The sessions holding a provider's KV right now:
 * 1. every session in a turn (`running`);
 * 2. every ancestor (transitive, cycle-safe, via the record's `parentID`
 *    chain) of a running session, on whatever provider it runs;
 * 3. primary sessions (no `parentID`) whose turn ended less than `holdMs` ago
 *    (`idle` defined and `now - idle < holdMs`); `holdMs` of 0 turns this off.
 * With no record, only rule 1 applies.
 */
export function holdingSessions(
  record: SessionRecord | undefined,
  running: ReadonlyMap<string, string>,
  now: number,
  holdMs: number,
): Set<string> {
  const holders = new Set<string>(running.keys())
  if (record === undefined) return holders
  for (const id of running.keys()) {
    const seen = new Set<string>([id])
    let current = id
    for (;;) {
      const parentID = record.get(current)?.parentID
      if (!parentID || seen.has(parentID)) break // no parent, or a cycle: stop this chain
      seen.add(parentID)
      holders.add(parentID)
      current = parentID
    }
  }
  if (holdMs > 0) {
    for (const row of record.values()) {
      if (!row.parentID && row.idle !== undefined && now - row.idle < holdMs) holders.add(row.id)
    }
  }
  return holders
}

/**
 * The recorded context sizes of `holders`, summed per provider. A holder's
 * provider is `running.get(id)`, else the row's `providerID` when it is not
 * the `tier` placeholder; a holder with no known provider or no recorded size
 * contributes nothing.
 */
export function committedByProvider(
  record: SessionRecord | undefined,
  running: ReadonlyMap<string, string>,
  holders: ReadonlySet<string>,
  contexts: ContextSizes,
): Map<string, number> {
  const committed = new Map<string, number>()
  for (const id of holders) {
    const size = contexts.get(id)
    if (size === undefined) continue
    let providerID = running.get(id)
    if (providerID === undefined) {
      const row = record?.get(id)
      if (row !== undefined && row.providerID !== TIER_PROVIDER) providerID = row.providerID
    }
    if (providerID === undefined) continue
    committed.set(providerID, (committed.get(providerID) ?? 0) + size.tokens)
  }
  return committed
}

/** Drops entries older than `maxIdleMs` whose session no longer holds. Holders keep theirs however old. */
export function pruneContexts(contexts: ContextSizes, holders: ReadonlySet<string>, now: number, maxIdleMs: number): void {
  for (const [sessionID, size] of [...contexts]) {
    if (now - size.at > maxIdleMs && !holders.has(sessionID)) contexts.delete(sessionID)
  }
}
