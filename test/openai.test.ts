import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadCodexToken, nodeCodexFs, type CodexToken } from "../src/sources/codex-auth.ts"
import { openaiSource, parseWhamUsage } from "../src/sources/openai.ts"

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"))

const NOW = Date.parse("2026-12-15T12:00:00Z")
const HOUR = 3_600_000
const DIR = "/home/u/.local/share/opencode-tier-router/codex"
const AUTH_PATH = `${DIR}/auth.json`
const TOKEN_URL = "https://auth.openai.com/oauth/token"
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

const ACCOUNT_ID = "acct-SECRET-account-id"
const OLD_REFRESH = "rt-SECRET-old-refresh"
const OLD_ID = "id-SECRET-old-id-token"
const NEW_REFRESH = "rt-SECRET-new-refresh"
const NEW_ID = "id-SECRET-new-id-token"

// ---- helpers ---------------------------------------------------------------

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url")

/** A test JWT (never a real one) whose payload carries `exp` in seconds. */
const jwt = (expMs: number, tag = "a") =>
  `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify({ exp: Math.floor(expMs / 1000), sub: `SECRET-${tag}` }))}.SECRET-sig-${tag}`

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
const never = () => new Promise<Response>(() => {})

type Write = { path: string; data: string; mode: number }

/** A fake filesystem: `files` by path; every write is recorded and not applied. */
function fakeFs(files: Record<string, string>) {
  const writes: Write[] = []
  return {
    writes,
    fs: {
      async read(p: string) {
        const text = files[p]
        if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" })
        return text
      },
      async writeAtomic(path: string, data: string, mode: number) {
        writes.push({ path, data, mode })
      },
    },
  }
}

const authFile = (accessToken: string) => ({
  OPENAI_API_KEY: null,
  tokens: { id_token: OLD_ID, access_token: accessToken, refresh_token: OLD_REFRESH, account_id: ACCOUNT_ID },
  last_refresh: "2026-12-05T12:00:00.000Z",
})

