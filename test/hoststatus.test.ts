import { expect, test } from "bun:test"
import { hostStatusSource, POLL_BACKENDS, type HostReading } from "../src/hoststatus.ts"

type Call = { url: string; init?: RequestInit }

/** A fake fetch that records each call and answers with `respond`. */
function fakeFetch(respond: (call: Call) => Promise<Response>) {
  const calls: Call[] = []
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init }
    calls.push(call)
    return respond(call)
  }
  return { calls, fetch: fn as unknown as typeof fetch }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** A fetch that never settles, even when aborted; records whether it was aborted. */
function hangingFetch() {
  const state = { aborted: false }
  const f = fakeFetch((call) => {
    call.init?.signal?.addEventListener("abort", () => { state.aborted = true })
    return new Promise<Response>(() => {})
  })
  return { ...f, state }
}

const SLOTS_URL = "http://basalt.test:18080/slots"
const QUEUE_URL = "http://corridor.test:5805/health"

const slotsSource = (fetchImpl: typeof fetch, extra: Partial<Parameters<typeof hostStatusSource>[0]> = {}) =>
  hostStatusSource({ fetch: fetchImpl, providerID: "basalt", url: SLOTS_URL, kind: "slots", ...extra })

const queueSource = (fetchImpl: typeof fetch, extra: Partial<Parameters<typeof hostStatusSource>[0]> = {}) =>
  hostStatusSource({ fetch: fetchImpl, providerID: "corridor-inference", url: QUEUE_URL, kind: "queue", ...extra })

// ---- slots kind -------------------------------------------------------------

test("slots: counts entries whose is_processing is exactly true", async () => {
  const f = fakeFetch(async () => json([{ is_processing: true }, { is_processing: false }, { is_processing: true }]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 2, kvSlots: 3 })
  expect(f.calls.map((c) => c.url)).toEqual([SLOTS_URL])
  expect(f.calls[0]!.init?.method ?? "GET").toBe("GET")
  expect(f.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal)
})

test("slots: entries whose is_processing is not boolean true are ignored, never thrown on", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: true },        // counts
    { is_processing: "true" },      // wrong type: ignored
    { is_processing: 1 },           // wrong type: ignored
    { is_processing: null },        // ignored
    {},                             // missing: ignored
    "not-an-object",                // non-object entry: ignored
    null,                           // ignored
  ]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 1, kvSlots: 7 })
})

test("slots: an empty array is a valid reading of 0", async () => {
  const f = fakeFetch(async () => json([]))
  const r = await slotsSource(f.fetch).read()
  expect(r).toEqual({ busy: 0, kvSlots: 0 })
  expect(r?.kvUsed).toBeUndefined()
  expect(r?.kvBudget).toBeUndefined()
})

test("slots: kvUsed sums ctx_used of processing entries only — idle-held KV is not counted", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: true, ctx_used: 100, n_ctx: 1000 },
    { is_processing: false, ctx_used: 250, n_ctx: 1000 },
  ]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 1, kvUsed: 100, kvBudget: 1000, kvSlots: 2 })
})

test("slots: zero processing entries read kvUsed 0 however much idle slots hold", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: false, ctx_used: 900000, n_ctx: 1048576 },
    { is_processing: false, ctx_used: 700000, n_ctx: 1048576 },
  ]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 0, kvUsed: 0, kvBudget: 1048576, kvSlots: 2 })
})

test("slots: kvBudget is the smallest n_ctx across entries", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: false, ctx_used: 100, n_ctx: 1000 },
    { is_processing: true, ctx_used: 20, n_ctx: 800 },
  ]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 1, kvUsed: 20, kvBudget: 800, kvSlots: 2 })
})

test("slots: an idle entry missing ctx_used does not affect kvUsed or kvBudget", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: true, ctx_used: 100, n_ctx: 1000 },
    { is_processing: false, n_ctx: 1000 },
  ]))
  expect(await slotsSource(f.fetch).read()).toEqual({ busy: 1, kvUsed: 100, kvBudget: 1000, kvSlots: 2 })
})

