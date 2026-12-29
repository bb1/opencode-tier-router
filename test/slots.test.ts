import { expect, test } from "bun:test"
import { LimitBoard } from "../src/board.ts"
import { createRouter, RouterRefusal, type RouterDeps } from "../src/router.ts"
import { parseOptions } from "../src/options.ts"
import { choose } from "../src/policy.ts"
import { hostStatusSource } from "../src/hoststatus.ts"
import type { HistoryHooks } from "../src/history.ts"
import type { Placements, SessionRecord, SessionRow, SessionSource } from "../src/sessions.ts"
import type { ModelRef, Options } from "../src/types.ts"

// The slot caps as the owner sees them (spec 2026-12-23): a real board and a real router over a
// fake event stream and a fake session list. One slot on corridor-inference, one tier, "mid".

const NOW = Date.parse("2026-12-15T12:00:00Z")

const { options: OPTIONS, errors: OPTIONS_ERRORS } = parseOptions({
  slots: { "corridor-inference": 1 },
  tiers: { mid: { models: ["corridor-inference/q"] } },
})
if (OPTIONS_ERRORS.length > 0) throw new Error(OPTIONS_ERRORS.join("; "))

const { options: FALLBACK_OPTIONS, errors: FALLBACK_ERRORS } = parseOptions({
  slots: { "corridor-inference": 1 },
  tiers: { mid: { models: ["corridor-inference/q"], fallback: "basalt/q#xhigh" } },
})
if (FALLBACK_ERRORS.length > 0) throw new Error(FALLBACK_ERRORS.join("; "))

const model = (s: string): ModelRef => {
  const { options } = parseOptions({ tiers: { t: { models: [s] } } })
  return options.tiers.t!.models[0]!.model
}

/** A fake session list: the rows the next read returns, in OpenCode's parsed shape. */
class FakeSessions implements SessionSource {
  rows: SessionRow[] = []
  async read(): Promise<SessionRecord | undefined> {
    return new Map(this.rows.map((r) => [r.id, r]))
  }
  failing(): boolean { return false }
}

/** A session running right now: busy set, never ended, touched recently. */
const runningRow = (id: string): SessionRow => ({ id, providerID: "corridor-inference", busy: NOW - 5000, updated: NOW - 1000 })

function harness(opts: {
  sessions?: FakeSessions
  placements?: Placements
  stream?: { ours: number; total: number } | undefined
  history?: HistoryHooks
  options?: Options
  /** A movable clock: the board's `now` follows `at.t`, so tests can move time between steps. */
  at?: { t: number }
  /** `switchModel` stays pending until `release()` is called. */
  holdSwitch?: boolean
  /** The route fails at the record write (`"set"`) or at the model switch (`"switch"`). */
  failAt?: "set" | "switch"
} = {}) {
  const sessions = opts.sessions ?? new FakeSessions()
  const clock = opts.at ?? { t: NOW }
  const board = new LimitBoard({
    sources: [],
    probes: [
      { providerID: "corridor-inference", alive: async () => true },
      { providerID: "basalt", alive: async () => true },
    ],
    hasLogin: async () => false,
    now: () => clock.t,
    sessions,
    ...(opts.placements === undefined ? {} : { placements: opts.placements }),
    ...(opts.stream === undefined ? {} : { streams: [{ providerID: "corridor-inference", counts: () => opts.stream }] }),
    ...(opts.history === undefined ? {} : { history: opts.history }),
  })
  const models = new Map<string, ModelRef>() // sessionID → the model it is on; others report the tier model
  const kv = new Map<string, unknown>()
  const calls = { switchModel: [] as ModelRef[] }
  let releaseSwitch: (() => void) | undefined
  let switchReleased = false // the gate holds the first switch only; later switches go through
  const deps: RouterDeps = {
    async getSession(id) { return { id, model: models.get(id) ?? model("tier/mid") } },
    async switchModel(id, m2) {
      if (opts.holdSwitch && !switchReleased) await new Promise<void>((r) => { releaseSwitch = r })
      if (opts.failAt === "switch") throw new Error("switch failed")
      models.set(id, m2); calls.switchModel.push(m2)
    },
    async removeSession() {},
    async hasHistory() { return true },
    registry: { async refresh() {}, missing: () => false },
    store: {
      async get(k) { return kv.get(k) },
      async set(k, v) { if (opts.failAt === "set") throw new Error("store full"); kv.set(k, v) },
      async remove(k) { kv.delete(k) },
    },
    board,
    now: () => clock.t,
    log: () => {},
  }
  const router = createRouter(() => opts.options ?? OPTIONS, deps)
  return { router, board, sessions, calls, models, kv, clock, release: () => { switchReleased = true; releaseSwitch?.() } }
}

