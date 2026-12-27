# Quest lifecycle

[Handbook](README.md) · [Actions and permissions](reference.md)

## Read the quest

Each [new quest](../../src/engine/orders.ts) gets the next local quest number in its own workspace, starting at Q1 for a new workspace. [Numbering](../../src/quest-numbers.ts) continues each existing workspace from its own highest assigned number, including archived workspaces. Removing or permanently deleting a quest [keeps its number reserved](../../deploy/tests/quest-numbers.ts) in that workspace, even after a restart, so gaps on a board are expected. Follow-ups get a fresh local number in the same workspace.

Every quest also has a stable [global quest ID](../../src/quest-id.ts): new quests receive a canonical uppercase TerraScale ULID, while earlier quests keep their legacy IDs. Numbers and IDs are not renumbered or migrated, and existing quest history, references and links remain intact. Because two workspaces can both have a Q1, identify a quest unambiguously with its workspace link, `ichor quest --project Demo Q1`, or its exact full ID with `ichor quest FULL_ID`. The [quest resolver](../../src/quest-ref.ts), [CLI and API checks](../../deploy/tests/quest-project-cli.ts) and [two-workspace API checks](../../deploy/tests/quest-project-api.ts) preserve exact ID case, reject wrong-case or wrong-workspace IDs without cross-workspace fallback, report ambiguity when a bare number matches several workspaces, and keep existing access checks. [Numbering checks](../../deploy/tests/quest-numbers.ts) cover local sequences, follow-ups, archives, reservations and restarts; [address checks](../../deploy/tests/address.ts) cover address translation, task changes links and old bookmarks.

Start with the status sentence. It tells you what is happening, what comes next and whether anyone needs to act. The saved state describes the stage. A wait inside a stage, such as a busy server, has its own reason.

At the top of the quest page, the [Quest summary](../../src/web/game/quest/summary.tsx) shows a concise plain-language overview from the [summary builder](../../src/web/game/quest/summary.ts). It updates automatically as the quest, tasks, questions, proof and connection change, without waiting for a reload:

- **Original wish and amendments.** It keeps the original request and adds the latest request update, such as `Request updated · …`, beside the current plan or result. Earlier amendments and full history stay in **Details**.
- **Completed versus verified.** A finished task or a progress count such as `1 of 1 tasks done` is not proof. The proof line says `1 of 1 verified.` only when every required check is verified. Otherwise it reports `Proof incomplete.`, `New checks needed.`, `Checks pending.`, `A check failed.`, `Pictures available.`, `No checks recorded.`, or `Changes removed.` after a take-back. Open **Proof** for the checks, results and images.
- **Progress, blocker, remaining work and next step.** The summary names the current stage or task progress, the open blocker, what is left and the next action. A required fix names the problem; awaiting approval says `Plan approval needed.` or `Release approval needed.`; a question, pause, stuck task or delivered follow-up says what is needed. When someone else must act, it says `Waiting for the owner.`; otherwise a wait says work continues when the wait ends.
- **Disconnected or missing information.** Without a live connection, progress starts with `Last known` and the next step says `Reconnect for the latest update.` Restricted or guest views hide private request, amendment, question and result prose. Missing fields are omitted, and technical, secret or command-output text is never turned into a summary line.

The summary is a short preview, not the evidence. Where your permissions show them, open **Proof** for verification details, **Changes** for the diff and expand **Details** for the plan, tasks, timeline and full reasons. The [summary model check](../../deploy/tests/quest-summary.ts) covers the words produced across states, evidence, recovery, restrictions and disconnection, and the [summary card check](../../deploy/tests/quest-summary-page.ts) covers the visible summary.

The [stage strip](../../src/web/game/quest/journey.tsx) shows the current step and estimated progress. When a timeline is available, [active and delivered quests](../../deploy/tests/game-quest.ts) can show the latest three milestones with elapsed time. Open **Details** for the full timeline. The [Proof meter](../../src/web/game/quest/proof-overview.tsx) separates proven, failed and remaining checks.

