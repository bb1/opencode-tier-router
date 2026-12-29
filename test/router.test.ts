import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LimitBoard, type LimitSource } from "../src/board.ts"
import { createHistory } from "../src/history.ts"
import { parseModel, parseOptions } from "../src/options.ts"
import { choose } from "../src/policy.ts"
import { createRouter, isQuotaError, RouterFault, RouterRefusal, type RetryEvent, type RouterDeps, type SessionView } from "../src/router.ts"
import type { Placement } from "../src/sessions.ts"
import type { ModelRef, Options, ProviderState, Snapshot } from "../src/types.ts"

const NOW = Date.parse("2026-12-15T12:00:00Z")
const m = parseModel
const S = "ses_1"
const KEY = `session/${S}`

function makeOptions(tiers: Record<string, unknown>): Options {
  const { options, errors } = parseOptions({ tiers })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options
}
const MID = { models: ["basalt/q#xhigh", "corridor-inference/q", { model: "claude-agent/sonnet#medium", ceiling: 70 }] }
const SENIOR = { models: [{ model: "openai/sol#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" }
const OPTIONS = makeOptions({ mid: MID, senior: SENIOR })

const p = (kind: "local" | "cloud", state: ProviderState["state"], extra: Partial<ProviderState> = {}): ProviderState => ({
  kind, state, hasLogin: true, running: 0, detail: "", ...extra,
})
const allUp = (): Record<string, ProviderState> => ({
  basalt: p("local", "ok"),
  "corridor-inference": p("local", "ok"),
  "claude-agent": p("cloud", "ok", { usedPct: 10 }),
  openai: p("cloud", "ok", { usedPct: 10 }),
})

/**
 * Fake deps that record every call. The board returns `providers` as a snapshot and,
 * like LimitBoard, counts running sessions in a map of session → provider.
 */
function setup(model: string, init: { record?: unknown; options?: Options; board?: RouterDeps["board"]; failSwitch?: boolean } = {}) {
  const initial = m(model)
  const models = new Map<string, ModelRef>() // sessionID → model set by switchModel; others report `initial`
  const kv = new Map<string, unknown>()
  if (init.record !== undefined) kv.set(KEY, init.record)
  const calls = {
    getSession: 0,
    switchModel: [] as ModelRef[],
    set: [] as [string, unknown][],
    remove: [] as string[],
    snapshot: [] as boolean[],
    started: [] as [string, string][],
    startedOpts: [] as (boolean | undefined)[],
    startedModels: [] as (ModelRef | undefined)[],
    finished: [] as string[],
    finishedReasons: [] as (string | undefined)[],
    marked: [] as [string, number, string][],
    contradicted: [] as string[],
    removed: [] as string[],
    history: [] as [string, string | undefined][],
    refresh: 0,
    logs: [] as string[],
  }
  const counted = new Map<string, string>() // sessionID → providerID
  const placed = new Map<string, Placement>() // sessionID → placement: the fresh placements
  const running = (providerID: string) => [...counted.values()].filter((v) => v === providerID).length
  // `queue` feeds the next snapshots in order; once empty, `providers` is used
  const env = { providers: allUp(), queue: [] as Record<string, ProviderState>[], options: init.options ?? OPTIONS, missing: new Set<string>() }
  const deps: RouterDeps = {
    async getSession(id) {
      calls.getSession++
      await Promise.resolve()
      const view: SessionView = { id, model: models.get(id) ?? initial }
      return view
    },
    async switchModel(id, model) {
      if (init.failSwitch) {
        await Promise.resolve()
        throw new Error("switch failed")
      }
      await Promise.resolve()
      calls.switchModel.push(model)
      models.set(id, model)
    },
    async removeSession(id) { calls.removed.push(id) },
    async hasHistory(id, admitted) { calls.history.push([id, admitted]); return false },
    registry: {
      async refresh() { calls.refresh++ },
      missing: (tier) => env.missing.has(tier),
    },
    store: {
      async get(k) { return kv.get(k) },
      async set(k, v) { calls.set.push([k, v]); kv.set(k, v) },
      async remove(k) { calls.remove.push(k); kv.delete(k) },
    },
    board: init.board ?? {
      async snapshot(cloud) {
        calls.snapshot.push(cloud)
        await Promise.resolve()
        return { at: NOW, cloud, providers: env.queue.shift() ?? env.providers }
      },
      markExhausted(providerID, untilMs, detail) { calls.marked.push([providerID, untilMs, detail]) },
      noteQuotaError(providerID) { calls.contradicted.push(providerID) },
      started(sessionID, providerID, opts) { calls.started.push([sessionID, providerID]); calls.startedOpts.push(opts?.subagent); calls.startedModels.push(opts?.model); counted.set(sessionID, providerID) },
      finished(sessionID, reason) { calls.finished.push(sessionID); calls.finishedReasons.push(reason); counted.delete(sessionID) },
      place(sessionID, providerID) { const previous = placed.get(sessionID); placed.set(sessionID, { providerID, at: NOW }); return previous },
      unplace(sessionID, previous) { if (previous !== undefined) placed.set(sessionID, previous); else placed.delete(sessionID) },
      recount: (snap) => snap, // running counts come from `providers` in these tests
      counted: (sessionID) => counted.get(sessionID),
      holds: (sessionID) => placed.get(sessionID)?.providerID ?? counted.get(sessionID), // a placement wins over the counted turn, as runningOn does
      charges: () => new Set<string>(),
    },
    now: () => NOW,
    log: (line) => void calls.logs.push(line),
  }
  const router = createRouter(() => env.options, deps)
  return { router, deps, kv, calls, env, running }
}

test("session on tier/mid → switchModel called once with basalt/q#xhigh; record stored; started(session, \"basalt\")", async () => {
  const { router, kv, calls } = setup("tier/mid")
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
  expect(kv.get(KEY)).toEqual({ tier: "mid", current: m("basalt/q#xhigh"), via: "models" })
  expect(calls.started).toEqual([[S, "basalt"]])
})

test("the route passes the chosen model, not the session's", async () => {
  const { router, calls } = setup("tier/mid") // the session's model is the tier synthetic itself
  await router.onPrompt(S)
  expect(calls.startedModels.at(-1)).toEqual(m("basalt/q#xhigh"))
  expect(calls.startedModels.at(-1)).not.toEqual(m("tier/mid"))
})

test("no routed model is ever a tier synthetic", async () => {
  const { router, calls } = setup("tier/mid")
  await router.onPrompt(S)
  for (const model of calls.startedModels) {
    expect(model).toBeDefined()
    expect(model!.providerID).not.toBe("tier")
    expect(model!.id.startsWith("tier/")).toBe(false)
  }
})

test("second prompt, session now on basalt/q#xhigh, still eligible → no switchModel; record unchanged (sticky)", async () => {
  const { router, kv, calls, env } = setup("tier/mid")
  await router.onPrompt(S)
  const before = structuredClone(kv.get(KEY))
  // corridor now has fewer running sessions; without stickiness the group rule would move the session
  env.providers = { ...allUp(), basalt: p("local", "ok", { running: 3 }) }
  await router.onPrompt(S)
  expect(calls.switchModel).toHaveLength(1)
  expect(kv.get(KEY)).toEqual(before)
  expect(router.takeRoutingLine(S)).toBe("[router] mid → basalt/q#xhigh (sticky)")
})

test("second prompt, basalt now down → switchModel to corridor-inference/q; started moves", async () => {
  const { router, kv, calls, env } = setup("tier/mid")
  await router.onPrompt(S)
  env.providers = { ...allUp(), basalt: p("local", "down") }
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh"), m("corridor-inference/q")])
  expect(kv.get(KEY)).toEqual({ tier: "mid", current: m("corridor-inference/q"), via: "models" })
  expect(calls.started.at(-1)).toEqual([S, "corridor-inference"])
})

test("session on a real model with no record → nothing called", async () => {
  const { router, calls } = setup("openai/sol#medium")
  await router.onPrompt(S)
  expect(calls.snapshot).toEqual([])
  expect(calls.switchModel).toEqual([])
  expect(calls.set).toEqual([])
  expect(calls.remove).toEqual([])
  expect(calls.started).toEqual([])
  expect(router.takeRoutingLine(S)).toBeUndefined()
})

test("recorded session whose model was changed by hand → record removed; no switchModel", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, kv, calls } = setup("openai/sol#medium", { record })
  await router.onPrompt(S)
  expect(kv.has(KEY)).toBe(false)
  expect(calls.remove).toEqual([KEY])
  expect(calls.switchModel).toEqual([])
  expect(calls.snapshot).toEqual([])
  expect(calls.started).toEqual([])
})

