# Tier Router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An OpenCode server plugin that exposes tiers as models (`tier/mid`, …) and serves each session on a tier from the real model that live provider limits can best afford.

**Architecture:** A placeholder provider `tier` makes tier names selectable. A `prompt` hook resolves every tier-managed session by calling `session.switchModel` with the result of a pure policy function over a limits snapshot. Limit sources (Claude, ChatGPT, OpenRouter, local liveness) sit behind one interface and a caching board; a `retry` hook feeds quota errors back into the board.

**Tech Stack:** TypeScript, Bun (runtime and `bun test`), `@opencode/plugin` 2.5.1 Promise API. No other dependencies.

**Spec:** `docs/superpowers/specs/2026-12-15-tier-router-design.md`

## Status (updated 2026-12-15)

| Part | State |
|---|---|
| Tasks 1–8 (build, live verification in an isolated instance) | done, each reviewed |
| Final whole-branch review, fix wave (A1–A7, B1–B4), re-review, residuals R1–R3 | done |
| Primary-session route as a `tier-router` context entry (user decision, not in the original plan) | done |
| Tag `v0.1.0-rc1` (311 tests, `tsc` clean), pinned copy at `~/.local/share/opencode-tier-router/plugin` | done |
| Task 9 phase 1 (additive: plugin, tier lists, temporary `tier-canary` agent) and its checks | done |
| Task 9 phase 2 (role agents on `tier/*`, `orchestrator`, migration doc) | done |
| Task 9 phase 3 (remove provider-specific agents) | waits for the user's word |
| Follow-up A: `update-agent-models` ships in the plugin and writes a valid tier config | queued |
| Follow-up B: all-provider consumption skill with runway, in the plugin | queued, last |

Behaviour that changed during the build is recorded in the spec's "Amendments made during the build" section, which overrides the task text below. Rulings and deferred minor findings are in the SDD ledger (`.superpowers/sdd/2026-12-15-tier-router/progress.md`) until the wrap-up.

## Global Constraints

- OpenCode 2.5.1; the only dependency is `@opencode/plugin` (pinned `2.5.1`).
- All logic outside `src/index.ts` is plain TypeScript with injected dependencies: no import of `@opencode/plugin`, no direct `fetch`, no direct clock. `fetch` and `now` are parameters.
- No live network calls in tests. Fixtures live in `test/fixtures/`.
- Never write `~/.claude` or `~/.codex`; never invoke the `claude` CLI. The only credential file the plugin writes is `~/.local/share/opencode-tier-router/codex/auth.json` (mode 600, atomic rename).
- No token, key, account ID or email in logs, storage, tool results, thrown messages or fixtures.
- With `cloud: false`, no cloud host is contacted.
- Provider IDs with a limit source: `claude-agent`, `openai`, `openrouter`. Every other provider is local.
- Cache TTLs: claude 180 s, openai 180 s, openrouter 60 s, local 30 s. Local probe timeout 2 s. Default cooldown 15 min. Default daily cap 10 USD.
- Times are epoch milliseconds inside the code.
- Commit after every task; push at the end of each task.

## Review Focus

