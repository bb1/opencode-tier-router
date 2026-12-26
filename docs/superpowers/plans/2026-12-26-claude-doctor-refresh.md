# Claude Doctor Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the stored Claude access token has expired (or the usage request returns 401), run `claude doctor` to let the Claude CLI refresh the login, then re-read the credentials and continue — without the router ever writing the credentials file or implementing OAuth.

**Architecture:** `claudeSource` gains an optional injectable `refresh?: () => Promise<void>` dependency. On expiry or 401 it calls `refresh()`, re-reads `~/.claude/.credentials.json`, and proceeds only if the stored token is now valid. Production wiring supplies `refreshClaudeViaDoctor`, a bounded `execFile("claude", ["doctor"])` helper that never throws and never logs output.

**Tech Stack:** TypeScript (Bun test runner, `bun test` / `tsc --noEmit`), Node `child_process.execFile`, existing `bounded` helper.

**Spec:** `docs/superpowers/specs/2026-12-26-claude-doctor-refresh-design.md`

## Global Constraints

- The router never writes `~/.claude/.credentials.json`.
- Refresh triggers only on `expiresAt <= now` or a usage HTTP 401 (one retry each); a valid token never triggers a refresh.
- Refresh never throws and never logs token material or child-process output; every failure degrades to today's `unknown` readings.
- Doctor invocation is fixed-argument, no shell, 30 s timeout that kills the child; binary resolution: `$CLAUDE_CLI`, else `claude` on PATH, else `~/.local/bin/claude` on ENOENT.
- Usage requests keep `redirect: "error"` and the pinned headers; existing tests for them keep passing.

## Review Focus

1. Doctor exits non-zero, hangs, or is missing → bounded, swallowed, `unknown: claude token expired`, no throw, no usage request. Pinned in Tasks 1 and 3.
2. Doctor runs but the file still holds an expired token (logged out) → `unknown`, no usage request. Pinned in Task 1.
3. The CLI refreshes between the router's read and the usage request → 401, one doctor run, retry with the new token. Pinned in Task 2.
4. The usage request 401s and the refresh still fails → single 401 `unknown`, no retry loop. Pinned in Task 2.
5. `claude` not on PATH but present at `~/.local/bin/claude` → ENOENT fallback tries the home path once. Pinned in Task 3.

---

## File Structure

- `src/sources/claude.ts` — `claudeSource` refresh-on-expiry / refresh-on-401 logic; `refreshClaudeViaDoctor` production helper (Task 3).
- `src/index.ts`, `scripts/consumption.ts` — pass the real `refresh` into `claudeSource` (Task 3).
- `test/sources.test.ts` — refresh behaviour tests for `claudeSource` (Tasks 1–2).
- `test/claude-doctor.test.ts` (new) — `refreshClaudeViaDoctor` tests with an injected run (Task 3).
- `docs/reference.md`, `README.md` — replace the read-only statements (Task 3).

### Task 1: Refresh on expiry inside `claudeSource`

**Files:**
- Modify: `src/sources/claude.ts` — `claudeSource` deps and `read`.
- Test: `test/sources.test.ts` — new tests after the existing expired-token tests (near line 166).

**Interfaces:**
- Consumes: `readCredentials(readFile, path)` (existing, unchanged).
- Produces: `claudeSource(deps: { fetch, credentialsPath, readFile, timeoutMs?, refresh?: () => Promise<void> })`. `refresh` is awaited (errors swallowed) when the stored token is expired, then credentials are re-read. Callers omitting `refresh` keep today's behaviour.

- [ ] **Step 1: Write the failing tests**

Add a mutable-credentials helper next to `readFileOf`:

```ts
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
```

Tests (use `creds(NOW - 1)` as initial, `creds(NOW + 3_600_000)` as refreshed, and `json(fixture("claude-usage.json"))` for the usage response):

