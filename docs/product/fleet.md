# Servers and threads

[Handbook](README.md) · [Model selection](models.md)

## Where work runs

| Work | Eligible destination |
| --- | --- |
| Owner and member God conversations | Dedicated `beta-gods` environment in the `ichor-gods` container on beta |
| Angel review, including quick review | The same dedicated environment |
| Leaders, builders, scouts, helpers, merges, test commands, care and model probes | Eligible workers such as gamma and delta, plus permitted rentals where supported |
| Ichor application, deployment follower and resource reporting | Application container on beta |

The role of the work decides placement. A worker uses the Leader’s model for merge repairs. The Angel only verifies the result. A review can use evidence produced by worker commands. If beta’s dedicated environment is full, offline, disabled, preparing the project or missing a permitted provider, the God or Angel waits. Adding a worker cannot clear that restriction.

If a worker confirms it could not start a thread, [dispatch](../../src/engine/threads.ts) immediately tries another eligible worker with the same model. Each machine gets at most one attempt in that round. If none can start it, the task waits without using a try or requesting a rental just because those machines refused. An uncertain reply goes to [recovery](recovery.md). Verify [concurrent starts and retries](../../deploy/tests/worker-dispatch.ts).

On **Servers**, an idle `beta-gods` shows **Reserved**. Its memory is excluded from **free on workers**. [Add workspace](../../src/web/add.tsx) and [workspace server settings](../../src/web/settings/tabs/where.tsx) list only eligible owned workers. If a saved “Only” list has no worker left, select a worker there to resume work. [Worker capacity](../../src/servers.ts), [proof commands](../../src/proving.ts) and [rental image preparation](../../src/rent-image.ts) exclude beta even when the other machines are busy. Verify [placement and retries](../../deploy/tests/beta-workers.ts) and [worker choices on phone and desktop](../../deploy/tests/beta-choices.ts).

Check **Servers** for load, disk, memory and availability, then the workspace’s allowed machines. The [summary](../../src/web/game/servers.tsx) counts active work threads separately from connected machine agents. Only the owner sees agent connections. A [connected machine can be idle](../../deploy/tests/servers-card.ts). Writing agents start in waves. Each [placement decision](../../src/servers.ts) counts active agents and reservations once across eligible servers. Among eligible owned workers with room, Ichor prefers one with an open startup wave. The [worker claim check](../../deploy/tests/worker-claims.ts) covers simultaneous reservations and delayed starts. The [worker capacity check](../../deploy/tests/worker-placement.ts) exercises one and three servers. Heavy commands have a separate [workshop queue](delivery.md). The application’s own load on the page is informational.

Reported free memory is not the same as capacity for another agent. Ichor first keeps a [host reserve](../../src/agent-memory.ts) of the smaller of 4 GB and 20% of total memory, then sets aside 0.6 GB for each pending start holding its place and for each newly started agent whose memory may not yet appear in the readings. A new agent can start only while the remaining headroom still covers its full allowance. Load readings older than 60 seconds are stale and are not used for placement; offline servers, rented machines that are not awake, and servers with missing readings are not offered for new work.

Once an agent is running, [startup memory](../../src/startup-memory.ts) watches repeated post-start measurements. When those measurements reliably confirm actual memory use, the extra startup charge for that agent can end before the usual minute without counting the agent twice. Pending starts always retain their allowance. Uncertain readings—stale, missing or conflicting measurements, or simultaneous starts that cannot be measured reliably—keep the conservative charge until the usual minute has passed since the start. When remaining headroom is below one agent’s allowance, new starts wait rather than risk memory exhaustion.

Run the [startup memory checks](../../deploy/tests/startup-memory.ts) with `bun deploy/tests/startup-memory.ts` to verify early release, pending starts, staggered launches, stale readings, recovery after a restart and low-memory safeguards. For before-and-after comparisons, repeat the same workload and compare available slots, queue waits, peak memory and reserve breaches at matching checkpoints. Simulated results do not establish a speed-up on live servers.

## Automatic agent setup

The [worker feed](../../src/hear.py) times load readings from a timestamp sent by [Ichor](../../src/hear.ts) and elapsed time on the worker. A small difference between the two clocks no longer makes a connected worker appear away. Delayed readings still expire and a failed T3 health check still makes the machine unavailable. Verify [a worker with a faster clock](../../deploy/tests/hear.ts) and [stale readings](../../deploy/tests/startup-memory.ts).

Owners can open **Servers → Add server** and enter a short name and, if different, the SSH destination. Ichor [installs the agent automatically](../../src/agents/machine-auto.ts) on enabled SSH and local workers, including the dedicated God server. SSH setup needs a reachable HTTPS Ichor address and a non-root account with Bun and curl. Disconnected agents get time to reconnect with their existing key. On failure, Ichor shows the reason, keeps the shell available and retries with increasing delays up to five minutes. Rentals use their own setup when they wake.

**Who joined** identifies automatic setups. **Take the key back** disconnects the agent and stops automatic pairing for that server. The owner can use **Pair again** to restore access. For a machine without SSH, use **Add server → Pair without SSH** and run its one-time command there. Verify [setup and retry safeguards](../../deploy/tests/agent-auto.ts) and the [phone flow](../../deploy/tests/skills-page.ts).

