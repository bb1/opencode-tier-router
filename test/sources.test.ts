import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { claudeHasLogin, claudeSource, parseClaudeUsage } from "../src/sources/claude.ts"
import { localProbe } from "../src/sources/local.ts"
import { openRouterSource, parseOpenRouterKey } from "../src/sources/openrouter.ts"

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"))

const NOW = Date.parse("2026-12-15T12:00:00Z")
const TOKEN = "sk-ant-oat01-SECRET-claude-token"
const OR_KEY = "sk-or-v1-SECRET-openrouter-key"
const CREDS_PATH = "/home/u/.claude/.credentials.json"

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

const creds = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: "sk-ant-ort01-SECRET-refresh", expiresAt, scopes: ["user:inference"] } })

function readFileOf(files: Record<string, string>) {
  return async (p: string) => {
    const text = files[p]
    if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" })
    return text
  }
}

/** A credentials file whose contents swap when `swap()` runs — the stand-in for `claude doctor` refreshing it. */
function mutableCreds(initial: string, refreshed: string) {
  let current = initial
  return {
    readFile: async (p: string) => {
      if (p !== CREDS_PATH) throw new Error("ENOENT")
      return current
    },
    swap: () => { current = refreshed },
  }
}

const headersOf = (call: Call): Record<string, string> => Object.fromEntries(new Headers(call.init?.headers).entries())

/** No reading may carry a secret anywhere in it. */
function expectNoSecret(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of [TOKEN, OR_KEY, "SECRET"]) expect(text).not.toContain(secret)
}

// ---- parse functions -------------------------------------------------------

test("claude fixture", () => {
  const r = parseClaudeUsage(fixture("claude-usage.json"))
  expect(r.state).toBe("ok"); expect(r.usedPct).toBe(8.9); expect(r.scoped).toEqual({ fable: 6 }) // 8.9: the fixture's seven_day carries utilization_precise — precise wins (task 4)
  expect(r.resetsAt).toBe(Date.parse("2026-12-22T02:00:00.020679+00:00"))
})

test("the claude fixture reports credits exhausted (it carries out_of_credits) without touching the scoped cap", () => {
  const r = parseClaudeUsage(fixture("claude-usage.json"))
  expect(r.creditsExhausted).toBe(true)
  expect(r.scoped).toEqual({ fable: 6 }) // the real weekly_scoped cap is untouched — no collision
  expect(r.state).toBe("ok")
})

test("credit exhaustion sets creditsExhausted and leaves the provider healthy", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: "2026-12-21T05:30:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-12-22T02:00:00Z" },
    limits: [],
    extra_usage: { is_enabled: false, disabled_reason: "out_of_credits" },
    spend: { enabled: false, disabled_reason: "out_of_credits", percent: 0 },
  })
  expect(r.state).toBe("ok") // the provider is NOT exhausted
  expect(r.usedPct).toBe(62) // the fullest plan window, unchanged
  expect(r.creditsExhausted).toBe(true)
  expect(r.scoped?.fable).toBeUndefined()
})

test("a spend-only out_of_credits also sets creditsExhausted", () => {
  const r = parseClaudeUsage({
    seven_day: { utilization: 10, resets_at: "2026-12-22T02:00:00Z" },
    limits: [],
    spend: { enabled: false, disabled_reason: "out_of_credits" },
  })
  expect(r.creditsExhausted).toBe(true)
})

test("credits available leaves creditsExhausted unset", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: "2026-12-21T05:30:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-12-22T02:00:00Z" },
    limits: [],
    extra_usage: { is_enabled: true, disabled_reason: null },
  })
  expect(r.creditsExhausted).toBeUndefined()
})

test("claude five-hour window dominates when fuller", () =>
  expect(parseClaudeUsage({ five_hour: { utilization: 100, resets_at: "2026-12-15T14:00:00Z" }, seven_day: { utilization: 20, resets_at: "2026-12-22T02:00:00Z" }, limits: [] }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: Date.parse("2026-12-15T14:00:00Z") }))

