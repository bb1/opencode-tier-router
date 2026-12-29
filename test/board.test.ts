import { expect, test } from "bun:test"
import { describeError, LimitBoard, type LimitSource, type LocalProbe, type SourceReading } from "../src/board.ts"
import type { HostReading, HostStatusSource } from "../src/hoststatus.ts"
import type { HistoryHooks } from "../src/history.ts"
import type { Calibration } from "../src/burn.ts"
import type { Placements, SessionRecord, SessionRow, SessionSource } from "../src/sessions.ts"
import type { ModelRef, ProviderState } from "../src/types.ts"
import type { ContextSizes } from "../src/contexts.ts"
import { TIER_PROVIDER } from "../src/types.ts"

const T0 = Date.parse("2026-12-15T12:00:00Z")
const SEC = 1_000

class Clock {
  t = T0
  now = () => this.t
  advance(ms: number) { this.t += ms }
}

/** A limit source whose answer is settable; counts read() calls. */
class FakeSource implements LimitSource {
  calls = 0
  next: () => Promise<SourceReading>
  constructor(readonly providerID: string, readonly ttlMs: number, reading: SourceReading = { state: "ok", usedPct: 10, detail: "fine" }) {
    this.next = async () => reading
  }
  answer(r: SourceReading) { this.next = async () => r }
  async read(_now: number): Promise<SourceReading> {
    this.calls++
    return this.next()
  }
}

class FakeProbe implements LocalProbe {
  calls = 0
  constructor(readonly providerID: string, public isAlive: boolean) {}
  async alive(): Promise<boolean> {
    this.calls++
    return this.isAlive
  }
}

/** A host source whose reading is settable; counts read() calls. */
class FakeHostStatus implements HostStatusSource {
  calls = 0
  throws = false
  constructor(readonly providerID: string, public answer: HostReading | undefined = undefined) {}
  async read(): Promise<HostReading | undefined> {
    this.calls++
    if (this.throws) throw new Error("host status endpoint failed")
    return this.answer
  }
}

function board(opts: { sources?: LimitSource[]; probes?: LocalProbe[]; login?: (p: string) => boolean; clock?: Clock; minMarkMs?: number; quiet?: (providerID: string, at: number) => boolean; hostStatus?: HostStatusSource[]; streams?: { providerID: string; counts: () => { ours: number; total: number } | undefined }[]; history?: HistoryHooks; maxRunningMs?: number; sessions?: SessionSource; placements?: Placements; contexts?: ContextSizes; kvHoldSeconds?: number } = {}) {
  const clock = opts.clock ?? new Clock()
  const loginCalls: string[] = []
  const b = new LimitBoard({
    sources: opts.sources ?? [],
    probes: opts.probes ?? [],
    hasLogin: async (p) => { loginCalls.push(p); return opts.login ? opts.login(p) : true },
    now: clock.now,
    ...(opts.minMarkMs === undefined ? {} : { minMarkMs: opts.minMarkMs }),
    ...(opts.quiet === undefined ? {} : { quiet: opts.quiet }),
    ...(opts.hostStatus === undefined ? {} : { hostStatus: opts.hostStatus }),
    ...(opts.streams === undefined ? {} : { streams: opts.streams }),
    ...(opts.history === undefined ? {} : { history: opts.history }),
    ...(opts.maxRunningMs === undefined ? {} : { maxRunningMs: opts.maxRunningMs }),
    ...(opts.sessions === undefined ? {} : { sessions: opts.sessions }),
    ...(opts.placements === undefined ? {} : { placements: opts.placements }),
    ...(opts.contexts === undefined ? {} : { contexts: opts.contexts }),
    ...(opts.kvHoldSeconds === undefined ? {} : { kvHoldSeconds: opts.kvHoldSeconds }),
  })
  return { b, clock, loginCalls }
}

test("caches a source for its ttl: two snapshots 10 s apart call read once; 181 s apart call it twice", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  const { b, clock } = board({ sources: [claude] })
  const s1 = await b.snapshot(true)
  clock.advance(10 * SEC)
  const s2 = await b.snapshot(true)
  expect(claude.calls).toBe(1)
  expect(s1.providers["claude-agent"]).toEqual({ kind: "cloud", state: "ok", hasLogin: true, usedPct: 10, running: 0, detail: "fine", readAtMs: T0 })
  expect(s2.at).toBe(T0 + 10 * SEC)
  expect(s2.cloud).toBe(true)
  clock.advance(171 * SEC) // 181 s after the first read
  await b.snapshot(true)
  expect(claude.calls).toBe(2)
})

test('a source that throws yields state "unknown" with the error class in detail, and is retried after 30 s', async () => {
  const openai = new FakeSource("openai", 180 * SEC)
  openai.next = async () => { throw new TypeError("fetch failed at https://user:secret@chatgpt.com/backend-api/wham/usage") }
  const { b, clock } = board({ sources: [openai] })
  const st = (await b.snapshot(true)).providers["openai"]!
  expect(st.kind).toBe("cloud")
  expect(st.state).toBe("unknown")
  expect(st.hasLogin).toBe(true)
  expect(st.detail).toStartWith("TypeError")
  expect(st.detail).not.toContain("secret")
  expect(st.detail).not.toContain("chatgpt.com")
  clock.advance(29 * SEC)
  await b.snapshot(true)
  expect(openai.calls).toBe(1)
  openai.answer({ state: "ok", usedPct: 40, detail: "5h 40%" })
  clock.advance(1 * SEC) // 30 s after the failure
  const again = (await b.snapshot(true)).providers["openai"]!
  expect(openai.calls).toBe(2)
  expect(again.state).toBe("ok")
  expect(again.usedPct).toBe(40)
})

test("cloud=false: no cloud source read() is called and no cloud provider appears in providers", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  const openrouter = new FakeSource("openrouter", 60 * SEC)
  const basalt = new FakeProbe("basalt", true)
  const { b, loginCalls } = board({ sources: [claude, openrouter], probes: [basalt] })
  const snap = await b.snapshot(false)
  expect(snap.cloud).toBe(false)
  expect(Object.keys(snap.providers)).toEqual(["basalt"])
  expect(claude.calls).toBe(0)
  expect(openrouter.calls).toBe(0)
  expect(loginCalls).toEqual([])
  expect(basalt.calls).toBe(1)
})

test("markExhausted overrides an \"ok\" reading until untilMs, then the cached reading shows again", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "ok", usedPct: 55, detail: "weekly 55%" })
  const { b, clock } = board({ sources: [claude] })
  await b.snapshot(true)
  // Shorter than the 30 s in which a reading older than the mark is re-read (final review A3).
  b.markExhausted("claude-agent", T0 + 20 * SEC, "usage limit reached")
  const marked = (await b.snapshot(true)).providers["claude-agent"]!
  expect(marked.state).toBe("exhausted")
  expect(marked.resetsAt).toBe(T0 + 20 * SEC)
  expect(marked.detail).toBe("usage limit reached")
  clock.advance(19 * SEC)
  expect((await b.snapshot(true)).providers["claude-agent"]!.state).toBe("exhausted")
  clock.advance(1 * SEC) // now === untilMs: the mark has lapsed
  const after = (await b.snapshot(true)).providers["claude-agent"]!
  expect(after).toEqual({ kind: "cloud", state: "ok", hasLogin: true, usedPct: 55, running: 0, detail: "weekly 55%", readAtMs: T0 })
  expect(claude.calls).toBe(1) // the cached reading, not a fresh one
})

test('a cached "exhausted" reading whose resetsAt is in the past is re-read at once (Review Focus 2)', async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "exhausted", usedPct: 100, resetsAt: T0 + 60 * SEC, detail: "5h 100%" })
  const { b, clock } = board({ sources: [claude] })
  expect((await b.snapshot(true)).providers["claude-agent"]!.state).toBe("exhausted")
  clock.advance(30 * SEC)
  await b.snapshot(true)
  expect(claude.calls).toBe(1) // reset still ahead: cache holds
  claude.answer({ state: "ok", usedPct: 0, resetsAt: T0 + 5 * 3_600 * SEC, detail: "5h 0%" })
  clock.advance(31 * SEC) // 61 s: reset has passed, ttl (180 s) has not
  const st = (await b.snapshot(true)).providers["claude-agent"]!
  expect(claude.calls).toBe(2)
  expect(st.state).toBe("ok")
  expect(st.usedPct).toBe(0)
})