const BUSY = "mid unavailable: all local slots busy: corridor-inference 1/1"

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(RouterRefusal)
    return (err as Error).message
  }
  throw new Error("expected a refusal")
}

// 1. Two launches at once on one slot: one runs, one is refused.
test("slots: two launches at once on one slot — one runs, one is refused 1/1", async () => {
  const sessions = new FakeSessions()
  // both sessions exist in OpenCode's list before their prompts run; neither is busy yet
  sessions.rows.push({ id: "a", providerID: "corridor-inference", updated: NOW }, { id: "b", providerID: "corridor-inference", updated: NOW })
  const { router } = harness({ sessions })
  const results = await Promise.allSettled([router.onPrompt("a"), router.onPrompt("b")])
  const routed = results.filter((r) => r.status === "fulfilled")
  const refused = results.filter((r) => r.status === "rejected")
  expect(routed).toHaveLength(1)
  expect(routed[0]!.status === "fulfilled" && routed[0]!.value?.kind).toBe("routed")
  expect(refused).toHaveLength(1)
  const err = refused[0]!.status === "rejected" ? refused[0]!.reason : undefined
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toBe(BUSY)
})

// 2. A launch while the first agent runs a tool (ours 0): refused with 1/1. This is the bug.
test("slots: a launch while the first agent runs a tool is refused 1/1 (ours 0 — the bug)", async () => {
  const { router, sessions } = harness({ stream: { ours: 0, total: 0 } })
  sessions.rows.push(runningRow("agent")) // the agent runs a tool: no request in flight
  expect(await refusal(router.onPrompt("newcomer"))).toBe(BUSY)
})

// 3. A follow-up to a running agent stays, also at 3/1. A follow-up to a finished one does not.
test("slots: a follow-up to a running agent stays, also at 3/1; a finished one holds nothing", async () => {
  const { router, sessions, models } = harness()
  sessions.rows.push(runningRow("agent"))
  expect((await router.onPrompt("agent"))?.kind).toBe("routed") // the agent starts on the only slot
  sessions.rows.push(runningRow("x1"), runningRow("x2")) // the host fills up: 3/1
  const follow = await router.onPrompt("agent")
  expect(follow?.kind).toBe("routed")
  expect(follow !== undefined && follow.kind === "routed" ? follow.sticky : false).toBe(true)
  expect(models.get("agent")).toEqual(model("corridor-inference/q")) // its model, kept
  // the agent's turn ends — failed, so the idle hook never runs — and its placement ends with it
  sessions.rows = sessions.rows.map((r) => (r.id === "agent" ? { id: "agent", providerID: "corridor-inference", busy: NOW - 60_000, idle: NOW, updated: NOW } : r))
  // it holds nothing now: x1 and x2 fill the host, and the follow-up is refused at the real count
  expect(await refusal(router.onPrompt("agent"))).toBe("mid unavailable: all local slots busy: corridor-inference 2/1")
})

// 4. A new board over the same list (reload): the next launch is refused.
test("slots: a new board over the same list (reload) refuses the next launch", async () => {
  const sessions = new FakeSessions()
  const first = harness({ sessions })
  expect((await first.router.onPrompt("a"))?.kind).toBe("routed")
  sessions.rows.push(runningRow("a")) // OpenCode records the session as running
  const reload = harness({ sessions }) // a fresh board and router: the in-memory counts are gone
  expect(await refusal(reload.router.onPrompt("b"))).toBe(BUSY)
})

