# Running and diagnosing Ichor

[Handbook](README.md) · [Repository setup](../../README.md) · [Code ownership](../design.md)

## Start and inspect

Run `bun install` and `bun run dev` for local development. Open `http://127.0.0.1:4100`. Without `TS_KEY`, document state lives in process memory and disappears on restart. Use a separate development home for file-backed material. Treat a process configured with real service credentials as connected to those services.

[The Bun server](../../src/main.ts) serves the interface and HTTP API. The browser receives state and changes over `/live` and sends orders back. [The store](../../src/store.ts) updates memory synchronously, queues writes to TerraScale when configured and listens for remote changes. [Private records](../../src/private-store.ts) stay outside the public document feed. Git repositories, working copies and deployment files have their own lifetimes. A page reload cannot establish persistence across a server restart.

| Need | Where to look |
| --- | --- |
| Readiness, version, store status and pause flag | `GET /health` returns 503 during startup or shutdown. Check the returned store status separately. |
| Current work and timing | `bun deploy/ichor.ts state` and `bun deploy/ichor.ts history WORKSPACE` |
| A single quest | `bun deploy/ichor.ts quest Q` or `bun deploy/ichor.ts watch Q --details`. Replace Q with the quest number. Watch exits 0 on delivery or 3 when intervention is needed. |
| Programmatic inspection | Authenticated `/api/state`, `/api/history`, `/api/events` and individual quest, message and media endpoints. Keep responses private. |
| Actions | Read `bun deploy/ichor.ts help` first. Sending a wish, answering, changing a plan and approving a push affect real work. |

## Audit first estimates against delivery logs

`bun run eta --audit` compares each quest’s first evidenced estimate with finish from the pinned, sanitized historical snapshot. `bun run eta --audit --json` returns the same report as JSON, and `--file PATH` reads the pinned manifest or a byte-identical copy of the pinned snapshot. The command is offline and never uses network credentials. [The audit command](../../deploy/eta-audit.ts) accepts records only through [the evidence reader](../../deploy/eta-evidence.ts), which verifies the manifest’s `sha256`, projected cutoff and source; a made-up source label or edited record is rejected. See [the offline audit test](../../deploy/tests/eta-audit.ts) and [the evidence tests](../../deploy/tests/eta-evidence.ts).

### Authorized refresh

Refresh only through Ichor’s existing authorized access with the owner API key and CLI. Work in a private directory outside the checkout with `umask 077`; never publish the intermediate export. Run `bun run eta WORKSPACE --save "$PRIVATE/export.json" >/dev/null`, then `bun deploy/eta-evidence.ts "$PRIVATE/export.json" > "$PRIVATE/candidate.json"`. The first command reads `/api/state` and `/api/quest/:id`; a keyless fallback fails the second command’s `live-ichor-api` source check. Review the candidate, replace the snapshot as a unit, pin its `sha256` and projected cutoff in [the manifest](../../deploy/eta-evidence.json), and update gap codes and repair counts. A new export renumbers IDs: review original displays and receipts with `questFacts` before renumbering, never by guessed snapshot number. [The evidence reader](../../deploy/eta-evidence.ts) holds the capture rules and [its tests](../../deploy/tests/eta-evidence.ts) cover privacy and rejection.

### Committed record and limits

The committed snapshot has source `live-ichor-api`, numeric cutoff 1798234187216 and UTC cutoff 2026-12-25T21:29:47.216Z. It covers 64 quests, 327 tasks and 3368 recorded events. Rows use neutral snapshot IDs such as `p1-q1`; those are not real quest numbers. Quest numbers in the snapshot were renumbered, so the verified repair references Q17, Q19 and Q47 below come independently from repository history.

The manifest records these evidence gaps:

- `unauthorized`: State refresh returned HTTP 401. No authorized quest detail or message refresh was available.
- `last-observed`: Cutoff is the last observed timestamp, not the capture time. Event histories may be incomplete.
- `no-display`: Original displayed estimates, issuance times, conditions and triggers were not retained.
- `no-receipts`: Delivery markers lack historical live verification, repository receipts and report records.
- `renumbered`: Quest numbers were renumbered. Repair references come independently from Ichor repository history.