1. `claude source refreshes an expired token, then reads usage with the new token` — fake `refresh` swaps and counts calls; expect `state: "ok"`, exactly one `refresh` call, exactly one usage fetch whose `Authorization` is the *refreshed* file's token (use a distinct token string in the refreshed fixture, e.g. build it from `creds(...)` replaced with a second constant), `expectNoSecret(r)`.
2. `claude source with an expired token and a failing refresh is unknown and makes no usage request` — `refresh` swaps to the same expired file (or rejects); expect `{ state: "unknown", detail: "claude token expired" }`, zero fetch calls.
3. `claude source with an expired token and a throwing refresh is unknown and never throws` — `refresh` rejects; expect `unknown: claude token expired`, zero fetch calls.
4. `claude source with a valid token never calls refresh` — valid creds, refresh counts; expect `ok`, zero refresh calls.

Note: test 1's refreshed token must differ from `TOKEN` to prove the re-read was used; write the refreshed fixture explicitly rather than reusing `creds()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/sources.test.ts -t "refreshes an expired|failing refresh|throwing refresh|never calls refresh"`
Expected: FAIL — the new tests' expectations on `refresh` do not hold (currently expired returns `unknown` immediately and the dep is unrecognised).

- [ ] **Step 3: Implement the refresh-on-expiry path in `claudeSource`**

In `read(now)`, after the initial `readCredentials`:

```ts
let creds = await readCredentials(deps.readFile, deps.credentialsPath)
if (creds === undefined) return unknown("claude credentials unreadable")
if (creds.expiresAt !== undefined && creds.expiresAt <= now) {
  try { await deps.refresh?.() } catch { /* a failed refresh is still just an expired token */ }
  creds = await readCredentials(deps.readFile, deps.credentialsPath)
  if (creds === undefined) return unknown("claude credentials unreadable")
  if (creds.expiresAt !== undefined && creds.expiresAt <= now) return unknown("claude token expired")
}
```

Keep the existing usage fetch below unchanged. Update the `claudeSource` doc comment: the file is only read; an expired token first goes through `deps.refresh` (production: `claude doctor`), then is re-read.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/sources.test.ts`
Expected: PASS (including the pre-existing expired-token tests, which omit `refresh`).

- [ ] **Step 5: Commit**

```bash
git add src/sources/claude.ts test/sources.test.ts
git commit -m "feat: claude source refreshes an expired token via an injected refresh, then re-reads"
```

### Task 2: Refresh and retry once on usage HTTP 401

**Files:**
- Modify: `src/sources/claude.ts` — extract the usage fetch into a local helper; add the 401 retry.
- Test: `test/sources.test.ts` — new tests after the existing 401 test (near line 183).

**Interfaces:**
- Consumes: the `refresh` dependency from Task 1.
- Produces: on a usage HTTP 401, `claudeSource` refreshes once, re-reads, and retries the usage request once with the new credentials. A non-401 HTTP status, a failed refresh, or a still-expired token returns the existing `unknown` reading with no further requests. At most two usage requests and one refresh per `read`.

- [ ] **Step 1: Write the failing tests**

Reuse `mutableCreds` from Task 1. The fake fetch answers the first usage call with 401 and the second with `json(fixture("claude-usage.json"))`.

1. `claude source on 401 refreshes and retries once with the new token` — initial creds valid, `refresh` swaps in a refreshed fixture with a distinct token; expect `state: "ok"`, one refresh call, two usage fetches, second fetch carrying the refreshed token.
2. `claude source on 401 with a failing refresh reports HTTP 401 once` — `refresh` swaps nothing / rejects; expect `{ state: "unknown", detail: "claude usage: HTTP 401" }`, one usage fetch, one refresh call.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/sources.test.ts -t "401 refreshes|401 with a failing"`
Expected: FAIL — currently a 401 returns immediately without refreshing.

- [ ] **Step 3: Implement the 401 retry**

Refactor the usage fetch in `read` into a local async helper returning a discriminated result, e.g. `{ kind: "reading", reading: SourceReading } | { kind: "http", status: number } | { kind: "timeout" } | { kind: "error", name: string }`, preserving today's detail strings for timeout, non-JSON, request failure, and non-401 statuses. In `read`:

```ts
let attempt = await usage(creds)
if (attempt.kind === "http" && attempt.status === 401) {
  try { await deps.refresh?.() } catch { /* fall through to the 401 reading */ }
  const refreshed = await readCredentials(deps.readFile, deps.credentialsPath)
  if (refreshed !== undefined && !(refreshed.expiresAt !== undefined && refreshed.expiresAt <= now)) {
    attempt = await usage(refreshed)
    creds = refreshed
  }
}
```