// 5. Two boards sharing the placements (two locations), launches at once: one is refused.
test("slots: two locations launching at once share the placements — one is refused", async () => {
  const sessions = new FakeSessions()
  sessions.rows.push({ id: "a", providerID: "corridor-inference", updated: NOW }, { id: "b", providerID: "corridor-inference", updated: NOW })
  const placements: Placements = new Map()
  const locA = harness({ sessions, placements })
  const locB = harness({ sessions, placements })
  const results = await Promise.allSettled([locA.router.onPrompt("a"), locB.router.onPrompt("b")])
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  const refused = results.filter((r) => r.status === "rejected")
  expect(refused).toHaveLength(1)
  const err = refused[0]!.status === "rejected" ? refused[0]!.reason : undefined
  expect(err).toBeInstanceOf(RouterRefusal)
  expect((err as Error).message).toBe(BUSY)
})

// 6. After failed and after interrupted, the next launch is admitted. Success, error and a user
// stop all set idle on the row (spikes S2), so one case covers them; a row leaving the list is the
// board's own test ("a session ending as failed or interrupted is gone on the next snapshot").
test("slots: after the running session's turn ends, the next launch is admitted", async () => {
  const { router, sessions } = harness()
  sessions.rows.push(runningRow("agent"))
  expect(await refusal(router.onPrompt("b1"))).toBe(BUSY)
  // the turn ends — failed, interrupted or stopped — and OpenCode sets idle on the row
  sessions.rows[0] = { id: "agent", providerID: "corridor-inference", busy: NOW - 60_000, idle: NOW - 1000, updated: NOW - 1000 }
  expect((await router.onPrompt("b2"))?.kind).toBe("routed") // the slot is free as soon as the session ends
})

// 7. Three hermes requests on corridor: a launch is admitted.
test("slots: three foreign requests on corridor leave the launch admitted (used 0 of 1)", async () => {
  const { router } = harness({ stream: { ours: 0, total: 3 } })
  // hermes is not an OpenCode session: nothing is in the list, and no request of ours is in flight
  expect((await router.onPrompt("solo"))?.kind).toBe("routed")
})

// 8. A session resumed without a prompt counts. So does one on a hand-picked model.
test("slots: a resumed session and a hand-picked model count without any prompt", async () => {
  const resumed = harness()
  resumed.sessions.rows.push(runningRow("resumed")) // restarted and resumed by the server, no hook ran
  await resumed.board.snapshot(false) // the record is read with the decision, as always
  expect(resumed.board.holds("resumed")).toBe("corridor-inference")
  expect(resumed.board.counted("resumed")).toBeUndefined()
  expect(await refusal(resumed.router.onPrompt("newcomer"))).toBe(BUSY)

  const picked = harness()
  picked.sessions.rows.push({ id: "picked", providerID: "corridor-inference", busy: NOW - 5000, updated: NOW - 1000 }) // the user picked the model by hand
  expect(await refusal(picked.router.onPrompt("newcomer"))).toBe(BUSY)
})