1. **A source answers 200 with an unexpected body** (null windows, missing fields, HTML). Expected: that provider is `unknown`, nothing throws. Pinned in Task 4 and Task 5 parse tests.
2. **A cached or marked exhaustion whose reset time has passed.** Expected: the provider is usable again without waiting for the cache TTL. Pinned in Task 3.
3. **Config changes while sessions run** (a tier removed from options that a stored session still names). Expected: the session is released and runs on its current real model; no throw. Pinned in Task 6.
4. **Two prompts admitted for one session at nearly the same time** (steering). Expected: one running count, one consistent model. Pinned in Task 3 and Task 6.
5. **Cloud off and every local endpoint down.** Expected: a refusal that names the dead endpoints; no crash. Pinned in Task 2.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/types.ts` | Shared types only |
| `src/options.ts` | Parse and validate plugin options |
| `src/policy.ts` | `choose()`: pure routing decision |
| `src/board.ts` | Snapshot assembly: caching, exhaustion marks, running counts |
| `src/sources/claude.ts`, `openrouter.ts`, `local.ts` | One limit source each |
| `src/sources/codex-auth.ts` | The plugin's own Codex login: read, refresh, atomic write |
| `src/sources/openai.ts` | ChatGPT plan usage source |
| `src/router.ts` | Session lifecycle: prompt, idle, retry, routing lines |
| `src/status.ts` | Text rendering of snapshot and per-tier choice |
| `src/index.ts` | The only file that touches `@opencode/plugin`: wiring |
| `test/*.test.ts` | One test file per source file above except `index.ts` |

---

### Task 1: Project scaffold, types and options

**Files:**
- Create: `package.json`, `tsconfig.json`, `src/types.ts`, `src/options.ts`
- Test: `test/options.test.ts`

**Interfaces:**
- Produces (`src/types.ts`):

```ts
export type ModelRef = { providerID: string; id: string; variant?: string }
export type Entry = { model: ModelRef; ceiling: number; overflow: boolean }
export type Fallback = { model: ModelRef; onlyWhenCloudOff: boolean }
export type Tier = { name: string; models: Entry[]; fallback?: Fallback }
export type Options = {
  cloud: boolean
  overflow: { provider: string; dailyCapUSD: number }
  cooldownMinutes: number
  codexHome: string
  tiers: Record<string, Tier>
}
export type ProviderState = {
  kind: "local" | "cloud"
  state: "ok" | "exhausted" | "unknown" | "down"   // "down" is local only
  hasLogin: boolean            // always true for local
  usedPct?: number             // 0..100, cloud only
  scoped?: Record<string, number>  // per-model caps, key lower-case, e.g. { fable: 6 }
  resetsAt?: number
  spendTodayUSD?: number
  running: number
  detail: string
}
export type Snapshot = { at: number; cloud: boolean; providers: Record<string, ProviderState> }
export type Decision =
  | { kind: "route"; model: ModelRef; via: "models" | "fallback"; reason: string }
  | { kind: "refuse"; message: string }
export const CLOUD_PROVIDERS = ["claude-agent", "openai", "openrouter"] as const
export const isCloud = (providerID: string): boolean
export const sameModel = (a: ModelRef, b: ModelRef): boolean   // provider, id and variant equal
export const formatModel = (m: ModelRef): string               // "provider/id#variant" or "provider/id"
```

- Produces (`src/options.ts`):

```ts
export function parseModel(s: string): ModelRef   // split on first "/" and last "#"; throws on no "/"
export function parseOptions(raw: unknown): { options: Options; errors: string[] }
```

- [x] **Step 1: Scaffold.** `package.json` with `"type": "module"`, `"exports": { ".": "./src/index.ts" }`, dependency `@opencode/plugin` `2.5.1`, script `"test": "bun test"`. `tsconfig.json` strict, `moduleResolution: "bundler"`, `noEmit`. Run `bun install`. Expected: lockfile written, exit 0.

- [x] **Step 2: Write the failing tests** in `test/options.test.ts`:

```ts
test("parseModel splits provider, id and variant", () => {
  expect(parseModel("openrouter/openai/gpt-6.3-astra#high")).toEqual({ providerID: "openrouter", id: "openai/gpt-6.3-astra", variant: "high" })
  expect(parseModel("corridor-inference/qwen4-35b-a3b")).toEqual({ providerID: "corridor-inference", id: "qwen4-35b-a3b" })
  expect(() => parseModel("nomodel")).toThrow()
})
test("defaults", () => {
  const { options, errors } = parseOptions({ tiers: { mid: { models: ["basalt/q#xhigh"] } } })
  expect(errors).toEqual([])
  expect(options.cloud).toBe(true)
  expect(options.overflow).toEqual({ provider: "openrouter", dailyCapUSD: 10 })
  expect(options.cooldownMinutes).toBe(15)
  expect(options.codexHome.endsWith("/.local/share/opencode-tier-router/codex")).toBe(true)
  expect(options.tiers.mid.models[0]).toEqual({ model: { providerID: "basalt", id: "q", variant: "xhigh" }, ceiling: 100, overflow: false })
})
test("string and object fallback", () => {
  const { options } = parseOptions({ tiers: {
    senior: { models: [{ model: "openai/a#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" },
    principal: { models: ["openai/a#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } } } })
  expect(options.tiers.senior.fallback).toEqual({ model: { providerID: "basalt", id: "q", variant: "xhigh" }, onlyWhenCloudOff: false })
  expect(options.tiers.principal.fallback!.onlyWhenCloudOff).toBe(true)
})
test("a tier without a local model is an error and is dropped", () => {
  const { options, errors } = parseOptions({ tiers: { senior: { models: ["openai/a"] } } })
  expect(errors[0]).toContain("senior")
  expect(options.tiers.senior).toBeUndefined()
})
test("a cloud fallback is an error", () => {
  const { errors } = parseOptions({ tiers: { senior: { models: ["basalt/q"], fallback: "openai/a" } } })
  expect(errors[0]).toContain("fallback")
})
test("garbage input yields no tiers and an error, never throws", () => {
  expect(parseOptions(undefined).options.tiers).toEqual({})
  expect(parseOptions({ tiers: { mid: { models: ["nomodel", 7] } } }).errors.length).toBeGreaterThan(0)
})
```

- [x] **Step 3: Run** `bun test test/options.test.ts`. Expected: FAIL, module not found.
- [x] **Step 4: Implement** `src/types.ts` and `src/options.ts`. `parseOptions` never throws: each bad entry adds one string to `errors` and is skipped; a tier left without a local model (in `models` or `fallback`) is dropped.
- [x] **Step 5: Run** `bun test test/options.test.ts` and `bunx tsc --noEmit`. Expected: PASS, no type errors.
- [x] **Step 6: Commit** `feat: options and shared types`.

---

### Task 2: Policy

**Files:**
- Create: `src/policy.ts`
- Test: `test/policy.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces: `export function choose(tier: Tier, snap: Snapshot, opts: Options, current?: ModelRef): Decision`

Rules, in order (spec "Policy"):

1. An entry is **eligible** when its provider's state is in the snapshot and:
   - local: `state === "ok"`;
   - cloud: `snap.cloud`, `hasLogin`, `state !== "exhausted"`, and `effectivePct <= entry.ceiling`, where `effectivePct` is `100` for `unknown`, else the maximum of `usedPct` and any `scoped[key]` whose key is a substring of the lower-cased model id;
   - overflow: additionally `spendTodayUSD < opts.overflow.dailyCapUSD` (unknown spend is not eligible).
2. `current`, if it is an eligible entry of `models`, wins. Reason: `sticky`.
3. Otherwise walk `models` in order. A run of consecutive eligible-or-not local entries is one group; within it choose the eligible entry with the lowest `running`, earliest first on ties.
4. Nothing eligible in `models`: use `fallback` when it exists, its provider is `ok`, and (`!onlyWhenCloudOff` or cloud is off or no cloud entry of the tier has a login). `via: "fallback"`, reason starts with `fallback: ` and lists why each `models` entry was skipped.
5. Otherwise refuse. The message starts with `<tier> unavailable: `, names every skipped provider with its cause, and includes the reset time (local time, `HH:MM` with weekday when not today) where known.

- [x] **Step 1: Write the failing tests.** Use a helper `snap(cloud, providers)` and `p(kind, state, extra)`. Tiers under test:

```ts
const mid = tier("mid", ["basalt/q#xhigh", "corridor-inference/q", { model: "claude-agent/sonnet#medium", ceiling: 70 }])
const senior = tier("senior", [{ model: "openai/sol#medium", ceiling: 90 }, { model: "claude-agent/opus#high", ceiling: 90 }], "basalt/q#xhigh")
const principal = tier("principal", ["openai/astra#high", "claude-agent/opus#high", { model: "openrouter/openai/astra", overflow: true }], { model: "basalt/q#xhigh", onlyWhenCloudOff: true })
const architect = tier("architect", ["claude-agent/claude-fable-5-2#medium", "openai/astra#high"], { model: "basalt/q#xhigh", onlyWhenCloudOff: true })
```

Each line is one test; `→` gives the asserted result:

```
mid, both locals ok, basalt running 2, corridor 0            → route corridor-inference/q, via models
mid, both locals ok, equal running                           → route basalt/q#xhigh
mid, basalt down, corridor ok                                → route corridor-inference/q
mid, both locals down, claude 40%                            → route claude-agent/sonnet#medium
mid, both locals down, claude 71%                            → refuse; message contains "basalt", "corridor-inference", "claude-agent"
mid, both locals down, cloud off                             → refuse; message starts "mid unavailable: " (Review Focus 5)
senior, openai 50%                                           → route openai/sol#medium
senior, openai 91%, claude 20%                               → route claude-agent/opus#high
senior, openai exhausted, claude unknown                     → route basalt/q#xhigh, via fallback, reason starts "fallback: "
senior, cloud off                                            → route basalt/q#xhigh, via fallback
senior, openai ok but hasLogin false, claude hasLogin false  → route basalt/q#xhigh, via fallback
senior, current = claude-agent/opus#high, both clouds ok     → route claude-agent/opus#high, reason "sticky"
senior, current = claude-agent/opus#high, claude 95%         → route openai/sol#medium
principal, openai unknown                                    → route openai/astra#high   (ceiling 100 admits unknown)
principal, openai+claude exhausted, openrouter spend 3       → route openrouter/openai/astra
principal, openai+claude exhausted, openrouter spend 10      → refuse; message contains "cap"
principal, all cloud exhausted (cloud on, logins present)    → refuse, not fallback; message contains a reset time
principal, cloud off                                         → route basalt/q#xhigh, via fallback
architect, claude usedPct 9, scoped { fable: 100 }, openai ok → route openai/astra#high
senior, openai exhausted + claude exhausted, basalt down     → refuse; message contains "basalt"
```

- [x] **Step 2: Run** `bun test test/policy.test.ts`. Expected: FAIL, `choose` not exported.
- [x] **Step 3: Implement** `choose` in `src/policy.ts` as a pure function. It takes the reset-time formatter's clock from `snap.at`.
- [x] **Step 4: Run** `bun test test/policy.test.ts`. Expected: 20 pass.
- [x] **Step 5: Commit** `feat: routing policy`.

---

### Task 3: Limit board

**Files:**
- Create: `src/board.ts`
- Test: `test/board.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:

```ts
export type SourceReading = {
  state: "ok" | "exhausted" | "unknown"
  usedPct?: number; scoped?: Record<string, number>; resetsAt?: number; spendTodayUSD?: number
  detail: string
}
export interface LimitSource { readonly providerID: string; readonly ttlMs: number; read(now: number): Promise<SourceReading> }
export interface LocalProbe { readonly providerID: string; alive(): Promise<boolean> }   // ttl 30 s
export class LimitBoard {
  constructor(deps: { sources: LimitSource[]; probes: LocalProbe[]; hasLogin: (providerID: string) => Promise<boolean>; now: () => number })
  snapshot(cloud: boolean): Promise<Snapshot>
  markExhausted(providerID: string, untilMs: number, detail: string): void
  started(sessionID: string, providerID: string): void     // idempotent per session; moving a session moves its count
  finished(sessionID: string): void
}
```

- [x] **Step 1: Write the failing tests** (fake sources with call counters, a settable clock):

```
caches a source for its ttl: two snapshots 10 s apart call read once; 181 s apart call it twice
a source that throws yields state "unknown" with the error class in detail, and is retried after 30 s
cloud=false: no cloud source read() is called and no cloud provider appears in providers
markExhausted overrides an "ok" reading until untilMs, then the cached reading shows again
a cached "exhausted" reading whose resetsAt is in the past is re-read at once (Review Focus 2)
a dead probe yields kind "local", state "down"; alive yields "ok"; probes are cached 30 s
started twice for the same session counts once; started(s, "corridor-inference") after started(s, "basalt") moves the count (Review Focus 4)
finished for an unknown session is a no-op; running never goes below 0
hasLogin false is reported on the provider and the source is not read
concurrent snapshot() calls share one in-flight read per source
```

- [x] **Step 2: Run** `bun test test/board.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** `LimitBoard`. Probes and sources are read in parallel with `Promise.allSettled`.
- [x] **Step 4: Run** `bun test test/board.test.ts`. Expected: 10 pass.
- [x] **Step 5: Commit** `feat: limit board`.

---

### Task 4: Claude, OpenRouter and local sources

**Files:**
- Create: `src/sources/claude.ts`, `src/sources/openrouter.ts`, `src/sources/local.ts`
- Test: `test/sources.test.ts` (fixtures `test/fixtures/claude-usage.json`, `test/fixtures/openrouter-key.json` already exist)

**Interfaces:**
- Consumes: `LimitSource`, `LocalProbe`, `SourceReading` from Task 3.
- Produces:

```ts
type Fetch = typeof fetch
export function parseClaudeUsage(body: unknown): SourceReading
export function claudeSource(deps: { fetch: Fetch; credentialsPath: string; readFile: (p: string) => Promise<string> }): LimitSource   // providerID "claude-agent", ttl 180 s
export function claudeHasLogin(readFile, credentialsPath): Promise<boolean>
export function parseOpenRouterKey(body: unknown): SourceReading
export function openRouterSource(deps: { fetch: Fetch; key: () => Promise<string | undefined> }): LimitSource   // providerID "openrouter", ttl 60 s
export function localProbe(deps: { fetch: Fetch; providerID: string; baseURL: string }): LocalProbe
```

Pinned behaviour:
- Claude request: `GET https://claude.ai/api/oauth/usage`, headers `Authorization: Bearer <claudeAiOauth.accessToken>`, `User-Agent: claude-cli/2.1.330`, `Accept: application/json`. A token whose `expiresAt` is past is not sent: reading is `unknown`, detail `claude token expired`.
- `parseClaudeUsage`: `usedPct` is the highest of `five_hour.utilization`, `seven_day.utilization` and every `limits[]` item with `kind !== "weekly_scoped"`; `resetsAt` belongs to that highest window; `scoped[scope_key]` = `percent` for each `weekly_scoped` item; `exhausted` when `usedPct >= 100`.
- OpenRouter request: `GET https://openrouter.ai/api/v1/key`, `Authorization: Bearer <key>`. `spendTodayUSD = data.usage_daily`; `exhausted` when `data.limit_remaining` is a number `<= 0`; `usedPct` from `usage / limit` when `limit` is a number, else 0.
- Local probe: `GET <baseURL>/models` with a 2 s abort; alive on any 2xx.

- [x] **Step 1: Write the failing tests:**

```ts
test("claude fixture", () => {
  const r = parseClaudeUsage(fixture("claude-usage.json"))
  expect(r.state).toBe("ok"); expect(r.usedPct).toBe(9); expect(r.scoped).toEqual({ fable: 6 })
  expect(r.resetsAt).toBe(Date.parse("2026-12-22T02:00:00.020679+00:00"))
})
test("claude five-hour window dominates when fuller", () =>
  expect(parseClaudeUsage({ five_hour: { utilization: 100, resets_at: "2026-12-15T14:00:00Z" }, seven_day: { utilization: 20, resets_at: "2026-12-22T02:00:00Z" }, limits: [] }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: Date.parse("2026-12-15T14:00:00Z") }))
test("openrouter fixture", () =>
  expect(parseOpenRouterKey(fixture("openrouter-key.json"))).toMatchObject({ state: "ok", spendTodayUSD: 0 }))
test("openrouter key with no credit left is exhausted", () =>
  expect(parseOpenRouterKey({ data: { limit: 1, limit_remaining: 0, usage: 1, usage_daily: 0.4 } })).toMatchObject({ state: "exhausted", spendTodayUSD: 0.4 }))
test.each([null, "<html>", {}, { seven_day: null, limits: "x" }, { data: null }])("unexpected body %p is unknown, never throws", (b) => {
  expect(parseClaudeUsage(b).state).toBe("unknown"); expect(parseOpenRouterKey(b).state).toBe("unknown")   // Review Focus 1
})
```

plus, with a fake `fetch`: the Claude source sends exactly the three pinned headers and nothing else identifying; an expired token makes no request; a 401 yields `unknown`; the OpenRouter source with no key makes no request and is `unknown`; the local probe is `false` on connection error, on 500, and when the fake never resolves within 2 s (use an injected short timeout in the test).

- [x] **Step 2: Run** `bun test test/sources.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** the three files.
- [x] **Step 4: Run** `bun test test/sources.test.ts`. Expected: PASS.
- [x] **Step 5: Commit** `feat: claude, openrouter and local limit sources`.

---

### Task 5: ChatGPT usage source and the plugin's Codex login

**Files:**
- Create: `src/sources/codex-auth.ts`, `src/sources/openai.ts`
- Test: `test/openai.test.ts` (fixture `test/fixtures/wham-usage-plus.json` exists)

**Interfaces:**
- Consumes: `LimitSource`, `SourceReading`.
- Produces:

```ts
export type CodexToken = { accessToken: string; accountId: string }
export function loadCodexToken(deps: { dir: string; fetch: Fetch; now: () => number; fs: { read(p): Promise<string>; writeAtomic(p, data, mode): Promise<void> } }): Promise<CodexToken | undefined>
export function parseWhamUsage(body: unknown): SourceReading
export function openaiSource(deps: { fetch: Fetch; token: () => Promise<CodexToken | undefined> }): LimitSource   // providerID "openai", ttl 180 s
```

Pinned behaviour:
- `auth.json` shape: `{ tokens: { access_token, refresh_token, account_id, id_token }, last_refresh }`. Expiry is the `exp` claim of the access token's JWT payload.
- More than 24 h of validity left: return the token, no network.
- Otherwise refresh: `POST https://auth.openai.com/oauth/token`, JSON body `{ "grant_type": "refresh_token", "client_id": "app_EMoamEEZ73f0CkXaXp7hrann", "refresh_token": <stored> }`. On 200, merge the returned `access_token`, `refresh_token` and `id_token` (each only if present) into `tokens`, set `last_refresh` to ISO now, write with `writeAtomic(path, json, 0o600)` (temp file in the same directory, then rename).
- Refresh failure: the file is not written. Return the old token if it is still valid, else `undefined`.
- Missing or unreadable file: `undefined`.
- Usage request: `GET https://chatgpt.com/backend-api/wham/usage`, headers `Authorization: Bearer`, `chatgpt-account-id`, `Accept: application/json`, `User-Agent: codex_cli_rs/0.177.4`.
- `parseWhamUsage`: `usedPct` is the higher `used_percent` of `rate_limit.primary_window` and `secondary_window`; `resetsAt` is that window's `reset_at * 1000`; `exhausted` when `rate_limit.limit_reached === true` or `rate_limit.allowed === false`, and then `resetsAt` is the latest reset among windows at 100. No token: `unknown`, detail `openai usage: login needed`.

- [x] **Step 1: Write the failing tests:**

```ts
test("wham fixture", () =>
  expect(parseWhamUsage(fixture("wham-usage-plus.json"))).toMatchObject({ state: "ok", usedPct: 48, resetsAt: 1797801032000 }))
test("limit reached on the five-hour window", () =>
  expect(parseWhamUsage({ rate_limit: { allowed: false, limit_reached: true,
    primary_window: { used_percent: 100, reset_at: 1797351189 }, secondary_window: { used_percent: 48, reset_at: 1797801032 } } }))
    .toMatchObject({ state: "exhausted", usedPct: 100, resetsAt: 1797351189000 }))
test.each([null, "<html>", {}, { rate_limit: null }])("unexpected body %p is unknown", (b) => expect(parseWhamUsage(b).state).toBe("unknown"))   // Review Focus 1
```

plus, with a fake fs and fake `fetch` (build test JWTs with a chosen `exp`):

```
valid for 48 h            → returns token; fetch not called; nothing written
valid for 2 h             → one POST with exactly the pinned body; file written once, mode 0o600, new tokens merged, other fields kept, last_refresh updated
valid for 2 h, POST 400   → returns the old token; nothing written
expired, POST 400         → undefined; nothing written
expired, POST throws      → undefined; nothing written
file missing              → undefined; fetch not called
response without refresh_token → the stored refresh_token is kept
source with token undefined → state "unknown", detail contains "login needed"; usage endpoint not called
source sends the four pinned headers
```

- [x] **Step 2: Run** `bun test test/openai.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** both files.
- [x] **Step 4: Run** `bun test test/openai.test.ts`. Expected: PASS.
- [x] **Step 5: Commit** `feat: chatgpt usage source with own codex login`.

---

### Task 6: Router

**Files:**
- Create: `src/router.ts`
- Test: `test/router.test.ts`

**Interfaces:**
- Consumes: `choose` (Task 2), `LimitBoard` (Task 3), types (Task 1).
- Produces:

```ts
export type SessionView = { id: string; parentID?: string; model: ModelRef }
export type RouterDeps = {
  getSession(id: string): Promise<SessionView>
  switchModel(id: string, model: ModelRef): Promise<void>
  store: { get(key: string): Promise<unknown>; set(key: string, v: unknown): Promise<void>; remove(key: string): Promise<void> }
  board: Pick<LimitBoard, "snapshot" | "markExhausted" | "started" | "finished">
  now: () => number
}
export type RetryEvent = { model: ModelRef; error: { type?: string; message?: string; status?: number }; decision: { retry: boolean; delay?: number } }
export function isQuotaError(e: RetryEvent["error"]): boolean
export function createRouter(getOptions: () => Options, deps: RouterDeps): {
  onPrompt(sessionID: string): Promise<void>      // throws Error(message) to refuse
  onIdle(sessionID: string): void
  onRetry(e: RetryEvent): void                    // mutates e.decision
  takeRoutingLine(sessionID: string): string | undefined   // returns once, then forgets
  setCloud(on: boolean): void
  cloud(): boolean
}
```

Pinned behaviour:
- Store key `session/<id>`, value `{ tier: string, current: ModelRef, via: "models" | "fallback" }`.
- `onPrompt`: session model on provider `tier` → the tier is the model id; start or replace the record. Otherwise load the record; none → return. Record present but the session's model differs from `record.current` → the user chose by hand: remove the record, return. Tier not in current options → for a session still on `tier/<x>` throw `unknown tier "<x>"`; for a recorded session remove the record and return (Review Focus 3).
- Then `choose(tier, snapshot, options, record.via === "models" ? record.current : undefined)`. Refuse → throw `Error(decision.message)`. Route → `switchModel` only when the model differs from the session's; write the record; `board.started(sessionID, providerID)`; remember the routing line.
- Routing line: `[router] <tier> → <formatModel(model)> (<reason>)`.
- Calls of `onPrompt` for the same session are serialised (a per-session promise chain) (Review Focus 4).
- `onIdle`: `board.finished(sessionID)`.
- `isQuotaError`: `status === 429` and `type + " " + message` matches `/usage[ _]limit|quota|limit_exceeded|insufficient_quota/i`.
- `onRetry`: model on provider `tier` → `decision = { retry: false }`. Quota error → `board.markExhausted(providerID, now + cooldownMinutes, <short detail>)` and `decision = { retry: false }`. Anything else: untouched.
- `setCloud` overrides `options.cloud` for snapshots and `choose` until the next call.

- [x] **Step 1: Write the failing tests** (fake deps recording calls; a fake board returning a fixed snapshot):

```
session on tier/mid → switchModel called once with basalt/q#xhigh; record stored; started(session, "basalt")
second prompt, session now on basalt/q#xhigh, still eligible → no switchModel; record unchanged (sticky)
second prompt, basalt now down → switchModel to corridor-inference/q; started moves
session on a real model with no record → nothing called
recorded session whose model was changed by hand → record removed; no switchModel
session on tier/nope → throws /unknown tier "nope"/
recorded session whose tier was removed from options → record removed; no throw (Review Focus 3)
policy refuses → onPrompt rejects with the policy message; no switchModel; no record written
session on fallback, cloud eligible again → next prompt switches back to the cloud model
two onPrompt calls for one session without awaiting → switchModel called once; started once (Review Focus 4)
takeRoutingLine returns "[router] mid → basalt/q#xhigh (…)" once, then undefined
isQuotaError: { status: 429, message: "subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit." } → true
isQuotaError: { status: 429, message: "Too many requests, slow down" } → false;  { status: 500, message: "quota" } → false
onRetry on provider "tier" → decision { retry: false }
onRetry quota on openai → markExhausted("openai", now + 15 min, …); decision { retry: false }
onRetry plain 429 → decision untouched; markExhausted not called
setCloud(false) → next snapshot requested with cloud false
```

- [x] **Step 2: Run** `bun test test/router.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** `src/router.ts`.
- [x] **Step 4: Run** `bun test`. Expected: all suites pass.
- [x] **Step 5: Commit** `feat: session router`.

---

### Task 7: Status rendering and plugin wiring

**Files:**
- Create: `src/status.ts`, `src/index.ts`, `README.md` (replace the stub)
- Test: `test/status.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `export function formatStatus(snap: Snapshot, opts: Options, errors: string[]): string`, and the plugin default export (`id: "tier-router"`).

`formatStatus` output, in this order: one line per provider (`name  state  used%  resets <time>  running N  [spend $x of $cap today]`), a blank line, one line per tier (`tier → model (reason)` or `tier: unavailable (…)`), then `warnings:` with each options error when there are any. It calls `choose` with no `current`.

`src/index.ts` wiring (verified in the spike; shapes are in `node_modules/@opencode/plugin/dist/promise/*.d.ts`):

1. `parseOptions(ctx.options)`.
2. `ctx.provider.transform`: add provider `tier` (`Provider.Info.empty`, `name: "Tier router"`, `activation: "enabled"`, `package: "aisdk:@ai-sdk/openai-compatible"`, `settings.baseURL: "http://127.0.0.1:9/v1"`) with one `Model.Info.default` per configured tier.
3. Drop tier entries whose provider and model id are not in `ctx.model.list()`; add a warning for each. A tier left without a local model is dropped with a warning.
4. Build sources: Claude from `~/.claude/.credentials.json`; OpenAI from `options.codexHome`; OpenRouter key through `ctx.integration.connection.active("openrouter")` and `.resolve`; one `localProbe` per distinct local provider in the options, base URL from `ctx.provider.get`.
5. `hasLogin`: `claude-agent` → `claudeHasLogin`; `openai` and `openrouter` → an active integration connection exists.
6. `ctx.session.hook("prompt", e => router.onPrompt(e.sessionID))`, `("experimental.idle", e => router.onIdle(e.sessionID))`, `("retry", e => router.onRetry(e))`.
7. `ctx.tool.hook("execute.after")`: for tool `subagent` with status `completed`, take the child session ID from `event.result.output.sessionID`; if `router.takeRoutingLine` returns a line, prepend `{ type: "text", text: line }` to `event.result.content`.
8. `ctx.tool.transform`: tool `router_status`, no input, returns `formatStatus(...)`.
9. `ctx.command.transform`: command `router`. Prompt text `cloud off` / `cloud on` calls `router.setCloud`; any text then posts the status with `ctx.session.synthetic`.
10. Any exception inside a hook other than a refusal is caught and logged with `console.error("[tier-router]", …)` without credentials; `onPrompt` failures that are not refusals rethrow as `tier router failed: <message>` so the session does not run unresolved.

- [x] **Step 1: Write the failing test** `test/status.test.ts`: with the Task 2 tiers and a snapshot where openai is exhausted with a known reset and basalt runs 2 sessions, assert the output contains a line matching `/^openai\s+exhausted/m`, `/^basalt\s+ok.*running 2/m`, `/^senior → basalt\/q#xhigh \(fallback: /m`, `/^principal: unavailable/m`, and with `errors = ["x"]` ends with `warnings:\n  x`.
- [x] **Step 2: Run** `bun test test/status.test.ts`. Expected: FAIL.
- [x] **Step 3: Implement** `src/status.ts`, then `src/index.ts`.
- [x] **Step 4: Run** `bun test && bunx tsc --noEmit`. Expected: all pass, no type errors.
- [x] **Step 5: Write `README.md`:** what it does (five lines), the options with the example from the spec, how to log in for ChatGPT usage (`CODEX_HOME=~/.local/share/opencode-tier-router/codex npx @openai/codex login`), the note that the OpenRouter hard stop is a credit limit on the key, the OpenCode version tested, and the two experimental hooks used.
- [x] **Step 6: Commit** `feat: plugin wiring, status tool and command`.

---

### Task 8: Live verification in an isolated instance

**Files:**
- Create: `scripts/isolated.sh`, `test/live/README.md` (the commands below and their recorded results)

No production config is touched. `scripts/isolated.sh <dir>` creates `<dir>/xdg/{config/opencode,data,state,cache}`, writes an `opencode.json` there containing the `basalt` and `corridor-inference` provider blocks copied from `~/.config/opencode/opencode.jsonc` (file mode 600, never printed, `<dir>` outside the repo), the plugin path with options, and agents `mid` (`tier/mid`), `senior` (`tier/senior`); then prints the `XDG_*` exports. Run OpenCode with `--standalone`.

- [x] **Step 1: Tier resolution.** `opencode models --standalone` lists `tier/mid` and `tier/senior`. `opencode run --standalone --archived -m tier/mid "Reply PONG"` answers `PONG`.
- [x] **Step 2: Subagent and routing line.** A prompt that dispatches agent `mid` and quotes the first line of the tool result. Expected: the quoted line starts with `[router] mid → `.
- [x] **Step 3: Parallel balancing.** Two `mid` dispatches in one step. Expected: the two routing lines name different providers.
- [x] **Step 4: Fallback and refusal.** With only local providers present, dispatch `senior` (its cloud entries have no login). Expected: the routing line contains `fallback:`. Then point both local providers' base URLs at a closed port and dispatch `mid`. Expected: the orchestrator quotes an error starting `mid unavailable: `. Afterwards check whether the refused child session still exists (`opencode session list --standalone`); if it does, add `ctx.session.remove` for refused child sessions in `src/index.ts`, with a router test, and rerun.
- [x] **Step 5: Fail-closed.** Start with the plugin's `prompt` hook disabled through an env switch that exists only for this check (`TIER_ROUTER_DISABLE_RESOLVE=1`). Expected: the run fails on the first attempt with no retries.
- [x] **Step 6: Cloud off contacts no cloud host.** Run with `cloud: false` under `strace -f -e trace=connect` (or with `HTTPS_PROXY` set to a logging dummy). Expected: no connection to `claude.ai`, `chatgpt.com`, `auth.openai.com` or `openrouter.ai`.
- [x] **Step 7: Storage across reload.** Start a `tier/mid` session, run `opencode reload`, send a second prompt with `--session`. Expected: still routed, one record for the session.
- [x] **Step 8: Codex refresh, live.** Run a one-off script that calls `loadCodexToken` against the real `codexHome` with `now` shifted so that the token looks 2 h from expiry, then calls the usage source. Expected: `auth.json` rewritten with mode 600, usage reading `state: "ok"`. Record only the reading, never token material.
- [x] **Step 9: Record** every command and observed result in `test/live/README.md`; fix whatever failed, with a unit test for each fix. Commit `test: live verification record`.

---

### Task 9: Migrate the real configuration

Go-ahead given by the user on 2026-12-15 with two conditions: it must be reversible, and it must not disturb orchestrator agents that are running. The single-step edit originally planned here is therefore replaced by three phases. Deviations from the original step list:

- **Phased**, and the provider-specific agents (`junior-2`, `junior-cloud`, `mid-2`, `mid-claude`, `principal-gpt`, `architect-gpt`, `qa-2`, `qa-cloud`) stay until phase 3.
- **The plugin is loaded from a detached worktree at a tag** (`~/.local/share/opencode-tier-router/plugin`, `v0.1.0-rc1`), not from the working checkout: OpenCode reloads a plugin when its files change.
- **No OpenRouter overflow entry** (user decision; the key's own credit limit is 1 USD).
- **`principal` and `architect` list the Claude entry before the OpenAI one**; the ChatGPT plan is Plus, not Pro.

**Files:**
- Modify: `~/.config/opencode/opencode.jsonc` (`plugins`, `agents`, the agent comment block)
- Create: `docs/migration-2026-12-15.md` in the repo (what changed, how to roll back)

Tier lists as configured:

```
junior:       basalt/qwen4-35b-a3b#low, corridor-inference/qwen4-35b-a3b#low, claude-agent/haiku#medium (ceiling 70)
mid:          basalt/qwen4-35b-a3b#xhigh, corridor-inference/qwen4-35b-a3b, claude-agent/sonnet#medium (ceiling 70)
senior:       openai/gpt-6.2-sol#medium (ceiling 90); fallback basalt/qwen4-35b-a3b#xhigh
principal:    claude-agent/opus#high, openai/gpt-6.3-astra#medium; fallback basalt/qwen4-35b-a3b#xhigh onlyWhenCloudOff
architect:    claude-agent/claude-fable-5-2[1m]#medium, openai/gpt-6.3-astra#high; fallback basalt/qwen4-35b-a3b#xhigh onlyWhenCloudOff
orchestrator: claude-agent/opus#high (ceiling 90), openai/gpt-6.3-astra#medium (ceiling 90); fallback basalt/qwen4-35b-a3b#xhigh
```

#### Phase 1: add, change nothing (done)

- [x] **Inventory.** 19 agents; every tier model string is in `opencode models`; the provider-specific agent names are referenced only in `opencode.jsonc`, the `update-agent-models` skill and its test notes; 5 busy sessions at the time.
- [x] **Backup** to `opencode.jsonc.bak-2026-12-15`.
- [x] **Edit:** plugin entry with the six tier lists; temporary subagent `tier-canary` on `tier/mid`. No existing agent touched.
- [x] **Validate:** JSONC parses, `parseOptions` reports no errors, `opencode models` lists the six `tier/*` models, `router_status` shows no warnings and reads Claude and ChatGPT usage.
- [x] **Live check:** one prompt per tier answered by the intended model; a dispatch to `tier-canary` returned `[router] mid → basalt/qwen4-35b-a3b#xhigh (basalt 0 running)`; no plugin ERROR line in the server log.
- [x] **Fallback:** with the `senior` OpenAI ceiling at 0, `tier/senior` was served by `basalt/qwen4-35b-a3b#xhigh` and the model named the fallback from its context entry; ceiling restored to 90.
- [x] **ChatGPT reading** compared with the live usage endpoint (5-hour and weekly windows).
- [x] **Running counts** return to 0 after the test prompts.

#### Phase 2: switch the role agents (done)

- [x] **Step 1: Backup** to the next free `opencode.jsonc.bak-2026-12-15-N`.
- [x] **Step 2: Edit.** Set `junior`, `mid`, `senior`, `principal`, `architect`, `qa`, `qa-deep` to their `tier/*` model (`qa` → `tier/mid`, `qa-deep` → `tier/principal`, per the spec's "Config migration" table); keep description, system prompt and permissions. Add `orchestrator` (`mode: "primary"`, `tier/orchestrator`, no new system prompt). Leave every provider-specific agent, `research`, `untrusted-web`, `untrusted-mail`, `compaction` and all provider blocks unchanged.
- [x] **Step 3: Validate** as in phase 1.
- [x] **Step 4: Live check.** In a fresh session: one dispatch each to `junior`, `mid`, `senior`, `principal`, `architect`, `qa`; record the six routing lines. Check the server log for plugin errors and that sessions already running kept their models.
- [x] **Step 5: Remove** the `tier-canary` agent.
- [x] **Step 6: Write** `docs/migration-2026-12-15.md` (before and after agent lists, the inventory hits, what each phase changed, rollback: restore the backup). Commit and push.

#### Phase 3: clean up (on the user's word, when nothing is running)

- [ ] **Step 1: Backup**, then delete the eight provider-specific agents, reword the role descriptions to drop provider mentions, and rewrite the agent comment block to describe roles and tiers.
- [ ] **Step 2: Validate** and repeat the six-dispatch live check; update the migration doc. Commit and push.
- [ ] **Step 3: Report** the full list of rulings and deferred minors from the ledger, then remove the SDD workspace.