test("claude limits[] item that is not weekly_scoped counts toward usedPct", () =>
  expect(parseClaudeUsage({
    five_hour: null,
    seven_day: { utilization: 20, resets_at: "2026-12-22T02:00:00Z" },
    limits: [
      { kind: "weekly_all", percent: 20, resets_at: "2026-12-22T02:00:00Z" },
      { kind: "monthly_all", percent: 55, resets_at: "2027-01-01T00:00:00Z" },
      { kind: "weekly_scoped", percent: 99, resets_at: "2026-12-22T02:00:00Z", scope_key: "fable" },
    ],
  })).toMatchObject({ state: "ok", usedPct: 55, resetsAt: Date.parse("2027-01-01T00:00:00Z"), scoped: { fable: 99 } }))

test("claude windows both full: the later reset is reported", () =>
  expect(parseClaudeUsage({ five_hour: { utilization: 100, resets_at: "2026-12-15T14:00:00Z" }, seven_day: { utilization: 100, resets_at: "2026-12-22T02:00:00Z" }, limits: [] }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: Date.parse("2026-12-22T02:00:00Z") }))

test("claude window with a non-numeric utilization is unknown, not 0", () =>
  expect(parseClaudeUsage({ five_hour: { utilization: "lots" }, seven_day: { utilization: 10, resets_at: "2026-12-22T02:00:00Z" }, limits: [] }).state).toBe("unknown"))

test("openrouter fixture", () =>
  expect(parseOpenRouterKey(fixture("openrouter-key.json"))).toMatchObject({ state: "ok", spendTodayUSD: 0 }))

test("openrouter fixture usedPct is usage / limit as a percentage", () =>
  expect(parseOpenRouterKey(fixture("openrouter-key.json")).usedPct).toBeCloseTo(7.3083902, 6))

test("openrouter key with no credit left is exhausted", () =>
  expect(parseOpenRouterKey({ data: { limit: 1, limit_remaining: 0, usage: 1, usage_daily: 0.4 } })).toMatchObject({ state: "exhausted", spendTodayUSD: 0.4 }))

test("openrouter key without a limit has usedPct 0", () =>
  expect(parseOpenRouterKey({ data: { limit: null, limit_remaining: null, usage: 12.5, usage_daily: 1.25 } })).toMatchObject({ state: "ok", usedPct: 0, spendTodayUSD: 1.25 }))

test("openrouter without a readable usage_daily is unknown (spend must not count as 0)", () =>
  expect(parseOpenRouterKey({ data: { limit: null, limit_remaining: null, usage: 1 } }).state).toBe("unknown"))

test.each([null, "<html>", {}, { seven_day: null, limits: "x" }, { data: null }])("unexpected body %p is unknown, never throws", (b) => {
  expect(parseClaudeUsage(b).state).toBe("unknown"); expect(parseOpenRouterKey(b).state).toBe("unknown")   // Review Focus 1
})

// Rows wrapped in arrays: test.each spreads an array row into arguments.
test.each([[undefined], [42], [[]], [{ limits: [null, 7] }], [{ data: { usage_daily: Number.NaN } }], [{ data: { usage_daily: -1 } }]] as [unknown][])("odd body %p is unknown with a detail", (b) => {
  for (const r of [parseClaudeUsage(b), parseOpenRouterKey(b)]) {
    expect(r.state).toBe("unknown")
    expect(r.detail.length).toBeGreaterThan(0)
  }
})

// ---- claude source ---------------------------------------------------------

test("claude source sends exactly the three pinned headers to the usage URL", async () => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }) })
  expect(src.providerID).toBe("claude-agent")
  expect(src.ttlMs).toBe(180_000)

  const r = await src.read(NOW)
  expect(r).toMatchObject({ state: "ok", usedPct: 8.9, scoped: { fable: 6 } }) // 8.9: precise wins (task 4)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.url).toBe("https://claude.ai/api/oauth/usage")
  expect(f.calls[0]!.init?.method ?? "GET").toBe("GET")
  expect(f.calls[0]!.init?.body).toBeUndefined()
  expect(headersOf(f.calls[0]!)).toEqual({
    authorization: `Bearer ${TOKEN}`,
    "user-agent": "claude-cli/2.1.330",
    accept: "application/json",
  })
  expectNoSecret(r)
})