// 11. onCapped for a woken session writes a placement and opens no history interval.
test("slots: onCapped for a woken session places it and opens no history interval", async () => {
  const busy: Array<{ kind: string }> = []
  const history: HistoryHooks = {
    onBusy: (e) => void busy.push({ kind: e.kind }),
    onReading: () => {},
    onEvent: () => {},
    calibration: () => undefined,
  }
  const { router, sessions, board, models, kv } = harness({ history, options: FALLBACK_OPTIONS })
  sessions.rows.push(runningRow("woken"))
  models.set("woken", model("corridor-inference/q"))
  kv.set("session/woken", { tier: "mid", current: model("corridor-inference/q"), via: "models" })
  // the session was woken without a prompt: nothing counted, nothing placed
  await board.snapshot(false) // the record is read with the decision, as always
  expect(board.counted("woken")).toBeUndefined()
  expect(board.holds("woken")).toBe("corridor-inference") // the record says it runs
  const outcome = await router.onCapped("woken", model("corridor-inference/q"))
  expect(outcome?.kind).toBe("routed") // the cap moves it to the fallback
  expect(board.holds("woken")).toBe("basalt") // the mid-turn route wrote a placement
  expect(busy.filter((e) => e.kind === "open")).toHaveLength(0) // a wake-up opens no history interval
})
test("two launches at once whose session lists were read before the other session existed: one is refused", async () => {
  const placements: Placements = new Map()
  const a = harness({ placements }) // both lists stay empty: neither read saw the other's session
  const b = harness({ placements })
  const results = await Promise.allSettled([a.router.onPrompt("a1"), b.router.onPrompt("b1")])
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult
  expect(refused.reason).toBeInstanceOf(RouterRefusal)
  expect(refused.reason.message).toBe("mid unavailable: all local slots busy: corridor-inference 1/1")
})

// 16. A running session with a `tier/*` row and a placement over 60 s old: its follow-up fails at
// the record write, or at the model switch. The next launch is still refused.
test("slots: a failed follow-up puts the old placement back; the next launch is still refused", async () => {
  for (const failAt of ["set", "switch"] as const) {
    const placements: Placements = new Map([["agent", { providerID: "corridor-inference", at: NOW - 61_000 }]])
    const { router, board, sessions } = harness({ placements, failAt })
    // the client re-sent the tier model: the row says `tier`, and the old placement is the only link to its host
    sessions.rows.push({ id: "agent", providerID: "tier", busy: NOW - 5000, updated: NOW - 1000 })
    await expect(router.onPrompt("agent")).rejects.toThrow() // the follow-up routed, then the route failed
    expect(board.holds("agent")).toBe("corridor-inference") // the old placement is back, with its old time
    expect(await refusal(router.onPrompt("b"))).toBe(BUSY) // the session still counts: the next launch is refused
  }
})

// 17. The turn before ends (`idle` set, idle hook run) while the follow-up's model switch is
// pending. After the route the next launch is refused. The same with a user stop during a
// mid-turn fallback: the next launch is admitted.
test("slots: a turn that ends while the follow-up is routed keeps its slot; a user stop mid-fallback frees it", async () => {
  const drain = () => new Promise((r) => setImmediate(r))
  // Part 1 — a successful prompt route writes the placement again, even when the idle hook took it.
  const at = { t: NOW }
  const placements: Placements = new Map()
  const { router, sessions, models, kv, clock, release } = harness({ at, placements, holdSwitch: true })
  sessions.rows.push(runningRow("agent"))
  models.set("agent", model("tier/mid")) // the client re-sent the tier model: the follow-up switches the model
  kv.set("session/agent", { tier: "mid", current: model("corridor-inference/q"), via: "models" })
  const route = router.onPrompt("agent") // the follow-up: first placement, then the pending switch
  await drain()
  expect(placements.get("agent")).toEqual({ providerID: "corridor-inference", at: NOW })
  // the turn before ends while the switch is pending, and its idle hook runs: the first placement goes
  clock.t += 1000
  sessions.rows[0] = { id: "agent", providerID: "corridor-inference", busy: NOW - 60_000, idle: clock.t, updated: clock.t }
  router.onIdle("agent")
  expect(placements.has("agent")).toBe(false)
  // the switch resolves; the route completes and writes the placement again — strictly after the idle hook
  clock.t += 1000
  release()
  expect((await route)?.kind).toBe("routed")
  expect(placements.get("agent")).toEqual({ providerID: "corridor-inference", at: NOW + 2000 })
  expect(await refusal(router.onPrompt("b"))).toBe(BUSY) // the session still holds its slot

  // Part 2 — a mid-turn fallback does not write the placement again: a user stop during it frees the slot.
  const at2 = { t: NOW }
  const placements2: Placements = new Map()
  const h2 = harness({ at: at2, placements: placements2, holdSwitch: true, options: FALLBACK_OPTIONS })
  h2.sessions.rows.push(runningRow("agent"))
  h2.models.set("agent", model("corridor-inference/q"))
  h2.kv.set("session/agent", { tier: "mid", current: model("corridor-inference/q"), via: "models" })
  const capped = h2.router.onCapped("agent", model("corridor-inference/q")) // the fallback's switch is pending
  await drain()
  // the user stops the session: the row ends, the idle hook releases what the fallback placed
  at2.t += 1000
  h2.sessions.rows[0] = { id: "agent", providerID: "corridor-inference", busy: NOW - 60_000, idle: at2.t, updated: at2.t }
  h2.router.onIdle("agent")
  expect(placements2.has("agent")).toBe(false)
  const idleRoute = h2.router.onIdleRoute("agent") // the idle hook's re-check queues behind the capped route
  h2.release()
  expect((await capped)?.kind).toBe("routed")
  await idleRoute
  // neither the fallback nor the idle route wrote the placement again: the slot is free
  expect(placements2.has("agent")).toBe(false)
  expect((await h2.router.onPrompt("b"))?.kind).toBe("routed") // the next launch is admitted
})