| Saved state | What happens next |
| --- | --- |
| `posted` | A wish is on the board. The engine can claim it when eligible. |
| `planning` | A Leader proposes tasks, files, dependencies and ways to prove the result. |
| `asking` | Review the proposed plan. Give **Go** or explain what needs changing. |
| `working` | Agents do their parts. Ichor joins and checks their work. A failed part can return here. |
| `judging` | An Angel reviews the combined result and evidence. Required fixes return to the team. |
| `pushing` | Passed work prepares to join the target branch. |
| `push?` | Owner approval is pending before release. Check the changes and proof. |
| `going` | The push succeeded and Ichor is checking the live version. |
| `delivered` | The configured finish condition has been met. A review-only quest delivers a report. |
| `paused` | Work has been deliberately held. Resume returns to the saved stage. |
| `stuck` | Read the diagnosis and [recovery options](recovery.md) before retrying. |
| `stopped` | Work has ended. Check the reason and permissions before starting again. |

When one part stalls a quest, **Try again** or adding instructions keeps [other running tasks and checks](../../src/engine/again.ts) and their [open questions and pending replies](../../src/engine/retry-flight.ts). Ichor checks the original worker before replacing a pending launch. If a replan timed out during launch, the Leader resumes first, even when tasks from the previous plan are still listed. See the [retry checks](../../deploy/tests/worker-retry.ts).

A [completed earlier attempt](../../src/prior-worker.ts) with the same title on a different branch can be ruled out when the quest history and worker agree and no work or questions are pending. An active writer still blocks a replacement. The [same-title recovery checks](../../deploy/tests/worker-prior-attempt.ts) also verify that an unacknowledged submission stays protected.

A [new request](../../src/god/notes.ts), a finished task or a [change of stage](../../src/engine/record.ts) wakes the engine. It checks the normal queue, file locks and approvals before continuing. Repeated status updates leave the timer alone. See the [wakeup test](../../deploy/tests/quest-wakeup.ts) and [request-to-live benchmark](../../deploy/trials/wish-to-live.ts), which runs the production scheduler locally with simulated model replies and deployment.

## How the plan changes

- **Small change.** A narrow low-risk fix can skip the Leader and go to one builder and a quick Angel review. The [builder instructions](../../src/prompts.ts) ask for one [focused command](../../deploy/tests/small-prompt.ts) that Ichor can run in a fresh checkout. A deletion, more than eight changed files or sensitive work such as authentication, keys, storage, billing, deployment or engine changes sends it through normal planning.
- **Review only.** Every task must explicitly be a scout. Deliver findings without changing code. Splitting the review or leaving part for another quest is rejected.
- **Campaign.** The [God and Leader](../../src/cut.ts) aim to deliver the smallest useful result first. They split independently useful outcomes even when the whole request fits in a small plan. Related edits for one outcome stay together. A first plan over four tasks or fifteen distinct files normally prompts a request to split it into two to five smaller quests. For one owner request, [five to eight builders](../../src/engine/plan-parallel.ts) can proceed on the first plan when they own distinct files (up to fifteen total) and fit in two waves on eligible owned workers. Explicit splits and approval checks still apply. Asking for one quest keeps all tasks together. Leaders can split existing campaign steps only within the five-quest total. [Campaign checks](../../deploy/tests/campaign.ts) cover both limits. Independent campaign steps can run together. A true prerequisite can let planning proceed while holding implementation until the earlier work lands. [Splitting a campaign](../../src/engine/cut.ts) updates only that workspace’s steps and dependencies.
- **Parallel work.** The Leader aims for delivery in under ten minutes, including planning, edits, combined checks, Angel review and release. Each independent change gets its own builder when possible. [Queue admission](../../src/line.ts) lets quests start together when their workspaces use separate workers, while [shared capacity tests](../../deploy/tests/line.ts) guard against counting the same slot twice. See the [one-turn planning test](../../deploy/trials/parallel-plan-no-replan.ts) and [six-task benchmark](../../deploy/trials/large-wish-to-live.ts) with simulated providers and deployment. When slots are scarce, [ready tasks](../../src/engine/ready-tasks.ts) that unblock the longest chain go first. See the [two-slot test](../../deploy/tests/parallel-plan.ts) and [delivery benchmark](../../deploy/trials/quest-delivery-benchmark.ts). [Builder rounds](../../src/engine/builder-rounds.ts) give every eligible ready quest one builder before any quest that is already running receives extra builders, then use remaining capacity immediately for additional parallel tasks; a wide quest may receive extra builders later. Running work is never interrupted. When slots return, eligible waiting quests take fair turns so none starves, while existing explicit priority, declared dependencies, shared-file turns, permitted models and unavailable capacity still hold. [Builder-round tests](../../deploy/tests/builder-rounds.ts) check those limits. The [builder-rounds benchmark test](../../deploy/tests/builder-rounds-benchmark.ts) and [simulation trial](../../deploy/trials/builder-rounds.ts) compare identical workloads before and after in simulation, reporting median time to first builder, concurrent quests and overall completion time.
- **Shared files.** Tasks naming the same file take turns. If one task edits two files and two others each edit just one of them, the [planner](../../src/engine/file-order.ts) can start the two independent edits together and [give both results to the third builder](../../deploy/trials/parallel-file-order.ts). It keeps explicit prerequisites. Give each task its own files and proof, including any handbook section it owns. Builders read their diffs and push their assigned branches. [Combined verification](delivery.md) follows.