## Thread continuity

Ichor follows agent activity and falls back to direct thread lookups when its server feed is unavailable or disagrees. For a native T3 move, verify the linked destination is the dedicated environment. A handoff gives the imported conversation a new ID. [Adoption](../../src/god-handoff.ts) checks the old God lane, matching branch and imported thread before updating the saved link. A matching title alone is insufficient. Check both owner and member lanes before retrying a move.

Cleanup settles finished Ichor threads and removes work folders only when their contents are safely saved elsewhere. Inspect the remaining items on the quest before removing anything manually.

When a task resumes, the [worker command](../../src/servers.ts) keeps its login environment and reports the result of [saved work pickup](../../src/park.ts). A failing shell logout hook cannot turn a successful pickup into a retry. The [login shell regression](../../deploy/tests/worker-login.ts) checks that command failures still reach Ichor.

Before sleep, Ichor [checks each unsaved file version](../../src/park.ts) for keys. A warning keeps the disk for recovery. On a machine with a save warning and an outdated image or size, **Wake now** retries the backup without accepting jobs, then sleeps. After a successful retry the disk stays until normal expiry. Only the exact reviewed redaction examples in Ichor’s smoke test are recognized as test data. [Backup tests](../../deploy/tests/park-secrets.ts) verify that new matches, including those in earlier commits, stop the upload.

## Rented machines

Set Agent 37 size, price and spending limits globally and per workspace. **Wake now** displays the price and checks wallet, memory and limits. **Sleep after work** drains active jobs. New demand can wake a machine again. Adaptive mode uses owned workers before renting. Once a sandbox is awake, [placement](../../src/spread.ts) gives it compatible new quest threads while projected CPU and memory use stay at or below 80%. If several qualify, the one with more agents fills first so the others can sleep. Existing threads keep running. Verify [thread placement under load](../../deploy/tests/worker-placement.ts). Two active builders approaching checks with no free workshop can warm an existing machine after the configured wait, at most once per workspace per half hour. Only actual demand creates new capacity.

An idle workspace can release account memory for another after 30 seconds. Disks and credentials stay separate. Quiet machines sleep within two minutes unless pending checks extend the window. The [relay](../../src/relay.ts) scopes Git and provider access. Treat a connected rental as having network access. **Terminal & logs** runs short commands in a fresh shell on an awake machine. Only the requesting owner session gets output. Commands can change files, so keep credentials out of them.

Rentals use the [Ichor relay](../../src/relay.ts) to reach CLIProxy. Claude Code and Codex use their own clients. OpenCode runs Antigravity Helium, Neon, Hydrogen and Carbon at the selected level and uses chat completions for OpenCode Go models, including DeepSeek V4.1 Flash and GLM. A [model check](../../src/rent-answers.ts) requires a valid tool call with the requested arguments on the configured route. A listed model can still lack quota or fail a longer task. Verify [separate level and adapter checks](../../deploy/tests/agent-model.ts).

Before a new or waking Agent 37 worker takes work, [setup](../../src/elastic.ts) waits for the first snapshot of a configured skill library. Every accepted shared skill [synchronizes automatically](../../src/skills.ts) to all owned and rented workers, including previously accepted skills. There is no server selection per skill. Setup uses the connected agent or Agent 37 exec in the worker’s home. Wake updates older managed copies and removes withdrawn ones while preserving local edits. Pending skills and private files stay out of distribution, and secret checks still apply. Project access and provider permissions stay unchanged.

Setup retries once if delivery fails or the accepted skills change during delivery. If it still cannot finish, the worker takes no work. Check **Skills** and the library connection before retrying. A disabled library skips this step. Synchronization never wakes a sleeping worker, and backup-only starts skip setup. Verify [first admission and reconnects](../../deploy/tests/agent-rented.ts), [provider restrictions](../../deploy/tests/agent-model.ts) and [backup recovery](../../deploy/tests/rent-life.ts).

At each start, [setup](../../src/elastic.ts) registers a missing OpenCode provider in T3 while preserving existing provider settings and project permissions. Each new or waking sandbox [refreshes its own T3 listing](../../src/catalog.ts) immediately so catalog checks can use it before the next scheduled refresh. Verify [creation and wake](../../deploy/tests/agent-rented.ts). Setup retries transient catalog failures and keeps the existing OpenCode configuration if the list is empty or malformed. A new [golden image](../../src/rent-image.ts) must report the core clients, runtimes, Git, browser rendering, CLIProxy configuration for all listed models and a successful Codex file task. Other agent results remain visible when a provider is unavailable. Verify [image selection](../../deploy/tests/rent-image.ts) and [catalog handling](../../deploy/tests/agent-model.ts).

Verify [server roles](../../src/server-role.ts), [Angel placement](../../src/engine/angel-place.ts), [God routing](../../deploy/tests/gods-home.ts), [review dispatch](../../deploy/tests/angel-project-dispatch.ts), [rental lifecycle](../../deploy/tests/rent-life.ts) and [console privacy](../../deploy/tests/rent-wire.ts).
