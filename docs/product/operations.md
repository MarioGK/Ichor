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

Follow the [branch rules](../../AGENTS.md). Quest tasks push only their assigned branch. Direct shipping to `main` remains limited to the owner asking or Ichor itself being down.

The [ship command](../../deploy/ship.ts) (`bun run ship "what changed"`) checks startup, commits the change, fetches and rebases onto current `origin/main`. On the exact final clean commit the [release check](../../deploy/ship-check.ts) repeats startup and independently runs `bun x tsc --noEmit` from the root across `src` and all `deploy`, including `deploy/tests`. Each attempt records the full clean commit SHA, command, exit code and diagnostics from stdout and stderr, and the outcome. Missing, stale or incomplete coverage, inconclusive results and nonzero exits block shipping. On infrastructure failure, wait and retry without pushing. The check backs off for half a second and then one second, stopping after three attempts.

For an authorized manual push, use the same procedure.

1. Commit, run `git fetch origin main` and `git rebase origin/main`, inspect the final diff and run the affected tests.
2. Record `git rev-parse HEAD` and confirm `git status --porcelain` is empty. Run `bun run starts` and the full root `bun x tsc --noEmit` with fresh build information. Verify coverage and keep the same evidence as the automated check. You can run both checks with `bun -e 'import { checkedCommit } from "./deploy/ship-check.ts"; console.log(await checkedCommit())'`.
3. Immediately recheck cleanliness and the unchanged SHA, then push only that explicit checked SHA to `main` without force (`git push origin <full-sha>:main`). After any change or rejected push, fetch, rebase and repeat both checks for fresh evidence.

The [shipping regression](../../deploy/tests/ship.ts) uses a disposable Git remote to exercise a late type error exclusively in `deploy/tests`, failed verification, rejected pushes and recovery.

Wait with `bun deploy/ichor.ts live COMMIT` using the full commit ID. Check health, then exercise the changed path on the live service. The [follower](../../deploy/follow.ts) watches `main` on beta and rolls back a version that fails to answer. If the release is broken, run `git revert` on the offending commit, integrate and rebase, run the same fresh startup and `bun x tsc --noEmit` verification on the corrected final clean commit, push that checked SHA without force, verify the live replacement, and say so. Documentation and test changes can advance the reported version without restarting the application. For individual quest reversals see [delivery](delivery.md).

The [full check](../../deploy/check.ts) discovers [the handbook check](../../deploy/tests/product-docs.ts). Run it directly as `bun deploy/tests/product-docs.ts` when editing these pages. See the [handbook workflow](README.md) for handling concurrent changes.