test("claude source with an expired token makes no request", async () => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW - 1) }) })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "claude token expired" })
  expect(f.calls).toHaveLength(0)
})

test("claude source compares expiry against the given now, not the wall clock", async () => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const expiresAt = Date.parse("2030-01-01T00:00:00Z")
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(expiresAt) }) })
  expect((await src.read(expiresAt)).detail).toBe("claude token expired")
  expect(f.calls).toHaveLength(0)
  expect((await src.read(expiresAt - 1)).state).toBe("ok")
  expect(f.calls).toHaveLength(1)
})

const REFRESHED_TOKEN = "sk-ant-oat01-SECRET-refreshed-token"
const refreshedCreds = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: REFRESHED_TOKEN, refreshToken: "sk-ant-ort01-SECRET-new-refresh", expiresAt, scopes: ["user:inference"] } })

test("claude source refreshes an expired token, then reads usage with the new token", async () => {
  const store = mutableCreds(creds(NOW - 1), refreshedCreds(NOW + 3_600_000))
  let refreshCalls = 0
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: store.readFile,
    refresh: async () => { refreshCalls++; store.swap() },
  })
  const r = await src.read(NOW)
  expect(r).toMatchObject({ state: "ok", usedPct: 8.9 })
  expect(refreshCalls).toBe(1)
  expect(f.calls).toHaveLength(1)
  expect(headersOf(f.calls[0]!).authorization).toBe(`Bearer ${REFRESHED_TOKEN}`)
  expectNoSecret(r)
})

test("claude source with an expired token and a failing refresh is unknown and makes no usage request", async () => {
  const store = mutableCreds(creds(NOW - 1), creds(NOW - 1)) // refresh runs, file still holds the expired token
  let refreshCalls = 0
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: store.readFile,
    refresh: async () => { refreshCalls++; store.swap() },
  })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "claude token expired" })
  expect(refreshCalls).toBe(1)
  expect(f.calls).toHaveLength(0)
})

test("claude source with an expired token and a throwing refresh is unknown and never throws", async () => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW - 1) }),
    refresh: async () => { throw new Error("claude doctor blew up") },
  })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "claude token expired" })
  expect(f.calls).toHaveLength(0)
})

test("claude source with a valid token never calls refresh", async () => {
  let refreshCalls = 0
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }),
    refresh: async () => { refreshCalls++ },
  })
  expect((await src.read(NOW)).state).toBe("ok")
  expect(refreshCalls).toBe(0)
})

test("claude source on 401 is unknown and reports only the status", async () => {
  const f = fakeFetch(async () => new Response(`{"error":"invalid token ${TOKEN}"}`, { status: 401 }))
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }) })
  const r = await src.read(NOW)
  expect(r).toEqual({ state: "unknown", detail: "claude usage: HTTP 401" })
  expectNoSecret(r)
})

test("claude source on 401 refreshes and retries once with the new token", async () => {
  const store = mutableCreds(creds(NOW + 3_600_000), refreshedCreds(NOW + 3_600_000))
  let refreshCalls = 0
  let usageCalls = 0
  const f = fakeFetch(async () => {
    usageCalls++
    return usageCalls === 1 ? new Response("unauthorized", { status: 401 }) : json(fixture("claude-usage.json"))
  })
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: store.readFile,
    refresh: async () => { refreshCalls++; store.swap() },
  })
  const r = await src.read(NOW)
  expect(r).toMatchObject({ state: "ok", usedPct: 8.9 })
  expect(refreshCalls).toBe(1)
  expect(f.calls).toHaveLength(2)
  expect(headersOf(f.calls[0]!).authorization).toBe(`Bearer ${TOKEN}`)
  expect(headersOf(f.calls[1]!).authorization).toBe(`Bearer ${REFRESHED_TOKEN}`)
  expectNoSecret(r)
})

