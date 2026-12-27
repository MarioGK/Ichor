# Servers and threads

[Handbook](README.md) · [Model selection](models.md)

## Where work runs

| Work | Eligible destination |
| --- | --- |
| Owner and member God conversations | Dedicated `beta-gods` environment in the `ichor-gods` container on beta |
| Angel review, including quick review | The same dedicated environment |
| Leaders, builders, scouts, helpers, merges, test commands, care and model probes | Eligible workers such as Gamma, Delta and Husk, plus permitted rentals where supported |
| Ichor application, deployment follower and resource reporting | Application container on beta |

The role of the work decides placement. A worker uses the Leader’s model for merge repairs. The Angel only verifies the result. A review can use evidence produced by worker commands. If beta’s dedicated environment is full, offline, disabled, preparing the project or missing a permitted provider, the God or Angel waits. Adding a worker cannot clear that restriction.

In Ichor and Bryta, [task dispatch](../../src/task-routing.ts) checks queued work at its next start. OpenCode DeepSeek V4.1 Flash is preferred for [scoped research, focused edits and tests](../../src/flash-work.ts) in normal multi-task quests. Edits need concrete file paths. Sensitive work stays protected. CLI Proxy Flash supports text-only tool outputs, so screenshot or media inspection needs another capable worker.

Check the exact account route on an approved, online worker. Flash needs a current positive provider listing. Explicit choices and specialist cards still apply. If the route is unavailable, workspace rules govern whether a suitable authorized alternative can run or the task waits. Running and completed tasks are unaffected. The independent DeepSeek Flash Angel still reviews on beta. See [routing checks](../../deploy/tests/quest-task-routing.ts) and the [dispatch trial](../../deploy/trials/deepseek-routing.ts).

If a worker confirms it could not start a thread, [dispatch](../../src/engine/threads.ts) immediately tries another eligible worker with the same model. Each machine gets at most one attempt in that round. If none can start it, the task waits without using a try or requesting a rental just because those machines refused. An uncertain reply goes to [recovery](recovery.md). Verify [concurrent starts and retries](../../deploy/tests/worker-dispatch.ts).

On **Servers**, an idle `beta-gods` shows **Reserved**. Its memory is excluded from **free on workers**. [Add workspace](../../src/web/add.tsx) and [workspace server settings](../../src/web/settings/tabs/where.tsx) list only eligible owned workers. If a saved “Only” list has no worker left, select a worker there to resume work. [Worker capacity](../../src/servers.ts), [proof commands](../../src/proving.ts) and [rental image preparation](../../src/rent-image.ts) exclude beta even when the other machines are busy. Verify [placement and retries](../../deploy/tests/beta-workers.ts) and [worker choices on phone and desktop](../../deploy/tests/beta-choices.ts).

A [thin line](../../deploy/tests/servers-card.ts) on **Servers** separates owned machines and the Ichor host from Agent 37 rentals when both groups are visible.

Check **Servers** for load, disk, memory and availability, then the workspace’s allowed machines. The [summary](../../src/web/game/servers.tsx) counts active work threads separately from connected machine agents. Only the owner sees agent connections. A [connected machine can be idle](../../deploy/tests/servers-card.ts). Writing agents start in waves. Each [placement decision](../../src/servers.ts) counts active agents and reservations once across eligible servers. Among eligible owned workers with room, Ichor prefers one with an open startup wave. The [worker claim check](../../deploy/tests/worker-claims.ts) covers simultaneous reservations and delayed starts. The [worker capacity check](../../deploy/tests/worker-placement.ts) exercises one and three servers. Heavy commands have a separate [workshop queue](delivery.md). The application’s own load on the page is informational.

On beta, [review and conversation placement](../../src/servers.ts) accounts for the shared T3 and OpenCode processes and a 1.75 GiB allowance per active or reserved turn, including restarts after an answer. The [container](../../deploy/gods/up.sh) defaults to 5 GiB. [Memory checks](../../deploy/tests/beta-review-memory.ts) admit one turn on a 3 or 5 GiB installation. Concurrent turns require 2.25 GiB each above a shared 0.85 GiB reserve for peak usage. Lower available memory can reduce that further. Compilation and type checks run on workers.