test("slots: a processing entry missing ctx_used omits kvUsed but keeps kvBudget", async () => {
  const f = fakeFetch(async () => json([
    { is_processing: true, n_ctx: 1000 },
    { is_processing: false, ctx_used: 250, n_ctx: 1000 },
  ]))
  const r = await slotsSource(f.fetch).read()
  expect(r).toEqual({ busy: 1, kvBudget: 1000, kvSlots: 2 })
  expect(r?.kvUsed).toBeUndefined()
})

test("slots: a negative ctx_used on an idle entry is ignored; on a processing entry omits kvUsed", async () => {
  const idle = fakeFetch(async () => json([
    { is_processing: true, ctx_used: 100, n_ctx: 1000 },
    { is_processing: false, ctx_used: -1, n_ctx: 1000 },
  ]))
  expect(await slotsSource(idle.fetch).read()).toEqual({ busy: 1, kvUsed: 100, kvBudget: 1000, kvSlots: 2 })

  const active = fakeFetch(async () => json([
    { is_processing: true, ctx_used: -1, n_ctx: 1000 },
  ]))
  const r = await slotsSource(active.fetch).read()
  expect(r).toEqual({ busy: 1, kvBudget: 1000, kvSlots: 1 })
  expect(r?.kvUsed).toBeUndefined()
})

test("slots: malformed ctx_used omits kvUsed; malformed n_ctx omits kvBudget", async () => {
  const badCtx = [
    { is_processing: true, ctx_used: "100", n_ctx: 1000 },  // string ctx_used
    { is_processing: true, ctx_used: null, n_ctx: 1000 },  // null ctx_used (JSON's NaN/Infinity)
  ]
  for (const body of badCtx) {
    const f = fakeFetch(async () => json([body]))
    const r = await slotsSource(f.fetch).read()
    expect(r).toEqual({ busy: 1, kvBudget: 1000, kvSlots: 1 })
    expect(r?.kvUsed).toBeUndefined()
  }
  const badBudget = [
    { is_processing: true, ctx_used: 100 },                 // missing n_ctx
    { is_processing: true, ctx_used: 100, n_ctx: 0 },    // zero n_ctx
    { is_processing: true, ctx_used: 100, n_ctx: -1000 },  // negative n_ctx
    { is_processing: true, ctx_used: 100, n_ctx: "1000" }, // string n_ctx
  ]
  for (const body of badBudget) {
    const f = fakeFetch(async () => json([body]))
    const r = await slotsSource(f.fetch).read()
    expect(r).toEqual({ busy: 1, kvUsed: 100, kvSlots: 1 })
    expect(r?.kvBudget).toBeUndefined()
  }
})

test("slots: an object where an array is expected is undefined", async () => {
  const f = fakeFetch(async () => json({ slots: [{ is_processing: true }] }))
  expect(await slotsSource(f.fetch).read()).toBeUndefined()
})

test("slots: a non-2xx status is undefined", async () => {
  const f = fakeFetch(async () => json([{ is_processing: true }], 500))
  expect(await slotsSource(f.fetch).read()).toBeUndefined()
})

test("slots: unparseable body is undefined", async () => {
  const f = fakeFetch(async () => new Response("<html>not json</html>", { status: 200 }))
  expect(await slotsSource(f.fetch).read()).toBeUndefined()
})

test("slots: a network error is undefined, never throws", async () => {
  const f = fakeFetch(async () => { throw new TypeError("Unable to connect") })
  expect(await slotsSource(f.fetch).read()).toBeUndefined()
})

// ---- queue kind -------------------------------------------------------------

test("queue: running false + waiting 2 counts as 2", async () => {
  const f = fakeFetch(async () => json({ status: "ok", running: false, waiting: 2, max_queue: 4 }))
  expect(await queueSource(f.fetch).read()).toEqual({ busy: 2 })
})

test("queue: running true + waiting 0 counts as 1", async () => {
  const f = fakeFetch(async () => json({ status: "ok", running: true, waiting: 0, max_queue: 4 }))
  expect(await queueSource(f.fetch).read()).toEqual({ busy: 1 })
})

test("queue: running true + waiting 2 counts as 3 (1 running + 2 queued)", async () => {
  const f = fakeFetch(async () => json({ running: true, waiting: 2 }))
  expect(await queueSource(f.fetch).read()).toEqual({ busy: 3 })
})