test("claude source on 401 with a failing refresh reports HTTP 401 once", async () => {
  const store = mutableCreds(creds(NOW + 3_600_000), creds(NOW + 3_600_000)) // refresh runs, file unchanged
  let refreshCalls = 0
  const f = fakeFetch(async () => new Response("unauthorized", { status: 401 }))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: store.readFile,
    refresh: async () => { refreshCalls++; store.swap() },
  })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "claude usage: HTTP 401" })
  expect(refreshCalls).toBe(1)
  expect(f.calls).toHaveLength(1)
})

test("claude source refreshes at most once per read when expiry is followed by a 401", async () => {
  const store = mutableCreds(creds(NOW - 1), refreshedCreds(NOW + 3_600_000))
  let refreshCalls = 0
  const f = fakeFetch(async () => new Response("unauthorized", { status: 401 }))
  const src = claudeSource({
    fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: store.readFile,
    refresh: async () => { refreshCalls++; store.swap() },
  })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "claude usage: HTTP 401" })
  expect(refreshCalls).toBe(1) // the expiry refresh counts; the 401 must not run doctor again
  expect(f.calls).toHaveLength(1)
})

test("claude source on a network error is unknown without leaking the token", async () => {
  const f = fakeFetch(async () => { throw new TypeError(`fetch failed Bearer ${TOKEN}`) })
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }) })
  const r = await src.read(NOW)
  expect(r.state).toBe("unknown")
  expectNoSecret(r)
})

/** A fetch that never settles, even when aborted; records whether it was aborted. */
function hangingFetch() {
  const state = { aborted: false }
  const f = fakeFetch((call) => {
    call.init?.signal?.addEventListener("abort", () => { state.aborted = true })
    return new Promise<Response>(() => {})
  })
  return { ...f, state }
}

/** A fetch whose response headers arrive but whose body never ends. */
function stallingBodyFetch() {
  return fakeFetch(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")) } }), { status: 200 }))
}

test("claude source times out on a request that never answers", async () => {
  const f = hangingFetch()
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }), timeoutMs: 20 })
  const started = performance.now()
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "timeout" })
  expect(performance.now() - started).toBeLessThan(1_000)
  expect(f.state.aborted).toBe(true)
})

test("claude source times out on a body that never ends", async () => {
  const f = stallingBodyFetch()
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }), timeoutMs: 20 })
  expect(await src.read(NOW)).toEqual({ state: "unknown", detail: "timeout" })
})

test("claude source with a non-JSON body is unknown", async () => {
  const f = fakeFetch(async () => new Response("<html>login</html>", { status: 200 }))
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }) })
  expect((await src.read(NOW)).state).toBe("unknown")
})

test.each([
  ["missing file", {}],
  ["not JSON", { [CREDS_PATH]: "not json" }],
  ["no oauth block", { [CREDS_PATH]: "{}" }],
  ["empty token", { [CREDS_PATH]: JSON.stringify({ claudeAiOauth: { accessToken: "", expiresAt: NOW + 3_600_000 } }) }],
])("claude source with unusable credentials (%s) is unknown and makes no request", async (_name, files) => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  const src = claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf(files as Record<string, string>) })
  const r = await src.read(NOW)
  expect(r.state).toBe("unknown")
  expect(f.calls).toHaveLength(0)
})

test("claudeHasLogin is true only for credentials holding a token", async () => {
  expect(await claudeHasLogin(readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }), CREDS_PATH)).toBe(true)
  expect(await claudeHasLogin(readFileOf({}), CREDS_PATH)).toBe(false)
  expect(await claudeHasLogin(readFileOf({ [CREDS_PATH]: "garbage" }), CREDS_PATH)).toBe(false)
  expect(await claudeHasLogin(readFileOf({ [CREDS_PATH]: JSON.stringify({ claudeAiOauth: {} }) }), CREDS_PATH)).toBe(false)
})