test("session on tier/nope → throws /unknown tier \"nope\"/", async () => {
  const { router, calls } = setup("tier/nope")
  await expect(router.onPrompt(S)).rejects.toThrow(/unknown tier "nope"/)
  expect(calls.switchModel).toEqual([])
  expect(calls.set).toEqual([])
})

test("session on tier/constructor → unknown tier, not a prototype member", async () => {
  const { router } = setup("tier/constructor")
  await expect(router.onPrompt(S)).rejects.toThrow(/unknown tier "constructor"/)
})

test("recorded session whose tier was removed from options → record removed; no throw (Review Focus 3)", async () => {
  const { router, kv, calls, env } = setup("tier/mid")
  await router.onPrompt(S)
  env.options = makeOptions({ senior: SENIOR })
  await router.onPrompt(S) // resolves: the session keeps running on basalt/q#xhigh
  expect(kv.has(KEY)).toBe(false)
  expect(calls.remove).toEqual([KEY])
  expect(calls.switchModel).toHaveLength(1)
})

test("policy refuses → onPrompt rejects with the policy message; no switchModel; no record written", async () => {
  const { router, kv, calls, env } = setup("tier/mid")
  env.providers = { basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  router.setCloud(false)
  const expected = choose(OPTIONS.tiers.mid!, { at: NOW, cloud: false, providers: env.providers }, OPTIONS)
  if (expected.kind !== "refuse") throw new Error("fixture must refuse")
  await expect(router.onPrompt(S)).rejects.toThrow(expected.message)
  expect(expected.message.startsWith("mid unavailable: ")).toBe(true)
  expect(calls.switchModel).toEqual([])
  expect(kv.has(KEY)).toBe(false)
  expect(calls.set.filter(([k]) => k.startsWith("session/"))).toEqual([]) // the cloud switch itself is stored
  expect(calls.started).toEqual([])
})

test("session on fallback, cloud eligible again → next prompt switches back to the cloud model", async () => {
  const { router, kv, calls, env } = setup("tier/senior")
  env.providers = { ...allUp(), openai: p("cloud", "exhausted") }
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
  expect(kv.get(KEY)).toEqual({ tier: "senior", current: m("basalt/q#xhigh"), via: "fallback" })
  expect(router.takeRoutingLine(S)).toStartWith("[router] senior → basalt/q#xhigh (fallback: openai exhausted")

  env.providers = allUp()
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh"), m("openai/sol#medium")])
  expect(kv.get(KEY)).toEqual({ tier: "senior", current: m("openai/sol#medium"), via: "models" })
  expect(calls.started.at(-1)).toEqual([S, "openai"])
})

test("two onPrompt calls for one session without awaiting → switchModel called once; running count 1 (Review Focus 4)", async () => {
  const { router, calls, running } = setup("tier/mid")
  await Promise.all([router.onPrompt(S), router.onPrompt(S)])
  expect(calls.getSession).toBe(2)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
  expect(running("basalt")).toBe(1)
  expect(running("corridor-inference")).toBe(0)
})

test("prompt, onIdle, second prompt on the same sticky model → running count restored to 1; switchModel once in total", async () => {
  const { router, calls, running } = setup("tier/mid")
  await router.onPrompt(S)
  router.onIdle(S)
  expect(running("basalt")).toBe(0)
  await router.onPrompt(S)
  expect(running("basalt")).toBe(1)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
})

test("a refused prompt does not block the next prompt for the same session", async () => {
  const { router, calls, env } = setup("tier/mid")
  env.queue = [{ basalt: p("local", "down"), "corridor-inference": p("local", "down") }]
  router.setCloud(false)
  const first = router.onPrompt(S)
  const second = router.onPrompt(S) // queued behind the refused one
  await expect(first).rejects.toThrow(/^mid unavailable: /)
  await second
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
})

test("takeRoutingLine returns \"[router] mid → basalt/q#xhigh (…)\" once, then undefined", async () => {
  const { router } = setup("tier/mid")
  await router.onPrompt(S)
  expect(router.takeRoutingLine(S)).toBe("[router] mid → basalt/q#xhigh (basalt 0 running)")
  expect(router.takeRoutingLine(S)).toBeUndefined()
})

test("onIdle → board.finished(session)", () => {
  const { router, calls } = setup("tier/mid")
  router.onIdle(S)
  expect(calls.finished).toEqual([S])
  expect(calls.finishedReasons).toEqual([undefined]) // no reason: the board defaults to "idle"
})

test("started carries the subagent flag from parentID", async () => {
  const primary = setup("tier/mid")
  await primary.router.onPrompt(S)
  expect(primary.calls.startedOpts).toEqual([false]) // a primary session (no parentID)

  const child = setup("tier/mid")
  const realGet = child.deps.getSession
  child.deps.getSession = async (id) => ({ ...(await realGet(id)), parentID: "parent" })
  await child.router.onPrompt(S)
  expect(child.calls.startedOpts).toEqual([true]) // a subagent session
})

test("a prompt that fails after started releases the session as 'failed'", async () => {
  const { router, deps, calls } = setup("tier/mid")
  const real = deps.switchModel
  let failNext = true
  deps.switchModel = async (id, model) => {
    if (failNext) { failNext = false; throw new Error("switch failed") }
    return real(id, model)
  }
  await router.onPrompt(S).then(() => undefined, () => undefined)
  expect(calls.finished).toEqual([S])
  expect(calls.finishedReasons).toEqual(["failed"])
})

test("isQuotaError: { status: 429, message: \"subscription_sharing_usage_limit_exceeded: …\" } → true", () => {
  expect(isQuotaError({
    status: 429,
    message: "subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit.",
  })).toBe(true)
  expect(isQuotaError({ status: 429, type: "insufficient_quota" })).toBe(true)
})

test("isQuotaError: { status: 429, message: \"Too many requests, slow down\" } → false;  { status: 500, message: \"quota\" } → false", () => {
  expect(isQuotaError({ status: 429, message: "Too many requests, slow down" })).toBe(false)
  expect(isQuotaError({ status: 500, message: "quota" })).toBe(false)
  expect(isQuotaError({})).toBe(false)
})

const retryEvent = (model: string, error: RetryEvent["error"]): RetryEvent => ({
  model: m(model), error, decision: { retry: true, delay: 2000 },
})

test("onRetry on provider \"tier\" → decision { retry: false }", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("tier/mid", { status: 500, message: "connection refused" })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: false })
  expect(calls.marked).toEqual([])
})

test("onRetry quota on openai → markExhausted(\"openai\", now + 15 min, …); decision { retry: false }", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("openai/sol#medium", {
    status: 429,
    message: "subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit.",
  })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: false })
  expect(calls.marked).toHaveLength(1)
  const [provider, until, detail] = calls.marked[0]!
  expect(provider).toBe("openai")
  expect(until).toBe(NOW + 15 * 60_000)
  expect(detail).toContain("openai/sol#medium")
  expect(detail).not.toContain("ChatGPT user") // nothing from the provider's message text
  expect(calls.contradicted).toEqual(["openai"]) // the quota error is recorded as a contradiction
})

test("onRetry plain 429 → decision untouched; markExhausted not called", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("openai/sol#medium", { status: 429, message: "Too many requests, slow down" })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: true, delay: 2000 })
  expect(calls.marked).toEqual([])
})

test("onRetry quota on a credit-gated model (fable) → vetoed, but the provider is neither marked nor contradicted", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("claude-agent/claude-fable-5-2#medium", {
    status: 429,
    message: "You're out of usage credits.",
    retryAfterMs: 365 * 24 * 3_600_000, // the stated reset (1/1/2027); a mark would hold the provider for MAX_MARK_MS
  })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: false }) // the retry is vetoed
  expect(calls.marked).toEqual([])             // fable's credit error must not exhaust the whole provider
  expect(calls.contradicted).toEqual([])       // ...nor set a provider-wide contradiction (recovery unverified)
})

test("onRetry quota on a non-gated claude model (opus) → the provider is still marked and contradicted", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("claude-agent/opus#high", { status: 429, message: "usage limit exceeded" })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: false })
  expect(calls.marked).toHaveLength(1)
  expect(calls.marked[0]![0]).toBe("claude-agent")
  expect(calls.contradicted).toEqual(["claude-agent"])
})

