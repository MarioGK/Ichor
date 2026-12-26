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

## Pause across deployments

For manual work, create `$ICHOR_HOME/manual-only` before startup. Verify `manualOnly` on `/health`. The owner can still send requests, run a routine explicitly and deliver work. Timed routines, to-do wakes, automatic stuck and slow recovery, and post-release checks stay idle. Checks already in the queue are preserved. Restarting clears their old worker assignments so the server page no longer counts them as running. Adaptive rentals can serve requested work under the owner’s rental settings and spending limits. Server monitoring and file sync continue. A requested deployment still verifies the live page. A hard failure waits for the owner instead of launching a repair. Remove the marker and restart to restore the normal schedule. The full pause takes precedence. See [startup](../../src/main.ts), [manual work tests](../../deploy/tests/manual-only.ts) and [full pause tests](../../deploy/tests/automation-paused.ts).

Create `$ICHOR_HOME/automation-paused` before starting the service. Verify `automationPaused` is true in health. Existing work remains visible. The engine, schedules, agent starts and rental management stay off. Stop existing workers separately if needed. To restore automation, remove the marker and restart. Individually paused quests remain paused.

## Release and verify

Follow the [branch rules](../../AGENTS.md). Quest tasks push only their assigned branch. For an authorized direct release, integrate current main, run the affected tests and `bun run starts`, inspect the diff and push normally. The [follower](../../deploy/follow.ts) watches main on beta and rolls back a version that fails to answer.

Documentation and test changes can advance the reported version without restarting the application. Wait with `bun deploy/ichor.ts live COMMIT` using the full commit ID. Check health, then exercise the changed path on the live service. If the release is broken, revert the offending commit through Git and verify the replacement. For individual quest reversals see [delivery](delivery.md).

The [full check](../../deploy/check.ts) discovers [the handbook check](../../deploy/tests/product-docs.ts). Run it directly as `bun deploy/tests/product-docs.ts` when editing these pages. See the [handbook workflow](README.md) for handling concurrent changes.