Reported free memory is not the same as capacity for another agent. Ichor first keeps a [host reserve](../../src/agent-memory.ts) of the smaller of 4 GB and 20% of total memory, then sets aside 0.6 GB for each pending start holding its place and for each newly started agent whose memory may not yet appear in the readings. A new agent can start only while the remaining headroom still covers its full allowance. Load readings older than 60 seconds are stale and are not used for placement; offline servers, rented machines that are not awake, and servers with missing readings are not offered for new work.

Once an agent is running, [startup memory](../../src/startup-memory.ts) watches repeated post-start measurements. When those measurements reliably confirm actual memory use, the extra startup charge for that agent can end before the usual minute without counting the agent twice. Pending starts always retain their allowance. Uncertain readings—stale, missing or conflicting measurements, or simultaneous starts that cannot be measured reliably—keep the conservative charge until the usual minute has passed since the start. When remaining headroom is below one agent’s allowance, new starts wait rather than risk memory exhaustion.

Run the [startup memory checks](../../deploy/tests/startup-memory.ts) with `bun deploy/tests/startup-memory.ts` to verify early release, pending starts, staggered launches, stale readings, recovery after a restart and low-memory safeguards. For before-and-after comparisons, repeat the same workload and compare available slots, queue waits, peak memory and reserve breaches at matching checkpoints. Simulated results do not establish a speed-up on live servers.

## New work and returning workers

[Agent placement](../../src/spread.ts) spreads new quest threads across eligible owned workers before using awake Agent 37 capacity. A connected worker can still be unavailable for this workspace or model. Check the server role, project restrictions, provider, fresh load readings, disk, CPU pressure, memory and reserved starts. When a worker becomes eligible again, it can take the next assignment. Running turns stay where they started. For overflow, adaptive placement prefers the rental with more agents among those whose projected CPU and memory use stay at or below 80%.

[Ordinary workshops](../../src/shop.ts) take one job per owned worker across all workspaces, starting with the most idle cores. At a one-minute load of 85% of core count or higher, an owned worker comes after open rentals but remains a fallback. Overflow fills the busiest eligible awake rental with room first. Draining rentals and those with queued commands take no new workshop job.

Explicit owned-only and rental-only requests keep their routes. After a restart, a check prefers its previous machine and can wait up to 40 seconds for readings to avoid repeating commands. [Verification retries](../../src/proving.ts) have separate owned slots. The [background check after delivery](../../src/engine/land.ts) still tries spare rental capacity first, can use a quiet owned workshop after waiting and yields to quests.

Verify [agent placement](../../deploy/tests/worker-placement.ts), [workshop order and restart recovery](../../deploy/tests/together.ts), [rental retries](../../deploy/tests/rent-proof.ts) and [background checks](../../deploy/tests/after-delivery.ts).

## Automatic agent setup

The [worker feed](../../src/hear.py) times load readings from a timestamp sent by [Ichor](../../src/hear.ts) and elapsed time on the worker. A small difference between the two clocks no longer makes a connected worker appear away. Delayed readings still expire and a failed T3 health check still makes the machine unavailable. Verify [a worker with a faster clock](../../deploy/tests/hear.ts) and [stale readings](../../deploy/tests/startup-memory.ts).

Owners can open **Servers → Add server** and enter a short name and, if different, the SSH destination. Ichor [installs the agent automatically](../../src/agents/machine-auto.ts) on enabled SSH and local workers, including the dedicated God server. SSH setup needs a reachable HTTPS Ichor address and a non-root account with Bun and curl. Disconnected agents get time to reconnect with their existing key. On failure, Ichor shows the reason and keeps the shell available. Automatic setup stops after three attempts for the same outage. Monitoring and ordinary reconnects continue. A successful handshake, a changed destination or disabling and re-enabling setup starts a new allowance. Rentals use their own setup when they wake.

**Who joined** identifies automatic setups. **Take the key back** disconnects the agent and stops automatic pairing for that server. The owner can use **Pair again** to restore access. For a machine without SSH, use **Add server → Pair without SSH** and run its one-time command there. Verify [setup and retry safeguards](../../deploy/tests/agent-auto.ts) and the [phone flow](../../deploy/tests/skills-page.ts).