test("onIdle and onRetry never throw", () => {
  const { router } = setup("tier/mid")
  expect(() => router.onRetry({} as RetryEvent)).not.toThrow()
  expect(() => router.onRetry(null as unknown as RetryEvent)).not.toThrow()
})

test("setCloud(false) → next snapshot requested with cloud false", async () => {
  const { router, calls } = setup("tier/mid")
  expect(router.cloud()).toBe(true)
  router.setCloud(false)
  expect(router.cloud()).toBe(false)
  await router.onPrompt(S)
  expect(calls.snapshot).toEqual([false])
})

// ---- fix round 1 ----

test("isQuotaError: a per-minute rate limit is not a quota error (I1)", () => {
  expect(isQuotaError({ status: 429, type: "rate_limit_exceeded" })).toBe(false)
  expect(isQuotaError({ status: 429, message: "rate_limit_exceeded: slow down" })).toBe(false)
})

test("isQuotaError: spend_limit_exceeded and the subscription-sharing message are quota errors (I1)", () => {
  expect(isQuotaError({ status: 429, type: "spend_limit_exceeded" })).toBe(true)
  expect(isQuotaError({
    status: 429,
    message: "subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit.",
  })).toBe(true)
})

test("switchModel rejects → onPrompt rejects with that error; no record; not counted as running; next prompt still runs (I2a)", async () => {
  const { router, deps, kv, calls, running } = setup("tier/mid")
  const boom = new Error("switch failed")
  const real = deps.switchModel
  let failNext = true
  deps.switchModel = async (id, model) => {
    if (!failNext) return real(id, model)
    failNext = false
    throw boom
  }
  const first = router.onPrompt(S)
  const second = router.onPrompt(S) // queued behind the failing one
  const err = await first.then(() => undefined, (e: unknown) => e)
  expect(err).toBeInstanceOf(RouterFault)
  expect((err as RouterFault).cause).toBe(boom)
  await second
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")]) // only the second prompt's switch
  expect(calls.finished).toEqual([S]) // the failed attempt was counted at choice time, then released
  expect(running("basalt")).toBe(1)
  expect(kv.get(KEY)).toEqual({ tier: "mid", current: m("basalt/q#xhigh"), via: "models" })
})

test("getSession rejection propagates by identity, not as a RouterFault: tier-ness is unknown (I2b)", async () => {
  const a = setup("tier/mid")
  const e1 = new Error("no session")
  a.deps.getSession = async () => { throw e1 }
  await expect(a.router.onPrompt(S)).rejects.toBe(e1)
})

// ---- Task 7 fix round: typed errors, record before switch (I1) ----

const rejection = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection") }, (e: unknown) => e)

test("tier session, store.set rejects → RouterFault with that cause; switchModel not called; next prompt routes (I1)", async () => {
  const { router, deps, kv, calls, running } = setup("tier/mid")
  const full = new Error("store full")
  const realSet = deps.store.set
  let failNext = true
  deps.store.set = async (k, v) => {
    if (!failNext) return realSet(k, v)
    failNext = false
    throw full
  }
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterFault)
  expect((err as RouterFault).cause).toBe(full)
  expect(calls.switchModel).toEqual([])
  expect(running("basalt")).toBe(0)

  await router.onPrompt(S) // the session is still on tier/mid, so it is routed again
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
  expect(kv.get(KEY)).toEqual({ tier: "mid", current: m("basalt/q#xhigh"), via: "models" })
  expect(running("basalt")).toBe(1)
})

test("tier session, switchModel rejects → RouterFault with that cause; no record afterwards; not counted as running (I1)", async () => {
  const { router, deps, kv, calls, running } = setup("tier/mid")
  const boom = new Error("switch failed")
  deps.switchModel = async () => { throw boom }
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterFault)
  expect((err as RouterFault).cause).toBe(boom)
  expect(calls.set).toHaveLength(1) // the record was written first …
  expect(kv.has(KEY)).toBe(false) // … and removed again
  expect(running("basalt")).toBe(0)
  expect(router.takeRoutingLine(S)).toBeUndefined()
})

test("tier session, switchModel and the rollback both reject → RouterFault with the switch error as cause (I1)", async () => {
  const { router, deps } = setup("tier/mid")
  const boom = new Error("switch failed")
  deps.switchModel = async () => { throw boom }
  deps.store.remove = async () => { throw new Error("remove failed") }
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterFault)
  expect((err as RouterFault).cause).toBe(boom)
})

test("recorded session on a real model, store.set rejects → the raw error, not a RouterFault (I1)", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, deps, calls, running } = setup("basalt/q#xhigh", { record })
  const full = new Error("store full")
  deps.store.set = async () => { throw full }
  await expect(router.onPrompt(S)).rejects.toBe(full)
  expect(calls.switchModel).toEqual([])
  expect(running("basalt")).toBe(0)
})

test("recorded session on a real model, switchModel rejects → raw error; the previous record is restored (I1)", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, deps, kv, env, running } = setup("basalt/q#xhigh", { record })
  env.providers = { ...allUp(), basalt: p("local", "down") } // forces a move to corridor
  const boom = new Error("switch failed")
  deps.switchModel = async () => { throw boom }
  await expect(router.onPrompt(S)).rejects.toBe(boom)
  expect(kv.get(KEY)).toEqual(record)
  expect(running("corridor-inference")).toBe(0)
})

test("policy refusal and unknown tier are RouterRefusal with the message unchanged (I1)", async () => {
  const a = setup("tier/nope")
  const e1 = await rejection(a.router.onPrompt(S))
  expect(e1).toBeInstanceOf(RouterRefusal)
  expect((e1 as Error).message).toBe('unknown tier "nope"')

  const b = setup("tier/mid")
  b.env.providers = { basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  b.router.setCloud(false)
  const e2 = await rejection(b.router.onPrompt(S))
  expect(e2).toBeInstanceOf(RouterRefusal)
  expect((e2 as Error).message).toStartWith("mid unavailable: ")
})

test("a refusal of a recorded session on a real model is a RouterRefusal too (I1)", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, env } = setup("basalt/q#xhigh", { record })
  env.providers = { basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  router.setCloud(false)
  expect(await rejection(router.onPrompt(S))).toBeInstanceOf(RouterRefusal)
})

test("tier session, snapshot rejects → RouterFault; recorded session on a real model → raw (I1)", async () => {
  const a = setup("tier/mid")
  const down = new Error("board down")
  a.deps.board.snapshot = async () => { throw down }
  const e1 = await rejection(a.router.onPrompt(S))
  expect(e1).toBeInstanceOf(RouterFault)
  expect((e1 as RouterFault).cause).toBe(down)

  const b = setup("basalt/q#xhigh", { record: { tier: "mid", current: m("basalt/q#xhigh"), via: "models" } })
  b.deps.board.snapshot = async () => { throw down }
  await expect(b.router.onPrompt(S)).rejects.toBe(down)
})

// ---- Task 7 fix round: retryAfterMs (F2) ----

test("429 with retryAfterMs 1 h and a plain message → quota; marked until now + 1 h (F2)", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("openai/sol#medium", { status: 429, message: "Too many requests", retryAfterMs: 3_600_000 })
  expect(isQuotaError(e.error)).toBe(true)
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: false })
  expect(calls.marked.map(([p, u]) => [p, u])).toEqual([["openai", NOW + 3_600_000]])
})

test("429 with retryAfterMs 20 s and a plain message → not quota; untouched (F2)", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("openai/sol#medium", { status: 429, message: "Too many requests", retryAfterMs: 20_000 })
  expect(isQuotaError(e.error)).toBe(false)
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: true, delay: 2000 })
  expect(calls.marked).toEqual([])
})

const SHARING = "subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit."

test("the subscription-sharing message without retryAfterMs → marked until now + 15 min (F2)", () => {
  const { router, calls } = setup("tier/mid")
  router.onRetry(retryEvent("openai/sol#medium", { status: 429, message: SHARING }))
  expect(calls.marked.map(([p, u]) => [p, u])).toEqual([["openai", NOW + 15 * 60_000]])
})

test("the subscription-sharing message with retryAfterMs 2 h → marked until now + 2 h (F2)", () => {
  const { router, calls } = setup("tier/mid")
  router.onRetry(retryEvent("openai/sol#medium", { status: 429, message: SHARING, retryAfterMs: 7_200_000 }))
  expect(calls.marked.map(([p, u]) => [p, u])).toEqual([["openai", NOW + 7_200_000]])
})

