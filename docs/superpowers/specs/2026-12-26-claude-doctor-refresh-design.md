# Claude token refresh via `claude doctor`

## Intent

`router_status` reported `claude-agent unknown (claude token expired)` even though
Claude itself worked. The Claude usage source (`src/sources/claude.ts`) was
read-only: it checked `expiresAt <= now` in `~/.claude/.credentials.json` and
gave up before any request, never refreshing. The file's stored access token
stays stale while the Claude CLI refreshes its own copy on use.

## Goals

- A status/consumption read self-heals when the stored Claude access token has
  expired, without the user running a model call.
- The router never writes `~/.claude/.credentials.json` and never implements
  Anthropic's OAuth refresh protocol itself.
- No inference is burned to refresh: no prompt is sent to a model.
- Failure stays exactly as today: `unknown: claude token expired`, no throw,
  no secret in any reading or log.

## Non-goals

- Refreshing proactively before expiry (no 5-minute buffer).
- Handling a logged-out / missing-credentials state beyond today's `unknown`.
- Reading credentials from any store other than `~/.claude/.credentials.json`.

## Constraints

- The refresh token is single-use and rotates, and the CLI guards its
  credentials file with a cross-process lock; a second writer risks consuming
  the refresh token the CLI still holds.
- Anthropic's first-party Claude Code OAuth refresh (endpoint, client_id) is
  undocumented; duplicating it would pin undocumented behaviour.
- The plugin must not hang a routing decision on the refresh: bounded timeout,
  fixed arguments, no shell.

## Approaches

- **A. Implement OAuth refresh in the plugin** (mirror `codex-auth.ts`).
  Rejected: duplicates the undocumented protocol and races the CLI's lock.
- **B. Refresh in memory only.** Rejected: rotation makes the next read present
  an already-consumed refresh token.
- **C. Spawn `claude -p "/usage"`.** Rejected: in print mode a slash command
  may fall back to a real model call, burning tokens.
- **D. Keep read-only, clarify the error.** Rejected: treats the symptom.
- **E. Run `claude doctor` to force a CLI refresh (chosen).** Verified live
  on 2026-12-26: with an expired token, `claude doctor` rewrote the file with
  new access and refresh tokens, `expiresAt` +480 min, all other fields
  preserved, and sent no prompt. With a valid token it was a 433 ms no-op
  that did not rewrite the file. `claude auth status` does not refresh.

## Design

- `claudeSource` gains an optional injectable dependency
  `refresh?: () => Promise<void>`, defaulting to a no-op. The router never
  writes the credentials file.
- Refresh is triggered in exactly two places:
  1. the stored `expiresAt <= now` (current expiry semantics), before any
     usage request;
  2. a usage response of HTTP 401: one refresh, re-read, one usage retry.
- After `refresh()` resolves, the credentials file is re-read. If the token is
  now valid, the usage request proceeds with it. If still expired, the
  reading is `unknown: claude token expired` and no usage request is made.
  A throwing or rejecting `refresh()` is treated the same way and never
  propagates.
- Production wiring (`src/index.ts`, `scripts/consumption.ts`) supplies a
  real refresh: `execFile("claude", ["doctor"])` — no shell, fixed args,
  `cwd` = home directory, stdout/stderr discarded, 30 s timeout that kills
  the child. Binary resolution: `$CLAUDE_CLI` if set, else `claude` on PATH,
  falling back to `~/.local/bin/claude` on ENOENT. The helper never throws.
- A valid token never triggers a refresh, so the common path is unchanged.
- Docs updated where they state the file is only read, never refreshed:
  `docs/reference.md` and `README.md`.

## Left to the builder

- Where the production spawn helper lives (in `claude.ts` or a sibling
  module) and its exact ENOENT fallback mechanics.
- Test helper shape for a fake `refresh` whose re-read yields different
  credentials.

## Verification

- Unit tests, test-first: expired → refresh once, re-read valid → usage
  succeeds; refresh fails or still expired → `unknown`, no usage request;
  401 → refresh → retry succeeds; valid token → refresh never called;
  refresh throwing → `unknown`, never throws; no secret in any reading.
- `bun test` and `tsc --noEmit` green.
- Live check (already done for the mechanism on 2026-12-26): expire the
  stored token, read status, confirm `claude-agent` reports usage and the
  file holds a fresh token.