test('a dead probe yields kind "local", state "down"; alive yields "ok"; probes are cached 30 s', async () => {
  const basalt = new FakeProbe("basalt", false)
  const corridor = new FakeProbe("corridor-inference", true)
  const { b, clock } = board({ probes: [basalt, corridor] })
  const s1 = await b.snapshot(false)
  expect(s1.providers["basalt"]).toMatchObject({ kind: "local", state: "down", hasLogin: true, running: 0 })
  expect(s1.providers["corridor-inference"]).toMatchObject({ kind: "local", state: "ok", hasLogin: true, running: 0 })
  basalt.isAlive = true
  clock.advance(29 * SEC)
  const s2 = await b.snapshot(false)
  expect(s2.providers["basalt"]!.state).toBe("down")
  expect(basalt.calls).toBe(1)
  expect(corridor.calls).toBe(1)
  clock.advance(1 * SEC)
  const s3 = await b.snapshot(false)
  expect(s3.providers["basalt"]!.state).toBe("ok")
  expect(basalt.calls).toBe(2)
  expect(corridor.calls).toBe(2)
})

test('started twice for the same session counts once; started(s, "corridor-inference") after started(s, "basalt") moves the count (Review Focus 4)', async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true), new FakeProbe("corridor-inference", true)] })
  b.started("s1", "basalt")
  b.started("s1", "basalt")
  let snap = await b.snapshot(false)
  expect(snap.providers["basalt"]!.running).toBe(1)
  expect(snap.providers["corridor-inference"]!.running).toBe(0)
  b.started("s1", "corridor-inference")
  snap = await b.snapshot(false)
  expect(snap.providers["basalt"]!.running).toBe(0)
  expect(snap.providers["corridor-inference"]!.running).toBe(1)
})

test("finished for an unknown session is a no-op; running never goes below 0", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)] })
  b.finished("never-started")
  expect((await b.snapshot(false)).providers["basalt"]!.running).toBe(0)
  b.started("s1", "basalt")
  b.started("s2", "basalt")
  b.finished("s1")
  b.finished("s1")
  b.finished("never-started")
  expect((await b.snapshot(false)).providers["basalt"]!.running).toBe(1)
  b.finished("s2")
  b.finished("s2")
  expect((await b.snapshot(false)).providers["basalt"]!.running).toBe(0)
})

test("hasLogin false is reported on the provider and the source is not read", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  const openai = new FakeSource("openai", 180 * SEC)
  const { b, loginCalls } = board({ sources: [claude, openai], login: (p) => p !== "openai" })
  b.started("s1", "openai")
  const snap = await b.snapshot(true)
  expect(snap.providers["openai"]).toMatchObject({ kind: "cloud", state: "unknown", hasLogin: false, running: 1 })
  expect(openai.calls).toBe(0)
  expect(snap.providers["claude-agent"]!.hasLogin).toBe(true)
  expect(claude.calls).toBe(1)
  expect(loginCalls.sort()).toEqual(["claude-agent", "openai"])
})

test("concurrent snapshot() calls share one in-flight read per source", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  claude.next = async () => { await gate; return { state: "ok", usedPct: 20, detail: "20%" } }
  const basalt = new FakeProbe("basalt", true)
  const { b } = board({ sources: [claude], probes: [basalt] })
  const pending = [b.snapshot(true), b.snapshot(true), b.snapshot(true)]
  await new Promise((r) => setImmediate(r)) // drain microtasks: every call is now waiting on the gate
  release()
  const snaps = await Promise.all(pending)
  expect(claude.calls).toBe(1)
  expect(basalt.calls).toBe(1)
  for (const s of snaps) expect(s.providers["claude-agent"]!.usedPct).toBe(20)
})

test('an "exhausted" reading already past its resetsAt when read is re-read after 30 s, not after its ttl', async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "exhausted", usedPct: 100, resetsAt: T0 - 5 * SEC, detail: "5h 100%" })
  const { b, clock } = board({ sources: [claude] })
  expect((await b.snapshot(true)).providers["claude-agent"]!.state).toBe("exhausted")
  expect(claude.calls).toBe(1)
  clock.advance(10 * SEC)
  await b.snapshot(true)
  expect(claude.calls).toBe(1) // not read on every snapshot
  claude.answer({ state: "ok", usedPct: 0, resetsAt: T0 + 5 * 3_600 * SEC, detail: "5h 0%" })
  clock.advance(21 * SEC) // 31 s after the first read, well inside the 180 s ttl
  const st = (await b.snapshot(true)).providers["claude-agent"]!
  expect(claude.calls).toBe(2)
  expect(st.state).toBe("ok")
  expect(st.usedPct).toBe(0)
})

test("a mark whose untilMs is not after the snapshot time is not applied", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "ok", usedPct: 30, detail: "5h 30%" })
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  claude.next = async () => { await gate; return { state: "ok", usedPct: 30, detail: "5h 30%" } }
  const { b } = board({ sources: [claude] })
  const pending = b.snapshot(true) // at = T0; lapsed marks were pruned before this mark exists
  await new Promise((r) => setImmediate(r))
  b.markExhausted("claude-agent", T0, "usage limit reached") // untilMs === snapshot time
  release()
  const st = (await pending).providers["claude-agent"]!
  expect(st.state).toBe("ok")
  expect(st.resetsAt).toBeUndefined()
  expect(st.detail).toBe("5h 30%")
})

test("describeError gives the class name and the first line, with URLs and bearer tokens removed (exported for logs)", () => {
  expect(describeError(new TypeError("fetch https://x.example/a?key=s3cret failed\nstack"))).toBe("TypeError: fetch <url> failed")
  expect(describeError(new Error("Authorization: Bearer abc.def"))).toBe("Error: Authorization: Bearer <redacted>")
  expect(describeError(new RangeError(""))).toBe("RangeError")
  expect(describeError("a string")).toBe("non-Error thrown")
  expect(describeError(new Error("y".repeat(300))).length).toBeLessThanOrEqual(130)
})

// ---- Task 8 live findings ----

test("providers for which `active` answers false are left out and nothing about them is called (live)", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  const openai = new FakeSource("openai", 180 * SEC)
  const basalt = new FakeProbe("basalt", true)
  const corridor = new FakeProbe("corridor-inference", true)
  const inUse = new Set(["openai", "basalt"])
  const loginCalls: string[] = []
  const b = new LimitBoard({
    sources: [claude, openai],
    probes: [basalt, corridor],
    hasLogin: async (p) => (loginCalls.push(p), true),
    now: new Clock().now,
    active: (p) => inUse.has(p),
  })
  const snap = await b.snapshot(true)
  expect(Object.keys(snap.providers)).toEqual(["basalt", "openai"])
  expect([claude.calls, corridor.calls, loginCalls]).toEqual([0, 0, ["openai"]])
  inUse.add("corridor-inference") // read on every snapshot, so a change applies at once
  expect(Object.keys((await b.snapshot(true)).providers)).toEqual(["basalt", "corridor-inference", "openai"])
})

test("running counts are read at call time: recount() overlays the sessions started since the snapshot (live)", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true), new FakeProbe("corridor-inference", true)] })
  const snap = await b.snapshot(false)
  b.started("s1", "basalt")
  const now = b.recount(snap)
  expect(now.providers.basalt!.running).toBe(1)
  expect(now.providers["corridor-inference"]!.running).toBe(0)
  expect(snap.providers.basalt!.running).toBe(0) // the input is not modified
})

// ---- final review A3: a quota mark ends on a newer "ok" reading ----

test("A3: a mark, then a reading taken after it with state ok → the mark ends and the reading shows", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "ok", usedPct: 40, detail: "5h 40%" })
  const { b, clock } = board({ sources: [claude], minMarkMs: 0 }) // no minimum lifetime (R1 has its own tests)
  await b.snapshot(true) // read at T0
  clock.advance(5 * SEC)
  b.markExhausted("claude-agent", T0 + 3_600 * SEC, "quota error (429) on claude-agent/opus#high")
  clock.advance(1 * SEC)
  expect((await b.snapshot(true)).providers["claude-agent"]!.state).toBe("exhausted") // cached reading is older than the mark
  expect(claude.calls).toBe(1)
  claude.answer({ state: "ok", usedPct: 41, detail: "5h 41%" })
  clock.advance(29 * SEC) // 30 s after the mark: re-read although the ttl (180 s) has not run out
  const st = (await b.snapshot(true)).providers["claude-agent"]!
  expect(claude.calls).toBe(2)
  expect(st).toEqual({ kind: "cloud", state: "ok", hasLogin: true, usedPct: 41, running: 0, detail: "5h 41%", readAtMs: T0 + 35 * SEC, prev: { usedPct: 40, readAtMs: T0 } })
  clock.advance(1 * SEC)
  expect((await b.snapshot(true)).providers["claude-agent"]!.state).toBe("ok") // the mark is gone, not just hidden once
})