test("retryAfterMs NaN is ignored: not a quota error alone, and the cooldown applies to a quota message (F2)", () => {
  expect(isQuotaError({ status: 429, message: "Too many requests", retryAfterMs: NaN })).toBe(false)
  const { router, calls } = setup("tier/mid")
  router.onRetry(retryEvent("openai/sol#medium", { status: 429, message: SHARING, retryAfterMs: NaN }))
  expect(calls.marked.map(([p, u]) => [p, u])).toEqual([["openai", NOW + 15 * 60_000]])
})

test("257 routed sessions → the first session's routing line is gone, the last is present (I2c)", async () => {
  const { router } = setup("tier/mid")
  const ids = Array.from({ length: 257 }, (_, i) => `ses_${i}`)
  for (const id of ids) await router.onPrompt(id)
  expect(router.takeRoutingLine(ids[0]!)).toBeUndefined()
  expect(router.takeRoutingLine(ids[1]!)).toStartWith("[router] mid → ")
  expect(router.takeRoutingLine(ids[256]!)).toStartWith("[router] mid → ")
})

test("record without variant, session reports variant \"default\" → still managed; no switchModel; record kept (F3)", async () => {
  const record = { tier: "mid", current: m("corridor-inference/q"), via: "models" }
  const { router, kv, calls, env } = setup("corridor-inference/q#default", { record })
  env.providers = { ...allUp(), basalt: p("local", "down") }
  await router.onPrompt(S)
  expect(calls.remove).toEqual([])
  expect(calls.switchModel).toEqual([])
  expect(kv.get(KEY)).toEqual(record)
  expect(calls.started).toEqual([[S, "corridor-inference"]])
  expect(router.takeRoutingLine(S)).toBe("[router] mid → corridor-inference/q (sticky)")
})

test("record with variant \"xhigh\", session reports variant \"default\" → released (F3)", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, kv, calls } = setup("basalt/q#default", { record })
  await router.onPrompt(S)
  expect(kv.has(KEY)).toBe(false)
  expect(calls.switchModel).toEqual([])
  expect(calls.started).toEqual([])
})

test("onRetry quota: markExhausted throws → decision { retry: false }; onRetry does not throw (F4)", () => {
  const { router, deps } = setup("tier/mid")
  deps.board.markExhausted = () => { throw new Error("board broke") }
  const e = retryEvent("openai/sol#medium", { status: 429, type: "insufficient_quota" })
  expect(() => router.onRetry(e)).not.toThrow()
  expect(e.decision).toEqual({ retry: false })
})

test("routed, line not taken, then a refused prompt → takeRoutingLine returns undefined (F5)", async () => {
  const { router, env } = setup("tier/mid")
  await router.onPrompt(S)
  env.providers = { basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  router.setCloud(false)
  await expect(router.onPrompt(S)).rejects.toThrow(/^mid unavailable: /)
  expect(router.takeRoutingLine(S)).toBeUndefined()
})

// ---- Task 8 live findings ----

/** A real LimitBoard over two live local probes that answer after a tick, and sessions on tier/mid. */
function liveBoard() {
  const tick = () => new Promise((r) => setTimeout(r, 1))
  const board = new LimitBoard({
    sources: [],
    probes: ["basalt", "corridor-inference"].map((providerID) => ({ providerID, alive: async () => (await tick(), true) })),
    hasLogin: async () => false,
    now: () => NOW,
  })
  const models = new Map<string, ModelRef>()
  const kv = new Map<string, unknown>()
  const deps: RouterDeps = {
    async getSession(id) { await tick(); return { id, parentID: "parent", model: models.get(id) ?? m("tier/mid") } },
    async switchModel(id, model) { await tick(); models.set(id, model) },
    async removeSession() {},
    async hasHistory() { return false },
    registry: { async refresh() {}, missing: () => false },
    store: { async get(k) { return kv.get(k) }, async set(k, v) { await tick(); kv.set(k, v) }, async remove(k) { kv.delete(k) } },
    board,
    now: () => NOW,
    log: () => {},
  }
  return { board, models, deps }
}

test("two sessions routed at once spread over the local group (live: both went to basalt)", async () => {
  const { models, deps } = liveBoard()
  const router = createRouter(() => OPTIONS, deps)
  await Promise.all([router.onPrompt("a"), router.onPrompt("b")])
  expect(new Set([models.get("a")!.providerID, models.get("b")!.providerID])).toEqual(new Set(["basalt", "corridor-inference"]))
  expect(router.takeRoutingLine("a")).toBe("[router] mid → basalt/q#xhigh (basalt 0 running)")
  expect(router.takeRoutingLine("b")).toBe("[router] mid → corridor-inference/q (corridor-inference 0 running)")
})

test("a session whose switch fails no longer counts as running (live race fix)", async () => {
  const { board, deps } = liveBoard()
  deps.switchModel = async () => { throw new Error("switch failed") }
  const router = createRouter(() => OPTIONS, deps)
  await expect(router.onPrompt("a")).rejects.toBeInstanceOf(RouterFault)
  expect((await board.snapshot(false)).providers.basalt!.running).toBe(0)
})

const DOWN = { basalt: p("local", "down"), "corridor-inference": p("local", "down"), "claude-agent": p("cloud", "exhausted", { usedPct: 100 }) }

test("a subagent's child refused on its tier model is removed, and the refusal still reaches the caller (live: it lingered)", async () => {
  const { router, deps, calls, env } = setup("tier/mid")
  env.providers = DOWN
  const real = deps.getSession
  deps.getSession = async (id) => ({ ...(await real(id)), parentID: "parent" })
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toStartWith("mid unavailable: ")
  expect(calls.removed).toEqual([S])
})

test("a refused primary session is kept", async () => {
  const { router, calls, env } = setup("tier/mid")
  env.providers = DOWN
  await expect(router.onPrompt(S)).rejects.toBeInstanceOf(RouterRefusal)
  expect(calls.removed).toEqual([])
})

test("a refused child already routed to a real model is kept: it holds earlier turns", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, deps, calls, env } = setup("basalt/q#xhigh", { record })
  env.providers = DOWN
  const real = deps.getSession
  deps.getSession = async (id) => ({ ...(await real(id)), parentID: "parent" })
  await expect(router.onPrompt(S)).rejects.toBeInstanceOf(RouterRefusal)
  expect(calls.removed).toEqual([])
})

test("a child refused on an unknown tier is removed too; a failing removal does not hide the refusal", async () => {
  const { router, deps, env } = setup("tier/nope")
  env.providers = DOWN
  const real = deps.getSession
  deps.getSession = async (id) => ({ ...(await real(id)), parentID: "parent" })
  deps.removeSession = async () => { throw new Error("remove failed") }
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toBe('unknown tier "nope"')
})

// ---- Task 8 review I1: removal only with positive proof of freshness ----

function refusedChild(model = "tier/mid", init: { record?: unknown } = {}) {
  const f = setup(model, init)
  f.env.providers = DOWN
  const real = f.deps.getSession
  f.deps.getSession = async (id) => ({ ...(await real(id)), parentID: "parent" })
  return f
}

test("I1: a fresh child (no record, no history) is removed; hasHistory gets the admitted message id", async () => {
  const { router, calls } = refusedChild()
  await expect(router.onPrompt(S, "msg_1")).rejects.toBeInstanceOf(RouterRefusal)
  expect(calls.history).toEqual([[S, "msg_1"]])
  expect(calls.removed).toEqual([S])
})

test("I1: a child with history, re-picked to tier/mid and refused, is kept", async () => {
  const { router, deps, calls } = refusedChild()
  deps.hasHistory = async () => true
  const err = await rejection(router.onPrompt(S, "msg_9"))
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toStartWith("mid unavailable: ")
  expect(calls.removed).toEqual([])
})

test("I1: a failing history check keeps the session; the refusal is unchanged", async () => {
  const { router, deps, calls } = refusedChild()
  deps.hasHistory = async () => { throw new Error("context unavailable") }
  const err = await rejection(router.onPrompt(S, "msg_1"))
  expect((err as Error).message).toStartWith("mid unavailable: ")
  expect(calls.removed).toEqual([])
})

test("I1: a child on tier/mid with a stored router record is kept, without even asking for history", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, calls } = refusedChild("tier/mid", { record })
  await expect(router.onPrompt(S, "msg_1")).rejects.toBeInstanceOf(RouterRefusal)
  expect(calls.removed).toEqual([])
  expect(calls.history).toEqual([])
})