## Checking a reconnect

The [agent connection](../../src/agents/machine-socket.ts) follows a running command or requests its saved result from the same installation. If the entire request could have arrived and the journal cannot account for it, Ichor reports a lost outcome. Check the original work before retrying. Only a request known to be incomplete can fall back automatically after that disconnect. The [reconnect replay](../../deploy/tests/delta-reconnect.ts) checks clock differences, expired readings, silence, command recovery and setup limits.

For each machine separately, retain anonymized UTC records from beta before and after release. Match observation duration, sampling cadence and workload, starting with three busy hours and extending across several recurrences. Compare Delta and Husk with gamma. Count away readings with a connected agent and healthy T3 separately from socket losses. Record verified coverage, disconnects with deployment causes, heartbeat gaps and work with a stable anonymous ID and confirmed completion count in the [comparison format](../../deploy/delta-stability.ts). Run `bun deploy/delta-stability.ts BEFORE.jsonl AFTER.jsonl` per machine. Check coverage gaps, outage rates and durations, deployment and other losses, longest heartbeat gap and duplicate completions. Confirm one durable result and preserved files for a real job spanning a reconnect. Missing coverage or no such reconnect leaves that evidence open.

## Thread continuity

Ichor follows agent activity and falls back to direct thread lookups when its server feed is unavailable or disagrees. For a native T3 move, verify the linked destination is the dedicated environment. A handoff gives the imported conversation a new ID. [Adoption](../../src/god-handoff.ts) checks the old God lane, matching branch and imported thread before updating the saved link. A matching title alone is insufficient. Check both owner and member lanes before retrying a move.

On an awake, eligible Agent 37 worker, routine status checks of active threads can share one read-only [worker snapshot](../../src/rent-status.ts) gathered by the [worker helper](../../src/rent-status.py) instead of starting a separate T3 process for every look. Only safe routine observations qualify, and each request stays within its own project. Concurrent requests to the same worker are coalesced and concurrency is bounded. Launch confirmation, settling, cleanup and recovery keep their authoritative direct T3 checks. When a snapshot is stale or missing, belongs to another project or conflicts with other evidence, Ichor falls back to a direct T3 check. Reported activity keeps its original timestamp rather than the time the snapshot was read, so uncertain timing is not shown as fresh activity. A snapshot never confirms a launch; new-thread confirmation remains authoritative. The [status checks](../../deploy/tests/rent-status.ts) and [projection checks](../../deploy/tests/rent-status-projection.ts) cover eligibility, coalescing, bounded concurrency, project isolation, fallback and launch safeguards.

To compare changes, run `bun deploy/rent-status-benchmark.ts` in its [offline and existing-awake-worker modes](../../deploy/rent-status-benchmark.ts), repeating the identical workload before and after. Report median and tail latency, T3 process counts, worker projection time and full end-to-end API latency separately: worker projection time is the read on the machine, while API latency includes reaching the machine, handling the request and returning the reply. The benchmark does not wake, provision or duplicate workers, and no speedup is claimed without repeated measurements.

Cleanup settles finished Ichor threads and removes work folders only when their contents are safely saved elsewhere. Inspect the remaining items on the quest before removing anything manually.

When a task resumes, the [worker command](../../src/servers.ts) keeps its login environment and reports the result of [saved work pickup](../../src/park.ts). A failing shell logout hook cannot turn a successful pickup into a retry. The [login shell regression](../../deploy/tests/worker-login.ts) checks that command failures still reach Ichor.

A connected worker that is winding down can still report and preserve existing work. It takes no new assignments. [Recovery](../../src/park.ts) verifies the project and the exact repository, including an authorized relay rewrite. [Pickup checks](../../deploy/tests/park-recovery.ts) cover staged, unstaged and new files. If they change, recovery keeps the copies separate and checks again.

Before sleep, Ichor [checks each unsaved file version](../../src/park.ts) for keys. A warning keeps the disk for recovery. On a machine with a save warning and an outdated image or size, **Wake now** retries the backup without accepting jobs, then sleeps. After a successful retry the disk stays until normal expiry. Only the exact reviewed redaction examples in Ichor’s smoke test are recognized as test data. [Backup tests](../../deploy/tests/park-secrets.ts) verify that new matches, including those in earlier commits, stop the upload.

