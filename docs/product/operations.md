# Running and diagnosing Ichor

[Handbook](README.md) · [Repository setup](../../README.md) · [Code ownership](../design.md)

## Start and inspect

Run `bun install` and `bun run dev` for local development. Open `http://127.0.0.1:4100`. Without `TS_KEY`, document state lives in process memory and disappears on restart. Use a separate development home for file-backed material. Treat a process configured with real service credentials as connected to those services.

[The Bun server](../../src/main.ts) serves the interface and HTTP API. The browser receives state and changes over `/live` and sends orders back. Use the existing operator bearer credential for `GET /api/storage`. Browser sessions alone cannot read this [uncached diagnostic](../../src/main.ts). Each store reports its pending count, oldest unconfirmed age in milliseconds, active fresh and recovery requests, waiting retries and counts by safe cause. The private count includes direct create requests, also shown as `creating`. A `conflict` means Ichor found different stored data or a missing row that it cannot safely replace. Check the current state before retrying. The response excludes keys, document IDs, collection names, contents and raw errors. The [HTTP and shutdown test](../../deploy/tests/storage-api.ts) exercises access, recovery and a storage outage. Shutdown waits up to four seconds for both stores after draining the engine, then warns with these counts if writes remain unconfirmed. An [automatic deployment](#deployments-wait-for-unsaved-writes) first waits for them. Any other restart can still lose pending in-memory changes.

Use `GET /api/storage?history=1` with the same bearer credential to investigate recurring storage problems after the warning clears. Each queue keeps [request timings and the last 16 incidents](../../src/write-history.ts) in memory, plus cumulative failure classes and the last 16 reset details across incidents. Compare the failing stage and cause, peak queue depth, longest failed request, attempts and recovery time. Compare reset phases, routes and document sizes when the same problem recurs; a read reset has no write route. A missing recovery time means the incident is still open. The service recovery log also names the bounded failure classes for that incident. The totals start over when this process restarts. No payloads, record identifiers or raw exceptions enter this history. The [scheduler checks](../../deploy/tests/store-scheduler.ts) and [recurring checks](../../deploy/tests/store-recurring.ts) cover retention, ordering across dependent saves, repeated failures and reset diagnostics.

The network of Apple's `container` on beta can pass joined packets on without splitting them, and Cloudflare resets a connection that sends more than 1,400 bytes in one packet. [Boot](../../deploy/boot.sh) therefore turns off TCP segmentation offload before Ichor starts, and Ichor itself runs without the right to change the network. Only `deploy/up.sh` applies a change to this, because it makes the container again. Check it with `container exec ichor-app ethtool -k eth0`, where `tcp-segmentation-offload` must be `off`. [The home of the Gods](../../deploy/gods/boot.sh) does the same, and reads 256 KB ahead from its disk instead of 8 MB, because the large value kept pushing files out of its memory. Only `deploy/gods/up.sh` applies a change to that container.

When the same size of request repeatedly loses its connection, [recovery](../../src/write-recovery.ts) changes the next request's framing with a fixed, non-sensitive padding header. After two resets a replacement can use one transaction guarded by the exact version just read. Creates and deletes keep their original operation. Every retry still waits for its deadline and a fresh read. A matching stored change needs no second write. A missing or inconsistent receipt requires verification. The [loopback check](../../deploy/tests/store-framing.ts) exercises resets before and after commit, concurrent edits and malformed receipts, and the [recurring check](../../deploy/tests/store-recurring.ts) walks every framing route and coalesces large settings-shaped edits without duplicate commits. In the operator history, compare the direct, padded, wider padded and transaction attempt counts. The latest reset in each incident and the bounded recent reset list include the phase, time, attempt, document bytes, write route where one was used, header receipt and a fixed host category when available.

The [write queue](../../src/write-queue.ts) recognizes up to 32 recent uncertain attempts per pending document, including an earlier save that arrives after a second attempt. A matching earlier save or identical content can resolve a conflict. Replacements still check the exact stored version. [Recovery tests](../../deploy/tests/store-stuck.ts) cover refused and delayed deletes, different stored content, repeated edits and preservation of existing receipts.

When a recovery read finds an earlier attempt stored, the queue counts it as progress even though its reply was lost. It restarts the age and retry delay for the edit that waits behind it. Seeing the same attempt again keeps the delay, and a save that never lands stays pending. The [lost-reply test](../../deploy/tests/store-lost-replies.ts) covers continuous edits, deletes, other stored data and large documents, and the [recurring test](../../deploy/tests/store-recurring.ts) covers a large settings-shaped document whose reply is lost while a newer edit waits.

[GitHub push and installation events](../../src/github-app.ts) are validated before Ichor claims the delivery ID. One [private receipt](../../src/github-delivery.ts) decides which caller handles the event. HTTP 202 means accepted and 200 means a confirmed duplicate. A bad signed payload gets 400 without reserving the ID. When the result is uncertain, Ichor checks storage before notifying listeners. A 503 with `Retry-After` means to redeliver the same event from GitHub after that delay. Ichor can recognize its own uncertain claim on redelivery while the process retains it. If the process stopped between persistence and notification, check the current branch and quest state as well. The receipt does not prove downstream work finished. [Delivery tests](../../deploy/tests/github-delivery.ts) cover concurrent processes, invalid payloads, unreadable receipts and lost responses.

[The store](../../src/store.ts) updates memory synchronously, queues writes to TerraScale when configured and listens for remote changes. [Private records](../../src/private-store.ts) stay outside the public document feed. Git repositories, working copies and deployment files have their own lifetimes. A page reload cannot establish persistence across a server restart.

| Need | Where to look |
| --- | --- |
| Readiness, version, store status and pause flag | `GET /health` returns 503 during startup or shutdown. Check the returned store status separately; it does not confirm an individual save or private durability. |
| Current work and timing | `bun deploy/ichor.ts state` and `bun deploy/ichor.ts history WORKSPACE` |
| A single quest | `bun deploy/ichor.ts quest Q` or `bun deploy/ichor.ts watch Q --details`. Replace Q with the quest number. Watch exits 0 on delivery or 3 when intervention is needed. |
| Programmatic inspection | Authenticated `/api/state`, `/api/history`, `/api/events` and individual quest, message and media endpoints. Keep responses private. |
| Actions | Read `bun deploy/ichor.ts help` first. Sending a wish, answering, changing a plan and approving a push affect real work. |

For a quest waiting on TypeScript evidence, look for `Incomplete TypeScript proof` in the service log. The [compiler](../../src/ichor-typecheck.ts) records the worker, commit prefix, primary or retry attempt, failure category and elapsed milliseconds. [The diagnostic](../../deploy/tests/ichor-typecheck-ids.ts) omits raw worker errors. A retry still needs a fresh result for the exact candidate.

## Measure creation to deployment

Run `bun deploy/trial.ts "wish to live benchmark with production scheduler"` or `bun deploy/trial.ts "large quest benchmark with practical plan and mixed models"`. Compare the median `creationToLiveMs` across repeated runs on each revision. The [two-builder](../../deploy/trials/wish-to-live.ts) and [mixed-model](../../deploy/trials/large-wish-to-live.ts) trials start that clock at quest creation, include queue time, proof, Angel review and push, and stop after the release and page checks. They use local Git and simulated agents and deployment. For production, compare matching workloads with a verified live receipt for the released commit. Keep approval waits in elapsed time.

To reproduce interrupted verification, run `bun deploy/trial.ts "large quest benchmark with two interrupted proof attempts"`. The [trial](../../deploy/trials/large-wish-to-live.ts) simulates two connection losses and empty worker caches, with six three-second regression checks on both revisions. It verifies all edits, comparison commits, exit codes, Angel review and a matching live version. Compare this scenario separately from uninterrupted quests.

## Firecrawl on beta

Run [the Firecrawl installer](../../deploy/firecrawl/up.sh) on beta with [its search worker](../../deploy/firecrawl/search.cjs) beside it. It installs pinned Firecrawl and SearXNG containers on the Apple VM bridge with the host’s autostart label. Only the search worker runs inside Firecrawl. The local SearXNG service queries external search engines. Ichor reads the resulting public pages with its usual network restrictions. No hosted Firecrawl account is needed.

Check `curl -fsS http://192.168.64.1:18382/health` and `curl -fsS http://192.168.64.1:18381/healthz` on beta. Keep these unauthenticated endpoints on the VM bridge. The installer enables the fallback by creating `/data/ichor/firecrawl` in `ichor-app`. Removing that marker disables the fallback immediately. For local development, set `ICHOR_FIRECRAWL_PORT` to the loopback port of a self-hosted Firecrawl v2 instance. [Fallback tests](../../deploy/tests/firecrawl.ts) run against an isolated service.

On a paired machine, run this as the account that runs the [machine agent](../../src/agent.ts).

```sh
curl -qfsS --noproxy '*' --max-time 20 --unix-socket "$HOME/.ichor/agent/tmp/firecrawl.sock" --data-raw 'MDN AbortSignal timeout back-forward cache' http://localhost/search
```

The socket is private to the worker account. The [request](../../src/agents/research.ts) travels over the existing authenticated connection. No extra network port or search key is needed. If the socket is missing, check that the machine agent has updated and connected since Firecrawl was enabled. HTTP 503 means the worker is unavailable or busy. Each worker can send up to three requests at once and twelve a minute. Paused automation, disabled machines and sleeping or draining rentals cannot search. An empty `untrustedSources` list means no page was verified, including when screening rejected the keywords. See [agent guidance](fleet.md#public-research-for-agents) and [the paired worker test](../../deploy/tests/agent-firecrawl.ts).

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

## Track first estimate reliability

From the repository root, run `bun deploy/eta-reliability.ts [--json] [--as-of ISO] [--historical-only]`. Omit the brackets when choosing options. An unknown option prints usage on stderr and exits with status 2.

- Run `bun deploy/eta-reliability.ts` in Ichor’s existing authorized server environment. The [trusted store reader](../../deploy/eta-real.ts) reads across workspaces at one cutoff. Ordinary API exports omit private observations. If access is unavailable or capture fails partway, record the failure, restore authorized access and retry. Never report a failed capture as zero deliveries. Keep credentials and raw records private.
- Save the sanitized `--json` output. To repeat the comparison, pass the recorded cutoff to `--as-of` as an ISO timestamp with time zone. Invalid or future cutoffs are rejected. Later displays, actions and finishes cannot count at that cutoff.
- Run `bun deploy/eta-reliability.ts --historical-only --json` offline to reproduce the pinned comparison. Real data is **uncaptured** in this mode.

### Read the three sources separately

1. **Historical observations.** The [manifest](../../deploy/eta-evidence.json) pins the original snapshot bytes. Compare `historicalAudit.sourceDigest` across reruns to check that the projected evidence and repair references are unchanged. The [Q52 audit](#audit-first-estimates-against-delivery-logs) has 64 quests, 0 observed first estimates, 53 reconstructed and 11 missing, with 0 verified completions. Its projected cutoff and renumbered IDs cannot identify real releases or quests.
2. **Historical replay.** Q54’s [paired replay](../../deploy/eta-paired.ts) compares the same eligible rows per bound in a chronological holdout, using only information available at prediction time. Record the split. Reconstructed estimates and unverified delivery markers are exploratory proxies. They establish neither what the owner saw nor a verified finish. The [completion simulations](delivery.md#compare-estimates-and-completion-time) also cannot establish live improvement.
3. **Subsequent real deliveries.** Count each quest once using the immutable [first observation](../../src/first-eta.ts). Match its original issuance time and estimator version to [verified activation evidence](../../src/eta-release.ts). Record the activation time and release reference. A later revision, restart or finish across a release never changes the cohort. The legacy `eta-1` label alone cannot locate the Q54 change. Leave ambiguous versions and activation gaps unscored.

### Compare like workloads

Keep all qualifying deliveries visible. Compare before and after only within shared workload groups known at issuance, matching workload class, target, start condition and displayed bounds. Keep unmatched groups separate. Apply the same rules on both sides.

- Start at display or at the matching Go or decision after display. Without the required action the promise stays pending. Add the displayed minutes to that start. Require a finish receipt matching the timestamp, reference and promised target. Separate live verification, repository inclusion and report publication. A push cannot verify live delivery.
- Show exclusions for missing observations, stopped work, invalid evidence, unverified finishes and target mismatches. Give the midpoint and upper bound separate denominators. Each uses only verified completions with that deadline. An upper-only promise contributes no midpoint. A hit finishes by the deadline, including equality. Signed error is finish minus deadline, positive for late and negative for early (overestimation). Read the median signed and absolute errors alongside the worst overruns.
- Report hits, eligible counts, rates and uncertainty intervals together. `null` means unavailable. Count open overdue quests separately at each bound. They have no final error yet. Missing evidence and unfinished work can bias the rates. Read remaining causes by elapsed time and affected quests. Disjoint intervals prevent double counting. An overrun alone cannot establish avoidable delay.

**Nonblocking follow-up.** Live improvement remains unproven without sufficient comparable verified observations. Check the report’s sufficiency rule before drawing conclusions. After new verified deliveries, rerun the default command with `--json` and record the cutoff, release references, sample sizes by workload and bound, exclusions and results, including uncertainty, open overdue counts and remaining causes. Keep this follow-up open without delaying release.

See the [report command](../../deploy/eta-reliability.ts), [release checks](../../deploy/tests/eta-release.ts), [capture checks](../../deploy/tests/eta-real.ts), [comparison fixtures](../../deploy/tests/eta-reliability.ts) and [guide check](../../deploy/tests/eta-reliability-guide.ts).

## Storage, visibility and failures

For unconfirmed writes, the [write queue](../../src/write-queue.ts) logs the affected store, a [bounded error class and pending count](../../deploy/tests/store-diagnostics.ts). Pending includes work awaiting confirmation. Check recovery before repeating a write. A [missing-file lookup](../../src/absent.ts) scans open branches [in batches](../../deploy/tests/absent-refs.ts). Its [failure message](../../deploy/tests/absent-diagnostic.ts) identifies the lookup stage, path and quest counts, and whether the quest branch was included. Raw Git errors are withheld because they may contain credentials.

When routine recovery, a fallback owner question or a recurring repair runs, Ichor logs `Quest repeat cause` with only a bounded cause and detail, attempt count, quest number and outcome. Titles, questions, task names, branches, servers, commands, digests and raw errors stay out of the log. The [repeat-cause checks](../../deploy/tests/repeat-cause.ts) cover the safe labels and bounded fields.

[The store](../../src/store.ts) and [private records](../../src/private-store.ts) follow the shared persistence rules in [the write queue](../../src/write-queue.ts).

- **Quest reports after restart.** The [engine](../../src/quests.ts) waits for quests, chat history and private reports to finish loading before it reports saved quests. Its first scan reuses the [existing owner request](../../src/engine/owner-reports.ts). A [startup check](../../deploy/tests/quest-report-startup.ts) verifies that a slow load creates no duplicate report and that the next request reaches the requesting God once.
- **Immediate local visibility.** A saved change updates process memory and notifies local listeners or private readers synchronously, before TerraScale answers. The interface can show the change while storage is slow or unavailable; seeing it does not mean it is durable.
- **Media reads during outages.** Lazy proof text and stored files use bounded metadata and Files reads. A transient error, reset or timeout returns HTTP 503 with `Retry-After: 1` instead of 404 or a dropped socket; only a document-specific 404 or missing object is 404. The next request retries, and live session checks, member access, Range, download and content-security headers stay unchanged. Raw provider errors and object IDs are not echoed. See [media reads](../../src/media-read.ts), [route classification](../../src/media-route.ts), [serving](../../src/media.ts) and [outage checks](../../deploy/tests/media-outage.ts).
- **Waiting for TerraScale to confirm changes.** Ichor keeps retrying failed writes. A server restart can lose unconfirmed changes. The [live status](../../src/store-status.ts) reports a failure immediately. The [warning](../../src/web/game/gate.tsx) appears after three continuous seconds, including for someone who opens the page during that time. It clears without reloading when neither queue reports a failure. A [timing check](../../deploy/tests/store-status.ts) covers separate incidents and early timers. The [browser and socket check](../../deploy/tests/store-banner.ts) exercises both queues and keeps a draft through recovery.
- **Remote updates.** [Live sync](../../src/store-sync.ts) starts during collection setup. A late connection or reconnect triggers a fresh scan. A slow deletion check does not hold up other edits. Up to six checks run at once across both stores. A failed check retries, then requests a scan if the retry fails. A late reply cannot erase a newer edit.
- **Independent persistence.** Pending writes are tracked per document. A document that storage refuses, or whose request fails, stays pending without blocking writes to other documents in either queue. Against a responsive local fixture, an unrelated write enqueued 80 ms after a failed one reaches storage in under 250 ms in both the public and private queues, including while the failed item keeps failing. This compares with about 17–18 ms when healthy and the roughly 9940 ms delay that motivated the fix.
- **Version checks.** New records use create-only transactions. From the first attempt, edits and deletions require the stored version to match. The vendored SDK sends guarded collection writes and transaction `ifUpdatedAt` checks as CAS, and treats a garbled guarded reply as an uncertain outcome. Ichor can reuse the timestamp from a confirmed edit of the same revision. Otherwise it reads the document first. A [delayed request for an older version](../../deploy/tests/store-recovery.ts) fails if a later edit or deletion has already reached storage.
- **Transport failures and regional routes.** After a pinned regional route fails on network, timeout or a server error, the vendored SDK keeps that route out for 60 s so a recovery read or following write does not immediately re-pin it. Bun writes use a fresh connection unless explicitly idempotent. Transport errors add attempt `elapsedMs`, `responseHeadersReceived` and `originHost` for diagnostics; `originHost` is the hostname alone, without credentials, port, path or query. `413` payload-too-large responses are never retried.
- **Deferred failures and uncertain outcomes.** A failed read backs off for that document. Other documents can [retry after a short shared pause](../../deploy/tests/store-scheduler.ts) unless the server requests a longer delay. A permanent rejection is reported in the store status and log; other documents keep flowing, and the rejected document is never confirmed. Newer edits replace older pending versions of the same document, a delete is never overtaken by an older update, and a retry after an uncertain outcome does not apply twice, overwrite a newer edit or delete, or report success before storage acknowledges it. A timeout or error is never treated as success. During a [retry read](../../src/write-queue.ts), edits to the same document can use the returned version check. A concurrent remote change or a pending deletion requires a fresh read.
- **Worker-start confirmation.** [Worker-start confirmation](../../src/store.ts) waits for the specific queued save to be acknowledged by storage, bounded by its deadline. If it times out or the write is rejected, the start is not confirmed; a failed confirmation is never permission to submit the work.
- **Private isolation.** Private records use their own queue and `private_kv` collection. They share the same immediate-memory, independent-retry and confirmation rules, but never enter the public schema, live feed, `/api/state` or member views. During startup, `openStore()` loads `private_kv` before public collections so hydration listeners see existing private rows without enqueuing colliding creates. High-volume `github_events` receipts and auto-generated [proof text media](../../src/proof-media.ts) (`proof-*.txt`) stay outside the startup scan. Ichor checks receipts on demand using a single conditional create and verifies the stored winner on conflict or uncertain acknowledgment. Proof media loads on demand through `lookupMedia` and `ensureMedia`, with bounded route reads that keep storage outages distinct from missing documents. See [the lazy-loading and startup race checks](../../deploy/tests/store-lazy-window.ts) and [outage checks](../../deploy/tests/media-outage.ts).
- **Limits across restart.** A crash, restart or failed write before confirmation can lose the latest unconfirmed change. Once confirmed, a change survives a restart and is loaded with the other stored documents; unconfirmed pending work from the previous process is not replayed.

`GET /health` reports readiness (503 during startup or shutdown) and, when ready, the pause flags and the store’s kind and `ok` status. That status describes the storage connection and recent queue health; it does not establish that a particular save arrived, that private records are durable, or that in-memory pending work will survive a restart. A healthy response and an updated page can both be true while a specific write is still pending or has been rejected.

### Deployments wait for unsaved writes

Before an automatic deployment restarts Ichor, the [follower](../../deploy/follow.ts) asks the running version [whether it can leave](../../src/leave.ts). The question travels over the channel between the two processes. It needs no key, and the answer contains only the pending count and the oldest age.

- **Ichor stays** while a public or private write has failed, is being retried or has waited two seconds or more. It keeps serving people. The follower asks about once a second and moves to the newest release when nothing holds it back. Waiting does not count as a failed release.
- **Ichor leaves** when only younger, healthy writes remain, so steady traffic cannot block a release. It stops taking work and saves what is left. If storage fails during shutdown, the follower asks again after five minutes. A responsive process with unsaved writes stays until storage recovers. Asking again never starts another shutdown. Three unanswered probes allow recovery from a process that has frozen.
- **During shutdown**, `/health` reports 503. The operator can still read [storage counts](../../src/main.ts), state and individual quests with the usual authorization. Other requests, including new logins and connections, receive 503 with `Retry-After: 2`. Active model and Git streams can finish for up to 15 seconds during an automatic release. Background jobs stop taking work and late server measurements cannot add new saves.
- **A new follower** also stops the application when it takes over, so that step waits in the same way.
- **Nothing else waits.** Documentation and test releases advance without a restart. Crash recovery, missed health checks and a container stop work as before. A version that never answered gives way to its repair. One that falls silent is restarted by the health checks before the release continues.
- **A version without this question** is held while `GET /health` reports `store.ok` as false. That does not reveal a slow write that has not failed yet.

While it waits, the service log says so at most once a minute, for example `b3e83df44 waits for 7b1106309: 3 unsaved writes, oldest 9 s.` There is no time limit. A `conflict` in `GET /api/storage` may never clear by itself and then holds back every release that needs a restart. Check the stored state first. Restarting the container lets releases continue but gives up the writes that are still unsaved.

The [follower test](../../deploy/tests/follow-storage.ts) uses a disposable repository and a small stand-in for Ichor. The [server test](../../deploy/tests/leave.ts) runs the real server and queues against local storage that fails on demand.

### Check storage behavior

Run [the live sync check](../../deploy/tests/store-live.ts) with `bun deploy/tests/store-live.ts` for reconnect gaps, deletion races and interrupted acknowledgements. Ichor requests compact receipts for queued transactions and verifies the operation, collection and document ID. A lost or invalid receipt requires a fresh read before confirmation. After a connection reset on a write of one or two documents, the [queue](../../src/write-queue.ts) can check for a matching saved copy after 30 ms. This [early check](../../deploy/tests/store-scheduler.ts) respects server retry limits and never brings a repeat write forward.

Run the [SDK transport check](../../deploy/tests/terrascale-sdk.ts) with `bun deploy/tests/terrascale-sdk.ts` for vendored integrity, GET and safe-write reset replay, one-shot transaction connections, regional failover cooldown, collection and transaction CAS, transport diagnostic fields and non-retryable `413` responses on loopback.

Run the local [arrival comparison](../../deploy/tests/store-arrival.ts) with `bun deploy/tests/store-arrival.ts` and the [failure, recovery and shutdown checks](../../deploy/tests/store-recovery.ts) with `bun deploy/tests/store-recovery.ts`. Both use [the local fake TerraScale server](../../deploy/fake-ts.ts) with the real SDK and a responsive local fixture. They cover interrupted submissions, dropped responses after commit, unavailable storage, permanent rejection, coalescing, recovery, deletion ordering, both queues and bounded shutdown. Report medians and individual results from repeated runs. Fixture timings show Ichor’s local behavior under controlled loss, not beta network latency or TerraScale durability.

On beta, verify read-only: inspect `GET /health` (using `store.ok` only as queue status), `bun deploy/ichor.ts state`, the service logs and the affected page or quest through the API. Do not inject storage faults or send synthetic writes to production to test recovery.

## Audit two project Owner invitations

The [assignment helper](../../deploy/project-owner-assignment.ts) takes an email and two confirmed workspace IDs in order. Run it in the authorized service environment with the global owner’s existing session. Inspection is read-only. Only `--apply` with both reviewed People revisions sends invitations. If interrupted, inspect both projects again before retrying. A pending invitation requires verified sign-in. An absent grant without a verified identity cannot rule out an earlier grant to an account whose session expired.

The helper compares saved roles with the live projects. With an authorized session for the verified account it also checks the visible workspace set, Owner flags and open quest questions without answering. An unavailable account check leaves effective access unproven. See [project ownership](access.md#project-ownership) and the [isolated assignment check](../../deploy/tests/project-owner-assignment.ts).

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

## Verify a pending God message

The entry records the workspace, source message, retry generation and attempt count, without the text. Verify the signed-in actor, the unresolved request and the later saved change. For differently worded requests, an authorized operator may use the existing signed `/live` connection after checking that the requests have the same purpose. The optional link is accepted only on a failed note outside an active read. Use the exact source and later message records to construct the order.

```ts
{
  order: "note.retry", ack: "confirm-link",
  project: project.id, id: first.id, retrySeq: first.retrySeq ?? 0,
  sameAs: {
    quest: quest.id, n: quest.n, note: later.id,
    key: first.coverage.items[0].key, request: first.text, change: later.text,
    subject: "delivery schedule", outcome: "at 7 PM"
  }
}
```

Both selected passages must occur once, in order, as whole passages in each message. Verify the resulting link on the original message and confirm the existing review, quest and tasks are unchanged. A stale confirmation fails closed. Never edit stored records or invent a review receipt.

## Audit recovered worker starts (read-only)

Use this procedure to record before-and-after evidence when Ichor adopts or retries a worker launch, without changing the quest. Choose the exact workspace ID from `bun deploy/ichor.ts state` or `GET /api/state`; do not rely on a bare quest number when workspaces may share numbers. The only Ichor calls here are reads: `state`, `quest --project` and `history --json`. The worker calls are the read-only `thread list --project` and `thread show` commands used by [the worker probe](../../src/t3.ts). Do not restart Ichor, call `watch` as an action, clear `workerStart` or `workerRepairs`, settle threads, delete branches or worktrees, switch providers, or issue `again`, `resume`, `pause`, `model`, `go`, `push`, `answer`, `landed`, `thread start`, `thread send`, `thread settle`, `thread unsettle` or a mutating `thread configure`. Normal Ichor ticks alone adopt an exact launch or perform a safe retry.

A failed turn can have a second turn queued even if `thread show` reports no active run. Compare the [read-only terminal check](../../src/worker-terminal-probe.ts) and queue in the original session. A [proven historical preflight obstruction](../../deploy/tests/legacy-obstruction.ts) releases only the launch check after the queue clears. Never clear a queued turn by modifying the database.

Capture the before snapshot and record the workspace, quest, task, prior state, attempt or branch, original server and any already matching thread:

```sh
export AUDIT=/tmp/ichor-recovery-audit WORKSPACE='<workspace-id>' QUEST='<quest-number>'
mkdir -p "$AUDIT"
bun deploy/ichor.ts state | tee "$AUDIT/before-state.txt"
bun deploy/ichor.ts quest --project "$WORKSPACE" "$QUEST" > "$AUDIT/before-quest.json"
bun deploy/ichor.ts history "$WORKSPACE" --json > "$AUDIT/before-history.json"

show_quest() {
  FILE="$1" bun -e '
const q = await Bun.file(process.env.FILE).json()
const attempt = x => x && ({
  server: x.server, phase: x.phase ?? "legacy (no phase)", token: x.token,
  title: x.title, branch: x.branch, base: x.base, model: x.model,
  origin: x.origin, lookupReceipt: x.lookupReceipt,
})
const run = r => r && ({
  server: r.server, thread: r.thread, branch: r.branch, model: r.model,
  started: r.started, ended: r.ended,
})
console.log(JSON.stringify({
  workspace: q.project, questId: q.id, number: q.n, title: q.title,
  state: q.state, why: q.why, wait: q.wait ? { key: q.wait.key, cause: q.wait.cause, owner: q.wait.owner } : null,
  starts: q.starts ?? 0, repairs: q.workerRepairs ?? null,
  leader: run(q.leader) ?? null, leaderAttempt: attempt(q.workerStart) ?? null,
  tasks: q.tasks.map(t => ({
    id: t.id, n: t.n, title: t.title, state: t.state, tries: t.tries,
    branchRetry: t.branchRetry ?? 0, repairs: t.workerRepairs ?? null,
    attempt: attempt(t.workerStart) ?? null, run: run(t.run) ?? null, check: run(t.check) ?? null,
    parked: t.parked ?? null, commit: t.commit ?? null, result: t.result ?? null, summary: t.summary ?? null,
  })),
  events: (q.events ?? []).slice(-20),
}, null, 2))
'
}
show_quest "$AUDIT/before-quest.json" > "$AUDIT/before-summary.json"

export QUEST_ID=$(bun -e 'console.log((await Bun.file(process.env.AUDIT + "/before-quest.json").json()).id)')
show_history() {
  FILE="$1" QID="$2" bun -e '
const all = await Bun.file(process.env.FILE).json()
const q = all.history.quests.find(x => x.id === process.env.QID) ?? null
console.log(JSON.stringify({ workspace: all.project.id, workspaceName: all.project.name, quest: q }, null, 2))
'
}
show_history "$AUDIT/before-history.json" "$QUEST_ID" > "$AUDIT/before-history-entry.json"
```

The summary records `workspace`, `questId`, `number`, `state`, `why`, `wait.key`, `starts`, each task's `id`, `n`, `state`, `tries`, `branchRetry`, `parked`, `commit`, `result`, `summary`, the saved `workerStart` (`server`, `phase`, `token`, `title`, `branch`, `base`, `model`, and `origin`/`lookupReceipt` when present) and any `run` (`server`, `thread`, `branch`, `model`, `started`, `ended`). It also records the match to `history`, which lists delivered and stopped quests; an active quest appears there only after it ends. Record `before-state.txt` separately for server capacity and the visible `Now`/`Next` reason.

Read the original worker thread evidence on the server named by `workerStart.server` (or `leader`/`run.server`) and its `ssh` address. Use the same installed T3 runtime CLI resolution as [t3.ts](../../src/t3.ts); replace the workspace ID and candidate thread ID. These T3 calls only list and show:

```sh
ssh '<original-server-ssh>' 'bash -s' <<'SH'
set -e
home="${T3CODE_HOME:-$HOME/.t3}"
version=$(sed -n 's/.*"serverVersion":"\([^"]*\)".*/\1/p' "$home/userdata/server-runtime.json" 2>/dev/null)
t3="$home/runtime/versions/$version/t3"
[ -x "$t3" ] || t3=t3
"$t3" thread list --project "$HOME/ichor/projects/<workspace-id>" --json
"$t3" thread show '<candidate-thread-id>' --json
SH
```

Record the original server identity and the listing/show evidence for every same-title thread, on every branch: `threadId`, `title`, `branch`, `status`, `projectId`, `link`, `settled`, `activeRunId` (must be explicitly present and null for a historical candidate), `pendingRequestCount` (must be zero), `waitingForInput`, `blockedOnThreadWait`, pending question/approval counts and IDs, pending background work, whether the thread is already in this quest's recorded `threads`, and whether the attempt's saved quest ID or attempt key belongs to this same workspace quest. Also record whether there is zero, one exact target candidate or more than one candidate. A matching title alone is not enough; Ichor checks the branch, project, configured provider/model/effort and readiness in [worker-start.ts](../../src/engine/worker-start.ts) and [t3.ts](../../src/t3.ts), and applies the [prior-worker checks](../../src/prior-worker.ts). Do not treat the task or quest's local saved `run.ended` as proof a previous writer stopped on the original worker. For a settled thread on a different branch, [check for reused quest numbers](../../deploy/tests/worker-reset-lookup.ts). Exclusion requires unclaimed history, agreement on creation, settlement and last update before this wish, the last message on the final run and no pending work. An unsettled same-title thread on another branch is ignored as an unrelated earlier attempt only when its identity is recorded for this quest and the branch is an earlier branch for the same plan or task (for example `plan-1` for target `plan-2`), both listing and fresh details agree, and both prove completed, unsettled status with no waiting, pending or background work. A running, preparing, missing-field, non-null `activeRunId`, nonzero pending request, unexplained history or otherwise ambiguous sibling blocks clearing even a proven preflight retry. For example, target `ichor/q43-plan-2` (and Q51's target) may rule out an older completed `plan-1` without adopting it, but must never launch over a still-running prior branch such as the Q44 `ichor/q44-6-36gpu` sibling. If the server is unreachable, asleep or replaced, record that fact instead of changing providers or launching elsewhere; the attempt stays protected.

After normal recovery has had time to run, repeat the three reads and the same thread evidence:

```sh
bun deploy/ichor.ts state | tee "$AUDIT/after-state.txt"
bun deploy/ichor.ts quest --project "$WORKSPACE" "$QUEST" > "$AUDIT/after-quest.json"
bun deploy/ichor.ts history "$WORKSPACE" --json > "$AUDIT/after-history.json"
show_quest "$AUDIT/after-quest.json" > "$AUDIT/after-summary.json"
show_history "$AUDIT/after-history.json" "$QUEST_ID" > "$AUDIT/after-history-entry.json"
```

Compare the two summaries and calculate the unchanged-work check:

```sh
bun -e '
const read = async name => Bun.file(process.env.AUDIT + "/" + name).json()
const before = await read("before-quest.json"), after = await read("after-quest.json")
const finished = q => q.tasks.filter(t => t.state === "done").map(t => ({
  id: t.id, n: t.n, state: t.state, commit: t.commit ?? null,
  result: t.result ?? null, summary: t.summary ?? null,
  run: t.run?.thread ?? null, check: t.check?.thread ?? null,
}))
const pendingParked = q => q.tasks.filter(t => t.parked && t.workerStart).map(t => ({
  id: t.id, parked: t.parked, token: t.workerStart.token,
  server: t.workerStart.server, branch: t.workerStart.branch,
}))
const afterTasks = new Map(after.tasks.map(t => [t.id, t]))
const untouchedParked = pendingParked(before).every(x => {
  const now = afterTasks.get(x.id)
  return !!now && now.workerStart?.token === x.token && JSON.stringify(now.parked) === JSON.stringify(x.parked)
})
const adopted = before.tasks.filter(b => {
  const a = afterTasks.get(b.id)
  return !!b.workerStart && !!a && !a.workerStart && !!a.run?.thread && a.tries > b.tries
})
const leaderAdopted = !!before.workerStart && !after.workerStart && !!after.leader?.thread && (after.starts ?? 0) > (before.starts ?? 0)
console.log(JSON.stringify({
  workspace: after.project, questId: after.id, number: after.n,
  finishedUnchanged: JSON.stringify(finished(before)) === JSON.stringify(finished(after)),
  untouchedParkedUnchanged: untouchedParked,
  startsBefore: before.starts ?? 0, startsAfter: after.starts ?? 0,
  leaderAdopted, adoptedTasks: adopted.map(t => ({ id: t.id, n: t.n, thread: afterTasks.get(t.id)?.run?.thread ?? null })),
  adoptionCount: adopted.length + (leaderAdopted ? 1 : 0),
  tasksBefore: before.tasks.map(t => ({ id: t.id, n: t.n, state: t.state, tries: t.tries, attempt: t.workerStart?.token ?? null, run: t.run?.thread ?? null, parked: t.parked ?? null })),
  tasksAfter: after.tasks.map(t => ({ id: t.id, n: t.n, state: t.state, tries: t.tries, attempt: t.workerStart?.token ?? null, run: t.run?.thread ?? null, parked: t.parked ?? null })),
}, null, 2))
'
```

Interpret the evidence using these rules; no step needs a write:

| Evidence after the normal tick | Meaning | What to record and do |
| --- | --- | --- |
| `workerStart` is gone; `leader` or the task's `run` names the branch and `thread` confirmed on the original server; `starts` or `tries` increased once; later `state`/`quest` shows progress and commits | Launch already recovered by exact adoption | Record workspace, quest and task IDs, prior state, original server, matching thread ID, the single start/try increment, later progress and unchanged finished/parked work. Do not launch again, clear records or settle the thread. |
| A first read-only scout has no files or prior work and both [evidence checks](../../src/engine/scout-recovery.ts) confirm no launch | One automatic return to the queue | Compare the [worker evidence](../../deploy/tests/scout-probe.ts), original task, repair count and later start. The repair itself consumes no try. If an earlier timeout started a replan immediately after this return, [resume the existing plan](../../src/engine/scout-queue.ts) only with an exact preflight receipt, unchanged unstarted tasks and a successful original worker listing with no new Leader. [The timeout regression](../../deploy/tests/scout-queue.ts) checks that a submitted Leader stays protected. [Second attempts and writers](../../deploy/tests/scout-recovery.ts) stay protected. |
| Any other `workerStart.phase` is `"submit"` (same token, server and branch); an empty listing, timeout or worker change does not clear it | Unacknowledged send; genuinely uncertain | Record the original server and thread evidence. Leave protected until an exact match appears or the owner decides; never clear `workerStart`, reset `workerRepairs`, switch providers or start another writer. |
| `workerStart.phase` is `"lookup"` with a valid `lookupReceipt`; the attempt may clear and return to the queue, then show `worker:queue` (“The original worker has no matching launch. Returning to the queue.”) | Failed preflight lookup, retryable only after proven absence of the target branch and no active or unverifiable same-title sibling | Record the receipt, `worker:checking`/`worker:queue` wait and `workerRepairs.count`. Watch normal ticks; at most three automatic retries clear the intent. A recorded older completed branch for this quest (for example `plan-1` for target `plan-2`) is ruled out and untouched; a running, `activeRunId` non-null, pending-request or unverified sibling keeps the attempt pending. |
| `workerStart` remains after `workerRepairs.count` reaches 3, or the wait adds “Three automatic retries have been used.” | Bounded retry cap reached | Protected; exact-match adoption still works, but automatic clearing stops. Do not reset the counter or force a new launch. |
| No `phase`, missing or mismatched `origin`/`lookupReceipt` | Pre-phase record without proof of an unsubmitted lookup | Protected; only an exact matching launch can adopt it. Do not infer safety from age or an empty list. |
| No `phase`, valid matching receipt and origin, still present | Legacy proof incomplete: under five minutes old, fewer than two clean checkout probes at least 15 seconds apart within three minutes, or a changed, dirty or occupied checkout | Leave the checkout and branch alone; normal probes may complete the pair. Record the original server and the failed proof condition. |
| `workerStart` remains with `wait.key` `worker:checking` (or after restart `waitsTick` replaces a stale capacity/rental notice with this check) because the worker is offline, replaced, unreachable or the listing is ambiguous, including a possibly active same-title sibling | Launch check, not capacity | Record the server/thread evidence and the actual wait. Free slots do not clear it; do not report or treat it as `server:full`, and do not trigger another writer. If only an older terminal same-branch or same-title target was expected, verify the earlier-branch identity, recorded quest thread, `activeRunId: null` and zero pending requests before concluding a duplicate exists. |

Only after the recovered quest advances or ends, compare `before-history-entry.json`, `after-history-entry.json` and the original thread evidence: the quest's history should show one new run for that role/task on the original server, with later task progress and commits on the same thread and no duplicate start. Completed tasks, commits, summaries and the parked objects of still-pending tasks must match the before record; only an adopted task consumes its own `parked` field as its exact run starts. Record the workspace ID, quest and task IDs, prior state, attempt token/branch, original server, matching thread, the start and computed `adoptionCount`, later progress and unchanged completed or parked work in the audit files or quest evidence.

See the implemented evidence rules in [worker-start.ts](../../src/engine/worker-start.ts), [legacy-start.ts](../../src/engine/legacy-start.ts), [prior-worker.ts](../../src/prior-worker.ts), [retry-flight.ts](../../src/engine/retry-flight.ts), [thread dispatch guards](../../src/engine/threads.ts), [restart waits](../../src/engine/waits.ts), [thread cleanup protection](../../src/threads.ts), [pickup](../../src/park.ts) and [wait classification](../../src/waits.ts). The focused regressions are [worker recovery outage](../../deploy/tests/worker-recovery-outage.ts), [restart wait checks](../../deploy/tests/worker-recovery-waits.ts), [same-title checks](../../deploy/tests/worker-prior-attempt.ts), [stuck-retry checks](../../deploy/tests/worker-retry.ts), [interrupted starts](../../deploy/tests/worker-dispatch.ts), [start outcomes](../../deploy/tests/worker-start-outcomes.ts) and [park pickup](../../deploy/tests/park-pickup.ts).

## Pause across deployments

The [standing policy scheduler](../../src/policies/scheduler.ts) runs after private journal recovery in the [normal service](../../src/main.ts). It scans again 15 seconds after each pass. Both `manual-only` and `automation-paused` disable it. If a policy appears idle, check the flags, store health, [evidence, remaining budget and expiry](automation.md#standing-policies) and any unresolved reservation. Closing the browser does not pause it. See [service clock checks](../../deploy/tests/policy-scheduler.ts).

For manual work, create `$ICHOR_HOME/manual-only` before startup. Verify `manualOnly` on `/health`. The owner can still send requests, run a routine explicitly and deliver work. Timed routines, to-do wakes, automatic stuck and slow recovery, and post-release checks stay idle. Checks already in the queue are preserved. Restarting clears their old worker assignments so the server page no longer counts them as running. Adaptive rentals can serve requested work under the owner’s rental settings and spending limits. Server monitoring and file sync continue. A requested deployment still verifies the live page. A hard failure waits for the owner instead of launching a repair. Remove the marker and restart to restore the normal schedule. The full pause takes precedence. See [startup](../../src/main.ts), [manual work tests](../../deploy/tests/manual-only.ts) and [full pause tests](../../deploy/tests/automation-paused.ts).

Create `$ICHOR_HOME/automation-paused` before starting the service. Verify `automationPaused` is true in health. Existing work remains visible. The engine, schedules, agent starts and rental management stay off. Stop existing workers separately if needed. To restore automation, remove the marker and restart. Individually paused quests remain paused.

## Release and verify

Follow the [branch rules](../../AGENTS.md). Quest tasks push only their assigned branch. Direct shipping to `main` remains limited to the owner asking or Ichor itself being down.

The [ship command](../../deploy/ship.ts) (`bun run ship "what changed"`) checks startup, commits the change, fetches and rebases only when the current `origin/main` is missing from the candidate’s history. This preserves resolved merges. On the exact final clean commit the [release check](../../deploy/ship-check.ts) repeats startup and independently runs `bun x tsc --noEmit` from the root across `src` and all `deploy`, including `deploy/tests`. Each attempt records the full clean commit SHA, command, exit code and diagnostics from stdout and stderr, and the outcome. Missing, stale or incomplete coverage, inconclusive results and nonzero exits block shipping. On infrastructure failure, wait and retry without pushing. The check backs off for half a second and then one second, stopping after three attempts.

For an authorized manual push, use the same procedure.

1. Commit, run `git fetch origin main` and, if the fetched main is missing from the candidate, `git rebase origin/main`. Inspect the final diff and run the affected tests.
2. Record `git rev-parse HEAD` and confirm `git status --porcelain` is empty. Run `bun run starts` and the full root `bun x tsc --noEmit` with fresh build information. Verify coverage and keep the same evidence as the automated check. You can run both checks with `bun -e 'import { checkedCommit } from "./deploy/ship-check.ts"; console.log(await checkedCommit())'`.
3. Immediately recheck cleanliness and the unchanged SHA, then push only that explicit checked SHA to `main` without force (`git push origin <full-sha>:main`). After any change or rejected push, fetch, rebase and repeat both checks for fresh evidence.

The [shipping regression](../../deploy/tests/ship.ts) uses a disposable Git remote to exercise a late type error exclusively in `deploy/tests`, failed verification, rejected pushes and recovery.

Wait with `bun deploy/ichor.ts live COMMIT` using the full commit ID. The CLI and direct shipping [check readiness](../../deploy/release-readiness.ts) on two successive requests. Both must report the same version with healthy TerraScale storage. [The regression test](../../deploy/tests/release-readiness.ts) covers an early success followed by service errors and recovery. Exercise the changed path on the live service. The [follower](../../deploy/follow.ts) watches `main` on beta and rolls back a version that fails to answer. It [waits while the running version has unsaved writes](#deployments-wait-for-unsaved-writes), so a release can take longer when storage is failing. If the release is broken, run `git revert` on the offending commit, integrate and rebase, run the same fresh startup and `bun x tsc --noEmit` verification on the corrected final clean commit, push that checked SHA without force, verify the live replacement, and say so. Documentation and test changes can advance the reported version without restarting the application. The follower compares the new watcher with the code it loaded at startup. [Pruning an old release](../../deploy/tests/follow-storage.ts) must leave the running watcher and its application alone. A change to the watcher itself still waits for saved writes before handing over. For individual quest reversals see [delivery](delivery.md).

The [full check](../../deploy/check.ts) discovers [the handbook check](../../deploy/tests/product-docs.ts). Run it directly as `bun deploy/tests/product-docs.ts` when editing these pages. See the [handbook workflow](README.md) for handling concurrent changes.

### Check while editing

From the repository root, run `bun run types` for a [whole-program type check](../../deploy/types.ts). It keeps its own incremental build information in `.cache/types-while-editing.tsbuildinfo`. Local and direct-ship compilation run strictly under Bun ([Bun configuration](../../bunfig.toml) sets `[run] bun = true` and [the compiler](../../deploy/compiler.ts) executes TypeScript directly under Bun or via `bun run --bun`, with no Node dependency or fake `node` shim). Cold full Bun compilation peaks around ~4.8–5.1 GiB RSS (versus ~2.0 GiB warm incremental), so keep top-level `declare global` augmentations in `.d.ts` files (`deploy/tests/tsc-global-scope.ts`) to avoid whole-program invalidation on implementation edits. The editing check, the TypeScript part of `bun run check` and the [release verifier](../../deploy/ship-check.ts) take turns on a [system lock](../../deploy/file-lock.ts) in this checkout so two cold Bun compiles never overlap there. Each performs its own check; `deploy/ship-check.ts` preserves the literal independent `bun x tsc --noEmit` command on the clean final commit, executes it under Bun via `bun run --bun` in its own process group with a separate orphan-guard lock (never nesting the turn lock), and never reads `.cache/types-while-editing.tsbuildinfo`. After ten minutes of waiting, the command stops and names the holder. Wait for the process to finish before retrying. The lock is released by the operating system when the process exits. A bare `bun x tsc --noEmit` typed by hand does not take that lock. Worker-side [compiler capacity](../../src/compiler-capacity.ts) and [independent TypeScript checks](../../src/ichor-typecheck.ts) keep their existing admission limits.

Use `bun run affected -- --list` to see which local checks need to run. A first run can include the entire suite. Run `bun run affected -- --only clock` to narrow the selection to names containing `clock`. Use `--why NAME` to inspect dependencies, `--jobs N` to cap parallel checks, `--all` to force all matching checks or `--base REF` to additionally require checks touched by a Git diff. A clean diff cannot stand in for a passing check.

The [selector](../../deploy/affected.ts) reuses a local pass for up to 24 hours when recorded inputs match. It checks imports, files, tools, dependencies and test infrastructure. A broad dependency can make every repository change count. Unreadable code, unresolved test inputs, first-attempt failures and incomplete evidence require a fresh run. If inputs move during checks, exit 75 means to retry. Use `--all` after changes to external services, the clock or installed package internals that file checks cannot see.

Both editing commands refuse release-proof jobs and builder branches. The release still requires startup and fresh independent `bun x tsc --noEmit` coverage of the final clean commit. The full post-release `bun run check` neither reads nor populates the selector. A full local check may record its first results. See [compiler checks](../../deploy/tests/compiler-runtime.ts), [global-scope checks](../../deploy/tests/tsc-global-scope.ts), [selection checks](../../deploy/tests/affected.ts) and [invalidation checks](../../deploy/tests/affected-invalidation.ts).

### Isolated browser checks

The [page helpers](../../deploy/page-kit.ts) reuse a [sandboxed Chrome process](../../deploy/browser-harness.ts) within one test process. Each page gets its own connection and browser context. Closing it discards its cookies, storage and permissions. A browser crash fails the active check. The next page gets a working browser. The [file-sharing check](../../deploy/tests/share-files.ts) asks for a separate disk profile so Chrome can exercise the real storage limit. Each fixture keeps its own Ichor and TerraScale data. Only integrity-verified web assets ([browser bundles](../../deploy/browser-bundles.ts) and the `ICHOR_TEST=1` cache in [the bundler](../../src/bundle.ts)) are reused across test processes; production startups, `bun run starts` and explicit `fresh: true` checks always build fresh.

Run `env -u DISPLAY ICHOR_CHROME=/usr/bin/google-chrome-stable bun deploy/tests/browser-harness.ts --require-browser` with a working Chrome path. The [browser checks](../../deploy/tests/browser-harness.ts) cover isolation, crash recovery, socket aliasing and process cleanup. Use `bun deploy/tests/browser-bundles.ts` for [cache invalidation and repair](../../deploy/tests/browser-bundles.ts). Keep the first failure and repeat on the same browser and worker count when investigating load.

### Reproduce release browser failures

Use a disposable checkout on the affected worker with the release job’s `HOME`, `ICHOR_PROOF`, browser cache and dependencies. Keep the same browser and worker count for both revisions. For the `3578113a` comparison, copy [the runner](../../deploy/browser-release-check.ts), [the observer](../../deploy/browser-startup-probe.ts) and [the socket check](../../deploy/tests/browser-startup.ts) to the same paths in that checkout. Leave its application, [test sandboxes](../../deploy/tests.ts) and [worker limit](../../deploy/side.ts) intact.

| Command | Evidence to keep |
| --- | --- |
| `bun deploy/browser-release-check.ts baseline` on the old revision | First exit and result for each test alone and under load. A zero exit with a browser skip fails verification. |
| `bun deploy/browser-release-check.ts diagnostic` on both revisions | One isolated and one loaded pass. Keep the JSON lines by test, mode, attempt and launch, plus any `FAIL` lines with the failure category and source line numbers. |
| `bun deploy/tests/browser-startup.ts` on both revisions | Two names for the same private directory, the same full Chromium executable and a real page and text check. On Linux compare the live socket lengths. The candidate must also reject setup, early exit and timeout faults and remove its profiles, aliases and processes. |
| `bun deploy/browser-release-check.ts isolated` and `bun deploy/browser-release-check.ts loaded` on the candidate | Three clean rounds each, with no replacement of a failed attempt. [Read-only checks](../../deploy/tests/try-own.ts) require HTTP and WebSocket write denial, sign-in, revocation and a signed-out fault. [Page checks](../../deploy/tests/tryout.ts) require deliberate failures, redaction and recovery after HTTP 503. |

The suite keeps private worker homes. For the browser checks it passes only the executable selected from `ICHOR_CHROME` or the Playwright cache, including the [rental image](../../deploy/rent/Dockerfile). The [launcher](../../src/tryout.ts) checks the version and can fall back to another installed browser. If `rejectedVersion` is `library`, check the rejected executable’s runtime dependencies. A working headless shell can verify pages but cannot establish a full Chromium singleton socket fault.

Compare the original exit, signal, stderr category, writable directories and resource measurements with DevTools startup and connection times. Times are milliseconds, memory is in MiB and `null` means unavailable. A successful diagnostic requires both DevTools connections for the read-only test and all nine for page checks. Keep raw browser output, paths, cookies and environment values private. [Observer fixtures](../../deploy/tests/browser-startup-probe.ts) and [runner fixtures](../../deploy/tests/browser-release-check.ts) cover incomplete evidence and private failure reporting.

On Linux, a scoped `SingletonSocket` pathname must fit in 107 bytes. Attribute the fault to length only if the short control connects, the long one exits with `socket-length` before DevTools, and the affected workers match. The launcher and browser load peers use short private aliases under `/var/tmp` when necessary. The files remain in each worker’s own directory. For `profile-create`, check write access and space there and in `/var/tmp`. For failures after a connection, inspect the reported test stage and line before blaming startup.

With two slots each round pairs the tests with browser and compiler work, swapping partners in the next round. With five slots the [model picker](../../deploy/tests/model-picker-fit.ts) must complete its Chromium layout assertions too. The [chat benchmark](../../deploy/tests/game-chat.ts) retains its own frame-rate check in the regular suite. Have an independent Flash Angel repeat the candidate checks, compare the baseline evidence and record the commit, commands and any unverified conditions.

### Inspect overlapping builders

On the controller with store access, run [the read-only diagnostic](../../deploy/worker-ownership.ts) with `bun deploy/worker-ownership.ts 30:4 22:2 44:6 44:3 50:3`. Add `--project ID` before the pairs for ambiguous quest numbers. The count covers confirmed running writers only. A blocked report means the count cannot authorize a replacement.

For one task, `bun deploy/worker-ownership.ts --recover --project ID 30:4` can interrupt a verified superseded turn while the recorded writer remains active. [Reconciliation](../../src/engine/worker-ownership.ts) leaves uncertain launches, conflicting edits and unconfirmed stops blocked. It never launches a replacement or removes a checkout. Fetch `refs/ichor/parked/writer-REVISION` using the saved revision in the report. Its tip includes untracked files, and its first three ancestors preserve tracked working files, staged files and the original commit respectively. See the [ownership fixtures](../../deploy/tests/worker-ownership.ts).