// ---- openrouter source -----------------------------------------------------

test("openrouter source sends the key to the key URL", async () => {
  const f = fakeFetch(async () => json(fixture("openrouter-key.json")))
  const src = openRouterSource({ fetch: f.fetch, key: async () => OR_KEY })
  expect(src.providerID).toBe("openrouter")
  expect(src.ttlMs).toBe(60_000)

  const r = await src.read(NOW)
  expect(r).toMatchObject({ state: "ok", spendTodayUSD: 0 })
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.url).toBe("https://openrouter.ai/api/v1/key")
  expect(f.calls[0]!.init?.method ?? "GET").toBe("GET")
  expect(headersOf(f.calls[0]!)).toEqual({ authorization: `Bearer ${OR_KEY}` })
  expectNoSecret(r)
})

test.each([undefined, ""])("openrouter source with no key (%p) makes no request and is unknown", async (key) => {
  const f = fakeFetch(async () => json(fixture("openrouter-key.json")))
  const src = openRouterSource({ fetch: f.fetch, key: async () => key })
  expect((await src.read(NOW)).state).toBe("unknown")
  expect(f.calls).toHaveLength(0)
})

test("openrouter source on HTTP failure reports only the status", async () => {
  const f = fakeFetch(async () => new Response(`bad key ${OR_KEY}`, { status: 401 }))
  const r = await openRouterSource({ fetch: f.fetch, key: async () => OR_KEY }).read(NOW)
  expect(r).toEqual({ state: "unknown", detail: "openrouter key: HTTP 401" })
})

test("openrouter source on a network error is unknown without leaking the key", async () => {
  const f = fakeFetch(async () => { throw new TypeError(`fetch failed Bearer ${OR_KEY}`) })
  const r = await openRouterSource({ fetch: f.fetch, key: async () => OR_KEY }).read(NOW)
  expect(r.state).toBe("unknown")
  expectNoSecret(r)
})

test("openrouter source times out on a request that never answers", async () => {
  const f = hangingFetch()
  const started = performance.now()
  expect(await openRouterSource({ fetch: f.fetch, key: async () => OR_KEY, timeoutMs: 20 }).read(NOW)).toEqual({ state: "unknown", detail: "timeout" })
  expect(performance.now() - started).toBeLessThan(1_000)
  expect(f.state.aborted).toBe(true)
})

// ---- local probe -----------------------------------------------------------

test("local probe GETs <baseURL>/models and is alive on 2xx", async () => {
  const f = fakeFetch(async () => json({ data: [] }))
  const probe = localProbe({ fetch: f.fetch, providerID: "lmstudio", baseURL: async () => "http://127.0.0.1:1234/v1" })
  expect(probe.providerID).toBe("lmstudio")
  expect(await probe.alive()).toBe(true)
  expect(f.calls.map((c) => c.url)).toEqual(["http://127.0.0.1:1234/v1/models"])
  expect(f.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal)
})

test("local probe tolerates a trailing slash on baseURL", async () => {
  const f = fakeFetch(async () => new Response(null, { status: 204 }))
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => "http://h:1/v1/" }).alive()).toBe(true)
  expect(f.calls[0]!.url).toBe("http://h:1/v1/models")
})

test("local probe is false on connection error", async () => {
  const f = fakeFetch(async () => { throw new TypeError("Unable to connect. Is the computer able to access the url?") })
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => "http://h:1/v1" }).alive()).toBe(false)
})

test("local probe is false on 500", async () => {
  const f = fakeFetch(async () => new Response("boom", { status: 500 }))
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => "http://h:1/v1" }).alive()).toBe(false)
})

