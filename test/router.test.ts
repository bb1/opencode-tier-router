import { expect, test } from "bun:test"
import { parseModel, parseOptions } from "../src/options.ts"
import { choose } from "../src/policy.ts"
import { createRouter, isQuotaError, type RetryEvent, type RouterDeps, type SessionView } from "../src/router.ts"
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
function setup(model: string, init: { record?: unknown; options?: Options } = {}) {
  const session: SessionView = { id: S, model: m(model) }
  const kv = new Map<string, unknown>()
  if (init.record !== undefined) kv.set(KEY, init.record)
  const calls = {
    getSession: 0,
    switchModel: [] as ModelRef[],
    set: [] as [string, unknown][],
    remove: [] as string[],
    snapshot: [] as boolean[],
    started: [] as [string, string][],
    finished: [] as string[],
    marked: [] as [string, number, string][],
  }
  const counted = new Map<string, string>() // sessionID → providerID
  const running = (providerID: string) => [...counted.values()].filter((v) => v === providerID).length
  // `queue` feeds the next snapshots in order; once empty, `providers` is used
  const env = { providers: allUp(), queue: [] as Record<string, ProviderState>[], options: init.options ?? OPTIONS }
  const deps: RouterDeps = {
    async getSession(id) {
      calls.getSession++
      await Promise.resolve()
      return { ...session, id }
    },
    async switchModel(_id, model) {
      await Promise.resolve()
      calls.switchModel.push(model)
      session.model = model
    },
    store: {
      async get(k) { return kv.get(k) },
      async set(k, v) { calls.set.push([k, v]); kv.set(k, v) },
      async remove(k) { calls.remove.push(k); kv.delete(k) },
    },
    board: {
      async snapshot(cloud) {
        calls.snapshot.push(cloud)
        await Promise.resolve()
        return { at: NOW, cloud, providers: env.queue.shift() ?? env.providers }
      },
      markExhausted(providerID, untilMs, detail) { calls.marked.push([providerID, untilMs, detail]) },
      started(sessionID, providerID) { calls.started.push([sessionID, providerID]); counted.set(sessionID, providerID) },
      finished(sessionID) { calls.finished.push(sessionID); counted.delete(sessionID) },
    },
    now: () => NOW,
  }
  const router = createRouter(() => env.options, deps)
  return { router, session, kv, calls, env, running }
}

test("session on tier/mid → switchModel called once with basalt/q#xhigh; record stored; started(session, \"basalt\")", async () => {
  const { router, kv, calls } = setup("tier/mid")
  await router.onPrompt(S)
  expect(calls.switchModel).toEqual([m("basalt/q#xhigh")])
  expect(kv.get(KEY)).toEqual({ tier: "mid", current: m("basalt/q#xhigh"), via: "models" })
  expect(calls.started).toEqual([[S, "basalt"]])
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
  expect(calls.set).toEqual([])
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
})

test("onRetry plain 429 → decision untouched; markExhausted not called", () => {
  const { router, calls } = setup("tier/mid")
  const e = retryEvent("openai/sol#medium", { status: 429, message: "Too many requests, slow down" })
  router.onRetry(e)
  expect(e.decision).toEqual({ retry: true, delay: 2000 })
  expect(calls.marked).toEqual([])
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