## Rented machines

Set Agent 37 size, price and spending limits globally and per workspace. **Wake now** displays the price and checks wallet, memory and limits. **Sleep after work** drains active jobs. New demand can wake a machine again.

Before waking or creating a rental, [adaptive capacity](../../src/elastic.ts) rechecks waiting work against returning owned workers, compatible awake rentals and launches already in progress. Pending launches cover part of the queue so the same work does not trigger another launch. They receive work only once ready. Only unmet demand can trigger automatic creation. Manual wakes and recovery of work on a sleeping machine follow their own paths.

With at least two builders approaching checks, no open workshop and no awake rental, a forecast can warm an eligible existing sleeper after the configured wait, at most once per workspace per half hour. Forecasts cannot create machines. Spending limits still apply.

An idle workspace can release account memory for another after 30 seconds. Disks and credentials stay separate. In adaptive mode, the idle window for a quiet workspace is capped at two minutes. Pending checks can extend it. Normal sleep still protects active work and saves changes as described above.

For identical workloads, compare owned utilization, rental starts, rental runtime and completion times. Check [mixed worker placement](../../deploy/tests/worker-placement.ts) and [rental lifecycle and recovery](../../deploy/tests/rent-life.ts).

The [relay](../../src/relay.ts) scopes Git and provider access. Treat a connected rental as having network access. **Terminal & logs** runs short commands in a fresh shell on an awake machine. Only the requesting owner session gets output. Commands can change files, so keep credentials out of them.

Rentals use the [Ichor relay](../../src/relay.ts) to reach CLIProxy. Claude Code and Codex use their own clients. OpenCode runs Antigravity Helium, Neon, Hydrogen and Carbon at the selected level and uses chat completions for OpenCode Go models, including DeepSeek V4.1 Flash and GLM. A [model check](../../src/rent-answers.ts) requires a valid tool call with the requested arguments on the configured route. A listed model can still lack quota or fail a longer task. Verify [separate level and adapter checks](../../deploy/tests/agent-model.ts).

Before a new or waking Agent 37 worker takes work, [setup](../../src/elastic.ts) waits for the first snapshot of a configured skill library. Every accepted shared skill [synchronizes automatically](../../src/skills.ts) to all owned and rented workers, including previously accepted skills. There is no server selection per skill. Setup uses the connected agent or Agent 37 exec in the worker’s home. Wake updates older managed copies and removes withdrawn ones while preserving local edits. Pending skills and private files stay out of distribution, and secret checks still apply. Project access and provider permissions stay unchanged.

Setup retries once if delivery fails or the accepted skills change during delivery. If it still cannot finish, the worker takes no work. Check **Skills** and the library connection before retrying. A disabled library skips this step. Synchronization never wakes a sleeping worker, and backup-only starts skip setup. Verify [first admission and reconnects](../../deploy/tests/agent-rented.ts), [provider restrictions](../../deploy/tests/agent-model.ts) and [backup recovery](../../deploy/tests/rent-life.ts).

At each start, [setup](../../src/elastic.ts) registers a missing OpenCode provider in T3 while preserving existing provider settings and project permissions. Each new or waking sandbox [refreshes its own T3 listing](../../src/catalog.ts) immediately so catalog checks can use it before the next scheduled refresh. Verify [creation and wake](../../deploy/tests/agent-rented.ts). Setup retries transient catalog failures and keeps the existing OpenCode configuration if the list is empty or malformed. A new [golden image](../../src/rent-image.ts) must report the core clients, runtimes, Git, browser rendering, CLIProxy configuration for all listed models and a successful Codex file task. Other agent results remain visible when a provider is unavailable. Verify [image selection](../../deploy/tests/rent-image.ts) and [catalog handling](../../deploy/tests/agent-model.ts).

Verify [server roles](../../src/server-role.ts), [Angel placement](../../src/engine/angel-place.ts), [God routing](../../deploy/tests/gods-home.ts), [review dispatch](../../deploy/tests/angel-project-dispatch.ts), [rental lifecycle](../../deploy/tests/rent-life.ts) and [console privacy](../../deploy/tests/rent-wire.ts).