test("I1: a failing record read keeps the session", async () => {
  const { router, deps, calls } = refusedChild()
  deps.store.get = async () => { throw new Error("storage down") }
  await expect(router.onPrompt(S, "msg_1")).rejects.toBeInstanceOf(RouterRefusal)
  expect(calls.removed).toEqual([])
})

// ---- Task 8 review F2/F3/F4: the registry check ----

const NOT_IN_REGISTRY = "mid unavailable: its models are not in the model registry right now"

test("F2: a tier session whose tier is configured but missing from the registry is refused with the registry message", async () => {
  const { router, env, calls } = setup("tier/mid", { options: makeOptions({ senior: SENIOR }) }) // checked options lack mid
  env.missing.add("mid")
  const err = await rejection(router.onPrompt(S))
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toBe(NOT_IN_REGISTRY)
  expect(calls.snapshot).toEqual([])
})

test("F2: a recorded session whose tier is missing from the registry is left untouched, record kept", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, env, kv, calls } = setup("basalt/q#xhigh", { record, options: makeOptions({ senior: SENIOR }) })
  env.missing.add("mid")
  await router.onPrompt(S)
  expect(kv.get(KEY)).toEqual(record)
  expect([calls.remove, calls.set, calls.switchModel, calls.snapshot, calls.started]).toEqual([[], [], [], [], []])
  expect(router.takeRoutingLine(S)).toBeUndefined()
})

test("F2: recovery: once the registry lists the tier again, both sessions are routed on their next prompt", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const a = setup("basalt/q#xhigh", { record, options: makeOptions({ senior: SENIOR }) })
  a.env.missing.add("mid")
  await a.router.onPrompt(S)
  a.env.missing.delete("mid")
  a.env.options = OPTIONS
  await a.router.onPrompt(S)
  expect(a.router.takeRoutingLine(S)).toBe("[router] mid → basalt/q#xhigh (sticky)")
  expect(a.kv.get(KEY)).toEqual(record)

  const b = setup("tier/mid", { options: makeOptions({ senior: SENIOR }) })
  b.env.missing.add("mid")
  await expect(b.router.onPrompt(S)).rejects.toThrow(NOT_IN_REGISTRY)
  b.env.missing.delete("mid")
  b.env.options = OPTIONS
  await b.router.onPrompt(S)
  expect(b.calls.switchModel).toEqual([m("basalt/q#xhigh")])
})

test("F2: a tier absent from the configured options still releases a recorded session", async () => {
  const record = { tier: "gone", current: m("basalt/q#xhigh"), via: "models" }
  const { router, kv, calls } = setup("basalt/q#xhigh", { record })
  await router.onPrompt(S)
  expect(kv.has(KEY)).toBe(false)
  expect(calls.switchModel).toEqual([])
})

test("F3: the registry is refreshed only for a tier session or a session with a valid record, before options are read", async () => {
  const plain = setup("basalt/q#xhigh")
  await plain.router.onPrompt(S)
  expect(plain.calls.refresh).toBe(0)

  const handPicked = setup("corridor-inference/q", { record: { tier: "mid", current: m("basalt/q#xhigh"), via: "models" } })
  await handPicked.router.onPrompt(S)
  expect(handPicked.calls.refresh).toBe(0)

  const tier = setup("tier/mid", { options: makeOptions({ senior: SENIOR }) })
  tier.deps.registry.refresh = async () => { tier.calls.refresh++; tier.env.options = OPTIONS } // the refresh brings mid in
  await tier.router.onPrompt(S)
  expect(tier.calls.refresh).toBe(1)
  expect(tier.calls.switchModel).toEqual([m("basalt/q#xhigh")])

  const recorded = setup("basalt/q#xhigh", { record: { tier: "mid", current: m("basalt/q#xhigh"), via: "models" } })
  await recorded.router.onPrompt(S)
  expect(recorded.calls.refresh).toBe(1)
})

// ---- final review A3: a quota mark lasts at most 7 days ----

test("A3: retryAfterMs of 30 days → marked for 7 days; the detail names the model", () => {
  const { router, calls } = setup("tier/mid")
  router.onRetry(retryEvent("openai/sol#medium", { status: 429, message: SHARING, retryAfterMs: 30 * 24 * 3_600_000 }))
  expect(calls.marked).toEqual([["openai", NOW + 7 * 24 * 3_600_000, "quota error (429) on openai/sol#medium"]])
})

test("A3: a cooldown longer than 7 days is capped too", () => {
  const { router, calls, env } = setup("tier/mid")
  env.options = { ...OPTIONS, cooldownMinutes: 30 * 24 * 60 }
  router.onRetry(retryEvent("openai/sol#medium", { status: 429, message: SHARING }))
  expect(calls.marked.map(([p, u]) => [p, u])).toEqual([["openai", NOW + 7 * 24 * 3_600_000]])
})

// ---- final review A6: routing reads only the providers of the tier being routed ----

class CountingSource {
  calls = 0
  constructor(readonly providerID: string, readonly ttlMs = 180_000) {}
  async read() { this.calls++; return { state: "ok" as const, usedPct: 10, detail: "10%" } }
}

function countingBoard() {
  const sources = { claude: new CountingSource("claude-agent"), openai: new CountingSource("openai") }
  const probed: string[] = []
  const logins: string[] = []
  const board = new LimitBoard({
    sources: [sources.claude, sources.openai],
    probes: ["basalt", "corridor-inference"].map((providerID) => ({ providerID, alive: async () => (probed.push(providerID), true) })),
    hasLogin: async (p) => (logins.push(p), true),
    now: () => NOW,
  })
  const models = new Map<string, ModelRef>()
  const kv = new Map<string, unknown>()
  const deps: RouterDeps = {
    async getSession(id) { return { id, model: models.get(id) ?? m(`tier/${id}`) } },
    async switchModel(id, model) { models.set(id, model) },
    async removeSession() {},
    async hasHistory() { return false },
    registry: { async refresh() {}, missing: () => false },
    store: { async get(k) { return kv.get(k) }, async set(k, v) { kv.set(k, v) }, async remove(k) { kv.delete(k) } },
    board,
    now: () => NOW,
    log: () => {},
  }
  return { sources, probed, logins, deps, models }
}

test("A6: routing a tier with only local entries reads no cloud source", async () => {
  const { sources, probed, logins, deps, models } = countingBoard()
  const router = createRouter(() => makeOptions({ junior: { models: ["basalt/q", "corridor-inference/q"] }, senior: SENIOR }), deps)
  await router.onPrompt("junior")
  expect(models.get("junior")).toEqual(m("basalt/q"))
  expect([sources.claude.calls, sources.openai.calls, logins]).toEqual([0, 0, []])
  expect(probed.sort()).toEqual(["basalt", "corridor-inference"])
})

test("A6: routing senior reads only senior's providers (its entries and its fallback)", async () => {
  const { sources, probed, logins, deps, models } = countingBoard()
  const router = createRouter(() => makeOptions({ mid: MID, senior: SENIOR }), deps)
  await router.onPrompt("senior")
  expect(models.get("senior")).toEqual(m("openai/sol#medium"))
  expect([sources.claude.calls, sources.openai.calls, logins]).toEqual([0, 1, ["openai"]])
  expect(probed).toEqual(["basalt"])
})

// ---- final review A7: the cloud switch survives a reload ----

test("A7: setCloud(false) is stored; a router rebuilt from the same store starts with cloud off", async () => {
  const { router, deps, kv, env } = setup("tier/mid")
  await router.setCloud(false)
  expect(kv.get("cloud-override")).toBe(false)
  const again = createRouter(() => env.options, deps)
  expect(again.cloud()).toBe(true) // nothing read yet
  await again.load()
  expect(again.cloud()).toBe(false)
})

test("A7: switching back to the configured value removes the stored override", async () => {
  const { router, deps, kv, env } = setup("tier/mid")
  await router.setCloud(false)
  await router.setCloud(true)
  expect(kv.has("cloud-override")).toBe(false)
  const again = createRouter(() => env.options, deps)
  await again.load()
  expect(again.cloud()).toBe(true)
})

test("A7: a failing store write still switches in memory and is logged", async () => {
  const { router, deps, calls } = setup("tier/mid")
  deps.store.set = async () => { throw new Error("disk full at https://x.test/a") }
  await router.setCloud(false)
  expect(router.cloud()).toBe(false)
  expect(calls.logs).toEqual(["[tier-router] could not save the cloud switch: Error: disk full at <url>"])
})

