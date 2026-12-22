# Mid-turn fallback: design

Status: approved by the owner ("Ok great idea. Write specs and build it.", 2026-12-22).

## Problem

A primary session on a tier (the orchestrator) dies when its provider hits a cap, although the tier
has a fallback. Evidence, from the live instance:

1. **Routing runs only on user prompts.** OpenCode does not run the `prompt` hook for synthetic
   messages, and a `<background-result>` is one. The live orchestrator session holds 4,507 synthetic
   messages against 1,083 user messages.
2. **A quota error only vetoes the retry.** On 2026-12-16 11:53:00 a background result woke the
   session on opus, the turn failed with `provider.quota`, and the session stayed dead until the
   model was switched and "Continue." sent.
3. **Real ChatGPT caps are not recognised.** They arrive as type `provider.chatgpt-limit` with
   `status: 200`; `isQuotaError` wanted a 429. On 2026-12-21 18:34 several arrived and no
   `quota_error` event was recorded.
4. **Ceilings are not enforced on wake-ups**, for the same reason as 1.

## Goals

- A tier-managed session whose model hits a cap continues the same turn on the next eligible model,
  on any provider, with no user action. If that one is capped too, it moves on again.
- A wake-up starts on the model the policy would pick, so ceilings hold and the session returns from
  its fallback without waiting for a user prompt.

## Non-goals

- Sessions on a hand-picked model stay unmanaged: a deliberate choice is never overridden.
- No change to the ranking in `choose()`, to ceilings or to slots.
- Errors that are not caps (a host down, a 5xx) keep OpenCode's normal retry.

## Options

| | Approach | Verdict |
|---|---|---|
| A | `experimental.model.resolve` | Rejected: OpenCode only accepts a model of the same provider |
| B | After the failure, switch and wake the session with a synthetic message | Backup: works from outside the turn, but adds a message and a failed turn |
| **C** | **Switch the model inside the `retry` hook, then ask for a retry** | **Chosen** |

C was proven live on 2.6.7 before the build: OpenCode selects the session and its model again for
each attempt, so a `switchModel` in the hook applies to the next attempt of the same step. The
request to the second provider carried the tool result of the step before.

## Design

### 1. Cap errors (`isQuotaError`)

The error types `provider.quota`, `provider.chatgpt-limit` and `provider.chatgpt-workspace-limit` are
cap errors whatever their status. The existing rules (429 with a quota text; a stated wait over 5
minutes) stay.

### 2. Fallback in the retry hook (`router.onCapped`)

`onRetry` vetoes and marks as today, and now returns whether the error was a cap on a real model. If
so, `index.ts` awaits `onCapped(sessionID, failedModel)`, serialised with the session's prompts:

- No router record, or the session is on a model other than the recorded one: not ours; veto stands.
- The recorded model is no longer the failed one (a prompt moved the session meanwhile): retry.
- Otherwise route as for a prompt, with the failed model passed to `choose()` as `failed`. It is
  skipped as `hit its limit`. This matters for a credit-gated model, whose provider is not marked.
  It is skipped by verdict rather than removed from the tier, so the tier still counts as
  cloud-configured and an `onlyWhenCloudOff` fallback stays closed.
- Routed: the hook sets `{ retry: true, delay: 0 }` and announces the route.
- Refused, or any failure: logged; the veto stands and the turn fails with the provider's error.

This covers subagents too. The chain ends because each cap marks its provider, and OpenCode's own
attempt limit is a hard stop.

### 3. Re-check at idle (`router.onIdleRoute`)

After `onIdle` has released the running count, a **primary** session with a record, still on its
recorded model, is routed again. The next wake-up then starts on the result.

- The session is not counted as running, and nothing is written when the model does not change.
- A refusal keeps the session where it is.
- Bounded to 5 s, and never throws: going idle must not hang on a usage read.
- Subagents are left out: their follow-ups are prompts, which are routed anyway.

The check is as old as the last idle. A cap reached between idle and wake-up is caught by 2.

## Testing

Unit tests for each rule above, with the error shapes recorded from the live database; hook tests in
`test/index.test.ts`; a live check in an isolated instance against a fake server (no cloud, no GPU),
recorded in `test/live/README.md`.