Then map the final attempt to today's readings (`HTTP 401` etc.). Do not loop: a second 401 is returned as-is.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/sources.test.ts && bun test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/claude.ts test/sources.test.ts
git commit -m "feat: claude source refreshes and retries once on a usage 401"
```

### Task 3: Production `claude doctor` refresh helper, wiring, and docs

**Files:**
- Modify: `src/sources/claude.ts` — add `refreshClaudeViaDoctor` and `DoctorRun`.
- Create: `test/claude-doctor.test.ts`.
- Modify: `src/index.ts:130-131` (pass `refresh`), `scripts/consumption.ts:70-71` (pass `refresh`, update the read-only header comment).
- Modify: `docs/reference.md:248`, `README.md:66` (replace the read-only statements).

**Interfaces:**
- Consumes: `claudeSource`'s `refresh` dependency from Task 1.
- Produces:

```ts
export type DoctorRun = (bin: string, args: readonly string[], opts: { timeout: number; cwd: string }) => Promise<void>
export async function refreshClaudeViaDoctor(deps: { bin?: string; timeoutMs?: number; cwd?: string; run?: DoctorRun }): Promise<void>
```

Never throws; default `bin: "claude"`, default timeout 30_000 ms, default `cwd: homedir()`. Default `run` promisifies `execFile` with `{ timeout, cwd, killSignal: "SIGKILL" }` and discards output. On an `ENOENT` rejection when the attempted bin was `"claude"`, retry once with `join(homedir(), ".local", "bin", "claude")`. All other errors are swallowed.

- [ ] **Step 1: Write the failing tests** in `test/claude-doctor.test.ts`, injecting a recording `run`:

1. `runs claude doctor once, fixed args, bounded timeout` — expect one call `["claude", ["doctor"], { timeout: 30_000, cwd: <injected> }]`.
2. `retries once at ~/.local/bin/claude on ENOENT` — first `run` rejects with `{ code: "ENOENT" }`, second resolves; expect two calls, second bin the home path.
3. `swallows a non-ENOENT failure and does not retry` — `run` rejects with `{ code: "ETIMEDOUT" }`; expect one call, promise resolves.
4. `swallows a non-zero exit (rejected run)` — same shape as 3; promise resolves.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/claude-doctor.test.ts`
Expected: FAIL — `refreshClaudeViaDoctor` does not exist yet.

- [ ] **Step 3: Implement `refreshClaudeViaDoctor` in `src/sources/claude.ts`**

As specified in Interfaces. Add `import { execFile } from "node:child_process"` and `import { homedir } from "node:os"`, `import { join } from "node:path"` as needed. Check `ENOENT` via `(err as NodeJS.ErrnoException).code === "ENOENT"`.

- [ ] **Step 4: Wire production call sites**

`src/index.ts`: `claudeSource({ fetch, credentialsPath, readFile: readText, refresh: () => refreshClaudeViaDoctor({ bin: process.env.CLAUDE_CLI ?? "claude" }) })`. Same in `scripts/consumption.ts`, and update its header comment: the run is read-only apart from the plugin's own Codex login refresh and a `claude doctor` refresh of the Claude login.

- [ ] **Step 5: Update docs**

- `docs/reference.md:248` → state the router only reads the file, and when the stored token is expired (or the usage request 401s) it runs `claude doctor` — a health check that sends no prompt — to let the CLI refresh the login, then re-reads the file; if that fails, `claude-agent` shows as `unknown`.
- `README.md:66` → replace “read-only” with the same behaviour in one line.

- [ ] **Step 6: Run full verification**

Run: `bun test && bun run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/sources/claude.ts src/index.ts scripts/consumption.ts test/claude-doctor.test.ts docs/reference.md README.md
git commit -m "feat: refresh expired Claude logins via claude doctor"
```

### Self-review notes

- Spec coverage: expiry trigger (Task 1), 401 retry (Task 2), production spawn + ENOENT fallback + timeout (Task 3), docs (Task 3), never-write / never-throw / no-secret (all tasks' tests + existing `expectNoSecret` assertions).
- The 30 s timeout, `SIGKILL`, fixed `["doctor"]` args, and `$CLAUDE_CLI` resolution are decided here so the implementer does not have to invent them.