test("local probe is false when the endpoint never answers within the timeout", async () => {
  const f = hangingFetch()
  const started = performance.now()
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => "http://h:1/v1", timeoutMs: 20 }).alive()).toBe(false)
  expect(performance.now() - started).toBeLessThan(1_000)
  expect(f.state.aborted).toBe(true)
})

test("local probe resolves its base URL on every check, so a late base URL heals it (F4)", async () => {
  const f = fakeFetch(async () => json({ data: [] }))
  let url: string | undefined
  const probe = localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => url })
  expect(await probe.alive()).toBe(false) // not resolvable yet: not alive, nothing requested
  expect(f.calls).toEqual([])
  url = "http://h:1/v1"
  expect(await probe.alive()).toBe(true)
  expect(f.calls.map((c) => c.url)).toEqual(["http://h:1/v1/models"])
})

test("local probe is false when resolving the base URL rejects or gives an empty string (F4)", async () => {
  const f = fakeFetch(async () => json({ data: [] }))
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => { throw new Error("no provider") } }).alive()).toBe(false)
  expect(await localProbe({ fetch: f.fetch, providerID: "x", baseURL: async () => "" }).alive()).toBe(false)
  expect(f.calls).toEqual([])
})

test("local probe is false when resolving the base URL never settles within the timeout (F4)", async () => {
  const f = fakeFetch(async () => json({ data: [] }))
  const started = performance.now()
  const probe = localProbe({ fetch: f.fetch, providerID: "x", baseURL: () => new Promise<string>(() => {}), timeoutMs: 20 })
  expect(await probe.alive()).toBe(false)
  expect(performance.now() - started).toBeLessThan(1_000)
})

test("local probe re-checks quiet after resolving the base URL, so a fetch crossing into the window is not sent", async () => {
  let quiet = false
  let resolveBase: (u: string) => void = () => {}
  const f = fakeFetch(async () => json({ data: [] }))
  const probe = localProbe({
    fetch: f.fetch,
    providerID: "x",
    baseURL: () => new Promise<string>((res) => { resolveBase = (u) => res(u) }),
    quiet: () => quiet,
  })
  const pending = probe.alive() // starts, now awaiting the base URL
  quiet = true               // the quiet window opens while the base URL is resolving
  resolveBase("http://h:1/v1")
  expect(await pending).toBe(false) // quiet re-checked before the fetch: nothing is sent
  expect(f.calls).toHaveLength(0)
})

// ---- final review B1: a request carrying a credential never follows a redirect ----

test("B1: the claude usage request is sent with redirect: \"error\"", async () => {
  const f = fakeFetch(async () => json(fixture("claude-usage.json")))
  await claudeSource({ fetch: f.fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: creds(NOW + 3_600_000) }) }).read(NOW)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.init?.redirect).toBe("error")
})

test("B1: the openrouter key request is sent with redirect: \"error\"", async () => {
  const f = fakeFetch(async () => json(fixture("openrouter-key.json")))
  await openRouterSource({ fetch: f.fetch, key: async () => OR_KEY }).read(NOW)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.init?.redirect).toBe("error")
})

// ---- D1: sources report each window ----

const H = 3_600_000
const WEEK = 7 * 24 * H

test("D1: claude fixture windows: weekly (7-day, length known) and the fable cap with its scope; no duplicate weekly_all", () => {
  const r = parseClaudeUsage(fixture("claude-usage.json"))
  expect(r.windows).toEqual([
    { name: "weekly", usedPct: 8.9, resetsAt: Date.parse("2026-12-22T02:00:00.020679+00:00"), lengthMs: WEEK }, // precise wins (task 4)
    { name: "fable cap", usedPct: 6, resetsAt: Date.parse("2026-12-22T02:00:00.020857+00:00"), lengthMs: WEEK, scope: "fable" }, // scoped caps stay on the integer field
  ])
  expect(r).toMatchObject({ state: "ok", usedPct: 8.9, scoped: { fable: 6 } }) // the existing fields are unchanged
})