test("A3: a newer reading of unknown or exhausted leaves the mark in place", async () => {
  for (const reading of [{ state: "unknown", detail: "HTTP 500" }, { state: "exhausted", usedPct: 100, detail: "5h 100%" }] as SourceReading[]) {
    const claude = new FakeSource("claude-agent", 180 * SEC)
    const { b, clock } = board({ sources: [claude] })
    b.markExhausted("claude-agent", T0 + 3_600 * SEC, "quota error (429) on claude-agent/opus#high")
    claude.answer(reading)
    clock.advance(1 * SEC)
    const st = (await b.snapshot(true)).providers["claude-agent"]!
    expect(claude.calls).toBe(1)
    expect(st.state).toBe("exhausted")
    expect(st.resetsAt).toBe(T0 + 3_600 * SEC)
    expect(st.detail).toBe("quota error (429) on claude-agent/opus#high")
  }
})

test("A3: a cached reading older than the mark keeps it, and the source is re-read no later than 30 s after the mark", async () => {
  const openai = new FakeSource("openai", 180 * SEC, { state: "ok", usedPct: 10, detail: "5h 10%" })
  const { b, clock } = board({ sources: [openai] })
  await b.snapshot(true)
  b.markExhausted("openai", T0 + 3_600 * SEC, "quota error (429) on openai/sol#medium") // set at T0, the same time as the read
  clock.advance(29 * SEC)
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("exhausted")
  expect(openai.calls).toBe(1)
  clock.advance(1 * SEC)
  await b.snapshot(true)
  expect(openai.calls).toBe(2)
})

test("A3: the mark's detail names the model that hit the limit, and status shows it", async () => {
  const { formatStatus } = await import("../src/status.ts")
  const { parseOptions } = await import("../src/options.ts")
  const openai = new FakeSource("openai", 180 * SEC)
  const { b } = board({ sources: [openai] })
  b.markExhausted("openai", T0 + 3_600 * SEC, "quota error (429) on openai/sol#medium")
  const opts = parseOptions({ tiers: { senior: { models: ["openai/sol#medium"], fallback: "basalt/q" } } }).options
  expect(formatStatus(await b.snapshot(true), opts, [], 0)).toMatch(/^openai\s+exhausted.*\(quota error \(429\) on openai\/sol#medium\)$/m)
})

// ---- final review A6: a snapshot reads only the providers asked for ----

test("A6: snapshot(cloud, only) reads and lists only the providers in `only`; without it, every provider", async () => {
  const claude = new FakeSource("claude-agent", 180 * SEC)
  const openai = new FakeSource("openai", 180 * SEC)
  const basalt = new FakeProbe("basalt", true)
  const corridor = new FakeProbe("corridor-inference", true)
  const { b, loginCalls } = board({ sources: [claude, openai], probes: [basalt, corridor] })
  const some = await b.snapshot(true, new Set(["openai", "basalt"]))
  expect(Object.keys(some.providers)).toEqual(["basalt", "openai"])
  expect([claude.calls, openai.calls, basalt.calls, corridor.calls, loginCalls]).toEqual([0, 1, 1, 0, ["openai"]])
  const all = await b.snapshot(true)
  expect(Object.keys(all.providers)).toEqual(["basalt", "corridor-inference", "claude-agent", "openai"])
  expect([claude.calls, corridor.calls]).toEqual([1, 1])
})

test("A6: an unknown reading returned by a source is cached for 30 s, not the full ttl", async () => {
  const openai = new FakeSource("openai", 180 * SEC, { state: "unknown", detail: "HTTP 503" })
  const { b, clock } = board({ sources: [openai] })
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("unknown")
  clock.advance(29 * SEC)
  await b.snapshot(true)
  expect(openai.calls).toBe(1)
  openai.answer({ state: "ok", usedPct: 12, detail: "5h 12%" })
  clock.advance(1 * SEC)
  const st = (await b.snapshot(true)).providers["openai"]!
  expect(openai.calls).toBe(2)
  expect(st.state).toBe("ok")
})

// ---- re-review R1: a mark lives at least minMarkMs before an ok reading can end it ----

const MIN = 60 * SEC

test("R1: a 2 h mark is not ended by an ok reading 1 min after it, but is by one 16 min after it (default minimum 15 min)", async () => {
  const openai = new FakeSource("openai", 180 * SEC, { state: "ok", usedPct: 20, detail: "5h 20%" })
  const { b, clock } = board({ sources: [openai] })
  b.markExhausted("openai", T0 + 120 * MIN, "quota error (429) on openai/sol#medium")
  clock.advance(1 * MIN)
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("exhausted") // an ok reading at T0 + 1 min
  expect(openai.calls).toBe(1)
  clock.advance(15 * MIN) // T0 + 16 min, the cached reading has expired
  const st = (await b.snapshot(true)).providers["openai"]!
  expect(openai.calls).toBe(2)
  expect(st.state).toBe("ok")
  expect(st.detail).toBe("5h 20%")
})

test("R1: the minimum comes from minMarkMs", async () => {
  const openai = new FakeSource("openai", 180 * SEC, { state: "ok", usedPct: 20, detail: "5h 20%" })
  const { b, clock } = board({ sources: [openai], minMarkMs: 5 * MIN })
  b.markExhausted("openai", T0 + 120 * MIN, "quota error (429) on openai/sol#medium")
  clock.advance(4 * MIN)
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("exhausted")
  clock.advance(4 * MIN) // T0 + 8 min: re-read, the mark has lived 5 min
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("ok")
})

test("R1: a 5 min mark with an ok reading at T0 + 1 min stays until T0 + 5 min, then clears", async () => {
  const openai = new FakeSource("openai", 180 * SEC, { state: "ok", usedPct: 20, detail: "5h 20%" })
  const { b, clock } = board({ sources: [openai] })
  b.markExhausted("openai", T0 + 5 * MIN, "quota error (429) on openai/sol#medium")
  clock.advance(1 * MIN)
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("exhausted")
  clock.advance(3 * MIN + 59 * SEC) // T0 + 4:59
  const before = (await b.snapshot(true)).providers["openai"]!
  expect(before.state).toBe("exhausted")
  expect(before.resetsAt).toBe(T0 + 5 * MIN)
  clock.advance(1 * SEC) // T0 + 5 min
  expect((await b.snapshot(true)).providers["openai"]!.state).toBe("ok")
})

// ---- D1: the board passes windows and credit figures through ----

test("D1: windows and the key's credit figures reach the provider state; a mark does not remove them", async () => {
  const windows = [{ name: "weekly", usedPct: 30, resetsAt: T0 + 3_600 * SEC, lengthMs: 7 * 86_400 * SEC }]
  const claude = new FakeSource("claude-agent", 180 * SEC, { state: "ok", usedPct: 30, windows, detail: "30%" })
  const openrouter = new FakeSource("openrouter", 60 * SEC, { state: "ok", usedPct: 7, spendTodayUSD: 0.07, creditLimitUSD: 1, creditRemainingUSD: 0.93, detail: "x" })
  const { b } = board({ sources: [claude, openrouter] })
  const snap = await b.snapshot(true)
  expect(snap.providers["claude-agent"]!.windows).toEqual(windows)
  expect(snap.providers.openrouter).toMatchObject({ creditLimitUSD: 1, creditRemainingUSD: 0.93 })
  b.markExhausted("claude-agent", T0 + 60 * SEC, "quota error")
  expect((await b.snapshot(true)).providers["claude-agent"]!).toMatchObject({ state: "exhausted", windows })
})

test("counted(): the provider a session counts as running on, undefined once finished or never started", () => {
  const { b } = board()
  expect(b.counted("s1")).toBeUndefined()
  b.started("s1", "basalt")
  expect(b.counted("s1")).toBe("basalt")
  b.started("s1", "corridor-inference")
  expect(b.counted("s1")).toBe("corridor-inference")
  b.finished("s1")
  expect(b.counted("s1")).toBeUndefined()
})

// ---- running counts expire by age ----

function agingBoard(maxRunningMs?: number) {
  const clock = new Clock()
  const logs: string[] = []
  const b = new LimitBoard({
    sources: [], probes: [new FakeProbe("basalt", true)], hasLogin: async () => true, now: clock.now,
    log: (line) => void logs.push(line),
    ...(maxRunningMs === undefined ? {} : { maxRunningMs }),
  })
  return { b, clock, logs }
}

test("expiry: a session counted 121 minutes ago with no new mark is not counted, and is logged once", async () => {
  const { b, clock, logs } = agingBoard()
  b.started("s1", "basalt")
  clock.advance(121 * MIN)
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(0)
  expect(b.counted("s1")).toBeUndefined()
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(0)
  expect(logs).toEqual(["[tier-router] busy interval expired: session s1 on basalt after 121 min"])
})

test("expiry: a session re-marked at 100 minutes is still counted at 121", async () => {
  const { b, clock, logs } = agingBoard()
  b.started("s1", "basalt")
  clock.advance(100 * MIN)
  b.started("s1", "basalt")
  clock.advance(21 * MIN)
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1)
  expect(b.counted("s1")).toBe("basalt")
  expect(logs).toEqual([])
})

test("expiry: exactly the limit still counts; the default limit is 120 minutes", async () => {
  const { b, clock } = agingBoard()
  b.started("s1", "basalt")
  clock.advance(120 * MIN)
  expect(b.counted("s1")).toBe("basalt")
  clock.advance(1)
  expect(b.counted("s1")).toBeUndefined()
})

test("expiry: recount() and counted() drop old sessions too; only the old one goes", async () => {
  const { b, clock, logs } = agingBoard(10 * MIN)
  b.started("old", "basalt")
  clock.advance(6 * MIN)
  b.started("new", "basalt")
  const snap = await b.snapshot(false)
  expect(snap.providers.basalt!.running).toBe(2)
  clock.advance(5 * MIN) // old 11 min, new 5 min
  expect(b.recount(snap).providers.basalt!.running).toBe(1)
  expect(b.counted("new")).toBe("basalt")
  expect(logs).toEqual(["[tier-router] busy interval expired: session old on basalt after 11 min"])
})

test("expiry: a session finished before the limit is not logged", async () => {
  const { b, clock, logs } = agingBoard()
  b.started("s1", "basalt")
  b.finished("s1")
  clock.advance(200 * MIN)
  await b.snapshot(false)
  expect(logs).toEqual([])
})

// ---- quiet hours: a provider inside its window is never contacted ----

test("quiet hours: a quiet provider is not probed and reads down with detail \"quiet hours\"", async () => {
  const probe = new FakeProbe("corridor-inference", true)
  const { b } = board({ probes: [probe], quiet: () => true })
  const snap = await b.snapshot(false)
  expect(probe.calls).toBe(0)
  expect(snap.providers["corridor-inference"]).toEqual({ kind: "local", state: "down", hasLogin: true, running: 0, detail: "quiet hours" })
})

test("quiet hours: outside the window the provider is probed as usual", async () => {
  const probe = new FakeProbe("corridor-inference", true)
  const inWindow = { at: false }
  const { b } = board({ probes: [probe], quiet: () => inWindow.at })
  inWindow.at = true
  await b.snapshot(false)
  expect(probe.calls).toBe(0)
  inWindow.at = false
  const snap = await b.snapshot(false)
  expect(probe.calls).toBe(1)
  expect(snap.providers["corridor-inference"]!.state).toBe("ok")
})

test("quiet hours: the quiet answer is not cached as a probe result", async () => {
  const probe = new FakeProbe("corridor-inference", true)
  let quiet = true
  const { b } = board({ probes: [probe], quiet: () => quiet })
  await b.snapshot(false)
  expect(probe.calls).toBe(0)
  quiet = false
  const snap = await b.snapshot(false) // probes now, no stale quiet cell to serve
  expect(probe.calls).toBe(1)
  expect(snap.providers["corridor-inference"]!.detail).toBe("alive")
})

// ---- typed board facts: reading age, previous reading, mark time ----

test("a reading carries readAtMs, and the next one carries the previous in prev", async () => {
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 10, detail: "a" })
  const { b, clock } = board({ sources: [src] })
  const s1 = await b.snapshot(true)
  expect(s1.providers["openai"]!.readAtMs).toBe(T0)
  clock.advance(61 * SEC)
  src.answer({ state: "ok", usedPct: 30, detail: "b" })
  const s2 = await b.snapshot(true)
  expect(s2.providers["openai"]!.readAtMs).toBe(T0 + 61 * SEC)
  expect(s2.providers["openai"]!.prev).toEqual({ usedPct: 10, readAtMs: T0 })
  expect(s2.providers["openai"]!.usedPct).toBe(30)
})