### How a queued task gets its worker

In Ichor and Bryta, one normal quest can mix models. OpenCode DeepSeek V4.1 Flash is preferred for [bounded routine work](../../src/flash-work.ts) such as tracing callers, editing a named helper or writing focused tests in specified files. The everyday card remains exclusive to God-marked small quests. Sensitive paths, UI work, benchmarks and difficult changes stay with suitable specialists. CLI Proxy Flash receives text-only tool outputs, so give visual or media inspection to a capable worker.

[Dispatch](../../src/task-routing.ts) reassesses waiting tasks at their next start, preserving explicit choices, specialist cards and account routes. Flash needs a current listing on a permitted worker. If unavailable, only a suitable permitted alternative can take over under the workspace’s fallback rules. Otherwise the task waits. Running and finished work stays put. Combined checks and independent DeepSeek Flash Angel review still apply. Verify [routing cases](../../deploy/tests/quest-task-routing.ts) and the [mixed quest trial](../../deploy/trials/deepseek-routing.ts).

### Reject a quest

Sent a wish to the wrong God? The owner can choose [**Reject quest**](../../src/web/game/reject-quest.tsx) on the quest, its plan or an open question. Right-click an active quest or hold its card on a phone for the same option before release starts. Check the workspace, quest number and title before confirming. This stops work and closes the quest’s questions, but keeps the quest in **History**. To restart it, open the stopped quest in **History** and choose **Try again**. [Rejection checks](../../deploy/tests/quest-reject.ts) cover cancellation and confirmation on phone and desktop.

### Delete a quest permanently

Permanent deletion is separate from **Reject quest** and cannot be undone in Ichor. Use it when the owner wants the quest gone instead of kept as a stopped record. Ask the God in the workspace conversation to delete a named quest, confirm its matching deletion question with **Delete it**, or reject it with an explicit instruction to delete rather than keep it. Only the owner of an active workspace can delete, and only one unambiguous target from the owner’s original request or confirmed answer is accepted. Ambiguous, stale, quoted or member requests leave every quest intact. [Conversation guidance](conversation.md) gives examples, and [God deletion handling](../../src/god/delete-quest.ts) with its [request checks](../../deploy/tests/god-delete-quest.ts) cover direct requests, confirmations and rejected attempts.