function setup(accessToken: string, respond: (call: Call) => Promise<Response>, timeoutMs?: number) {
  const { fs, writes } = fakeFs({ [AUTH_PATH]: JSON.stringify(authFile(accessToken)) })
  const f = fakeFetch(respond)
  const load = () => loadCodexToken({ dir: DIR, fetch: f.fetch, now: () => NOW, fs, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
  return { load, writes, calls: f.calls }
}

const headersOf = (call: Call): Record<string, string> => Object.fromEntries(new Headers(call.init?.headers).entries())

/** No reading may carry token or account material anywhere in it. */
const expectNoSecret = (value: unknown) => expect(JSON.stringify(value)).not.toContain("SECRET")

// ---- parseWhamUsage ----------------------------------------------------------

test("wham fixture", () =>
  expect(parseWhamUsage(fixture("wham-usage-plus.json"))).toMatchObject({ state: "ok", usedPct: 48, resetsAt: 1797801032000 }))
test("limit reached on the five-hour window", () =>
  expect(parseWhamUsage({ rate_limit: { allowed: false, limit_reached: true,
    primary_window: { used_percent: 100, reset_at: 1797351189 }, secondary_window: { used_percent: 48, reset_at: 1797801032 } } }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: 1797351189000 }))
test.each([null, "<html>", {}, { rate_limit: null }])("unexpected body %p is unknown", (b) => expect(parseWhamUsage(b).state).toBe("unknown"))   // Review Focus 1

test("both windows full: resetsAt is the later reset", () =>
  expect(parseWhamUsage({ rate_limit: { allowed: false, limit_reached: true,
    primary_window: { used_percent: 100, reset_at: 1797351189 }, secondary_window: { used_percent: 100, reset_at: 1797801032 } } }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: 1797801032000 }))

// ---- loadCodexToken ----------------------------------------------------------

test("valid for 48 h: returns the token, no network, nothing written", async () => {
  const access = jwt(NOW + 48 * HOUR)
  const { load, writes, calls } = setup(access, async () => json({}))
  expect(await load()).toEqual({ accessToken: access, accountId: ACCOUNT_ID })
  expect(calls).toHaveLength(0)
  expect(writes).toHaveLength(0)
})

test("valid for 2 h: one POST with the pinned body; file written once, private, merged", async () => {
  const fresh = jwt(NOW + 240 * HOUR, "new")
  const { load, writes, calls } = setup(jwt(NOW + 2 * HOUR), async () => json({ access_token: fresh, refresh_token: NEW_REFRESH, id_token: NEW_ID }))

  expect(await load()).toEqual({ accessToken: fresh, accountId: ACCOUNT_ID })

  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe(TOKEN_URL)
  expect(calls[0].init?.method).toBe("POST")
  expect(headersOf(calls[0])["content-type"]).toBe("application/json")
  expect(JSON.parse(String(calls[0].init?.body))).toEqual({ grant_type: "refresh_token", client_id: "app_EMoamEEZ73f0CkXaXp7hrann", refresh_token: OLD_REFRESH })

  expect(writes).toHaveLength(1)
  expect(writes[0].path).toBe(AUTH_PATH)
  expect(writes[0].mode).toBe(0o600)
  expect(JSON.parse(writes[0].data)).toEqual({
    OPENAI_API_KEY: null,
    tokens: { id_token: NEW_ID, access_token: fresh, refresh_token: NEW_REFRESH, account_id: ACCOUNT_ID },
    last_refresh: new Date(NOW).toISOString(),
  })
})

test("valid for 2 h, POST 400: returns the old token, nothing written", async () => {
  const access = jwt(NOW + 2 * HOUR)
  const { load, writes, calls } = setup(access, async () => json({ error: "invalid_grant" }, 400))
  expect(await load()).toEqual({ accessToken: access, accountId: ACCOUNT_ID })
  expect(calls).toHaveLength(1)
  expect(writes).toHaveLength(0)
})

test("expired, POST 400: undefined, nothing written", async () => {
  const { load, writes, calls } = setup(jwt(NOW - HOUR), async () => json({ error: "invalid_grant" }, 400))
  expect(await load()).toBeUndefined()
  expect(calls).toHaveLength(1)
  expect(writes).toHaveLength(0)
})

test("expired, POST throws: undefined, nothing written", async () => {
  const { load, writes } = setup(jwt(NOW - HOUR), async () => { throw new TypeError("fetch failed") })
  expect(await load()).toBeUndefined()
  expect(writes).toHaveLength(0)
})

test("file missing: undefined, fetch not called", async () => {
  const { fs, writes } = fakeFs({})
  const f = fakeFetch(async () => json({}))
  expect(await loadCodexToken({ dir: DIR, fetch: f.fetch, now: () => NOW, fs })).toBeUndefined()
  expect(f.calls).toHaveLength(0)
  expect(writes).toHaveLength(0)
})

test("response without refresh_token: the stored refresh_token is kept", async () => {
  const fresh = jwt(NOW + 240 * HOUR, "new")
  const { load, writes } = setup(jwt(NOW + 2 * HOUR), async () => json({ access_token: fresh }))
  expect(await load()).toEqual({ accessToken: fresh, accountId: ACCOUNT_ID })
  expect(writes).toHaveLength(1)
  const tokens = JSON.parse(writes[0].data).tokens
  expect(tokens.refresh_token).toBe(OLD_REFRESH)
  expect(tokens.id_token).toBe(OLD_ID)
})

test("an access token that is not a decodable JWT counts as expired", async () => {
  const { load, writes, calls } = setup("not-a-jwt", async () => json({ error: "invalid_grant" }, 400))
  expect(await load()).toBeUndefined()
  expect(calls).toHaveLength(1)
  expect(writes).toHaveLength(0)
})

test("refresh timeout counts as a failed refresh: old token, nothing written", async () => {
  const access = jwt(NOW + 2 * HOUR)
  const { load, writes, calls } = setup(access, never, 20)
  expect(await load()).toEqual({ accessToken: access, accountId: ACCOUNT_ID })
  expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal)
  expect(writes).toHaveLength(0)
})

// ---- saving after a refresh --------------------------------------------------

/** A fake fs whose first `failures` writes reject with an error naming `MARKER`. */
function flakyFs(accessToken: string, failures: number) {
  const attempts: Write[] = []
  return {
    attempts,
    fs: {
      read: fakeFs({ [AUTH_PATH]: JSON.stringify(authFile(accessToken)) }).fs.read,
      async writeAtomic(path: string, data: string, mode: number) {
        attempts.push({ path, data, mode })
        if (attempts.length <= failures) throw new Error(`EACCES: cannot write ${MARKER}`)
      },
    },
  }
}
const MARKER = "SECRET-marker-in-error"

test("save fails once, then succeeds: one refresh, two write attempts, new token, no report", async () => {
  const fresh = jwt(NOW + 240 * HOUR, "new")
  const f = fakeFetch(async () => json({ access_token: fresh, refresh_token: NEW_REFRESH }))
  const { fs, attempts } = flakyFs(jwt(NOW + 2 * HOUR), 1)
  const reports: string[] = []
  const got = await loadCodexToken({ dir: DIR, fetch: f.fetch, now: () => NOW, fs, onSaveFailed: (name) => reports.push(name) })
  expect(got).toEqual({ accessToken: fresh, accountId: ACCOUNT_ID })
  expect(f.calls).toHaveLength(1)
  expect(attempts).toHaveLength(2)
  expect(attempts[1].mode).toBe(0o600)
  expect(JSON.parse(attempts[1].data).tokens.refresh_token).toBe(NEW_REFRESH)
  expect(reports).toHaveLength(0)
})

test("save always fails: new token returned, failure reported once by class name only", async () => {
  const fresh = jwt(NOW + 240 * HOUR, "new")
  const f = fakeFetch(async () => json({ access_token: fresh, refresh_token: NEW_REFRESH }))
  const { fs, attempts } = flakyFs(jwt(NOW + 2 * HOUR), Infinity)
  const reports: string[] = []
  const got = await loadCodexToken({ dir: DIR, fetch: f.fetch, now: () => NOW, fs, onSaveFailed: (name) => reports.push(name) })
  expect(got).toEqual({ accessToken: fresh, accountId: ACCOUNT_ID })
  expect(attempts).toHaveLength(2)
  expect(reports).toHaveLength(1)
  expect(typeof reports[0]).toBe("string")
  expect(reports[0]).not.toContain(MARKER)
  expect(reports[0]).not.toContain("SECRET")
})

test("save always fails without onSaveFailed: nothing throws", async () => {
  const fresh = jwt(NOW + 240 * HOUR, "new")
  const f = fakeFetch(async () => json({ access_token: fresh }))
  const { fs } = flakyFs(jwt(NOW + 2 * HOUR), Infinity)
  expect(await loadCodexToken({ dir: DIR, fetch: f.fetch, now: () => NOW, fs })).toEqual({ accessToken: fresh, accountId: ACCOUNT_ID })
})

test("200 without access_token, old token valid for 2 h: old token returned, rotated refresh_token saved", async () => {
  const access = jwt(NOW + 2 * HOUR)
  const { load, writes } = setup(access, async () => json({ refresh_token: NEW_REFRESH }))
  expect(await load()).toEqual({ accessToken: access, accountId: ACCOUNT_ID })
  expect(writes).toHaveLength(1)
  expect(JSON.parse(writes[0].data).tokens).toMatchObject({ access_token: access, refresh_token: NEW_REFRESH })
})

test("200 without access_token, old token expired: undefined, rotated refresh_token saved", async () => {
  const { load, writes } = setup(jwt(NOW - HOUR), async () => json({ refresh_token: NEW_REFRESH }))
  expect(await load()).toBeUndefined()
  expect(writes).toHaveLength(1)
  expect(JSON.parse(writes[0].data).tokens.refresh_token).toBe(NEW_REFRESH)
})

// ---- nodeCodexFs (real filesystem, fresh temp directory only) ---------------

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "tier-router-test-"))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("nodeCodexFs.writeAtomic creates the file with mode 0o600 and the given content", () =>
  withTempDir(async (dir) => {
    const p = join(dir, "auth.json")
    await nodeCodexFs.writeAtomic(p, "first\n", 0o600)
    expect((await stat(p)).mode & 0o777).toBe(0o600)
    expect(await readFile(p, "utf8")).toBe("first\n")
  }))

