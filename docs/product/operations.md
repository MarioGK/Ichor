# Running and diagnosing Ichor

[Handbook](README.md) · [Repository setup](../../README.md) · [Code ownership](../design.md)

## Start and inspect

Run `bun install` and `bun run dev` for local development. Open `http://127.0.0.1:4100`. Without `TS_KEY`, document state lives in process memory and disappears on restart. Use a separate development home for file-backed material. Treat a process configured with real service credentials as connected to those services.

[The Bun server](../../src/main.ts) serves the interface and HTTP API. The browser receives state and changes over `/live` and sends orders back. [The store](../../src/store.ts) updates memory synchronously, queues writes to TerraScale when configured and listens for remote changes. [Private records](../../src/private-store.ts) stay outside the public document feed. Git repositories, working copies and deployment files have their own lifetimes. A page reload cannot establish persistence across a server restart.

| Need | Where to look |
| --- | --- |
| Readiness, version, store status and pause flag | `GET /health` returns 503 during startup or shutdown. Check the returned store status separately; it does not confirm an individual save or private durability. |
| Current work and timing | `bun deploy/ichor.ts state` and `bun deploy/ichor.ts history WORKSPACE` |
| A single quest | `bun deploy/ichor.ts quest Q` or `bun deploy/ichor.ts watch Q --details`. Replace Q with the quest number. Watch exits 0 on delivery or 3 when intervention is needed. |
| Programmatic inspection | Authenticated `/api/state`, `/api/history`, `/api/events` and individual quest, message and media endpoints. Keep responses private. |
| Actions | Read `bun deploy/ichor.ts help` first. Sending a wish, answering, changing a plan and approving a push affect real work. |

## Storage, visibility and failures

[The store](../../src/store.ts) and [private records](../../src/private-store.ts) follow the shared persistence rules in [the write queue](../../src/write-queue.ts).

- **Immediate local visibility.** A saved change updates process memory and notifies local listeners or private readers synchronously, before TerraScale answers. The interface can show the change while storage is slow or unavailable; seeing it does not mean it is durable.
- **Independent persistence.** Pending writes are tracked per document. A document that storage refuses, or whose request fails, stays pending without blocking writes to other documents in either queue. Against a responsive local fixture, an unrelated write enqueued 80 ms after a failed one reaches storage in under 250 ms in both the public and private queues, including while the failed item keeps failing. This compares with about 17–18 ms when healthy and the roughly 9940 ms delay that motivated the fix.
- **Deferred failures and uncertain outcomes.** Failures are retried with backoff rather than in a hot loop. A permanent rejection is reported in the store status and log; other documents keep flowing, and the rejected document is never confirmed. Newer edits replace older pending versions of the same document, a delete is never overtaken by an older update, and a retry after an uncertain outcome does not apply twice, overwrite a newer edit or delete, or report success before storage acknowledges it. A timeout or error is never treated as success.
- **Worker-start confirmation.** [Worker-start confirmation](../../src/store.ts) waits for the specific queued save to be acknowledged by storage, bounded by its deadline. If it times out or the write is rejected, the start is not confirmed; a failed confirmation is never permission to submit the work.
- **Private isolation.** Private records use their own queue and `private_kv` collection. They share the same immediate-memory, independent-retry and confirmation rules, but never enter the public schema, live feed, `/api/state` or member views.
- **Bounded shutdown.** Clean shutdown waits a bounded time for pending writes and then exits, so unavailable storage cannot trap the process. Pending work exists only in process memory until storage confirms it.
- **Limits across restart.** A crash, restart or failed write before confirmation can lose the latest unconfirmed change. Once confirmed, a change survives a restart and is loaded with the other stored documents; unconfirmed pending work from the previous process is not replayed.

`GET /health` reports readiness (503 during startup or shutdown) and, when ready, the pause flags and the store’s kind and `ok` status. That status describes the storage connection and recent queue health; it does not establish that a particular save arrived, that private records are durable, or that in-memory pending work will survive a restart. A healthy response and an updated page can both be true while a specific write is still pending or has been rejected.

### Check storage behavior

Run the local [arrival comparison](../../deploy/tests/store-arrival.ts) with `bun deploy/tests/store-arrival.ts` and the [failure, recovery and shutdown checks](../../deploy/tests/store-recovery.ts) with `bun deploy/tests/store-recovery.ts`. Both use [the local fake TerraScale server](../../deploy/fake-ts.ts) with the real SDK and a responsive local fixture. They cover interrupted submissions, dropped responses after commit, unavailable storage, permanent rejection, coalescing, recovery, deletion ordering, both queues and bounded shutdown. Report medians and individual results from repeated runs. Fixture timings show Ichor’s local behavior under controlled loss, not beta network latency or TerraScale durability.

On beta, verify read-only: inspect `GET /health` (using `store.ok` only as queue status), `bun deploy/ichor.ts state`, the service logs and the affected page or quest through the API. Do not inject storage faults or send synthetic writes to production to test recovery.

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