test("D1: claude 5-hour window first when present; another limits[] kind is its own window without a known length", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 40, resets_at: "2026-12-15T14:00:00Z" },
    seven_day: { utilization: 20, resets_at: "2026-12-22T02:00:00Z" },
    limits: [{ kind: "monthly_all", percent: 55, resets_at: "2027-01-01T00:00:00Z" }],
  })
  expect(r.windows).toEqual([
    { name: "5-hour", usedPct: 40, resetsAt: Date.parse("2026-12-15T14:00:00Z"), lengthMs: 5 * H },
    { name: "weekly", usedPct: 20, resetsAt: Date.parse("2026-12-22T02:00:00Z"), lengthMs: WEEK },
    { name: "monthly", usedPct: 55, resetsAt: Date.parse("2027-01-01T00:00:00Z") },
  ])
  expect(r.usedPct).toBe(55)
})

test("D1: openrouter fixture: no windows; the key's credit limit and remaining credit from the same response", () => {
  const r = parseOpenRouterKey(fixture("openrouter-key.json"))
  expect(r.windows).toBeUndefined()
  expect(r.creditLimitUSD).toBe(1)
  expect(r.creditRemainingUSD).toBeCloseTo(0.926916098, 9)
  const unlimited = parseOpenRouterKey({ data: { limit: null, limit_remaining: null, usage: 12.5, usage_daily: 1.25 } })
  expect(unlimited.creditLimitUSD).toBeUndefined()
  expect(unlimited.creditRemainingUSD).toBeUndefined()
})

// ---- task 4: precise percentages and the claude plan key ----

test("claude prefers the precise percentage when present and falls back to the integer field", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 33, utilization_precise: 32.5, resets_at: "2026-12-15T14:00:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-12-22T02:00:00Z" }, // no precise field: the integer is used
    limits: [
      { kind: "monthly_all", percent: 55, percent_precise: Number.NaN, resets_at: "2027-01-01T00:00:00Z" }, // a non-finite precise falls back too
      { kind: "weekly_scoped", percent: 9, percent_precise: 8.5, scope_key: "fable", resets_at: "2026-12-22T02:00:00Z" }, // scoped caps stay integer
    ],
  })
  expect(r.windows).toEqual([
    { name: "5-hour", usedPct: 32.5, resetsAt: Date.parse("2026-12-15T14:00:00Z"), lengthMs: 5 * H },
    { name: "weekly", usedPct: 62, resetsAt: Date.parse("2026-12-22T02:00:00Z"), lengthMs: WEEK },
    { name: "monthly", usedPct: 55, resetsAt: Date.parse("2027-01-01T00:00:00Z") },
    { name: "fable cap", usedPct: 9, resetsAt: Date.parse("2026-12-22T02:00:00Z"), lengthMs: WEEK, scope: "fable" },
  ])
  expect(r.scoped).toEqual({ fable: 9 })
})

test("claude reads the plan key from the credentials file: subscriptionType, else rateLimitTier", async () => {
  const srcWith = async (oauth: Record<string, unknown>) => {
    const file = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: NOW + 3_600_000, ...oauth } })
    // A fresh Response per call: a Response body is single-use.
    const src = claudeSource({ fetch: fakeFetch(async () => json(fixture("claude-usage.json"))).fetch, credentialsPath: CREDS_PATH, readFile: readFileOf({ [CREDS_PATH]: file }) })
    return src.read(NOW)
  }
  expect((await srcWith({ subscriptionType: "max", rateLimitTier: "tier_5" })).planKey).toBe("max") // subscriptionType first
  expect((await srcWith({ rateLimitTier: "tier_5" })).planKey).toBe("tier_5") // fallback
  expect((await srcWith({ subscriptionType: "BAD VALUE!" })).planKey).toBeUndefined() // pattern-checked, else absent
  expect((await srcWith({})).planKey).toBeUndefined() // the field is optional: no plan key, everything else unchanged
  const r = await srcWith({})
  expect(r).toMatchObject({ state: "ok", scoped: { fable: 6 } })
})
