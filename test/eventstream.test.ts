import { expect, test } from "bun:test"
import { eventStream } from "../src/eventstream.ts"

// The wire shape llama-swap produces (verified against the live server 2026-12-17): SSE frames of
//   event:message
//   data:{"type":"<messageType>","data":"<json string>"}
// where the inflight payload is { operation: "snapshot"|"upsert"|"remove", requests?, request?, id? }.

const frame = (messageType: string, data: unknown): string =>
  `event:message\ndata:${JSON.stringify({ type: messageType, data: typeof data === "string" ? data : JSON.stringify(data) })}\n\n`

const inflightFrame = (payload: unknown): string => frame("inflight", payload)

const entry = (id: string, userAgent?: string) => ({
  id,
  req_headers: userAgent === undefined ? {} : { "User-Agent": userAgent },
  elapsed_ms: 5,
})

/** A Response whose body emits the given chunks. The stream stays open unless `close` or an Error chunk. */
function sseResponse(chunks: (string | Error)[], close = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const chunk of chunks) {
        if (chunk instanceof Error) controller.error(chunk)
        else controller.enqueue(enc.encode(chunk))
      }
      if (close) controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** A fetch that hands out the given responses in order; records every call. */
function fakeFetch(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = []
  let i = 0
  const f = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    const next = responses[i++]
    if (next === undefined) return new Response(null, { status: 500 })
    return next
  }) as unknown as typeof fetch
  return { fetch: f, calls }
}

const waitFor = async (fn: () => boolean, timeoutMs = 2000): Promise<void> => {
  const until = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > until) throw new Error("waitFor: timed out")
    await new Promise((r) => setTimeout(r, 5))
  }
}

const QUIET_OFF = () => false

/**
 * A transport the test drives: every fetch call gets a controllable SSE body, wired to that call's
 * abort signal (like a real fetch, aborting errors the body stream). `channels[i]` controls the
 * i-th connection.
 */
function controlledTransport() {
  const calls: { url: string; init?: RequestInit }[] = []
  const channels: { send: (s: string) => void; end: () => void }[] = []
  const enc = new TextEncoder()
  const f = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c
        init?.signal?.addEventListener("abort", () => {
          try {
            ctrl.error(new Error("aborted"))
          } catch {}
        })
      },
    })
    channels.push({
      send: (s) => {
        try {
          ctrl.enqueue(enc.encode(s))
        } catch {}
      },
      end: () => {
        try {
          ctrl.close()
        } catch {}
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
  return { fetch: f, calls, channels }
}

test("event stream: counts() is undefined until connected, then reflects the snapshot", async () => {
  const { fetch } = fakeFetch([sseResponse([inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/latest/2.5.1/cli"), entry("2", "hermes/0.9")] })])])
  const stream = eventStream({ fetch, providerID: "corridor-inference", url: "http://h/api/events", quiet: QUIET_OFF })
  expect(stream.counts()).toBeUndefined() // not connected yet
  await waitFor(() => {
    const c = stream.counts()
    return c !== undefined && c.ours === 1 && c.total === 2
  })
  expect(stream.counts()).toEqual({ ours: 1, total: 2 })
  stream.stop()
})

test("event stream: upsert adds and replaces by id, remove deletes", async () => {
  const body = [
    inflightFrame({ operation: "snapshot", requests: [entry("1", "hermes/a"), entry("2", "hermes/b")] }), // ours 0, total 2
    inflightFrame({ operation: "upsert", request: entry("3", "opencode/z") }), // ours 1, total 3
    inflightFrame({ operation: "upsert", request: entry("1", "opencode/x") }), // replace 1: hermes -> ours; ours 2, total 3
    inflightFrame({ operation: "remove", id: "2" }), // ours 2, total 2
  ]
  const { fetch } = fakeFetch([sseResponse(body)])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF })
  // {ours:2, total:2} is reached only after the last frame; no intermediate state matches it
  await waitFor(() => {
    const c = stream.counts()
    return c !== undefined && c.ours === 2 && c.total === 2
  })
  stream.stop()
})

test("event stream: UA classification is case-insensitive on the header key and the value prefix", async () => {
  const body = [
    inflightFrame({
      operation: "snapshot",
      requests: [
        entry("1", "opencode/latest/2.6.1/cli"),
        entry("2", "OpenCode/2.6.1"),
        entry("3", "hermes/0.9.2"),
        entry("4", "curl/8.5.0"),
        { id: "5", req_headers: { "user-agent": "opencode/latest/2.5.1/cli" } }, // lowercase key
        { id: "6", req_headers: {} }, // no UA at all
      ],
    }),
  ]
  const { fetch } = fakeFetch([sseResponse(body)])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF })
  await waitFor(() => stream.counts()?.total === 6)
  expect(stream.counts()).toEqual({ ours: 3, total: 6 }) // 1, 2, 5 are ours
  stream.stop()
})

test("event stream: garbage never throws and never poisons the map", async () => {
  const body = [
    "event:message\ndata:{not json\n\n", // invalid JSON envelope
    inflightFrame({ operation: "nonsense", requests: "nope" }), // unknown operation / wrong shape
    frame("logData", "some log line"), // other message types are ignored
    "event:message\ndata:\n\n", // empty data
    inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x"), { noId: true }, null, 7] }), // bad entries skipped
    inflightFrame({ operation: "snapshot", requests: null }), // null requests
  ]
  const { fetch } = fakeFetch([sseResponse(body)])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF })
  await waitFor(() => stream.counts()?.total === 1) // only the valid entry survives
  expect(stream.counts()).toEqual({ ours: 1, total: 1 })
  stream.stop()
})