test("a cached state keeps its own readAtMs, not the snapshot time", async () => {
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 10, detail: "a" })
  const { b, clock } = board({ sources: [src] })
  await b.snapshot(true)
  clock.advance(10 * SEC)
  const s2 = await b.snapshot(true)
  expect(s2.providers["openai"]!.readAtMs).toBe(T0)
  expect(s2.providers["openai"]!.prev).toBeUndefined()
})

test("a mark stamps markedAtMs and the marked state still carries the reading's prev", async () => {
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 10, detail: "a" })
  const { b, clock } = board({ sources: [src] })
  await b.snapshot(true)
  clock.advance(61 * SEC)
  src.answer({ state: "ok", usedPct: 30, detail: "b" })
  b.markExhausted("openai", T0 + 3600 * SEC, "quota error")
  const s = await b.snapshot(true)
  const st = s.providers["openai"]!
  expect(st.state).toBe("exhausted")
  expect(st.markedAtMs).toBe(T0 + 61 * SEC)
  expect(st.readAtMs).toBe(T0 + 61 * SEC)
  expect(st.prev).toEqual({ usedPct: 10, readAtMs: T0 })
})

test("a local probe state carries readAtMs", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)] })
  const s = await b.snapshot(false)
  expect(s.providers["basalt"]!.readAtMs).toBe(T0)
})

// ---- contradiction lifecycle: a quota error against a healthy reading ----

test("a quota error with a fresh reading under 80 sets the contradiction; success clears it", async () => {
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 40, detail: "a" })
  const { b } = board({ sources: [src] })
  await b.snapshot(true) // read at T0
  b.noteQuotaError("openai", T0 + 5 * SEC)
  const marked = (await b.snapshot(true)).providers["openai"]!
  expect(marked.contradiction).toEqual({ sinceMs: T0 + 5 * SEC, usedPct: 40 })
  b.noteSuccess("openai")
  expect((await b.snapshot(true)).providers["openai"]!.contradiction).toBeUndefined()
})

test("a quota error over 80, with no reading, or on an unknown provider sets nothing", async () => {
  const src = new FakeSource("openai", 600 * SEC, { state: "ok", usedPct: 84, detail: "a" })
  const { b } = board({ sources: [src] })
  await b.snapshot(true)
  b.noteQuotaError("openai", T0 + 5 * SEC)
  expect((await b.snapshot(true)).providers["openai"]!.contradiction).toBeUndefined()

  const other = new FakeSource("claude-agent", 600 * SEC, { state: "ok", usedPct: 40, detail: "a" })
  const { b: b2 } = board({ sources: [other] })
  b2.noteQuotaError("claude-agent", T0) // no reading yet
  b.noteQuotaError("openai", T0) // unknown provider
  const s = await b2.snapshot(true)
  expect(s.providers["claude-agent"]!.contradiction).toBeUndefined()
})

test("a stale reading sets no contradiction", async () => {
  const src = new FakeSource("openai", 600 * SEC, { state: "ok", usedPct: 40, detail: "a" })
  const { b, clock } = board({ sources: [src] })
  await b.snapshot(true) // read at T0
  b.noteQuotaError("openai", T0 + 11 * 60 * SEC) // 11 min later: stale
  expect((await b.snapshot(true)).providers["openai"]!.contradiction).toBeUndefined()
})

test("a second quota error keeps the first contradiction", async () => {
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 40, detail: "a" })
  const { b, clock } = board({ sources: [src] })
  await b.snapshot(true) // read 40% at T0
  b.noteQuotaError("openai", T0 + 5 * SEC)
  clock.advance(61 * SEC)
  src.answer({ state: "ok", usedPct: 50, detail: "b" })
  await b.snapshot(true) // re-reads 50% at T0+61s
  b.noteQuotaError("openai", T0 + 61 * SEC) // would qualify, but one already stands
  const st = (await b.snapshot(true)).providers["openai"]!
  expect(st.contradiction).toEqual({ sinceMs: T0 + 5 * SEC, usedPct: 40 })
  expect(st.usedPct).toBe(50)
})

// ---- slot truth: host-reported busy counts ----