test("queue: a string waiting is ignored (contributes nothing)", async () => {
  const fFalse = fakeFetch(async () => json({ running: false, waiting: "2" }))
  expect(await queueSource(fFalse.fetch).read()).toEqual({ busy: 0 })
  const fTrue = fakeFetch(async () => json({ running: true, waiting: "2" }))
  expect(await queueSource(fTrue.fetch).read()).toEqual({ busy: 1 })
})

test("queue: a negative waiting is a wrong shape and falls back to undefined", async () => {
  const f = fakeFetch(async () => json({ running: false, waiting: -1 }))
  expect(await queueSource(f.fetch).read()).toBeUndefined()
})

test("queue: an array where an object is expected is undefined", async () => {
  const f = fakeFetch(async () => json([{ running: false, waiting: 2 }]))
  expect(await queueSource(f.fetch).read()).toBeUndefined()
})

test("queue: a non-2xx status is undefined", async () => {
  const f = fakeFetch(async () => json({ running: true }, 503))
  expect(await queueSource(f.fetch).read()).toBeUndefined()
})

test("queue: unparseable body is undefined", async () => {
  const f = fakeFetch(async () => new Response("gateway timeout", { status: 200 }))
  expect(await queueSource(f.fetch).read()).toBeUndefined()
})

// ---- timeout / abort --------------------------------------------------------

test("a request that never answers times out to undefined", async () => {
  const f = hangingFetch()
  const started = performance.now()
  expect(await slotsSource(f.fetch, { timeoutMs: 20 }).read()).toBeUndefined()
  expect(performance.now() - started).toBeLessThan(1_000)
  expect(f.state.aborted).toBe(true)
})

// ---- quiet-hours gate -------------------------------------------------------

test("quiet at call time: no request is made and the result is undefined", async () => {
  const f = fakeFetch(async () => json([{ is_processing: true }]))
  const src = slotsSource(f.fetch, { quiet: () => true })
  expect(await src.read()).toBeUndefined()
  expect(f.calls).toHaveLength(0)
})

test("a fetch that crosses into a quiet window discards its result", async () => {
  let quiet = false
  let release: (r: Response) => void = () => {}
  const f = fakeFetch(() => new Promise<Response>((res) => { release = res }))
  const src = slotsSource(f.fetch, { quiet: () => quiet })
  const pending = src.read() // starts while not quiet
  quiet = true               // the window opens while the request is in flight
  release(json([{ is_processing: true }]))
  expect(await pending).toBeUndefined() // the reading is thrown away
})

test("a reading that resolves before the window opens is returned as-is", async () => {
  let quiet = false
  let release: (r: Response) => void = () => {}
  const f = fakeFetch(() => new Promise<Response>((res) => { release = res }))
  const src = slotsSource(f.fetch, { quiet: () => quiet })
  const pending = src.read()
  release(json([{ is_processing: true }, { is_processing: false }]))
  expect(await pending).toEqual({ busy: 1, kvSlots: 2 }) // completes while not quiet
  quiet = true               // the window opens only after the reading resolved
})

// ---- POLL_BACKENDS contract --------------------------------------------------

test("POLL_BACKENDS: every polled kind rejects malformed bodies and parses its valid fixture", () => {
  const fixtures: Record<string, { malformed: unknown[]; valid: unknown; expected: HostReading; reportsKv: boolean }> = {
    slots: {
      malformed: [null, 42, {}],
      valid: [
        { is_processing: true, ctx_used: 100, n_ctx: 1000 },
        { is_processing: false, ctx_used: 250, n_ctx: 1000 },
      ],
      expected: { busy: 1, kvUsed: 100, kvBudget: 1000, kvSlots: 2 },
      reportsKv: true,
    },
    queue: {
      malformed: [null, 42, []],
      valid: { running: true, waiting: 2 },
      expected: { busy: 3 },
      reportsKv: false,
    },
  }
  expect(Object.keys(POLL_BACKENDS).sort()).toEqual(["queue", "slots"])
  for (const [kind, backend] of Object.entries(POLL_BACKENDS)) {
    const fixture = fixtures[kind]
    expect(fixture).toBeDefined()
    expect(backend.reportsKv).toBe(fixture!.reportsKv)
    for (const body of fixture!.malformed) {
      expect(backend.parse(body)).toBeUndefined()
    }
    expect(backend.parse(fixture!.valid)).toEqual(fixture!.expected)
  }
})