test("nodeCodexFs.writeAtomic replaces an existing file and leaves no temp file", () =>
  withTempDir(async (dir) => {
    const p = join(dir, "auth.json")
    await writeFile(p, "old content that is longer\n", { mode: 0o644 })
    await nodeCodexFs.writeAtomic(p, "new\n", 0o600)
    expect(await readFile(p, "utf8")).toBe("new\n")
    expect((await stat(p)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(["auth.json"])
  }))

test("nodeCodexFs.read returns what was written; a missing file rejects", () =>
  withTempDir(async (dir) => {
    const p = join(dir, "auth.json")
    await nodeCodexFs.writeAtomic(p, '{"tokens":{}}', 0o600)
    expect(await nodeCodexFs.read(p)).toBe('{"tokens":{}}')
    await expect(nodeCodexFs.read(join(dir, "missing.json"))).rejects.toThrow()
  }))

// ---- openaiSource ----------------------------------------------------------

const TOKEN: CodexToken = { accessToken: jwt(NOW + 48 * HOUR), accountId: ACCOUNT_ID }

test("source is openai with a 180 s ttl", () => {
  const s = openaiSource({ fetch: fakeFetch(async () => json({})).fetch, token: async () => TOKEN })
  expect(s.providerID).toBe("openai")
  expect(s.ttlMs).toBe(180_000)
})

test("source with token undefined: unknown, login needed, usage endpoint not called", async () => {
  const f = fakeFetch(async () => json(fixture("wham-usage-plus.json")))
  const r = await openaiSource({ fetch: f.fetch, token: async () => undefined }).read(NOW)
  expect(r.state).toBe("unknown")
  expect(r.detail).toContain("login needed")
  expect(f.calls).toHaveLength(0)
})

test("source sends the four pinned headers and parses the answer", async () => {
  const f = fakeFetch(async () => json(fixture("wham-usage-plus.json")))
  const r = await openaiSource({ fetch: f.fetch, token: async () => TOKEN }).read(NOW)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0].url).toBe(USAGE_URL)
  expect(f.calls[0].init?.method ?? "GET").toBe("GET")
  expect(headersOf(f.calls[0])).toEqual({
    authorization: `Bearer ${TOKEN.accessToken}`,
    "chatgpt-account-id": ACCOUNT_ID,
    accept: "application/json",
    "user-agent": "codex_cli_rs/0.177.4",
  })
  expect(r).toMatchObject({ state: "ok", usedPct: 48, resetsAt: 1797801032000 })
  expectNoSecret(r)
})