test("host status: a host reading of 2 with no internal sessions yields running 2, source host", async () => {
  const host = new FakeHostStatus("basalt", { busy: 2 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.running).toBe(2)
  expect(st.source).toBe("host")
  expect(st.hostBusy).toBe(2)
  expect(host.calls).toBe(1)
})

test("host status: the merged count is the max of host and internal (host 0, 2 internal → 2)", async () => {
  const host = new FakeHostStatus("basalt", { busy: 0 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  b.started("s1", "basalt")
  b.started("s2", "basalt")
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.running).toBe(2)
  expect(st.source).toBe("host")
})

test("host status: a host reading of undefined falls back to the internal count and reports sessions", async () => {
  const host = new FakeHostStatus("basalt", undefined)
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  b.started("s1", "basalt")
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.running).toBe(1)
  expect(st.source).toBe("sessions")
  expect(st.hostBusy).toBeUndefined()
  expect(st.kvUsed).toBeUndefined()
  expect(st.kvBudget).toBeUndefined()
  expect(st.kvSlots).toBeUndefined()
})

test("host status: recount() re-applies the host merge instead of overwriting with the internal count", async () => {
  const host = new FakeHostStatus("basalt", { busy: 3 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  const snap = await b.snapshot(false)
  expect(snap.providers["basalt"]!.running).toBe(3)
  // router.ts recounts right before choose; the host reading must survive that recount
  const again = b.recount(snap)
  expect(again.providers["basalt"]!.running).toBe(3)
  expect(again.providers["basalt"]!.source).toBe("host")
})

test("host status: inside quiet hours read() is never called", async () => {
  const host = new FakeHostStatus("basalt", { busy: 2 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], quiet: () => true })
  await b.snapshot(false)
  expect(host.calls).toBe(0)
})

test("host status: a throwing read() falls back to the internal count and reports sessions", async () => {
  const host = new FakeHostStatus("basalt", undefined)
  host.throws = true
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  b.started("s1", "basalt")
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.running).toBe(1)
  expect(st.source).toBe("sessions")
})

test("host status: a provider without a host source carries no source attribution", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)] })
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.source).toBeUndefined()
  expect(st.hostBusy).toBeUndefined()
})

test("host status: a slots reading's KV fields reach the provider state and survive recount", async () => {
  const host = new FakeHostStatus("basalt", { busy: 1, kvUsed: 400, kvBudget: 1000, kvSlots: 6 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  const snap = await b.snapshot(false)
  const st = snap.providers["basalt"]!
  expect(st.hostBusy).toBe(1)
  expect(st.kvUsed).toBe(400)
  expect(st.kvBudget).toBe(1000)
  expect(st.kvSlots).toBe(6)
  const again = b.recount(snap).providers["basalt"]! // recount preserves them via its spread
  expect(again.kvUsed).toBe(400)
  expect(again.kvBudget).toBe(1000)
  expect(again.kvSlots).toBe(6)
})

test("host status: a queue reading carries busy only — no KV fields", async () => {
  const host = new FakeHostStatus("basalt", { busy: 2 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host] })
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.hostBusy).toBe(2)
  expect(st.kvUsed).toBeUndefined()
  expect(st.kvBudget).toBeUndefined()
  expect(st.kvSlots).toBeUndefined()
})

// ---- slot attribution: event-stream counts (used vs total) ----

const fakeStream = (providerID: string, counts: { ours: number; total: number } | undefined) => ({
  providerID,
  counts: () => counts,
})

test("streams: a live stream's counts become hostBusy and used; running merges as max(total, sessions)", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)], streams: [fakeStream("basalt", { ours: 1, total: 3 })] })
  b.started("s1", "basalt")
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.hostBusy).toBe(3)
  expect(st.used).toBe(1)
  expect(st.running).toBe(3)
  expect(st.source).toBe("host")
})

test("streams: a disconnected stream (counts undefined) falls back to internal counts", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)], streams: [fakeStream("basalt", undefined)] })
  b.started("s1", "basalt")
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.hostBusy).toBeUndefined()
  expect(st.used).toBeUndefined()
  expect(st.running).toBe(1)
  expect(st.source).toBe("sessions")
})

test("streams: recount preserves used and re-merges running", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)], streams: [fakeStream("basalt", { ours: 2, total: 3 })] })
  const snap = await b.snapshot(false)
  expect(snap.providers["basalt"]!.used).toBe(2)
  const again = b.recount(snap)
  expect(again.providers["basalt"]!.used).toBe(2)
  expect(again.providers["basalt"]!.running).toBe(3)
  expect(again.providers["basalt"]!.source).toBe("host")
})

test("streams: inside quiet hours the provider reads down and the stream counts are not reported", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)], streams: [fakeStream("basalt", { ours: 1, total: 3 })], quiet: () => true })
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.state).toBe("down")
  expect(st.detail).toBe("quiet hours")
  expect(st.used).toBeUndefined()
  expect(st.hostBusy).toBeUndefined()
})

test("streams: a stream for one provider invents no counts for another", async () => {
  const { b } = board({ probes: [new FakeProbe("basalt", true)], streams: [fakeStream("corridor-inference", { ours: 1, total: 1 })] })
  const st = (await b.snapshot(false)).providers["basalt"]!
  expect(st.used).toBeUndefined()
  expect(st.hostBusy).toBeUndefined()
  expect(st.running).toBe(0)
})

test("streams: a stream that drops between snapshot and recount leaves used and hostBusy undefined", async () => {
  let counts: { ours: number; total: number } | undefined = { ours: 1, total: 1 }
  const stream = { providerID: "corridor-inference", counts: () => counts }
  const { b } = board({ probes: [new FakeProbe("corridor-inference", true)], streams: [stream] })
  const snap = await b.snapshot(false)
  expect(snap.providers["corridor-inference"]!.used).toBe(1)
  expect(snap.providers["corridor-inference"]!.hostBusy).toBe(1)
  counts = undefined // the stream drops before the decision is made
  const again = b.recount(snap)
  expect(again.providers["corridor-inference"]!.used).toBeUndefined()
  expect(again.providers["corridor-inference"]!.hostBusy).toBeUndefined()
  expect(again.providers["corridor-inference"]!.running).toBe(0)
  expect(again.providers["corridor-inference"]!.source).toBe("sessions")
})

// ---- the session record: OpenCode's own list of running sessions (spec 2026-12-23) ----

/** A session source over a settable record and a failure switch; counts read() calls. */
class FakeSessions implements SessionSource {
  reads = 0
  failNext = false
  rows: Map<string, SessionRow> = new Map()
  async read(): Promise<SessionRecord | undefined> {
    this.reads++
    return this.failNext ? undefined : new Map(this.rows) // a copy: the board stores what the read answered at that moment
  }
  failing(): boolean { return this.failNext }
}

/** A session running right now on `providerID`: busy set, never ended, touched at `at`. */
const runningSession = (id: string, providerID: string, at: number): SessionRow => ({ id, providerID, busy: at - 5000, updated: at })

test("the record: used is max(sessions, ours) — one running session and ours 0 gives used 1", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("s1", runningSession("s1", "corridor-inference", T0))
  const { b } = board({ probes: [new FakeProbe("corridor-inference", true)], streams: [fakeStream("corridor-inference", { ours: 0, total: 0 })], sessions })
  const st = (await b.snapshot(false)).providers["corridor-inference"]!
  expect(st.used).toBe(1) // the session runs while no request is in flight: the tool-call case
  expect(st.hostBusy).toBe(0)
  expect(st.running).toBe(1)
  expect(st.source).toBe("host")
})

test("the record: used is 0 with three foreign requests and no session, running 3", async () => {
  const sessions = new FakeSessions()
  const { b } = board({ probes: [new FakeProbe("corridor-inference", true)], streams: [fakeStream("corridor-inference", { ours: 0, total: 3 })], sessions })
  const st = (await b.snapshot(false)).providers["corridor-inference"]!
  expect(st.used).toBe(0) // another client's load never consumes the budget
  expect(st.hostBusy).toBe(3)
  expect(st.running).toBe(3)
})

test("the record: a new board over the same list counts the same sessions (reload)", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("s1", runningSession("s1", "basalt", T0))
  const first = board({ probes: [new FakeProbe("basalt", true)], sessions }).b
  expect((await first.snapshot(false)).providers.basalt!.running).toBe(1)
  const reload = board({ probes: [new FakeProbe("basalt", true)], sessions }).b // fresh in-memory counts
  expect((await reload.snapshot(false)).providers.basalt!.running).toBe(1)
})

test("the record: two boards sharing one placements map see each other's place", () => {
  const placements: Placements = new Map()
  const first = board({ probes: [new FakeProbe("basalt", true)], placements }).b
  const second = board({ probes: [new FakeProbe("basalt", true)], placements }).b
  first.place("s1", "basalt")
  expect(second.holds("s1")).toBe("basalt")
  second.unplace("s1")
  expect(first.holds("s1")).toBeUndefined()
})

test("the record: a session ending as failed or interrupted is gone on the next snapshot", async () => {
  for (const end of ["idle set", "row gone"] as const) {
    const sessions = new FakeSessions()
    sessions.rows.set("s1", runningSession("s1", "basalt", T0))
    const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions })
    expect((await b.snapshot(false)).providers.basalt!.running).toBe(1)
    // success, error and a user stop all set idle; the row may also leave the list
    if (end === "idle set") sessions.rows.set("s1", { id: "s1", providerID: "basalt", busy: T0 - 10_000, idle: T0 - 1000, updated: T0 - 1000 })
    else sessions.rows.delete("s1")
    expect((await b.snapshot(false)).providers.basalt!.running).toBe(0)
    expect(b.holds("s1")).toBeUndefined()
  }
})

