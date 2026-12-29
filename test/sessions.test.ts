import { expect, test } from "bun:test"
import { PLACEMENT_MS, runningOn, sessionSource, sharedPlacements, type Placements, type SessionPage, type SessionRow } from "../src/sessions.ts"
import { TIER_PROVIDER } from "../src/types.ts"

// ---- sessionSource: reading OpenCode's session list ----

const NOW = 1_000_000_000

/** A row as OpenCode's session list reports it: the model, `time` and the id, plus `parentID` for a subagent. */
const row = (id: string, providerID: string, time: { busy?: number; idle?: number; updated: number }, parentID?: string) => ({
  id,
  ...(parentID === undefined ? {} : { parentID }),
  model: { providerID, id: "q" },
  time,
})

type ListInput = { limit: number; order: "desc"; cursor?: string }

function src(list: (input: ListInput) => Promise<SessionPage>, logs: string[] = [], timeoutMs?: number) {
  return sessionSource({ list, now: () => NOW, maxIdleMs: 60_000, ...(timeoutMs === undefined ? {} : { timeoutMs }), log: (line) => void logs.push(line) })
}

test("session list: one page when the first holds an old row, and the walk stops there", async () => {
  const inputs: ListInput[] = []
  const s = src(async (input) => {
    inputs.push(input)
    return {
      data: [
        row("recent", "basalt", { busy: NOW - 1000, updated: NOW - 1000 }),
        row("old", "basalt", { busy: NOW - 90_000, updated: NOW - 90_000 }), // older than maxIdleMs
      ],
      cursor: { next: "c2" },
    }
  })
  const record = await s.read()
  expect(inputs).toEqual([{ limit: 100, order: "desc" }]) // one page: the old row ends the walk
  expect(record).toBeInstanceOf(Map)
  expect([...record!.keys()].sort()).toEqual(["old", "recent"]) // the old row is kept; the count ignores it
  expect(s.failing()).toBe(false)
})

test("session list: a second page with the returned cursor when all 100 rows are recent", async () => {
  const inputs: ListInput[] = []
  const many = Array.from({ length: 100 }, (_, i) => row(`s${i}`, "basalt", { busy: NOW - 1000, updated: NOW - 1000 }))
  const s = src(async (input) => {
    inputs.push(input)
    return input.cursor === undefined ? { data: many, cursor: { next: "c2" } } : { data: [], cursor: { next: null } }
  })
  const record = await s.read()
  expect(inputs).toEqual([
    { limit: 100, order: "desc" },
    { limit: 100, order: "desc", cursor: "c2" },
  ])
  expect(record!.size).toBe(100)
})

test("session list: next null ends the walk after one page", async () => {
  const inputs: ListInput[] = []
  const s = src(async (input) => {
    inputs.push(input)
    return { data: [], cursor: { next: null } }
  })
  expect((await s.read())!.size).toBe(0)
  expect(inputs).toEqual([{ limit: 100, order: "desc" }])
})

test("session list: a cursor that repeats the one just used stops the walk", async () => {
  const cursors: (string | undefined)[] = []
  const s = src(async (input) => {
    cursors.push(input.cursor)
    return { data: [], cursor: { next: "loop" } } // never ends on its own
  })
  await s.read()
  expect(cursors).toEqual([undefined, "loop"]) // the second page's next equals the cursor just used
})

test("session list: bad rows are skipped, the good ones kept", async () => {
  const s = src(async () => ({
    data: [
      null,
      "x",
      42,
      { id: "no-model", time: { updated: NOW } },
      { id: "no-time", model: { providerID: "basalt" } },
      { id: "no-updated", model: { providerID: "basalt" }, time: {} },
      { id: 7, model: { providerID: "basalt" }, time: { updated: NOW } },
      row("good", "basalt", { busy: NOW - 5000, updated: NOW - 1000 }),
      row("partial", "corridor-inference", { updated: NOW - 2000 }), // no busy, no idle: kept, not running
    ],
    cursor: { next: null },
  }))
  const record = await s.read()
  expect([...record!.keys()].sort()).toEqual(["good", "partial"])
  expect(record!.get("good")).toEqual({ id: "good", providerID: "basalt", busy: NOW - 5000, updated: NOW - 1000 })
  expect(record!.get("partial")).toEqual({ id: "partial", providerID: "corridor-inference", updated: NOW - 2000 })
})

