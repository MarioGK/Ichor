# Quest lifecycle

[Handbook](README.md) · [Actions and permissions](reference.md)

Check the [quest actions](capabilities.md#actions) for consequences. The quest’s current stage and recovery rules still decide which moves are available.

A [standing policy](automation.md#standing-policies) can change the workspace default for later model selection. It leaves active progress and quest overrides intact. A quota report from an unrelated route cannot authorize a switch. See [Party observations](../../src/engine/part.ts) and [progress checks](../../deploy/tests/policy-scheduler.ts).

A [Grand Quest](planning.md) connects individual quests across workspaces. The saved plan shows their progress together. While another quest is waiting, its prerequisite is protected against deletion and joining into a different quest, even across workspaces.

## Read the quest

Each [new quest](../../src/engine/orders.ts) gets the next local quest number in its own workspace, starting at Q1 for a new workspace. [Numbering](../../src/quest-numbers.ts) continues each existing workspace from its own highest assigned number, including archived workspaces. Removing or permanently deleting a quest [keeps its number reserved](../../deploy/tests/quest-numbers.ts) in that workspace, even after a restart, so gaps on a board are expected. Follow-ups get a fresh local number in the same workspace.

Every quest also has a stable [global quest ID](../../src/quest-id.ts): new quests receive a canonical uppercase TerraScale ULID, while earlier quests keep their legacy IDs. Numbers and IDs are not renumbered or migrated, and existing quest history, references and links remain intact. Because two workspaces can both have a Q1, identify a quest unambiguously with its workspace link, `ichor quest --project Demo Q1`, or its exact full ID with `ichor quest FULL_ID`. The [quest resolver](../../src/quest-ref.ts), [CLI and API checks](../../deploy/tests/quest-project-cli.ts) and [two-workspace API checks](../../deploy/tests/quest-project-api.ts) preserve exact ID case, reject wrong-case or wrong-workspace IDs without cross-workspace fallback, report ambiguity when a bare number matches several workspaces, and keep existing access checks. [Numbering checks](../../deploy/tests/quest-numbers.ts) cover local sequences, follow-ups, archives, reservations and restarts; [address checks](../../deploy/tests/address.ts) cover address translation, task changes links and old bookmarks.

Start with the status sentence. It tells you what is happening, what comes next and whether anyone needs to act. On phones, [quest controls](../../src/web/game/quest/active.tsx) follow the summary and required decisions, before **Now** and **Left**, to keep actions [within reach](../../deploy/tests/game-quest.ts). For recorded failures, the [summary](../../src/web/game/quest/summary.ts) keeps [raw diagnostics](../../deploy/tests/quest-summary.ts) in **Details**. The saved state describes the stage. A wait inside a stage, such as a busy server, has its own reason.

At the top of the quest page, the [Quest summary](../../src/web/game/quest/summary.tsx) shows a concise plain-language overview from the [summary builder](../../src/web/game/quest/summary.ts). It updates automatically as the quest, tasks, questions, proof and connection change, without waiting for a reload:

- **Original wish and amendments.** It keeps the original request and adds the latest request update, such as `Request updated · …`, beside the current plan or result. Earlier amendments and full history stay in **Details**.
- **Completed versus verified.** A finished task or a progress count such as `1 of 1 tasks done` is not proof. The proof line says `1 of 1 verified.` only when every required check is verified. Otherwise it reports `Proof incomplete.`, `New checks needed.`, `Checks pending.`, `A check failed.`, `Pictures available.`, `No checks recorded.`, or `Changes removed.` after a take-back. Open **Proof** for the checks, results and images.
- **Progress, blocker, remaining work and next step.** The summary names the current stage or task progress, the open blocker, what is left and the next action. A required fix names the problem; awaiting approval says `Plan approval needed.` or `Release approval needed.`; a question, pause, stuck task or delivered follow-up says what is needed. When someone else must act, it says `Waiting for the owner.`; otherwise a wait says work continues when the wait ends.
- **Disconnected or missing information.** Without a live connection, progress starts with `Last known` and the next step says `Reconnect for the latest update.` Restricted or guest views hide private request, amendment, question and result prose. Missing fields are omitted, and technical, secret or command-output text is never turned into a summary line.

The summary is a short preview, not the evidence. Where your permissions show them, open **Proof** for verification details, **Changes** for the diff and expand **Details** for the plan, tasks, timeline and full reasons. The [summary model check](../../deploy/tests/quest-summary.ts) covers the words produced across states, evidence, recovery, restrictions and disconnection, and the [summary card check](../../deploy/tests/quest-summary-page.ts) covers the visible summary.

The [stage strip](../../src/web/game/quest/journey.tsx) shows the current step and estimated progress. When a timeline is available, [active and delivered quests](../../deploy/tests/game-quest.ts) can show the latest three milestones with elapsed time. Open **Details** for the full timeline. The [Proof meter](../../src/web/game/quest/proof-overview.tsx) separates proven, failed and remaining checks. When original wish wording is available, [`wishProofRows`](../../src/wish-proof.ts) lists each requested promise in the owner's own words inside [Proof overview](../../src/web/game/quest/proof-overview.tsx) and [`ProofList`](../../src/web/proof.tsx), beside its thumbnail, verified command result or explicit `Not proven` status while folded. Tap a promise (or press Enter) to open its exact evidence: the saved picture in the viewer, or the command with lazily loaded output. An unlinked or missing promise stays visibly `Not proven` before and after expansion and prevents a conflicting all-proven headline, even when an unrelated check passed or the quest is delivered. Existing task checks remain reachable in a separate **Proof checks and output** (or **Task checks**) disclosure without duplicating promise pictures. See the [promise-row checks](../../deploy/tests/wish-proof.ts) and [Proof overview browser checks](../../deploy/tests/proof-overview.ts).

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

A new requirement during Angel review [returns the same quest to the builders](../../src/engine/review-refinement.ts). The quest keeps its number, original wish, authors, history and completed tasks. Look in **Details** for the added task. A paused quest stays paused and resumes with the new work. If Ichor restarts while saving the task, it restores the missing assignment once. See the [pause and recovery trial](../../deploy/trials/review-refinement.ts).

When one part stalls a quest, **Try again** or adding instructions keeps [other running tasks and checks](../../src/engine/again.ts) and their [open questions and pending replies](../../src/engine/retry-flight.ts). Ichor checks the original worker before replacing a pending launch. If a replan timed out during launch, the Leader resumes first, even when tasks from the previous plan are still listed. See the [retry checks](../../deploy/tests/worker-retry.ts).

A [completed earlier attempt](../../src/prior-worker.ts) with the same title on a different branch can be ruled out when the quest history and worker agree and no work or questions are pending. An active writer still blocks a replacement. The [same-title recovery checks](../../deploy/tests/worker-prior-attempt.ts) also verify that an unacknowledged writer stays protected. A [first read-only scout](recovery.md) may return to the queue once after two independent checks confirm the work is absent.

When a [recurring defect](recovery.md#when-several-quests-hit-the-same-defect) blocks work, the original quest stays stuck with a saved link to its [repair quest](../../src/stuck/root-repair.ts). Other quests with the same diagnosis can wait on that repair. Once delivery and regression evidence are verified, each eligible quest [returns to the queue](../../src/engine/again.ts) with its own tasks, dependencies, approvals and checks. The original quest still has to pass its own review. See the [resumption checks](../../deploy/tests/root-repair.ts).

A [new request](../../src/god/notes.ts), a finished task or a [change of stage](../../src/engine/record.ts) wakes the engine. It checks the normal queue, file locks and approvals before continuing. Repeated status updates leave the timer alone. See the [wakeup test](../../deploy/tests/quest-wakeup.ts) and [request-to-live benchmark](../../deploy/trials/wish-to-live.ts), which runs the production scheduler locally with simulated model replies and deployment.

### Who requested and refined the quest

On an active or delivered quest, expand **Details** to see who was involved. The **original requester** appears with the time they sent the wish. The **verified human creator** appears separately with the time the quest was created. Each **contributor** appears with the time their refinement was recorded.

Edits, retries and restarts preserve the recorded times. Replaying a message adds no duplicate credit. Splitting a campaign keeps the original request and its time with each part. Ichor never credits a person for automated work, including the split itself.

[Attribution](../../src/quest-attribution.ts) follows your existing permissions. [Details](../../src/web/game/quest/attribution.tsx) omits entries when evidence is missing or private to someone else. Ichor never guesses who acted on an older quest. See the [record checks](../../deploy/tests/quest-attribution.ts), [access checks](../../deploy/tests/quest-attribution-access.ts) and [page checks](../../deploy/tests/quest-attribution-page.ts).

## Reuse a delivered method

Once a quest reaches `delivered`, the global owner can choose **Make skill** on its delivery page in an unarchived workspace. Project Owners cannot use this action. Compare the suggested steps and checks with **Proof**. A delivered review establishes what was examined, without implying that a change shipped.

**Save draft** keeps edits private. **Cancel** shares nothing. Reopen **Make skill** on the same quest to resume the saved version or check an interrupted acceptance. Only **Accept and share** adds the exact reviewed revision to the library for owned and rented workers. The quest’s delivery status, history and proof stay intact.

See [review and conflict recovery](automation.md#make-a-skill-from-a-delivered-quest), the [draft editor](../../src/web/game/skill-draft.tsx) and [browser checks](../../deploy/tests/skill-draft-page.ts).

## Reuse a delivered quest

Open a [delivered quest](../../src/web/game/quest/victory.tsx) in **History** and choose **Use as template**. You need access to the source and permission to plan in its active workspace. If the quest is still running, stopped or unavailable, start a new wish with **Plan first** instead.

Each copy opens a [fresh private draft](planning.md#plan-the-next-sdk-release) with the original brief and its **Proof required** checklist in order. Private replies, previous answers, execution results, evidence outcomes and approvals stay out. Editing the copy leaves the original quest, its proof and its history unchanged. No work starts and no permissions transfer.

The [SDK release check](../../deploy/tests/quest-template-page.ts) compares the editable text with a delivered example and checks exclusions, access and the original history.

## Watch a quest

Open a quest you can see in an active workspace and choose **Watch**, even if someone else requested it. Choose **Unwatch** on the same quest to stop milestone alerts. Your [private watch](access.md#private-quest-watches) gives you no extra controls.

Only new [milestones](../../src/quest-watch-push.ts) count. These include a plan becoming ready, work starting, the Angel starting review, requesting a fix or passing the work, and delivery starting or finishing. You can also hear when work gets stuck, pauses, resumes or stops. Routine progress and earlier history stay on the quest. See [missing or repeated alerts](recovery.md#quest-watch-alerts).

### Set a deadline and read a change

On a quest with estimates, the global owner can set a private deadline. Enter a [local date and time](../../src/quest-deadline.ts), such as this Friday at 4 pm. Edit the time to move the deadline or clear it to stop deadline warnings. Neither action changes whether you watch the quest. Unwatching leaves the deadline in place.

A [forecast](../../src/quest-deadline-forecast.ts) that crosses from on time to late warns you once. For a 4 pm deadline, a move from 3:55 to 4:07 is one slip. A further move to 4:10 is still the same slip. If the forecast returns to 3:58 and later crosses 4 pm again, that is a new slip. An unknown finish does not reset the warning. Look for the prerequisite holding up delivery when the forecast identifies one.

Compare the previous estimate with the revised estimate. For example, a move from 3:55 to 4:07 means 12 minutes later. If the history ties that delay to a retry because a server stopped answering, Ichor gives that reason. When history cannot explain the change, Ichor shows the times without guessing why. Neither a revision nor your chosen deadline replaces the [private first estimate](#first-and-current-estimates).

See [saved settings](../../src/quest-watch.ts), [watch and deadline permissions](../../deploy/tests/quest-watch.ts), [estimate revisions](../../src/status/eta.ts), [deadline and retry checks](../../deploy/tests/quest-deadline.ts) and [handbook checks](../../deploy/tests/quest-watch-handbook.ts).

## Set a quest deadline

As the [global owner](access.md#quest-deadline-privacy), open **Deadline** beside the timing information on an active quest.

1. Enter a weekday and time, such as `Friday by 4 pm` or `monday by 9:30 am`. Ichor picks the next Friday at 4 pm, including today if it’s Friday before 4 pm. At 4 pm or later on Friday, it picks the following Friday. For a specific local date and time, use `YYYY-MM-DD HH:mm` or `YYYY-MM-DDTHH:mm`.
2. A new deadline uses your browser’s time zone. Check the weekday, full date, time and zone in the preview, for example `Friday, 2027-01-01 16:00 America/Sao_Paulo`. Choose **Save** to keep that exact instant and zone.
3. To move the deadline, edit it in the saved zone, check the new preview and save again. Even on a device in another zone, the quest shows the original zone. Choose **Clear** to remove the deadline.

The [local time resolver](../../src/quest-deadline.ts) rejects invalid dates, past times and unsupported zones. If a clock change skips that minute or makes it occur twice, choose a different, unambiguous time. See the [time checks](../../deploy/tests/quest-deadline-time.ts) and [how to recover an interrupted edit](recovery.md#recover-a-deadline-edit).

The deadline is your target. Ichor’s delivery estimate can change independently. Setting, editing or clearing the target leaves scheduling priorities, notification preferences and milestone watching unchanged.

### When the forecast passes your deadline

Look beside **Deadline** for **Past deadline**. Ichor compares the estimated finish with the saved instant and shows the forecast in the saved time zone. It uses the current “about” estimate before rounding it for display. Finishing exactly on target counts as on time. An upper bound alone, an estimate waiting for your decision or an unknown finish cannot establish a miss.

Parallel prerequisites can run at the same time. Ichor names a quest only if removing its wait alone would bring the forecast back on time, with the same workers and queue. If two waits tie or the queue alone would make you late, you can still see the late forecast without a dependency. This comparison is separate from **Takes longer**, the first estimate and milestone watching.

See the [forecast comparison](../../src/status/deadline-forecast.ts), [parallel and queue examples](../../deploy/tests/deadline-forecast.ts) and [when another warning can appear](recovery.md#when-a-deadline-warning-returns).

## Read the delivery estimate

Use the **first estimate** Ichor showed you as the baseline. Compare delivery with that original deadline. A **revised estimate** answers “How much longer from here?” after a change such as a retry or a new dependency. It never resets the comparison. Q53 saves the [first numeric display](#first-and-current-estimates) through revisions. The [reliability report](operations.md#track-first-estimate-reliability) uses that saved promise even if delivery crosses an estimator release.

In the [quest status](../../src/status/eta.ts), **about** gives the midpoint and **at most** gives the upper bound. A repair or full Angel review can show only an upper bound. **After your Go** or **after you decide** starts the clock at that action. Until then the deadline is pending. Ichor does not predict how long you will take to answer.

On the active quest page, the owner sees the previous visible estimate and the revised value beside the current estimate when the expected finish moves. For example, if **about 15 min** becomes **about 17 min** after 10 minutes, only 5 minutes remained on the old clock. The finish is **12 minutes later**. A shorter wait than those 5 minutes means an earlier finish. A normal countdown or a repeated render creates no revision. The [active page](../../src/web/eta-revision.ts) remembers the latest visible number for the next comparison while keeping the last change on screen.

The [comparison](../../src/status/eta-revision.ts) matches **about** with **about** and **at most** with **at most** for the same start and delivery target (Live or Done). Ichor uses the midpoint when both estimates show it, or the upper bound when only that bound is shared or changes on its own. While the same Go or decision is pending, compare durations without subtracting elapsed time. Without a comparable previous display, Ichor shows no difference. It never fills that gap from the private first estimate. See the [arithmetic checks](../../deploy/tests/eta-revision.ts).

When the **Takes longer** explanation applies to this change, you might see “12 minutes later because the Angel requested a fix.” Ichor gives a reason only when the quest history ties it to this delay. Ichor says the Angel requested a fix only when the review sent the work back for repair. A failed check, a problem joining changes or a failed live verification can each explain a delay on its own. A retry alone does not identify the cause.

If the evidence is missing, stale or ambiguous, the revised estimate appears without a reason. The private first estimate stays unchanged. See the [delay rules](../../src/status/eta-delay.ts), [history examples](../../deploy/tests/eta-delay.ts) and [quest page replay](../../deploy/tests/eta-delay-page.ts).

The [forecast](../../src/eta/forecast.ts) uses information available at forecast time. A wait for another quest is included in the total. When several prerequisites run in parallel, the longest wait sets the delay. Queue position and available capacity matter because ready tasks can share a worker only within its slot and model limits. For a quest waiting for room, the [schedule](../../src/eta/schedule.ts) can start work on free slots while [busy workers finish](../../deploy/tests/eta-mixed-slots.ts), within the reported capacity. With too little history or a blocker whose finish is unknown, expect **Too early to say**. A missing time never means zero minutes.

Allow time after the builders finish for combined proof, Angel review, any required fixes and release, including live verification where configured. See the [stage estimates](../../src/eta/estimate.ts), [display checks](../../deploy/tests/eta-places.ts), [revision checks](../../deploy/tests/eta-steady.ts) and [delivery comparisons](delivery.md#compare-estimates-and-completion-time).

## What an estimate promises

The [shared ETA formatter](../../src/status/eta.ts) decides both the words shown and the structured promise recorded beside them. A displayed "about" number gives the rounded midpoint; "at most" gives the rounded upper bound. Conditional text such as "after your Go" or "after you decide" starts only at that decision and shows no upper cap, so it records no upper bound. At-most-only text shows no midpoint. Short labels keep the same start condition and Live or Done target while carrying only the number they display, and waiting for another quest is already included in the totals. Guests, archived workspaces, small or paused quests, stopped, stuck or delivered quests, and too-early estimates show no presentation. Each known estimate exposes its quest, displayed minutes when present, start condition, target, estimator way and explicit version in `presentation` and `shortPresentation` without changing the existing raw estimates or wording. [Presentation checks](../../deploy/tests/eta-presentation.ts) compare those values with the actual full and short strings and verify that repeated formatting changes nothing.

### First and current estimates

The first numeric estimate the owner actually sees is saved as private evidence, separate from the changing forecast. The [shared formatter](../../src/status/eta.ts) supplies the displayed promise in `presentation` or `shortPresentation`: `middleMin` when "about" is shown, `upperMin` when "at most" is shown (upper-only text has no midpoint), the conditional `start` (`shown`, `go` for "after your Go", or `decision` for "after you decide"), the delivery `target` (`live` or `done`), and the estimator `version` (`ETA_ESTIMATOR_VERSION` for current forecasts or `eta-1` for the baseline, plus the estimator way). The [observation receiver](../../src/eta-observation.ts) adds the server `at` timestamp and presenting channel (`page`, `cli` or `api`). It accepts only the exact full or short wording the formatter would produce at the current or immediately previous 30-second step, so callers cannot send their own numbers, times, target, version or channel. Unknown or too-early estimates, guests, archived workspaces, small quests, paused, stopped, stuck or delivered quests, and background calculations not presented to the owner are excluded.

The [first-estimate store](../../src/first-eta.ts) keeps only the winning observation, immutable through later forecasts, concurrent acknowledgements, replanning, retries, pauses, restarts, delivery and stale writes. It adds a private record without rewriting older quest history, while the owner continues to see the current forecast as it changes. A racing writer keeps the first stored observation; permanent quest [deletion](../../src/engine/delete.ts) removes the evidence so old documents or delayed acknowledgements cannot restore it. See the [first-estimate checks](../../deploy/tests/first-eta.ts), [observation checks](../../deploy/tests/eta-observation.ts), [route checks](../../deploy/tests/eta-seen-routes.ts) and [command-line checks](../../deploy/tests/eta-cli-seen.ts).

### Authorized presentation and evidence

Only the owner's own presentation is recorded. The same-origin owner page acknowledges through `/eta/seen`; the [command line](../../deploy/eta-cli.ts) acknowledges the full text only after printing it; and an explicit owner API client acknowledges through `/api/eta/seen`. The [presentation routes](../../src/main.ts) require the owner session (or the Ichor bearer key for the command line and API, with the command-line marker selecting the CLI channel), and the [receiver](../../src/eta-seen.ts) enforces request size, exact shape and workspace scope. Ordinary reads such as state, history, quest output polling or event streams record nothing, and guest or member views neither show ETA evidence nor change it. A denied, malformed or stale acknowledgement stores nothing; when storage is unavailable the page gets a retryable service error and the command line ignores the failed acknowledgement instead of failing or retrying a stale estimate.

Quests that first showed a number before this evidence was kept have no saved original. Ichor leaves that history absent instead of reconstructing it from the current quest, forecast or timestamps. Trusted server-side audit code reads the immutable evidence with `firstEta(quest)` in the [first-estimate accessor](../../src/first-eta.ts); it is never added to quest documents, member projections, API state, history, streams or pages, and the guide exposes no private storage location. [Handbook checks](../../deploy/tests/eta-handbook.ts) verify these distinctions and their links, alongside the [formatter checks](../../deploy/tests/eta-presentation.ts).

### Visible owner page observation

Each quest keeps the first estimate the owner actually saw, with its timestamp, rounded middle and upper minutes when shown, start condition, target, estimator way and version. Once recorded it stays unchanged through later forecasts, concurrent observations, replanning, retries, pauses, restarts and delivery, and is erased with permanent quest deletion. Legacy quests without evidence remain valid, and the private record is only for trusted audit reads, never member or guest projections. See [observation checks](../../deploy/tests/eta-observation.ts) and [first-ETA checks](../../deploy/tests/first-eta.ts).

The owner's page acknowledges a displayed estimate through same-origin [`POST /eta/seen`](../../src/eta-seen.ts) only for actual mounted, intersecting numeric text in a visible tab on an active global-owner page, using the shared presentation's quest identity. The [page observer](../../src/web/eta-seen.ts) ignores server renders, hidden tabs, hidden or detached elements, off-screen content, guests, read-only try sessions and unknown text. It coalesces by quest, preserves the first pending payload across rerenders, retries transient failures with bounded backoff, and drops pending observations when the account changes. [Visible-estimate checks](../../deploy/tests/eta-visible.ts) exercise the real EtaLine boundary.

## How the plan changes

- **Small change.** A narrow low-risk fix can skip the Leader and go to one builder and a quick Angel review. The [builder instructions](../../src/prompts.ts) ask for one [focused command](../../deploy/tests/small-prompt.ts) that Ichor can run in a fresh checkout. A deletion, more than eight changed files or sensitive work such as authentication, keys, storage, billing, deployment or engine changes sends it through normal planning.
- **Review only.** Every task must explicitly be a scout. Deliver findings without changing code. Splitting the review or leaving part for another quest is rejected.
- **Campaign.** The [God and Leader](../../src/cut.ts) aim to deliver the smallest useful result first. They split independently useful outcomes even when the whole request fits in a small plan. Related edits for one outcome stay together. A first plan over four tasks or fifteen distinct files normally prompts a request to split it into two to five smaller quests. For one owner request, [five to fifteen builders](../../src/engine/plan-parallel.ts) can proceed on the first plan when they own distinct files (up to fifteen total) and fit in two waves on eligible owned workers. The [plan checks](../../deploy/tests/wide-plan.ts) require every task and dependency to survive parsing. Explicit splits and approval checks still apply. Asking for one quest keeps all tasks together. The [request](../../src/campaign.ts) “Don’t split” works across line breaks and with either a straight or a curly apostrophe. “One quest per topic” allows a split. Leaders can split existing campaign steps only within the five-quest total. [Campaign checks](../../deploy/tests/campaign.ts) cover both limits. Independent campaign steps can run together. A true prerequisite can let planning proceed while holding implementation until the earlier work lands. [Splitting a campaign](../../src/engine/cut.ts) updates only that workspace’s steps and dependencies.
- **Named prerequisites.** Once an earlier quest in the same workspace has a plan, the [Leader](../../src/prompts.ts) can plan on top of it. Ichor keeps that plan and [holds builders](../../src/line.ts) until the prerequisite lands. If the Leader replies only with a [wait](../../src/engine/planning.ts), repeated replies count once, even after a restart. When the prerequisite lands, planning resumes if a plan is still missing. The [board](../../src/web/game/board/model.ts) links each group to its [own workspace’s prerequisite](../../deploy/tests/board.ts), leaving missing numbers unlinked. See the [dependency checks](../../deploy/tests/absent.ts).
- **Parallel work.** The Leader aims for delivery in under ten minutes, including planning, edits, combined checks, Angel review and release. Each independent change gets its own builder when possible. The [scheduler](../../src/engine/record.ts) checks newly registered Leader, builder and Angel turns [without waiting for the next poll](../../deploy/tests/quest-wakeup.ts). Simultaneous starts on the same worker and repository [share one Git refresh](../../src/t3.ts). [Later starts](../../deploy/tests/parallel-ready.ts) fetch again to see new commits. [Queue admission](../../src/line.ts) lets quests start together when their workspaces use separate workers, while [shared capacity tests](../../deploy/tests/line.ts) guard against counting the same slot twice. See the [one-turn planning test](../../deploy/trials/parallel-plan-no-replan.ts) and [six-task benchmark](../../deploy/trials/large-wish-to-live.ts) with simulated providers and deployment. When slots are scarce, [ready tasks](../../src/engine/ready-tasks.ts) that unblock the longest chain go first. See the [two-slot test](../../deploy/tests/parallel-plan.ts) and [delivery benchmark](../../deploy/trials/quest-delivery-benchmark.ts). [Builder rounds](../../src/engine/builder-rounds.ts) give every eligible ready quest one builder before any quest that is already running receives extra builders, then use remaining capacity immediately for additional parallel tasks; a wide quest may receive extra builders later. Running work is never interrupted. If a builder’s start reply is lost, [the scheduler](../../src/engine/builder-dispatch.ts) counts that start while Ichor looks for the original thread, so another ready quest can take the next free slot. Waiting for an owner decision or checking a previous launch does not reserve a new slot on a shared worker. A task name never makes work optional: required builders and independent proof must finish, including tasks whose titles start Check, Verify, Test, Prove, Try, Measure, Benchmark or Compare. Running work, pending launches, edits and questions stay protected. Only explicitly optional, untouched measurement work may be left out safely, when the rest is done and nothing waits on it. Ichor records that omission in the quest history and remaining work; inspect the quest record (`ichor quest Q`), then use **Changes** and **Proof** to check what shipped and the independent evidence. See the [working loop](../../src/engine/working.ts) and [safe-omission regression](../../deploy/trials/a-part-that-only-measures-holds-up-nothing-it-is-left-out-when.ts). When slots return, eligible waiting quests take fair turns so none starves, while existing explicit priority, declared dependencies, shared-file turns, permitted models and unavailable capacity still hold. [Builder-round tests](../../deploy/tests/builder-rounds.ts) check those limits. The [builder-rounds benchmark test](../../deploy/tests/builder-rounds-benchmark.ts) and [simulation trial](../../deploy/trials/builder-rounds.ts) compare identical workloads before and after in simulation, reporting median time to first builder, concurrent quests and overall completion time.
- **Shared files.** Tasks naming the same file take turns. If one task edits two files and two others each edit just one of them, the [planner](../../src/engine/file-order.ts) can start the two independent edits together and [give both results to the third builder](../../deploy/trials/parallel-file-order.ts). It keeps explicit prerequisites. Give each task its own files and proof, including any handbook section it owns. Builders read their diffs and push their assigned branches. [Combined verification](delivery.md) follows.

### How a queued task gets its worker

In Ichor and Bryta, one normal quest can mix models. OpenCode DeepSeek V4.1 Flash is preferred for [bounded routine work](../../src/flash-work.ts) such as tracing callers, editing a named helper or writing focused tests in specified files. The everyday card remains exclusive to God-marked small quests. Sensitive paths, UI work, benchmarks and difficult changes stay with suitable specialists. CLI Proxy Flash receives text-only tool outputs, so give visual or media inspection to a capable worker.

[Dispatch](../../src/task-routing.ts) reassesses waiting tasks at their next start, preserving explicit choices, specialist cards and account routes. Flash needs a current listing on a permitted worker. If unavailable, only a suitable permitted alternative can take over under the workspace’s fallback rules. Otherwise the task waits. Running and finished work stays put. Combined checks and independent DeepSeek Flash Angel review still apply. Verify [routing cases](../../deploy/tests/quest-task-routing.ts) and the [mixed quest trial](../../deploy/trials/deepseek-routing.ts).

### Who made a decision

[Answering a question](../../src/god/apply-quests.ts) alone cannot [pause, resume or reprioritize a quest](../../deploy/tests/god-pause-evidence.ts). Ask for that change explicitly.

Open **Details** and find the decision in the [quest timeline](../../src/quest-timeline.ts). Where you have access, the entry shows the action, the person’s display name and role (global owner, project Owner or Member) and the server time when Ichor accepted it. The [saved decision](../../src/quest-decision.ts) keeps that name and role even if the person later changes their name or loses access. The [event history](../../src/engine/record.ts) keeps a limited number of entries. Older events can lack verified evidence. Ichor leaves missing names and roles unknown. A stopped state alone cannot tell you who stopped the quest or whether they rejected it.

- **Go** approves the current plan. Requesting changes sends it back for revision. A Member can approve a plan or stop work only on their own wish. The [quest permissions](../../src/rights.ts) apply to each control.
- **Reject quest** records the global owner’s confirmed rejection. **Stop** ends work without declaring the wish rejected. Both leave a stopped quest in History.
- Look for accepted instructions, pauses, resumptions, priority and model changes alongside [recovery decisions](recovery.md#check-a-recovery-decision) and [release approval](delivery.md#release). Each entry describes the choice that took effect.

The [quest controls](../../src/engine/orders.ts) record a decision once, whether it came from the quest, Inbox or a [verified conversation](../../src/god/apply-quests.ts). A chat instruction must come from an authorized person and clearly identify the quest and action. Quoted text, an unrelated answer or the God’s own suggestion cannot establish who decided. Ichor never credits autonomous God or engine actions to the person who made the wish.

See the [saved history](../../deploy/tests/quest-decision-record.ts), [conversation](../../deploy/tests/quest-decision-chat.ts), [timeline](../../deploy/tests/quest-decision-timeline.ts) and [phone and desktop](../../deploy/tests/quest-decision-page.ts) checks.

### Reject a quest

Sent a wish to the wrong God? The owner can choose [**Reject quest**](../../src/web/game/reject-quest.tsx) on the quest, its plan or an open question. Right-click an active quest or hold its card on a phone for the same option before release starts. Check the workspace, quest number and title before confirming. This stops work and closes the quest’s questions, but keeps the quest in **History**. To restart it, open the stopped quest in **History** and choose **Try again**. [Rejection checks](../../deploy/tests/quest-reject.ts) cover cancellation and confirmation on phone and desktop.

### Delete a quest permanently

Permanent deletion is separate from **Reject quest** and cannot be undone in Ichor. Use it when the owner wants the quest gone instead of kept as a stopped record. Ask the God in the workspace conversation to delete a named quest, confirm its matching deletion question with **Delete it**, or reject it with an explicit instruction to delete rather than keep it. Only the owner of an active workspace can delete, and only one unambiguous target from the owner’s original request or confirmed answer is accepted. Ambiguous, stale, quoted or member requests leave every quest intact. [Conversation guidance](conversation.md) gives examples, and [God deletion handling](../../src/god/delete-quest.ts) with its [request checks](../../deploy/tests/god-delete-quest.ts) cover direct requests, confirmations and rejected attempts.

[Engine deletion](../../src/engine/delete.ts) validates the target again and removes an active rejectable quest or a stopped unreleased quest with its tasks from the board and History. It stops work, closes its questions and cleans up its server threads and worktrees. Ichor refuses deletion if release may have started, including delivered work, or if another open quest still depends on this one; resolve the named dependency first. Dependent work is never silently unblocked. The quest number stays reserved in that workspace, and shared messages, unrelated records and repository changes remain. Late agent writes and cleanup retries cannot recreate a deleted quest after a restart, and repeating a completed deletion is safe. A refused deletion keeps the quest and reports the reason, without starting replacement work. [Engine deletion checks](../../deploy/tests/quest-delete.ts) cover permissions, dependencies, cleanup, stale writes and restart.

After a restart, [each builder resumes](../../src/engine/part.ts) with the task and branch saved for its quest. Delivering, stopping or retrying a quest leaves [work in other workspaces unchanged](../../deploy/tests/project-quest-restart.ts).

Use **Pause** for a temporary hold, **Stop** to end work and **Start anyway** only after checking a named prerequisite. A question from an agent can occur within a stage. It is separate from plan approval.

The [Leader](../../src/prompts.ts) asks for plan approval when a decision is required before work begins. An authorized repair or merge conflict can proceed while publication still requires a later decision. The [prompt checks](../../deploy/tests/proof-prompts.ts) cover both initial and revised plans.

## Quest priority and queue order

A project Owner can ask the God to put a new or existing quest first, or tap **This one first** on a waiting quest. The [workspace queue](../../src/project-first.ts) moves that quest and its open prerequisites into the earliest ordinary slots already assigned to that workspace. Other workspaces keep their slots. A new choice replaces the previous one in that workspace. Stopping or delivering the quest clears the choice. The global owner’s override still comes first across all workspaces.

The [server](../../src/engine/project-first.ts) checks the current role when applying the request. For a new quest the [God must quote the queue instruction](../../src/god/apply-quests.ts) from the wish. Without it or without the role, the quest is created in the regular queue. See the [chat checks](../../deploy/tests/project-first.ts), [live permission checks](../../deploy/tests/rights.ts) and [queue checks](../../deploy/tests/quest-priority-dispatch.ts).

The global owner can set or change a quest’s priority by asking the God in the workspace conversation (for example, marking a new wish as urgent or telling the God to raise or lower an existing quest’s priority). Only verified owner notes in an active workspace can change priority; member messages, unverified notes and archived workspaces cannot.

| Level | When to use it | What happens in the queue |
| --- | --- | --- |
| `Critical` | Blocking outage, security issue or urgent owner escalation | Starts before `High`, `Normal` and `Low` eligible quests. |
| `High` | Important release or time-sensitive work | Starts before `Normal` and `Low` eligible quests. |
| `Normal` | Default for new and legacy owner quests | Starts after `High` and before `Low`, ordered by age. |
| `Low` | Nice-to-have work that can wait | Starts last unless protected by long wait time. |

- **Ties and generated work.** Equal-priority eligible quests start oldest first by creation time (`at`), breaking remaining ties by quest number (`n`). Generated leftover quests stay behind personal requests, including protected and `Low` quests.
- **One-hour starvation protection.** Any eligible quest that has waited over one hour moves ahead of ordinary priority order so lower-priority work cannot starve indefinitely. Ichor measures this wait from `at` before a plan exists (`posted` or `planning` without `ready`) and from `ready` once planned; changing priority resets neither clock.
- **Overrides and dependencies.** The global owner’s **This one first** override stays separate from priority and continues to take precedence over the normal priority queue. Real dependencies (`after` and file-lock or campaign prerequisites) are still honored before starting.
- **No preemption and parallel capacity.** Changing priority wakes the queue immediately ([record writes](../../src/engine/record.ts)) and persists across restarts, without stopping or preempting work that is already running. Separate workspaces and workers continue to run eligible quests in parallel within shared capacity limits ([queue admission](../../src/line.ts)).
- **Display and privacy.** Active quest headings and delivered quest views show `Critical`, `High`, `Normal` or `Low` with its reason via [`QuestPriorityLine`](../../src/web/game/quest/priority.tsx). Legacy owner quests without a saved priority show `Normal` with a plain default explanation. Member projections ([`member.ts`](../../src/member.ts)) omit priority fields, and restricted guest or member views neither display private reasons nor invent a `Normal` default.
- **Failure behavior.** Invalid levels, missing reasons for non-default levels, overlong reasons (over 160 characters), control characters, secrets, or unauthorized notes are ignored by [God priority handling](../../src/god/quest-priority.ts) without changing the stored quest priority or waking the queue.

See the [God priority checks](../../deploy/tests/god-quest-priority.ts), [priority dispatch checks](../../deploy/tests/quest-priority-dispatch.ts) and [quest page browser checks](../../deploy/tests/game-quest.ts).

See [state and controls](../../src/status.ts), [engine orders](../../src/engine/orders.ts), [review validation](../../src/review-only.ts), [campaign guidance](../cut-a-wish.md) and [task routing tests](../../deploy/tests/quest-task-routing.ts).