test("the record: a session with no started call counts", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("s1", runningSession("s1", "basalt", T0))
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1)
  expect(b.counted("s1")).toBeUndefined() // no prompt hook ever called started
})

test("the record: holds and counted differ for a session only in the record", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("s1", runningSession("s1", "basalt", T0))
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  await b.snapshot(false)
  expect(b.holds("s1")).toBe("basalt") // the record says it runs
  expect(b.counted("s1")).toBeUndefined() // the history never saw a prompt
})

test("the record: a failed read falls back to the started counts", async () => {
  const sessions = new FakeSessions()
  sessions.failNext = true
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  b.started("s1", "basalt")
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1)
  expect(b.holds("s1")).toBe("basalt") // the own count carries while the list is unreadable
})

test("the record: out-of-order reads keep the newer record; the older one brings nothing back", async () => {
  const gates: Array<(r: SessionRecord | undefined) => void> = []
  const src: SessionSource = {
    read: () => new Promise((resolve) => void gates.push(resolve)),
    failing: () => false,
  }
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions: src })
  const first = b.snapshot(false) // read #1 …
  const second = b.snapshot(false) // … read #2, started later
  await new Promise((r) => setImmediate(r)) // drain microtasks: both reads are now waiting on a gate
  gates[1]!(new Map([["s2", runningSession("s2", "basalt", T0)]])) // the newer read settles first …
  gates[0]!(new Map([["s1", runningSession("s1", "basalt", T0)]])) // … the older one last
  const [s1, s2] = await Promise.all([first, second])
  expect(s2.providers.basalt!.running).toBe(1)
  expect(s1.providers.basalt!.running).toBe(1) // both recount after the newer record: s2, not s1
  expect(b.holds("s1")).toBeUndefined()
  expect(b.holds("s2")).toBe("basalt")
})

test("the record: a failed read that started later does not keep out a good one that started earlier", async () => {
  const gates: Array<(r: SessionRecord | undefined) => void> = []
  const src: SessionSource = {
    read: () => new Promise((resolve) => void gates.push(resolve)),
    failing: () => false,
  }
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions: src })
  const first = b.snapshot(false) // read #1 …
  const second = b.snapshot(false) // … read #2, started later
  await new Promise((r) => setImmediate(r))
  gates[1]!(undefined) // the newer read fails: it stores nothing and advances nothing
  gates[0]!(new Map([["s1", runningSession("s1", "basalt", T0)]])) // the older, good one is stored
  await Promise.all([first, second])
  expect(b.holds("s1")).toBe("basalt")
})

test("the record: the last good list is used while it is under 60 s old, then the own count takes over", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("s1", runningSession("s1", "basalt", T0))
  const { b, clock } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  await b.snapshot(false) // the last good read, started at T0
  expect(b.recordAgeMs()).toBe(0)
  sessions.failNext = true
  await b.snapshot(false) // the failed read stores nothing
  clock.advance(59_000)
  expect(b.recordAgeMs()).toBe(59_000)
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1) // the list is still used: s1 counts
  clock.advance(2_000) // 61 s after the read started: the list is not usable any more
  expect(b.recordAgeMs()).toBeUndefined()
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(0) // the own count takes over: nothing was started
  b.started("s2", "basalt")
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1) // … and now it carries the count
})

test("the record: its age counts from the start of the read, not from the answer", async () => {
  let answer!: (r: SessionRecord | undefined) => void
  const src: SessionSource = { read: () => new Promise((resolve) => void (answer = resolve)), failing: () => false }
  const { b, clock } = board({ probes: [new FakeProbe("basalt", true)], sessions: src })
  const snap = b.snapshot(false)
  await new Promise((r) => setImmediate(r))
  clock.advance(1_500)
  answer(new Map())
  await snap
  expect(b.recordAgeMs()).toBe(1_500)
})

test("the record: while the last good list is used, a failed session in the own count does not count", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("agent", runningSession("agent", "basalt", T0))
  const { b } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  b.started("agent", "basalt") // the prompt that began the turn was counted …
  await b.snapshot(false) // … and the list, read good, shows the agent running
  // the turn fails: the row ends; the own count stays — no idle hook runs after a failure
  sessions.rows.set("agent", { id: "agent", providerID: "basalt", busy: T0 - 60_000, idle: T0 - 1000, updated: T0 - 1000 })
  await b.snapshot(false) // good read: the agent has ended — this list is the last good one
  sessions.failNext = true
  const st = (await b.snapshot(false)).providers.basalt! // the read fails: the last good list is used, the own count is not mixed in
  expect(st.running).toBe(0)
  expect(b.holds("agent")).toBeUndefined()
})

test("the record: a session that ends, idle hook included, frees its slot when the list turns 60 s old", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("agent", runningSession("agent", "basalt", T0))
  const { b, clock } = board({ probes: [new FakeProbe("basalt", true)], sessions })
  b.started("agent", "basalt")
  b.place("agent", "basalt")
  await b.snapshot(false) // the last good read: the agent runs
  // the agent ends and the idle hook releases the own count and the placement …
  sessions.rows.delete("agent")
  b.finished("agent")
  b.unplace("agent")
  sessions.failNext = true // … and the list stops being read: the last good list still says it runs
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1)
  clock.advance(59_000)
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(1) // it keeps its slot until the list is 60 s old
  clock.advance(2_000)
  expect((await b.snapshot(false)).providers.basalt!.running).toBe(0) // … then the slot is free
})

test("the record: the list is read only when the snapshot covers a local provider", async () => {
  const cloudSessions = new FakeSessions()
  const cloudOnly = board({ sources: [new FakeSource("openai", 180 * SEC)], sessions: cloudSessions }).b
  await cloudOnly.snapshot(true)
  expect(cloudSessions.reads).toBe(0) // a tier that names only cloud models never waits for it
  const localSessions = new FakeSessions()
  const local = board({ probes: [new FakeProbe("basalt", true)], sessions: localSessions }).b
  await local.snapshot(false)
  expect(localSessions.reads).toBe(1) // a local host, with or without slots
})

test("placements: place returns what it replaced; unplace with it puts it back, with its old time", () => {
  const { b, clock } = board({ probes: [new FakeProbe("basalt", true)] })
  expect(b.place("s1", "basalt")).toBeUndefined() // nothing replaced
  clock.advance(1000)
  const replaced = b.place("s1", "corridor-inference")
  expect(replaced).toEqual({ providerID: "basalt", at: T0 })
  expect(b.holds("s1")).toBe("corridor-inference")
  b.unplace("s1", replaced)
  expect(b.holds("s1")).toBe("basalt") // put back with its old time
  b.unplace("s1") // the idle hook: removes, nothing to put back
  expect(b.holds("s1")).toBeUndefined()
})

// ---- history emission: busy intervals, readings, events, baselines, burn (capacity-scaling task 3) ----

type BusyEvent = Parameters<HistoryHooks["onBusy"]>[0]

class FakeHistory implements HistoryHooks {
  readings: Array<{ providerID: string; readAtMs: number; st: ProviderState }> = []
  busy: Array<{ kind: string; atMs: number; id: string; sessionID?: string; providerID?: string; role?: string; reason?: string; model?: ModelRef }> = []
  events: Array<{ providerID: string; kind: string; atMs: number }> = []
  calib: Calibration | undefined
  throws = false
  onReading(providerID: string, st: ProviderState, readAtMs: number) {
    if (this.throws) throw new Error("hook down")
    this.readings.push({ providerID, readAtMs, st })
  }
  onBusy(e: BusyEvent) {
    if (this.throws) throw new Error("hook down")
    this.busy.push(e.kind === "open"
      ? { kind: e.kind, atMs: e.atMs, id: e.id, sessionID: e.sessionID, providerID: e.providerID, role: e.role, model: e.model }
      : { kind: e.kind, atMs: e.atMs, id: e.id, reason: e.reason })
  }
  onEvent(providerID: string, kind: string, atMs: number) {
    if (this.throws) throw new Error("hook down")
    this.events.push({ providerID, kind, atMs })
  }
  calibration() { return this.calib }
}

test("started opens a busy interval carrying the session id, provider and role", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("s1", "openai", { subagent: true })
  expect(h.busy.length).toBe(1)
  expect(h.busy[0]!.kind).toBe("open")
  expect(h.busy[0]!.sessionID).toBe("s1")
  expect(h.busy[0]!.providerID).toBe("openai")
  expect(h.busy[0]!.role).toBe("subagent")
  expect(h.busy[0]!.id).toMatch(/^[0-9a-f]{16}$/)
  b.started("s2", "openai") // no opts: a primary session
  expect(h.busy[1]!.role).toBe("primary")
})