test("session list: parentID is preserved when a non-empty string, omitted when absent, empty or not a string", async () => {
  const s = src(async () => ({
    data: [
      row("child", "basalt", { updated: NOW - 1000 }, "parent"),
      row("parent", "basalt", { updated: NOW - 1000 }),
      row("empty-parent", "basalt", { updated: NOW - 1000 }, ""),
      { id: "bad-parent", parentID: 42, model: { providerID: "basalt", id: "q" }, time: { updated: NOW - 1000 } },
      { id: "null-parent", parentID: null, model: { providerID: "basalt", id: "q" }, time: { updated: NOW - 1000 } },
    ],
    cursor: { next: null },
  }))
  const record = await s.read()
  expect(record!.get("child")).toEqual({ id: "child", providerID: "basalt", parentID: "parent", updated: NOW - 1000 })
  expect(record!.get("parent")).toEqual({ id: "parent", providerID: "basalt", updated: NOW - 1000 })
  expect(record!.get("empty-parent")).toEqual({ id: "empty-parent", providerID: "basalt", updated: NOW - 1000 })
  expect(record!.get("bad-parent")).toEqual({ id: "bad-parent", providerID: "basalt", updated: NOW - 1000 })
  expect(record!.get("null-parent")).toEqual({ id: "null-parent", providerID: "basalt", updated: NOW - 1000 })
})

test("session list: an envelope without a data array falls back", async () => {
  const logs: string[] = []
  const s = src(async () => ({ cursor: {} }) as SessionPage, logs)
  expect(await s.read()).toBeUndefined()
  expect(s.failing()).toBe(true)
  expect(logs).toHaveLength(1)
})

test("session list: a rejecting list falls back with one log line naming the error", async () => {
  const logs: string[] = []
  const s = src(async () => {
    throw new Error("boom at https://user:pw@host.test/x")
  }, logs)
  expect(await s.read()).toBeUndefined()
  expect(s.failing()).toBe(true)
  expect(logs).toEqual(["[tier-router] session list not readable: Error: boom at <url>; slots use the last good list for up to 60 s, then the router's own count"])
})

test("session list: a list that never settles falls back after the timeout", async () => {
  const logs: string[] = []
  const s = src(() => new Promise<SessionPage>(() => {}), logs, 100)
  expect(await s.read()).toBeUndefined()
  expect(s.failing()).toBe(true)
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain("no answer within")
})

test("session list: no further page is requested after the timeout, also with a cursor that never ends", async () => {
  let calls = 0
  const s = src(async () => {
    calls++
    await new Promise((r) => setTimeout(r, 10)) // each page yields to the event loop, so the timeout can fire
    return { data: [], cursor: { next: `c${calls}` } } // a fresh cursor each page: the walk never ends by itself
  }, [], 50)
  expect(await s.read()).toBeUndefined()
  const atTimeout = calls
  await new Promise((r) => setTimeout(r, 100)) // the walk left dangling must not call again
  expect(calls).toBe(atTimeout)
  expect(s.failing()).toBe(true)
})

test("session list: one log line per outage — a success clears it, the next failure logs again", async () => {
  const logs: string[] = []
  let mode: "fail" | "ok" = "fail"
  const s = src(async () => {
    if (mode === "fail") throw new Error("down")
    return { data: [], cursor: { next: null } }
  }, logs)
  expect(await s.read()).toBeUndefined()
  expect(await s.read()).toBeUndefined() // a second failure: still one line
  expect(logs).toHaveLength(1)
  expect(s.failing()).toBe(true)
  mode = "ok"
  expect((await s.read())!.size).toBe(0)
  expect(s.failing()).toBe(false)
  mode = "fail"
  expect(await s.read()).toBeUndefined()
  expect(logs).toHaveLength(2)
  expect(s.failing()).toBe(true)
})