test("event stream: a frame split across chunks is buffered until complete", async () => {
  const whole = inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x")] })
  const half = Math.floor(whole.length / 2)
  const { fetch } = fakeFetch([sseResponse([whole.slice(0, half), whole.slice(half)])])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF })
  await waitFor(() => stream.counts()?.total === 1)
  expect(stream.counts()).toEqual({ ours: 1, total: 1 })
  stream.stop()
})
// ---- Task 3: lifecycle — quiet gate, reconnect, stop ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const LIVE = { retryMs: 5, tickMs: 5 }

test("lifecycle: quiet at start means no connect at all; connecting once quiet ends", async () => {
  let quiet = true
  const { fetch, calls } = fakeFetch([sseResponse([inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x")] })])])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: () => quiet, ...LIVE })
  await sleep(60) // many ticks
  expect(calls).toHaveLength(0)
  expect(stream.counts()).toBeUndefined()
  quiet = false
  await waitFor(() => stream.counts()?.total === 1)
  stream.stop()
})

test("lifecycle: quiet starting while connected closes the stream, suppresses reconnects, resumes after", async () => {
  let quiet = false
  const t = controlledTransport()
  const stream = eventStream({ fetch: t.fetch, providerID: "c", url: "http://h/api/events", quiet: () => quiet, ...LIVE })
  await waitFor(() => t.channels.length >= 1)
  t.channels[0]!.send(inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x")] }))
  await waitFor(() => stream.counts()?.total === 1)
  const before = t.calls.length
  quiet = true
  await waitFor(() => stream.counts() === undefined) // closed within a few ticks
  expect((t.calls[0]!.init?.signal as AbortSignal).aborted).toBe(true)
  await sleep(40) // no reconnect while quiet
  expect(t.calls).toHaveLength(before)
  quiet = false
  await waitFor(() => t.calls.length > before)
  await waitFor(() => t.channels.length >= 2)
  t.channels[1]!.send(inflightFrame({ operation: "snapshot", requests: [entry("9", "hermes/y")] }))
  await waitFor(() => stream.counts()?.total === 1)
  expect(stream.counts()).toEqual({ ours: 0, total: 1 })
  stream.stop()
})

test("lifecycle: a stream that ends reconnects and resyncs from the new snapshot", async () => {
  const t = controlledTransport()
  const stream = eventStream({ fetch: t.fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF, ...LIVE })
  await waitFor(() => t.channels.length >= 1)
  t.channels[0]!.send(inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x"), entry("2", "hermes/y")] }))
  await waitFor(() => stream.counts()?.total === 2)
  t.channels[0]!.end()
  // the old reading dies with the connection (undefined, or a fresh empty map after the fast reconnect)
  await waitFor(() => {
    const c = stream.counts()
    return c === undefined || (c.ours === 0 && c.total === 0)
  })
  await waitFor(() => t.calls.length >= 2)
  await waitFor(() => t.channels.length >= 2)
  t.channels[1]!.send(inflightFrame({ operation: "snapshot", requests: [entry("9", "opencode/z")] }))
  await waitFor(() => stream.counts()?.total === 1)
  expect(stream.counts()).toEqual({ ours: 1, total: 1 }) // the new snapshot replaced the old map
  stream.stop()
})

test("lifecycle: a connect that never gets response headers is aborted at connectTimeoutMs and retried", async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const hangingFetch = ((url: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      calls.push({ url: String(url), init })
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
    })) as unknown as typeof fetch
  const stream = eventStream({ fetch: hangingFetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF, retryMs: 5, tickMs: 5, connectTimeoutMs: 20 })
  await waitFor(() => calls.length >= 2, 3000)
  expect((calls[0]!.init?.signal as AbortSignal).aborted).toBe(true)
  expect(stream.counts()).toBeUndefined()
  stream.stop()
})

test("lifecycle: stop() disconnects, clears counts, and starts no further connects", async () => {
  const { fetch, calls } = fakeFetch([sseResponse([inflightFrame({ operation: "snapshot", requests: [entry("1", "opencode/x")] })])])
  const stream = eventStream({ fetch, providerID: "c", url: "http://h/api/events", quiet: QUIET_OFF, ...LIVE })
  await waitFor(() => stream.counts()?.total === 1)
  stream.stop()
  expect(stream.counts()).toBeUndefined()
  const atStop = calls.length
  await sleep(40)
  expect(calls).toHaveLength(atStop) // no reconnect after stop
})