test("started forwards the routed model on the open emit", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  const model = { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" }
  b.started("ses_m1", "openai", { subagent: true, model })
  expect(h.busy.length).toBe(1)
  expect(h.busy[0]!.kind).toBe("open")
  expect(h.busy[0]!.model).toEqual(model)
})

test("a same-provider re-start does not re-emit; the opening model stands", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("ses_m3", "openai", { model: { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" } })
  b.started("ses_m3", "openai", { model: { providerID: "openai", id: "gpt-6.3-astra", variant: "high" } })
  const opens = h.busy.filter((e) => e.kind === "open")
  expect(opens).toHaveLength(1)
  expect(opens[0]!.model).toEqual({ providerID: "openai", id: "gpt-6.3-astra", variant: "medium" })
})

test("a provider move opens with the new model", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  const claudeRef = { providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "medium" }
  const openaiRef = { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" }
  b.started("ses_m2", "claude-agent", { model: claudeRef })
  b.started("ses_m2", "openai", { model: openaiRef })
  expect(h.busy.map((e) => e.kind)).toEqual(["open", "close", "open"])
  expect(h.busy[1]!.reason).toBe("moved")
  expect(h.busy[2]!.model).toEqual(openaiRef)
})

test("started without a model emits no model field", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("ses_m4", "openai", {})
  expect(h.busy.length).toBe(1)
  expect(h.busy[0]!.model).toBeUndefined()
})

test("a re-start on the same provider is idempotent: one interval, no close", () => {
  const h = new FakeHistory()
  const { b, clock } = board({ history: h })
  b.started("s1", "openai", { subagent: true })
  clock.advance(60_000)
  b.started("s1", "openai")
  expect(h.busy.length).toBe(1)
  expect(b.counted("s1")).toBe("openai")
})

test("a move closes 'moved' and opens the new interval with the same session id", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("s1", "openai", { subagent: true })
  b.started("s1", "claude-agent")
  expect(h.busy.length).toBe(3)
  expect(h.busy[1]!).toMatchObject({ kind: "close", reason: "moved", id: h.busy[0]!.id })
  expect(h.busy[2]!).toMatchObject({ kind: "open", sessionID: "s1", providerID: "claude-agent" })
  expect(h.busy[2]!.id).not.toBe(h.busy[0]!.id)
  expect(b.counted("s1")).toBe("claude-agent")
})

test("finished closes idle by default and an explicit reason when given; unknown sessions are ignored", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("s1", "openai")
  b.finished("s1")
  expect(h.busy.at(-1)).toMatchObject({ kind: "close", reason: "idle", id: h.busy[0]!.id })
  b.started("s2", "openai")
  b.finished("s2", "failed")
  expect(h.busy.at(-1)).toMatchObject({ kind: "close", reason: "failed" })
  b.finished("nobody")
  expect(h.busy.length).toBe(4)
})

test("expiry closes 'expired' at markedAt + maxRunningMs, not at the sweep time", () => {
  const h = new FakeHistory()
  const { b, clock } = board({ history: h, maxRunningMs: 120 * 60_000 })
  b.started("s1", "openai", { subagent: true })
  clock.advance(121 * 60_000)
  expect(b.counted("s1")).toBeUndefined() // counted() sweeps the expiry
  expect(h.busy.at(-1)).toMatchObject({ kind: "close", reason: "expired" })
  expect(h.busy.at(-1)!.atMs).toBe(T0 + 120 * 60_000)
})

test("closeOpenIntervals closes every open interval with the reason", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.started("s1", "openai")
  b.started("s2", "claude-agent")
  b.closeOpenIntervals("unload")
  expect(h.busy.filter((e) => e.kind === "close").length).toBe(2)
  expect(h.busy.at(-1)).toMatchObject({ reason: "unload" })
})

test("onReading fires on fresh cloud reads only, never on cached snapshots", async () => {
  const h = new FakeHistory()
  const src = new FakeSource("openai", 180 * SEC)
  const { b, clock } = board({ sources: [src], history: h })
  await b.snapshot(true)
  expect(h.readings.length).toBe(1)
  expect(h.readings[0]!.readAtMs).toBe(T0)
  expect(h.readings[0]!.st.usedPct).toBe(10)
  await b.snapshot(true) // cached within the ttl
  expect(h.readings.length).toBe(1)
  clock.advance(181 * SEC)
  await b.snapshot(true)
  expect(h.readings.length).toBe(2)
  expect(h.readings[1]!.readAtMs).toBe(T0 + 181 * SEC)
})

test("burn is attached from calibration() on every snapshot", async () => {
  const h = new FakeHistory()
  h.calib = { openai: { weekly: { pctPerSubagentH: 2.5, basisH: 10, backgroundPctH: 0, source: "measured" } } }
  const src = new FakeSource("openai", 180 * SEC)
  const { b } = board({ sources: [src], history: h })
  const s1 = await b.snapshot(true)
  expect(s1.providers["openai"]!.burn?.weekly?.pctPerSubagentH).toBe(2.5)
  const s2 = await b.snapshot(true) // a cached reading: burn is still attached
  expect(s2.providers["openai"]!.burn?.weekly?.basisH).toBe(10)
})

test("windowBaselines appear only at >=15 min and only for a same-instance reading", async () => {
  const R = T0 + 24 * 3_600_000
  const win = (usedPct: number, resetsAt: number) => [{ name: "5-hour", usedPct, resetsAt, lengthMs: 5 * 3_600_000 }]
  const src = new FakeSource("openai", 60 * SEC, { state: "ok", usedPct: 10, windows: win(10, R), detail: "" })
  const { b, clock } = board({ sources: [src], history: new FakeHistory() })
  await b.snapshot(true) // read #1 @T0: no previous reading → no baseline
  clock.advance(16 * 60_000)
  src.answer({ state: "ok", usedPct: 20, windows: win(20, R), detail: "" })
  const s2 = await b.snapshot(true) // read #2: the previous reading is 16 min old, same instance → baseline
  expect(s2.providers["openai"]!.windowBaselines?.["5-hour"]).toEqual({ usedPct: 10, readAtMs: T0, resetsAt: R })
  clock.advance(16 * 60_000)
  src.answer({ state: "ok", usedPct: 20, windows: win(20, R + 5 * 3_600_000), detail: "" }) // the window reset
  const s3 = await b.snapshot(true) // read #3: the previous reading is old but from another instance → no baseline
  expect(s3.providers["openai"]!.windowBaselines).toBeUndefined()
})

test("events fire at the real transitions only", async () => {
  const h = new FakeHistory()
  const src = new FakeSource("openai", 180 * SEC)
  const { b, clock } = board({ sources: [src], history: h, minMarkMs: 15 * 60_000 })
  b.markExhausted("openai", T0 + 3_600_000, "quota")
  expect(h.events.map((e) => e.kind)).toEqual(["mark_set"])
  // An "ok" reading taken once the mark has lived minMarkMs clears it.
  clock.advance(16 * 60_000)
  await b.snapshot(true)
  expect(h.events.map((e) => e.kind)).toContain("mark_cleared")
  // A mark already past its reset is swept on the next snapshot.
  b.markExhausted("openai", clock.now() - 16_000, "short")
  clock.advance(2000)
  await b.snapshot(true)
  expect(h.events.map((e) => e.kind)).toContain("mark_expired")
})

test("a quota error on a fresh healthy reading contradicts; success verifies the recovery once", async () => {
  const h = new FakeHistory()
  const src = new FakeSource("openai", 180 * SEC) // ok @10%
  const { b, clock } = board({ sources: [src], history: h })
  await b.snapshot(true) // a fresh healthy reading
  clock.advance(60_000)
  b.noteQuotaError("openai", clock.now())
  expect(h.events.map((e) => e.kind)).toEqual(["quota_error", "contradiction_set"])
  b.noteSuccess("openai")
  expect(h.events.map((e) => e.kind)).toEqual(["quota_error", "contradiction_set", "recovery_verified"])
  b.noteSuccess("openai") // nothing left to verify
  expect(h.events.filter((e) => e.kind === "recovery_verified").length).toBe(1)
})

test("a quota error with no reading still logs quota_error (the entry event, no contradiction)", () => {
  const h = new FakeHistory()
  const { b } = board({ history: h })
  b.noteQuotaError("openai", T0)
  expect(h.events.map((e) => e.kind)).toEqual(["quota_error"])
})