test("A7: a failing or odd stored value at load keeps the configured value; a failure is logged", async () => {
  const a = setup("tier/mid")
  a.deps.store.get = async () => { throw new Error("store down") }
  await a.router.load()
  expect(a.router.cloud()).toBe(true)
  expect(a.calls.logs).toEqual(["[tier-router] could not read the cloud switch: Error: store down"])
  const b = setup("tier/mid")
  b.kv.set("cloud-override", "off")
  await b.router.load()
  expect(b.router.cloud()).toBe(true)
})

// ---- final review B3: a session re-sent on tier/* stays on its model ----

test("B3: two prompts both arriving on tier/mid, running counts skewed to the other endpoint → the same model both times", async () => {
  const { router, deps, calls, env } = setup("tier/mid")
  deps.getSession = async (id) => ({ id, model: m("tier/mid") }) // the client sends the tier model every time
  await router.onPrompt(S)
  env.providers = { ...allUp(), basalt: p("local", "ok", { running: 3 }) } // corridor now looks better
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh"), m("basalt/q#xhigh")])
  expect(router.takeRoutingLine(S)).toBe("[router] mid → basalt/q#xhigh (sticky)")
})

test("B3: a record for another tier, or on the fallback, is not sticky for a tier/* arrival", async () => {
  const other = setup("tier/mid", { record: { tier: "senior", current: m("corridor-inference/q"), via: "models" } })
  other.env.providers = { ...allUp(), basalt: p("local", "ok", { running: 3 }) }
  await other.router.onPrompt(S)
  expect(other.calls.switchModel).toEqual([m("corridor-inference/q")])
  expect(other.router.takeRoutingLine(S)).toBe("[router] mid → corridor-inference/q (corridor-inference 0 running)")
})

test("B3: a failing record read on a tier/* arrival routes afresh", async () => {
  const { router, deps, calls } = setup("tier/mid")
  deps.store.get = async () => { throw new Error("store down") }
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
})

// ---- final review A4: a release is logged; managed sessions are counted ----

test("A4: a session whose model was picked by hand is released with one log line naming both models", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const { router, calls } = setup("basalt/q#default", { record })
  await router.onPrompt(S)
  expect(calls.logs).toEqual([
    "[tier-router] released session ses_1: model changed by hand (recorded basalt/q#xhigh, session on basalt/q#default)",
  ])
})

test("A4: a session whose tier was removed from the config is released with one log line", async () => {
  const { router, calls, env } = setup("tier/mid")
  await router.onPrompt(S)
  env.options = makeOptions({ senior: SENIOR })
  await router.onPrompt(S)
  expect(calls.logs).toEqual([
    '[tier-router] released session ses_1: tier "mid" is no longer configured (recorded basalt/q#xhigh, session on basalt/q#xhigh)',
  ])
})

test("A4: managedCount counts sessions routed since load that still hold a record", async () => {
  const { router, deps, env } = setup("tier/mid")
  expect(router.managedCount()).toBe(0)
  await router.onPrompt("a")
  await router.onPrompt("b")
  await router.onPrompt("a") // sticky: still one session
  expect(router.managedCount()).toBe(2)
  deps.getSession = async (id) => ({ id, model: m("corridor-inference/q") }) // picked by hand
  await router.onPrompt("a")
  expect(router.managedCount()).toBe(1)
  env.providers = { basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  deps.getSession = async (id) => ({ id, model: m("tier/mid") })
  router.setCloud(false)
  await expect(router.onPrompt("c")).rejects.toBeInstanceOf(RouterRefusal) // refused: never managed
  expect(router.managedCount()).toBe(1)
})

test("A4: a fresh route whose switch fails is not counted", async () => {
  const { router, deps } = setup("tier/mid")
  deps.switchModel = async () => { throw new Error("switch failed") }
  await expect(router.onPrompt(S)).rejects.toBeInstanceOf(RouterFault)
  expect(router.managedCount()).toBe(0)
})

// ---- final review A5: onPrompt reports what was routed ----

test("A5: onPrompt resolves with what was routed: line, primary, sticky, tier, model, via, reason", async () => {
  const { router, deps } = setup("tier/mid")
  expect(await router.onPrompt(S)).toEqual({
    kind: "routed", line: "[router] mid → basalt/q#xhigh (basalt 0 running)", primary: true, sticky: false,
    tier: "mid", model: m("basalt/q#xhigh"), via: "models", reason: "basalt 0 running",
  })
  expect(await router.onPrompt(S)).toMatchObject({ kind: "routed", line: "[router] mid → basalt/q#xhigh (sticky)", primary: true, sticky: true })
  const real = deps.getSession
  deps.getSession = async (id) => ({ ...(await real(id)), parentID: "parent" })
  expect(await router.onPrompt("child")).toMatchObject({ kind: "routed", primary: false, sticky: false })
})

test("CE: a fallback route resolves with fallbackWhy; an overflow route with spend and cap", async () => {
  const fb = setup("tier/senior")
  fb.env.providers = { ...allUp(), openai: p("cloud", "exhausted") }
  expect(await fb.router.onPrompt(S)).toMatchObject({ kind: "routed", via: "fallback", fallbackWhy: "openai exhausted", sticky: false })

  const ov = setup("tier/principal", { options: makeOptions({ principal: { models: ["openai/sol", "openrouter/x"], fallback: "basalt/q" } }) })
  ov.env.providers = { ...allUp(), openai: p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 1 }) }
  expect(await ov.router.onPrompt(S)).toMatchObject({ kind: "routed", via: "models", overflow: { spendUSD: 1, capUSD: 10 }, sticky: false })
})

test("CE: a release resolves with kind released, whether the session is primary, and why", async () => {
  const record = { tier: "mid", current: m("basalt/q#xhigh"), via: "models" }
  const hand = setup("corridor-inference/q", { record })
  expect(await hand.router.onPrompt(S)).toEqual({ kind: "released", primary: true, reason: "model changed by hand" })
  const gone = setup("basalt/q#xhigh", { record: { ...record, tier: "gone" } })
  expect(await gone.router.onPrompt(S)).toEqual({ kind: "released", primary: true, reason: 'tier "gone" is no longer configured' })
})

test("A5: a session the router does not manage resolves with undefined", async () => {
  const { router } = setup("openai/sol#medium")
  expect(await router.onPrompt(S)).toBeUndefined()
})

// ---- slots ----

const SLOTTED = (() => {
  const { options, errors } = parseOptions({ slots: { "corridor-inference": 1 }, tiers: { plain: { models: ["corridor-inference/q"] } } })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options
})()

test("slots: the router passes the provider the session holds a slot on, so a sticky session on a full host stays", async () => {
  const { router, env, calls } = setup("tier/plain", { options: SLOTTED })
  env.providers = { "corridor-inference": p("local", "ok", { running: 0 }) }
  expect((await router.onPrompt(S))?.kind).toBe("routed")
  env.providers = { "corridor-inference": p("local", "ok", { running: 1 }) } // this session
  const second = await router.onPrompt(S)
  expect(second?.kind === "routed" && second.sticky).toBe(true)
  expect(calls.started).toEqual([[S, "corridor-inference"], [S, "corridor-inference"]])
})

test("slots: once the session went idle its slot is free for others; a full host then refuses it", async () => {
  const { router, env } = setup("tier/plain", { options: SLOTTED })
  env.providers = { "corridor-inference": p("local", "ok", { running: 0 }) }
  await router.onPrompt(S)
  router.onIdle(S)
  env.providers = { "corridor-inference": p("local", "ok", { running: 1 }) } // another session took the slot
  const err = await router.onPrompt(S).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toBe("plain unavailable: all local slots busy: corridor-inference 1/1")
})

test("slots: with the real board, a second session on a 1-slot host is refused until the first is idle", async () => {
  const board = new LimitBoard({
    sources: [], probes: [{ providerID: "corridor-inference", alive: async () => true }],
    hasLogin: async () => false, now: () => NOW,
  })
  const models = new Map<string, ModelRef>()
  const deps: RouterDeps = {
    async getSession(id) { return { id, parentID: "parent", model: models.get(id) ?? m("tier/plain") } },
    async switchModel(id, model) { models.set(id, model) },
    async removeSession() {},
    async hasHistory() { return true },
    registry: { async refresh() {}, missing: () => false },
    store: { async get() { return undefined }, async set() {}, async remove() {} },
    board, now: () => NOW, log: () => {},
  }
  const router = createRouter(() => SLOTTED, deps)
  expect((await router.onPrompt("a"))?.kind).toBe("routed")
  const err = await router.onPrompt("b").catch((e: unknown) => e)
  expect((err as Error).message).toBe("plain unavailable: all local slots busy: corridor-inference 1/1")
  router.onIdle("a")
  expect((await router.onPrompt("b"))?.kind).toBe("routed")
})