// ---- end to end: a slots-kind host reading reaches the policy through the board ----
// The board → policy seam: snapshot() + recount() must carry the KV fields into the ProviderState
// that choose() reads. A real hostStatusSource over a fake fetch feeds it a llama.cpp-shaped body.

const { options: AUTO_OPTS, errors: AUTO_OPTS_ERRORS } = parseOptions({
  slots: { basalt: "auto" },
  hostStatus: { basalt: { url: "http://basalt.test:18080/slots", kind: "slots" } },
  tiers: { mid: { models: ["basalt/q#xhigh"] } },
})
if (AUTO_OPTS_ERRORS.length > 0) throw new Error(AUTO_OPTS_ERRORS.join("; "))

/** A fetch that always answers with the given `/slots` body. */
const slotsFetch = (body: unknown): typeof fetch =>
  (async () => Response.json(body)) as unknown as typeof fetch

function autoBoard(body: unknown): LimitBoard {
  return new LimitBoard({
    sources: [],
    probes: [{ providerID: "basalt", alive: async () => true }],
    hasLogin: async () => false,
    now: () => NOW,
    hostStatus: [hostStatusSource({ fetch: slotsFetch(body), providerID: "basalt", url: "http://basalt.test:18080/slots", kind: "slots" })],
  })
}

test("auto end to end: a slots host with KV headroom is admitted through snapshot + recount into choose", async () => {
  const board = autoBoard([
    { is_processing: true, ctx_used: 2_000, n_ctx: 1_048_576 },
    { is_processing: false, ctx_used: 1_000, n_ctx: 1_048_576 },
  ])
  const snap = board.recount(await board.snapshot(false))
  const st = snap.providers["basalt"]!
  expect(st.hostBusy).toBe(1) // the is_processing entry
  expect(st.kvUsed).toBe(2_000) // processing entries only; an idle slot's KV is an evictable cache, not counted
  expect(st.kvBudget).toBe(1_048_576)
  expect(st.kvSlots).toBe(2)
  const d = choose(AUTO_OPTS.tiers.mid!, snap, AUTO_OPTS)
  expect(d.kind).toBe("route")
  if (d.kind !== "route") return
  expect(d.model).toEqual(model("basalt/q#xhigh"))
})

test("auto end to end: an over-budget in-flight slots host is refused through snapshot + recount into choose", async () => {
  const board = autoBoard([{ is_processing: true, ctx_used: 950_000, n_ctx: 1_048_576 }])
  const snap = board.recount(await board.snapshot(false))
  const d = choose(AUTO_OPTS.tiers.mid!, snap, AUTO_OPTS)
  expect(d.kind).toBe("refuse")
  if (d.kind !== "refuse") return
  expect(d.message).toBe("mid unavailable: all local slots busy: basalt 950k/1M KV")
})