test("session list: an older read that fails after a newer one succeeded neither flags failing() nor logs", async () => {
  const logs: string[] = []
  const gates: Array<(fail: boolean) => void> = []
  const s = sessionSource({
    list: () =>
      new Promise<SessionPage>((resolve, reject) => {
        gates.push((fail) => (fail ? reject(new Error("down")) : resolve({ data: [], cursor: { next: null } })))
      }),
    now: () => NOW,
    maxIdleMs: 60_000,
    log: (line) => void logs.push(line),
  })
  const drain = () => new Promise((r) => setImmediate(r))
  const older = s.read() // read #1, in flight …
  await drain()
  const newer = s.read() // … read #2, started later
  await drain()
  expect(gates.length).toBe(2)
  gates[1]!(false) // the newer read succeeds …
  expect((await newer)!.size).toBe(0)
  expect(s.failing()).toBe(false)
  gates[0]!(true) // … and the older one fails afterwards: it says nothing about the list
  expect(await older).toBeUndefined()
  expect(s.failing()).toBe(false)
  expect(logs).toEqual([])
})

test("session list: an old success after a newer one does not turn a stale failure into an outage", async () => {
  const logs: string[] = []
  const gates: Array<(fail: boolean) => void> = []
  const s = sessionSource({
    list: () =>
      new Promise<SessionPage>((resolve, reject) => {
        gates.push((fail) => (fail ? reject(new Error("down")) : resolve({ data: [], cursor: { next: null } })))
      }),
    now: () => NOW,
    maxIdleMs: 60_000,
    log: (line) => void logs.push(line),
  })
  const reads = [s.read(), s.read(), s.read()]
  await new Promise((r) => setImmediate(r))
  gates[2]!(false)
  await reads[2]
  gates[0]!(false)
  await reads[0]
  gates[1]!(true) // older than read #3, which succeeded
  await reads[1]
  expect(s.failing()).toBe(false)
  expect(logs).toEqual([])
})

// ---- runningOn: which session counts where ----

const MAX_IDLE = 120 * 60_000

const rec = (...rows: SessionRow[]) => new Map(rows.map((r) => [r.id, r]))
/** A session running right now: `busy` after `idle`, touched recently. */
const run = (id: string, providerID: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, providerID, busy: NOW - 5000, idle: NOW - 10_000, updated: NOW - 1000, ...over,
})

test("runningOn: busy > idle counts on the row's provider; idle >= busy and a row without busy do not", () => {
  const record = rec(
    run("running", "corridor-inference"),
    run("ended", "basalt", { busy: NOW - 10_000, idle: NOW - 5000 }), // idle after busy
    run("equal", "basalt", { busy: NOW - 5000, idle: NOW - 5000 }), // busy === idle: not running
    run("never", "basalt", { busy: undefined }),
  )
  const running = runningOn(record, new Map(), new Map(), NOW, MAX_IDLE)
  expect([...running]).toEqual([["running", "corridor-inference"]])
})

test("runningOn: a running row without activity for longer than maxIdleMs does not count", () => {
  const stale = rec(run("stale", "basalt", { updated: NOW - MAX_IDLE - 1 }))
  expect(runningOn(stale, new Map(), new Map(), NOW, MAX_IDLE).size).toBe(0)
  const atLimit = rec(run("limit", "basalt", { updated: NOW - MAX_IDLE }))
  expect(runningOn(atLimit, new Map(), new Map(), NOW, MAX_IDLE).get("limit")).toBe("basalt") // exactly the limit still counts
})

test("runningOn: a fresh placement wins over the row's provider; at 60 s the row counts", () => {
  // running, and the session has not ended since the placement (no idle at all)
  const record = rec(run("s1", "corridor-inference", { busy: NOW - 500, idle: undefined }))
  const placements: Placements = new Map([["s1", { providerID: "basalt", at: NOW - 59_000 }]])
  expect(runningOn(record, new Map(), placements, NOW, MAX_IDLE).get("s1")).toBe("basalt")
  placements.set("s1", { providerID: "basalt", at: NOW - PLACEMENT_MS })
  expect(runningOn(record, new Map(), placements, NOW, MAX_IDLE).get("s1")).toBe("corridor-inference")
})

