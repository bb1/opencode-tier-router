# Off-hours: pacing around a machine that sleeps at night: design

**Live window: `22:30-08:00`** (owner, 2026-12-24, at release). The examples below keep the 23:00 the design was worked out with.

**Status.** Owner-approved in conversation, 2026-12-24 ("Let's implement it"). Three refinements after approval, marked **(R)** below. Architect gate 2026-12-24: approved with changes, folded in and marked **(A)**.

## Intent

The dev machine (which also hosts basalt) is off about 23:00-08:00. All OpenCode work stops then, cloud work included. The forecast assumed a machine that runs 24/7. Owner: "It should not be hard enforced but we may have to plan around it."

What was wrong, measured 2026-12-23:
- Claude's weekly window resets Tue 03:00, so its reserve release (80→100% in the last 3 hours) opened at 00:00, with the machine off.
- A 5-hour window opened at 22:20 was spread over 5 hours; 40 minutes were usable.
- Runway times could fall inside the night.
- A turn cut off by the shutdown counts up to `maxRunningMinutes` of busy time that never happened: Q too low, slots too generous.

## Goals, non-goals

- Pacing, slots and runway count only the hours the machine is on.
- The orchestrator is told to wind down before the off-hours.
- **Advisory only.** `choose()`, ceilings, buffers and marks do not change. Late work routes as at any other time.
- Not in scope: shutting the machine down, resuming work in the morning, `quietHours` (a different rule: "never touch this host").
- Known limit: `consumption-history.ts --landing` still measures against the raw reset, so a correct landing before a night reset reads as "early".

## Approaches

- **Reuse `quietHours` for basalt.** Rejected: a hard block. Late work would skip basalt, go to paid windows or be refused.
- **Learn the off-hours from history.** Rejected: only a few nights are recorded, and a holiday would teach it nonsense.
- **A separate, soft setting the pacing maths reads.** Chosen.

## Design

**Option.** `offHours: "HH:MM-HH:MM"`, local time, may cross midnight, default none. **(R)** One string, not a map per provider: it describes the machine. A malformed value is an options error and means no off-hours (it fails open; `quietHours` fails closed). Without the option every result is identical to today's.

**Calendar** (`src/offhours.ts`, pure). Active time between two instants; the instant after a given active time; the last usable instant at or before a reset. Days are built from local dates, so clock changes are handled.

**The awake rule.** If the code runs inside the off-hours, the machine is evidently on. For short horizons (the 5-hour window) and for the runway report, the off-hours window containing "now" counts as on.

**Weekly window** (`pacing.ts`). With S = window start, D = last usable instant before the reset:
- The final day is the 24 hours before D. Target: 0→80 over the active time from S to D − 24h, then 80→100 over the active time up to D, 100 from D on.
- The conserve band (5) tapers over the active time of the final day, to 0 at D.
- Claude's reserve releases in the last 3 **active** hours before D.
- `daysLeft` counts to D.
- **(A)** The allowance A_W: h = clamp(active hours to D, 0.5, 1); the wave ends at now + h on the wall clock, so late work never opens the next day's budget. From D to the reset, h uses the real time to the reset. The expired-reading guard stays on the raw reset.
- The line is flat during off-hours, the current one included: late work spends what is left of the day's budget, it does not open tomorrow's.

**5-hour window.** The capacity horizon and the exhaustion projection use the active hours to the reset (awake rule); with no window or reset, the active hours in the next 5 **(A)**. **(R)** This gives *more* slots late in the evening: the window's room would expire overnight. The weekly allowance still caps them.

**Runway** (`consumption.ts`). Elapsed share, pace, projection and crossing times count active time (awake rule). In a window shorter than a day the time already past is wall-clock: its use came from work, whatever the hour, so work begun at 07:00 does not look faster from 08:00 on. A reset inside the off-hours shows the last usable time while that is still ahead **(A)**. One note names the off-hours.

**Wind-down** (`router_status`, cloud on or off). From 60 minutes before the off-hours, and during them, one closing line says so. The orchestrator protocol gains one static sentence: only short tasks then, and list what is left instead of starting it.

**Cut-off intervals (R)** (`history.ts`). The kernel's boot id is kept in `meta.boot_id`. When the recorder opens the DB and the id differs, every interval still open that started before this boot was cut off. It is closed with reason `reboot` at the last observation from before the boot, never before its start and never after start + `maxRunningMinutes`. **(A)** Compare, sweep and store happen in one `BEGIN IMMEDIATE` transaction before the handle is published, so of several instances exactly one sweeps; rows an older build wrote since the boot stay open. No stored id (first run), or no readable boot id: only store what is known, close nothing. The crash bound stays as the backstop. The id is a random local value; `schema_version` stays 1. The read-only reader never sweeps.

**Calibration (A)** (`burn.ts`, the recorder and `--calibration` alike). The sweep writes a `reboot` event at the last observation, per provider with a subagent cut off. The segment containing it is skipped (the interval ends may be capped long before it): its use is real but the busy time is not on record, so it would be learned as background.

**Not taken from the gate.** Keeping today's arithmetic as a second path when `offHours` is unset, in case rounding flips a slot count. Checked instead against `main`: 200,000 random and 137,760 round-number states, no difference in slots, modes or the report.