test("source HTTP failure reports only the status", async () => {
  const f = fakeFetch(async () => json({ detail: `bad token ${TOKEN.accessToken} for ${ACCOUNT_ID}` }, 401))
  const r = await openaiSource({ fetch: f.fetch, token: async () => TOKEN }).read(NOW)
  expect(r).toEqual({ state: "unknown", detail: "openai usage: HTTP 401" })
})

test("source request that throws is unknown and carries no secret", async () => {
  const f = fakeFetch(async () => { throw new TypeError(`fetch failed: Bearer ${TOKEN.accessToken}`) })
  const r = await openaiSource({ fetch: f.fetch, token: async () => TOKEN }).read(NOW)
  expect(r.state).toBe("unknown")
  expectNoSecret(r)
})

test("source timeout: unknown, detail timeout", async () => {
  const f = fakeFetch(never)
  const r = await openaiSource({ fetch: f.fetch, token: async () => TOKEN, timeoutMs: 20 }).read(NOW)
  expect(r).toEqual({ state: "unknown", detail: "timeout" })
  expect(f.calls[0].init?.signal).toBeInstanceOf(AbortSignal)
})

// ---- final review B1: a request carrying a credential never follows a redirect ----

test("B1: the token refresh request is sent with redirect: \"error\"", async () => {
  const { load, calls } = setup(jwt(NOW + 2 * HOUR), async () => json({ access_token: jwt(NOW + 240 * HOUR, "new") }))
  await load()
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe(TOKEN_URL)
  expect(calls[0].init?.redirect).toBe("error")
})

test("B1: the ChatGPT usage request is sent with redirect: \"error\"", async () => {
  const f = fakeFetch(async () => json(fixture("wham-usage-plus.json")))
  await openaiSource({ fetch: f.fetch, token: async () => TOKEN }).read(NOW)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0].init?.redirect).toBe("error")
})

// ---- D1: the ChatGPT windows ----

test("D1: wham fixture windows: primary (5-hour) and secondary (weekly), lengths from limit_window_seconds", () => {
  const r = parseWhamUsage(fixture("wham-usage-plus.json"))
  expect(r.windows).toEqual([
    { name: "5-hour", usedPct: 0, resetsAt: 1797351189000, lengthMs: 18_000_000 },
    { name: "weekly", usedPct: 48, resetsAt: 1797801032000, lengthMs: 604_800_000 },
  ])
  expect(r).toMatchObject({ state: "ok", usedPct: 48, resetsAt: 1797801032000 })
})

test("D1: a window of another or unstated length is named primary/secondary or by its hours", () => {
  const r = parseWhamUsage({ rate_limit: { allowed: true, limit_reached: false,
    primary_window: { used_percent: 10, reset_at: 1797351189 }, secondary_window: { used_percent: 20, limit_window_seconds: 86_400, reset_at: 1797801032 } } })
  expect(r.windows).toEqual([
    { name: "primary", usedPct: 10, resetsAt: 1797351189000 },
    { name: "24-hour", usedPct: 20, resetsAt: 1797801032000, lengthMs: 86_400_000 },
  ])
})

// ---- task 4: the plan key ----

test("plan_type becomes the plan key; a missing or malformed one is dropped", () => {
  expect(parseWhamUsage(fixture("wham-usage-plus.json")).planKey).toBe("plus")
  const mk = (plan_type: unknown) =>
    parseWhamUsage({
      plan_type,
      rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 1, reset_at: 1797351189 }, secondary_window: { used_percent: 2, reset_at: 1797801032 } },
    })
  expect(mk(undefined).planKey).toBeUndefined()
  expect(mk("BAD VALUE!").planKey).toBeUndefined()
  expect(mk("plus").state).toBe("ok")
})