test("auto: a non-empty board.charges stub reaches choose — an over-budget KV host routes for the charged session", async () => {
  const { options: autoOptions, errors: autoErrors } = parseOptions({ slots: { basalt: "auto" }, hostStatus: { basalt: { url: "http://basalt.test/slots", kind: "slots" } }, tiers: { autoTier: { models: ["basalt/q#xhigh"] } } })
  if (autoErrors.length > 0) throw new Error(autoErrors.join("; "))
  const overBudget = { basalt: p("local", "ok", { kvUsed: 500_000, kvBudget: 1_048_576, kvSlots: 6, kvCommitted: 950_000 }) }
  // Default stub: charges() returns an empty set, so the KV gate refuses.
  const uncharged = setup("tier/autoTier", { options: autoOptions })
  uncharged.env.providers = overBudget
  await expect(uncharged.router.onPrompt(S)).rejects.toThrow("autoTier unavailable: all local slots busy: basalt 950k/1M KV")
  // Non-empty stub: the same state routes, proving charges() is passed through.
  const charged = setup("tier/autoTier", { options: autoOptions })
  charged.env.providers = overBudget
  charged.deps.board.charges = () => new Set(["basalt"])
  const outcome = await charged.router.onPrompt(S)
  expect(outcome?.kind).toBe("routed")
  expect(charged.calls.switchModel).toEqual([m("basalt/q#xhigh")])
})

// ---- tier semantics: the fallback list ----

test("TS: routing reads every provider of the tier's fallback list, not only the first", async () => {
  const { sources, probed, deps, models } = countingBoard()
  const senior = { models: [{ model: "openai/sol#medium", ceiling: 90 }], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "basalt/q", "corridor-inference/q"] }
  const router = createRouter(() => makeOptions({ senior }), deps)
  await router.onPrompt("senior")
  expect(models.get("senior")).toEqual(m("openai/sol#medium"))
  expect([sources.claude.calls, sources.openai.calls]).toEqual([1, 1])
  expect(probed.sort()).toEqual(["basalt", "corridor-inference"])
})

test("TS: a route to a cloud fallback entry says `fallback:` and is stored as a fallback (not sticky)", async () => {
  const senior = { models: [{ model: "openai/sol#medium", ceiling: 90 }], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "basalt/q#xhigh"] }
  const { router, env, kv } = setup("tier/senior", { options: makeOptions({ senior }) })
  env.providers = { ...allUp(), openai: p("cloud", "exhausted") }
  expect(await router.onPrompt(S)).toMatchObject({ kind: "routed", via: "fallback", model: m("claude-agent/sonnet#medium"), sticky: false, fallbackWhy: "openai exhausted" })
  expect(router.takeRoutingLine(S)).toBe("[router] senior → claude-agent/sonnet#medium (fallback: openai exhausted)")
  expect(kv.get(KEY)).toEqual({ tier: "senior", current: m("claude-agent/sonnet#medium"), via: "fallback" })
})

test("a routed outcome carries the session's agent for the context entry", async () => {
  const { router, deps } = setup("tier/mid")
  deps.getSession = async (id) => ({ id, model: m("tier/mid"), agent: "orchestrator" })
  const outcome = await router.onPrompt("s-agent")
  expect(outcome?.kind).toBe("routed")
  expect(outcome !== undefined && outcome.kind === "routed" ? outcome.agent : undefined).toBe("orchestrator")
})

// ---- release follow-up: failed-switch attribution, end to end (router → real board → real recorder) ----

test("a failed model switch persists the interval with the opening model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-e2e-"))
  const historyPath = join(dir, "h.sqlite")
  const history = createHistory({ path: historyPath, cloudOn: () => true, now: () => NOW, instanceId: "e2e", maxRunningMs: 120 * 60_000, seeds: { weekly: 3, fiveHour: 8 }, log: () => {} })
  const openai: LimitSource = { providerID: "openai", ttlMs: 180_000, read: async () => ({ state: "ok", usedPct: 10, detail: "fine" }) }
  const board = new LimitBoard({ sources: [openai], probes: [], hasLogin: async () => true, now: () => NOW, history })
  const { router } = setup("tier/senior", { failSwitch: true, board })
  await expect(router.onPrompt(S)).rejects.toThrow()
  history.flushSync()
  const db = new Database(historyPath, { readonly: true })
  const rows = db.query("SELECT provider, role, model, end_reason FROM busy").all() as Array<{ provider: string; role: string; model: string | null; end_reason: string }>
  db.close()
  history.close()
  rmSync(dir, { recursive: true, force: true })
  // The decision's model rode started() into the recorder; the failed switch closed the interval
  // "failed" with the row intact — attribution at open, per the spec.
  expect(rows).toHaveLength(1)
  expect(rows[0]).toEqual({ provider: "openai", role: "primary", model: "openai/sol#medium", end_reason: "failed" })
})

// ---- mid-turn fallback (spec 2026-12-22) ----