[Engine deletion](../../src/engine/delete.ts) validates the target again and removes an active rejectable quest or a stopped unreleased quest with its tasks from the board and History. It stops work, closes its questions and cleans up its server threads and worktrees. Ichor refuses deletion if release may have started, including delivered work, or if another open quest still depends on this one; resolve the named dependency first. Dependent work is never silently unblocked. The quest number stays reserved in that workspace, and shared messages, unrelated records and repository changes remain. Late agent writes and cleanup retries cannot recreate a deleted quest after a restart, and repeating a completed deletion is safe. A refused deletion keeps the quest and reports the reason, without starting replacement work. [Engine deletion checks](../../deploy/tests/quest-delete.ts) cover permissions, dependencies, cleanup, stale writes and restart.

After a restart, [each builder resumes](../../src/engine/part.ts) with the task and branch saved for its quest. Delivering, stopping or retrying a quest leaves [work in other workspaces unchanged](../../deploy/tests/project-quest-restart.ts).

Use **Pause** for a temporary hold, **Stop** to end work and **Start anyway** only after checking a named prerequisite. A question from an agent can occur within a stage. It is separate from plan approval.

## Quest priority and queue order

The owner can set or change a quest’s priority by asking the God in the workspace conversation (for example, marking a new wish as urgent or telling the God to raise or lower an existing quest’s priority). Only verified owner notes in an active workspace can change priority; member messages, unverified notes and archived workspaces cannot.

| Level | When to use it | What happens in the queue |
| --- | --- | --- |
| `Critical` | Blocking outage, security issue or urgent owner escalation | Starts before `High`, `Normal` and `Low` eligible quests. |
| `High` | Important release or time-sensitive work | Starts before `Normal` and `Low` eligible quests. |
| `Normal` | Default for new and legacy owner quests | Starts after `High` and before `Low`, ordered by age. |
| `Low` | Nice-to-have work that can wait | Starts last unless protected by long wait time. |

- **Ties and generated work.** Equal-priority eligible quests start oldest first by creation time (`at`), breaking remaining ties by quest number (`n`). Generated leftover quests stay behind personal requests, including protected and `Low` quests.
- **One-hour starvation protection.** Any eligible quest that has waited over one hour moves ahead of ordinary priority order so lower-priority work cannot starve indefinitely. Ichor measures this wait from `at` before a plan exists (`posted` or `planning` without `ready`) and from `ready` once planned; changing priority resets neither clock.
- **Overrides and dependencies.** The owner’s **This one first** override stays separate from priority and continues to take precedence over the normal priority queue. Real dependencies (`after` and file-lock or campaign prerequisites) are still honored before starting.
- **No preemption and parallel capacity.** Changing priority wakes the queue immediately ([record writes](../../src/engine/record.ts)) and persists across restarts, without stopping or preempting work that is already running. Separate workspaces and workers continue to run eligible quests in parallel within shared capacity limits ([queue admission](../../src/line.ts)).
- **Display and privacy.** Active quest headings and delivered quest views show `Critical`, `High`, `Normal` or `Low` with its reason via [`QuestPriorityLine`](../../src/web/game/quest/priority.tsx). Legacy owner quests without a saved priority show `Normal` with a plain default explanation. Member projections ([`member.ts`](../../src/member.ts)) omit priority fields, and restricted guest or member views neither display private reasons nor invent a `Normal` default.
- **Failure behavior.** Invalid levels, missing reasons for non-default levels, overlong reasons (over 160 characters), control characters, secrets, or unauthorized notes are ignored by [God priority handling](../../src/god/quest-priority.ts) without changing the stored quest priority or waking the queue.

See the [God priority checks](../../deploy/tests/god-quest-priority.ts), [priority dispatch checks](../../deploy/tests/quest-priority-dispatch.ts) and [quest page browser checks](../../deploy/tests/game-quest.ts).

See [state and controls](../../src/status.ts), [engine orders](../../src/engine/orders.ts), [review validation](../../src/review-only.ts), [campaign guidance](../cut-a-wish.md) and [task routing tests](../../deploy/tests/quest-task-routing.ts).