test("a throwing history never breaks the board", async () => {
  const h = new FakeHistory()
  h.throws = true
  const src = new FakeSource("openai", 180 * SEC)
  const { b } = board({ sources: [src], history: h })
  b.started("s1", "openai", { subagent: true })
  b.finished("s1")
  b.markExhausted("openai", T0 + 3_600_000, "quota")
  b.noteQuotaError("openai", T0)
  b.noteSuccess("openai")
  b.closeOpenIntervals("cloud_off")
  const s = await b.snapshot(true)
  expect(s.providers["openai"]).toBeDefined()
  b.started("s2", "openai")
  expect(b.counted("s2")).toBe("openai")
})

// ---- kvCommitted / charges: held context from holding sessions (Task 3) ----

test("kvCommitted: an idle primary within kvHoldSeconds commits its context; past the hold it is 0", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
  const contexts: ContextSizes = new Map([["parent", { tokens: 450_000, at: T0 }]])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b, clock } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], sessions, contexts })
  const snap = await b.snapshot(false)
  expect(b.recount(snap).providers["basalt"]!.kvCommitted).toBe(450_000)
  expect([...b.charges("parent")]).toEqual(["basalt"])
  clock.advance(46 * SEC) // past the default 45 s hold (still inside the 60 s usable-record window)
  expect(b.recount(snap).providers["basalt"]!.kvCommitted).toBe(0)
  expect([...b.charges("parent")]).toEqual([])
})

test("kvCommitted: a running child on another provider still charges the idle parent on its own provider", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
  sessions.rows.set("child", runningSession("child", "corridor-inference", T0))
  sessions.rows.get("child")!.parentID = "parent"
  const contexts: ContextSizes = new Map([
    ["parent", { tokens: 450_000, at: T0 }],
    ["child", { tokens: 100_000, at: T0 }],
  ])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({
    probes: [new FakeProbe("basalt", true), new FakeProbe("corridor-inference", true)],
    hostStatus: [host], sessions, contexts,
  })
  const snap = await b.snapshot(false)
  expect(b.recount(snap).providers["basalt"]!.kvCommitted).toBe(450_000)
  expect([...b.charges("parent")]).toEqual(["basalt"])
  expect([...b.charges("child")]).toEqual(["corridor-inference"])
})

test("kvCommitted: a provider with no KV reading, or only part of one, gets no kvCommitted key", async () => {
  for (const answer of [{ busy: 1 }, { busy: 0, kvUsed: 100 }, { busy: 0, kvBudget: 1_000 }] as HostReading[]) {
    const sessions = new FakeSessions()
    sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
    const contexts: ContextSizes = new Map([["parent", { tokens: 450_000, at: T0 }]])
    const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [new FakeHostStatus("basalt", answer)], sessions, contexts })
    const st = b.recount(await b.snapshot(false)).providers["basalt"]!
    expect("kvCommitted" in st).toBe(false)
    expect(st.kvCommitted).toBeUndefined()
  }
})

test("kvCommitted: kvHoldSeconds 0 turns the idle-primary hold off", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
  const contexts: ContextSizes = new Map([["parent", { tokens: 450_000, at: T0 }]])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], sessions, contexts, kvHoldSeconds: 0 })
  expect(b.recount(await b.snapshot(false)).providers["basalt"]!.kvCommitted).toBe(0)
  expect([...b.charges("parent")]).toEqual([])
})

test("charges: with sessions absent, only in-turn sessions (started / placed) charge", async () => {
  const contexts: ContextSizes = new Map([
    ["in-turn", { tokens: 200_000, at: T0 }],
    ["placed", { tokens: 50_000, at: T0 }],
    ["idle-only", { tokens: 999_000, at: T0 }],
  ])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], contexts })
  b.started("in-turn", "basalt")
  b.place("placed", "basalt")
  const snap = await b.snapshot(false)
  expect(b.recount(snap).providers["basalt"]!.kvCommitted).toBe(250_000)
  expect([...b.charges("in-turn")]).toEqual(["basalt"])
  expect([...b.charges("placed")]).toEqual(["basalt"])
  expect([...b.charges("idle-only")]).toEqual([])
  expect([...b.charges("unknown")]).toEqual([])
})

test("charges: a holding session whose provider is only the tier placeholder charges nothing", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: TIER_PROVIDER, idle: T0 - 1_000, updated: T0 - 1_000 })
  const contexts: ContextSizes = new Map([["parent", { tokens: 450_000, at: T0 }]])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], sessions, contexts })
  expect(b.recount(await b.snapshot(false)).providers["basalt"]!.kvCommitted).toBe(0)
  expect([...b.charges("parent")]).toEqual([])
})

test("charges: a holder with no recorded size, or a zero recorded size, does not self-exempt", async () => {
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
  const child = runningSession("child", "corridor-inference", T0)
  child.parentID = "parent"
  sessions.rows.set("child", child)
  // No entry at all for the parent, and a zero entry for the running child.
  const contexts: ContextSizes = new Map([["child", { tokens: 0, at: T0 }]])
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({
    probes: [new FakeProbe("basalt", true), new FakeProbe("corridor-inference", true)],
    hostStatus: [host], sessions, contexts,
  })
  await b.snapshot(false)
  // Both are holders (parent via the running child, child in a turn) but
  // neither has a positive recorded contribution, so neither is charged.
  expect([...b.charges("parent")]).toEqual([])
  expect([...b.charges("child")]).toEqual([])
  // A positive size for the child charges it again — the gate is the size, not holding.
  contexts.set("child", { tokens: 10_000, at: T0 })
  expect([...b.charges("child")]).toEqual(["corridor-inference"])
  expect([...b.charges("parent")]).toEqual([]) // still no recorded size
})

test("kvCommitted: a cloud-only snapshot on a second board sharing the contexts map does not prune the first board's held context", async () => {
  const shared: ContextSizes = new Map([
    // Older than the default maxRunningMs (120 min): a recount against a holder
    // set that does not know this session would prune it.
    ["parent", { tokens: 950_000, at: T0 - 121 * 60_000 }],
    ["child", { tokens: 100_000, at: T0 - 121 * 60_000 }],
  ])
  const clock = new Clock()
  const sessions = new FakeSessions()
  sessions.rows.set("parent", { id: "parent", providerID: "basalt", idle: T0 - 1_000, updated: T0 - 1_000 })
  const child = runningSession("child", "corridor-inference", T0)
  child.parentID = "parent"
  sessions.rows.set("child", child)
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const a = board({
    clock, probes: [new FakeProbe("basalt", true), new FakeProbe("corridor-inference", true)],
    hostStatus: [host], sessions, contexts: shared,
  }).b
  const snapA = await a.snapshot(false)
  expect(a.recount(snapA).providers["basalt"]!.kvCommitted).toBe(950_000)
  // Board B sees only cloud providers: its snapshot never reads the session
  // list, so it has no usable record — and must not prune the shared map
  // against holders it knows nothing about.
  const cloudOnlySessions = new FakeSessions()
  const b = board({
    clock, sources: [new FakeSource("openai", 180 * SEC)], sessions: cloudOnlySessions, contexts: shared,
  }).b
  await b.snapshot(true)
  expect(cloudOnlySessions.reads).toBe(0)
  expect(shared.get("parent")?.tokens).toBe(950_000)
  expect(a.recount(snapA).providers["basalt"]!.kvCommitted).toBe(950_000)
})

test("kvCommitted: an unavailable session list (record undefined) does not prune old contexts", async () => {
  // Reload / first read failing: no record has ever been stored, so the
  // board must compute holders from runningBySession() only and leave the
  // shared contexts map alone.
  const contexts: ContextSizes = new Map([["orphan", { tokens: 950_000, at: T0 - 121 * 60_000 }]])
  const sessions = new FakeSessions()
  sessions.failNext = true
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], sessions, contexts })
  await b.snapshot(false)
  expect(contexts.get("orphan")?.tokens).toBe(950_000)
  // And a board with no session source at all behaves the same.
  const contexts2: ContextSizes = new Map([["orphan", { tokens: 950_000, at: T0 - 121 * 60_000 }]])
  const { b: noSessions } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], contexts: contexts2 })
  await noSessions.snapshot(false)
  expect(contexts2.get("orphan")?.tokens).toBe(950_000)
})

test("kvCommitted: with a usable record, old non-holder contexts are still pruned", async () => {
  const contexts: ContextSizes = new Map([["orphan", { tokens: 950_000, at: T0 - 121 * 60_000 }]])
  const sessions = new FakeSessions() // a good (empty) read: a record exists
  const host = new FakeHostStatus("basalt", { busy: 0, kvUsed: 100_000, kvBudget: 1_048_576 })
  const { b } = board({ probes: [new FakeProbe("basalt", true)], hostStatus: [host], sessions, contexts })
  await b.snapshot(false)
  expect(contexts.has("orphan")).toBe(false)
})