### Coverage and evidence

Of the 64 quests, there are 0 observed, 53 reconstructed and 11 missing estimates. Outcomes are 0 completed, 30 unfinished, 2 stopped, 21 unverified, 11 missing, and 0 pending, invalid or mismatched. At the cutoff 12 unfinished quests are past their midpoint and 15 past their upper bound. Gaps counted in the audit are Original display unavailable: 64, Missing posting event: 6, Delivery type unverified: 32, missing observed first estimate: 64, unverified delivery: 32, missing midpoint: 14 and unknown promise target: 53. Uncertainty counts 64 quests without an observed midpoint, 64 without an observed upper bound and 30 censored because unfinished. Rates describe verified completions with known deadlines; missing estimates and unfinished quests can bias them, and overdue work has no final error yet.

### How estimates and deadlines are counted

Each quest enters once. An **observed** estimate is a contemporaneous owner-facing display with its first revision in the same ID namespace, transcribed by [the evidence reader](../../deploy/eta-evidence.ts); a **reconstructed** estimate replays events and prior delivered quests with [the reconstructor](../../deploy/eta-reconstruct.ts). Reconstructed forecasts cannot establish what the owner saw, and their promise target stays unknown without historical settings. Displayed minutes are already rounded: the midpoint comes from **about** wording and the upper bound from **at most**; an upper-only promise has no midpoint. Deadlines start at issuance, or at the recorded Go or decision trigger for a conditional promise. A condition without an evidenced trigger stays pending and is not scored. Finish kinds stay separate: **live** verification, **repository** delivery and **report** publication. A receipt must match the recorded end time and commit or report reference; conflicting kinds become unknown. A delivered quest without a matching receipt is unverified, not a hit. See [outcome resolution](../../deploy/eta-outcomes.ts), [accuracy arithmetic](../../deploy/eta-accuracy.ts), [reconstruction](../../deploy/eta-reconstruct.ts), [their fixtures](../../deploy/tests/eta-outcomes.ts), [accuracy fixtures](../../deploy/tests/eta-accuracy.ts) and [reconstruction tests](../../deploy/tests/eta-reconstruct.ts).

### Delay attribution and limits

[Elapsed intervals](../../deploy/eta-intervals.ts) partition each quest window once, so overlapping waits are never double-counted. A global pause suspends everything. Otherwise productive work takes precedence over retry, check, Angel review, deployment, unknown, owner, dependency and capacity; an owner wait is charged only when no productive run remains. Unpaired spans stay unknown instead of running to the cutoff. Midpoint and upper-bound overruns overlap inside promise time and are never added to elapsed time. [Cause rankings](../../deploy/eta-rank.ts) order causes by elapsed time and by distinct quests for all rows and for observed, reconstructed, missing and unfinished cohorts; verified repair links do not prove that a delay was avoidable. See [interval fixtures](../../deploy/tests/eta-intervals.ts) and [ranking fixtures](../../deploy/tests/eta-rank.ts).

### Findings from the committed snapshot

No hit percentage is published and every evidence/finish cohort has 0 eligible estimates, because no original owner-facing promise and no delivery finish kind is verified. No observed hit or overrun can be established from this snapshot; reconstructed rows are all unfinished, stopped or unverified and cannot establish completion accuracy. By elapsed time the attributed causes are:

| Cause | Elapsed ms | Quests | Midpoint overrun ms | Upper overrun ms | Repair |
| --- | --- | --- | --- | --- | --- |
| dependency | 303320622 | 40 | 85701771 | 62431579 | none |
| retry | 192214967 | 36 | 135717163 | 107693858 | Q19 |
| unknown | 171094717 | 64 | 70243924 | 61145000 | none |
| work | 156958590 | 50 | 37518841 | 24861411 | none |
| capacity | 42939907 | 37 | 32655153 | 24218153 | Q17 |
| Angel | 38927224 | 30 | 10949436 | 7767969 | none |
| check | 24400173 | 33 | 6522223 | 4798312 | none |
| deployment | 637244 | 28 | 207995 | 215258 | Q47 |
| owner | 1503 | 1 | 0 | 0 | none |