/** Error shapes as recorded in the live database. */
const CHATGPT_CAP = { type: "provider.chatgpt-limit", status: 200, message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details." }
const CLAUDE_CAP = { type: "provider.quota", message: "You've hit your 5-hour limit · resets 3:40pm (Europe/Berlin)", retryAfterMs: 10_018_934 }
const ORCH = {
  models: [{ model: "claude-agent/opus#high", ceiling: 80 }],
  fallback: [{ model: "openai/sol#medium", ceiling: 80 }, "basalt/q#xhigh", "corridor-inference/q"],
}
const ORCH_OPTIONS = makeOptions({ orchestrator: ORCH })
const OPUS = m("claude-agent/opus#high")
const onOpus = { tier: "orchestrator", current: OPUS, via: "models" }
const exhausted = () => p("cloud", "exhausted", { usedPct: 10 })

test("isQuotaError: the recorded ChatGPT and Claude cap errors count whatever their status", () => {
  expect(isQuotaError(CHATGPT_CAP)).toBe(true)
  expect(isQuotaError({ type: "provider.chatgpt-workspace-limit", status: 200 })).toBe(true)
  expect(isQuotaError({ type: "provider.quota", message: "out of usage" })).toBe(true)
  expect(isQuotaError({ type: "provider.rate-limit", status: 429, message: "slow down" })).toBe(false)
  expect(isQuotaError({ type: "provider.internal", status: 200, message: "the engine ended" })).toBe(false)
})

test("onRetry says whether the error was a cap on a real model", () => {
  const { router } = setup("claude-agent/opus#high")
  expect(router.onRetry(retryEvent("claude-agent/opus#high", CLAUDE_CAP))).toBe(true)
  expect(router.onRetry(retryEvent("claude-agent/claude-fable-5-2#medium", CLAUDE_CAP))).toBe(true)
  expect(router.onRetry(retryEvent("basalt/q#xhigh", { status: 503, type: "provider.internal" }))).toBe(false)
  expect(router.onRetry(retryEvent("tier/mid", CLAUDE_CAP))).toBe(false)
})

test("onCapped: opus capped → the session moves to gpt, recorded and counted there", async () => {
  const { router, deps, kv, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  deps.board.started(S, "claude-agent") // the prompt that began the turn
  env.providers["claude-agent"] = exhausted()
  const outcome = await router.onCapped(S, OPUS)
  expect(calls.switchModel).toEqual([m("openai/sol#medium")])
  expect(kv.get(KEY)).toEqual({ tier: "orchestrator", current: m("openai/sol#medium"), via: "fallback" })
  expect(calls.started).toEqual([[S, "claude-agent"], [S, "openai"]])
  expect(outcome).toMatchObject({ kind: "routed", model: m("openai/sol#medium"), via: "fallback", sticky: false })
})

test("onCapped twice: opus, then gpt capped → basalt", async () => {
  const { router, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  env.providers["claude-agent"] = exhausted()
  await router.onCapped(S, OPUS)
  env.providers.openai = exhausted()
  await router.onCapped(S, m("openai/sol#medium"))
  expect(calls.switchModel).toEqual([m("openai/sol#medium"), m("basalt/q#xhigh")])
})

test("onCapped never picks the failed model again, even while its provider still reads healthy", async () => {
  const { router, calls } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  await router.onCapped(S, OPUS)
  expect(calls.switchModel).toEqual([m("openai/sol#medium")])
})

test("onCapped: a hand-picked model is left alone", async () => {
  const noRecord = setup("claude-agent/opus#medium", { options: ORCH_OPTIONS })
  expect(await noRecord.router.onCapped(S, m("claude-agent/opus#medium"))).toBeUndefined()
  const otherModel = setup("claude-agent/opus#medium", { options: ORCH_OPTIONS, record: onOpus })
  expect(await otherModel.router.onCapped(S, m("claude-agent/opus#medium"))).toBeUndefined()
  expect([...noRecord.calls.switchModel, ...otherModel.calls.switchModel]).toEqual([])
})

test("onCapped: a prompt already moved the session → \"moved\", no second switch", async () => {
  const { router, calls } = setup("basalt/q#xhigh", { options: ORCH_OPTIONS, record: { tier: "orchestrator", current: m("basalt/q#xhigh"), via: "fallback" } })
  expect(await router.onCapped(S, OPUS)).toEqual({ kind: "moved" })
  expect(calls.switchModel).toEqual([])
})

test("onCapped: nothing eligible → undefined, the reasons logged, the session kept", async () => {
  const { router, kv, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  env.providers = { "claude-agent": exhausted(), openai: exhausted(), basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  expect(await router.onCapped(S, OPUS)).toBeUndefined()
  expect(calls.switchModel).toEqual([])
  expect(calls.removed).toEqual([])
  expect(kv.get(KEY)).toEqual(onOpus)
  expect(calls.logs.join("\n")).toContain("orchestrator unavailable: ")
})

test("onCapped: a failing switch → undefined, the old record restored", async () => {
  const { router, kv, calls } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus, failSwitch: true })
  expect(await router.onCapped(S, OPUS)).toBeUndefined()
  expect(kv.get(KEY)).toEqual(onOpus)
  expect(calls.logs.join("\n")).toContain("switch failed")
})

test("onIdleRoute: over its ceiling → the session leaves opus before the next wake-up, not counted as running", async () => {
  const { router, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  env.providers["claude-agent"] = p("cloud", "ok", { usedPct: 85 })
  const outcome = await router.onIdleRoute(S)
  expect(outcome).toMatchObject({ kind: "routed", model: m("openai/sol#medium") })
  expect(calls.switchModel).toEqual([m("openai/sol#medium")])
  expect(calls.started).toEqual([])
})

test("onIdleRoute: opus eligible again → back from the fallback", async () => {
  const { router, kv, calls } = setup("basalt/q#xhigh", { options: ORCH_OPTIONS, record: { tier: "orchestrator", current: m("basalt/q#xhigh"), via: "fallback" } })
  await router.onIdleRoute(S)
  expect(calls.switchModel).toEqual([OPUS])
  expect(kv.get(KEY)).toEqual(onOpus)
})

test("onIdleRoute: no change → nothing written, switched or announced", async () => {
  const { router, calls, env } = setup("basalt/q#xhigh", { options: ORCH_OPTIONS, record: { tier: "orchestrator", current: m("basalt/q#xhigh"), via: "fallback" } })
  env.providers["claude-agent"] = exhausted()
  env.providers.openai = exhausted()
  expect(await router.onIdleRoute(S)).toBeUndefined()
  expect([calls.set, calls.switchModel, calls.started]).toEqual([[], [], []])
})

test("onIdleRoute leaves subagents, unmanaged and hand-picked sessions alone, and keeps the record", async () => {
  const child = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  child.env.providers["claude-agent"] = exhausted()
  const get = child.deps.getSession
  child.deps.getSession = async (id) => ({ ...(await get(id)), parentID: "ses_parent" })
  expect(await child.router.onIdleRoute(S)).toBeUndefined()
  const picked = setup("claude-agent/opus#medium", { options: ORCH_OPTIONS, record: onOpus })
  expect(await picked.router.onIdleRoute(S)).toBeUndefined()
  expect(await setup("basalt/q", { options: ORCH_OPTIONS }).router.onIdleRoute(S)).toBeUndefined()
  expect([...child.calls.switchModel, ...picked.calls.switchModel, ...picked.calls.remove]).toEqual([])
})

test("onIdleRoute: a refusal keeps the session where it is", async () => {
  const { router, kv, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  env.providers = { "claude-agent": exhausted(), openai: exhausted(), basalt: p("local", "down"), "corridor-inference": p("local", "down") }
  expect(await router.onIdleRoute(S)).toBeUndefined()
  expect(calls.switchModel).toEqual([])
  expect(kv.get(KEY)).toEqual(onOpus)
})

// ---- mid-turn fallback: review round ----

test("onCapped: a repeated cap on a model the session has already left is not retried again (compaction keeps its model)", async () => {
  const own = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  expect(await own.router.onCapped(S, OPUS)).toMatchObject({ kind: "routed" })
  expect(await own.router.onCapped(S, OPUS)).toBeUndefined()
  const fixed = setup("basalt/q#xhigh", { options: ORCH_OPTIONS, record: { tier: "orchestrator", current: m("basalt/q#xhigh"), via: "fallback" } })
  expect(await fixed.router.onCapped(S, OPUS)).toEqual({ kind: "moved" })
  expect(await fixed.router.onCapped(S, OPUS)).toBeUndefined()
})

test("onCapped: every model that capped in the turn stays excluded, also when its provider reads healthy; idle clears that", async () => {
  const options = makeOptions({ orchestrator: { models: ["claude-agent/claude-fable-5-2#medium", "openai/sol#medium"], fallback: "basalt/q" } })
  const fable = m("claude-agent/claude-fable-5-2#medium")
  const { router, calls } = setup("claude-agent/claude-fable-5-2#medium", { options, record: { tier: "orchestrator", current: fable, via: "models" } })
  await router.onCapped(S, fable)
  await router.onCapped(S, m("openai/sol#medium"))
  expect(calls.switchModel).toEqual([m("openai/sol#medium"), m("basalt/q")])
  router.onIdle(S)
  await router.onIdleRoute(S)
  expect(calls.switchModel.at(-1)).toEqual(fable)
})

test("a model picked by hand while the usage is read is not overwritten, on a cap or at idle", async () => {
  for (const act of ["onCapped", "onIdleRoute"] as const) {
    const { router, deps, kv, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
    env.providers["claude-agent"] = exhausted()
    const snapshot = deps.board.snapshot
    const get = deps.getSession
    let picked = false
    deps.board.snapshot = async (...args) => { picked = true; return snapshot(...args) }
    deps.getSession = async (id) => (picked ? { id, model: m("claude-agent/sonnet#medium") } : get(id))
    expect(await (act === "onCapped" ? router.onCapped(S, OPUS) : router.onIdleRoute(S))).toBeUndefined()
    expect([calls.switchModel, calls.set, calls.started]).toEqual([[], [], []])
    expect(kv.get(KEY)).toEqual(onOpus)
  }
})

test("onIdleRoute: an aborted re-check changes nothing", async () => {
  const { router, deps, calls, env } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  env.providers["claude-agent"] = exhausted()
  const abort = new AbortController()
  const snapshot = deps.board.snapshot
  deps.board.snapshot = async (...args) => { abort.abort(); return snapshot(...args) }
  expect(await router.onIdleRoute(S, abort.signal)).toBeUndefined()
  expect([calls.switchModel, calls.set]).toEqual([[], []])
})

test("onCapped moves a running count but never creates one: only a counted turn is released at idle", async () => {
  const { router, deps, calls } = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  await router.onCapped(S, OPUS)
  expect(calls.started).toEqual([])
  const counted = setup("claude-agent/opus#high", { options: ORCH_OPTIONS, record: onOpus })
  counted.deps.board.started(S, "claude-agent")
  await counted.router.onCapped(S, OPUS)
  expect(counted.calls.started.at(-1)).toEqual([S, "openai"])
  expect(deps.board.counted(S)).toBeUndefined()
})

test("onIdleRoute: full slots alone do not push a session off its host", async () => {
  const { options } = parseOptions({ slots: { basalt: 1 }, tiers: { orchestrator: ORCH } })
  const { router, calls, env } = setup("basalt/q#xhigh", { options, record: { tier: "orchestrator", current: m("basalt/q#xhigh"), via: "fallback" } })
  env.providers = { "claude-agent": exhausted(), openai: exhausted(), basalt: p("local", "ok", { used: 1, running: 1 }), "corridor-inference": p("local", "ok") }
  expect(await router.onIdleRoute(S)).toBeUndefined()
  expect(calls.switchModel).toEqual([])
})