test("runningOn: a placement the session ended since does not count; the row decides", () => {
  // placed at NOW-5000; the session ended at NOW-1000 (idle >= placement.at) and ran again since
  const restarted = rec(run("s1", "corridor-inference", { busy: NOW - 500, idle: NOW - 1000, updated: NOW - 100 }))
  const p1: Placements = new Map([["s1", { providerID: "basalt", at: NOW - 5000 }]])
  expect(runningOn(restarted, new Map(), p1, NOW, MAX_IDLE).get("s1")).toBe("corridor-inference")
  // ended and not restarted: nowhere — the placement does not carry it
  const ended = rec(run("s2", "corridor-inference", { busy: NOW - 10_000, idle: NOW - 5000 }))
  const p2: Placements = new Map([["s2", { providerID: "basalt", at: NOW - 9000 }]])
  expect(runningOn(ended, new Map(), p2, NOW, MAX_IDLE).has("s2")).toBe(false)
})

test("runningOn: a running tier/* row counts on its placement's provider, however old; nowhere without one", () => {
  const record = rec(run("s1", TIER_PROVIDER))
  const placements: Placements = new Map([["s1", { providerID: "basalt", at: NOW - 61_000 }]]) // expired, but the row needs it
  expect(runningOn(record, new Map(), placements, NOW, MAX_IDLE).get("s1")).toBe("basalt")
  const none = rec(run("s2", TIER_PROVIDER))
  expect(runningOn(none, new Map(), new Map(), NOW, MAX_IDLE).has("s2")).toBe(false)
})

test("runningOn: an expired placement of a session that is not running is dropped; one of a running session stays", () => {
  const placements: Placements = new Map([
    ["gone", { providerID: "basalt", at: NOW - 61_000 }], // not in the record at all
    ["ended", { providerID: "basalt", at: NOW - 61_000 }], // in the record, not running
    ["running", { providerID: "corridor-inference", at: NOW - 61_000 }], // running: stays
  ])
  const record = rec(
    run("ended", "basalt", { busy: NOW - 10_000, idle: NOW - 5000 }),
    run("running", "corridor-inference"),
  )
  const running = runningOn(record, new Map(), placements, NOW, MAX_IDLE)
  expect(running.get("running")).toBe("corridor-inference")
  expect(running.has("gone")).toBe(false)
  expect(running.has("ended")).toBe(false)
  expect([...placements.keys()]).toEqual(["running"])
})

test("runningOn: with no record the own count and fresh placements carry, a placement winning over own", () => {
  const own = new Map([
    ["s1", "basalt"],
    ["s2", "basalt"],
  ])
  const placements: Placements = new Map([
    ["s2", { providerID: "corridor-inference", at: NOW - 1000 }], // fresh: wins over own
    ["s3", { providerID: "corridor-inference", at: NOW - 61_000 }], // expired: does not count
    ["s1", { providerID: "openai", at: NOW - 61_000 }], // expired: own stays
  ])
  const running = runningOn(undefined, own, placements, NOW, MAX_IDLE)
  expect([...running].sort()).toEqual([
    ["s1", "basalt"],
    ["s2", "corridor-inference"],
  ])
  expect(placements.size).toBe(3) // nothing is deleted without a record
})

test("runningOn: each session appears once", () => {
  const own = new Map([["s1", "basalt"]])
  const placements: Placements = new Map([["s1", { providerID: "corridor-inference", at: NOW - 1000 }]])
  const record = rec(run("s1", "openai"))
  const running = runningOn(record, own, placements, NOW, MAX_IDLE)
  expect([...running]).toEqual([["s1", "corridor-inference"]])
  expect(running.size).toBe(1)
})

test("sharedPlacements: one map for the whole process", () => {
  expect(sharedPlacements()).toBe(sharedPlacements())
  expect(sharedPlacements()).toBeInstanceOf(Map)
})
test("runningOn: a fresh placement counts without a row: the list was read before the session existed", () => {
  const placements: Placements = new Map([
    ["young", { providerID: "corridor-inference", at: NOW - 59_000 }],
    ["old", { providerID: "corridor-inference", at: NOW - PLACEMENT_MS }],
  ])
  const running = runningOn(new Map(), new Map(), placements, NOW, MAX_IDLE)
  expect([...running]).toEqual([["young", "corridor-inference"]])
  expect([...placements.keys()]).toEqual(["young"])
})