By frequency the order is unknown (64), work (50), dependency (40), capacity (37), retry (36), check (33), Angel (30), deployment (28), owner (1). These totals are attributed elapsed time, not removable time or proven avoidable delay.

Verified repair references from repository history are Q17 for capacity (builder turns, commit `eeda56728`), Q19 for retry (dispatch, commit `d3995b84e`) and Q47 for deployment (live tracking, commit `c6c863b9c`). [The manifest](../../deploy/eta-evidence.json) pins these references, and [the operations guide check](../../deploy/tests/eta-audit-guide.ts) compares this section with the committed evidence and audit JSON.

## Choose the workspace for a quest

With the owner API key, use `ichor COMMAND [--project WORKSPACE] Q ...`. Put the selector once, before the quest. Use an exact workspace ID or a unique name (case-insensitive). If names match more than one workspace, use the ID from `GET /api/state`. For a workspace called North Star with ID `north`, these commands read, follow, answer and pause Q1. The last two change real work.

```sh
bun deploy/ichor.ts quest --project "North Star" Q1
bun deploy/ichor.ts watch --project north Q1 --details
bun deploy/ichor.ts answer --project north Q1 "#2" "Use blue"
bun deploy/ichor.ts pause --project north Q1
```

The same selector works with `go`, `push`, `stop`, `resume`, `again`, `anyway`, `first`, `change`, `add`, `model`, `join` and `landed`. Both numbers in `bun deploy/ichor.ts join --project north Q1 2` belong to North Star. Words such as `--project` in answer or change text stay literal. Keep the positional workspace for `lane` and `history`.

A unique number works alone as `1` or `Q1`. For an exact internal ID such as `quest-north`, use `bun deploy/ichor.ts quest quest-north`. Only a Q followed entirely by digits denotes a prefixed number. An ID outside the selected workspace fails. When a number is ambiguous, the API returns HTTP 409 and the command exits nonzero without changing a quest. Retry with `--project` and check the title before acting.

The [CLI](../../deploy/ichor.ts) resolves the selector through `GET /api/state`. Every selected read and write uses `GET` or `POST /api/quest/<encoded-ref>?project=<encoded-workspace-ID>`, including each watch poll and both requests for an answer. See the [API](../../src/main.ts) and [two-workspace CLI check](../../deploy/tests/quest-project-cli.ts).

## Pause across deployments

For manual work, create `$ICHOR_HOME/manual-only` before startup. Verify `manualOnly` on `/health`. The owner can still send requests, run a routine explicitly and deliver work. Timed routines, to-do wakes, automatic stuck and slow recovery, and post-release checks stay idle. Checks already in the queue are preserved. Restarting clears their old worker assignments so the server page no longer counts them as running. Adaptive rentals can serve requested work under the owner’s rental settings and spending limits. Server monitoring and file sync continue. A requested deployment still verifies the live page. A hard failure waits for the owner instead of launching a repair. Remove the marker and restart to restore the normal schedule. The full pause takes precedence. See [startup](../../src/main.ts), [manual work tests](../../deploy/tests/manual-only.ts) and [full pause tests](../../deploy/tests/automation-paused.ts).

Create `$ICHOR_HOME/automation-paused` before starting the service. Verify `automationPaused` is true in health. Existing work remains visible. The engine, schedules, agent starts and rental management stay off. Stop existing workers separately if needed. To restore automation, remove the marker and restart. Individually paused quests remain paused.

## Release and verify

Follow the [branch rules](../../AGENTS.md). Quest tasks push only their assigned branch. For an authorized direct release, integrate current main, run the affected tests and `bun run starts`, inspect the diff and push normally. The [follower](../../deploy/follow.ts) watches main on beta and rolls back a version that fails to answer.

Documentation and test changes can advance the reported version without restarting the application. Wait with `bun deploy/ichor.ts live COMMIT` using the full commit ID. Check health, then exercise the changed path on the live service. If the release is broken, revert the offending commit through Git and verify the replacement. For individual quest reversals see [delivery](delivery.md).

The [full check](../../deploy/check.ts) discovers [the handbook check](../../deploy/tests/product-docs.ts). Run it directly as `bun deploy/tests/product-docs.ts` when editing these pages. See the [handbook workflow](README.md) for handling concurrent changes.
