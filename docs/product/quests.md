# Quest lifecycle

[Handbook](README.md) · [Actions and permissions](reference.md)

Check the [quest actions](capabilities.md#actions) for consequences. The quest’s current stage and recovery rules still decide which moves are available.

A [standing policy](automation.md#standing-policies) can change the workspace default for later model selection. It leaves active progress and quest overrides intact. A quota report from an unrelated route cannot authorize a switch. See [Party observations](../../src/engine/part.ts) and progress checks.

A [Grand Quest](planning.md) connects individual quests across workspaces. The saved plan shows their progress together. While another quest is waiting, its prerequisite is protected against deletion and joining into a different quest, even across workspaces.

## Read the quest

A quest created while you’re connected to its workspace gets a [live arrival](../../src/feed.ts), even when it goes straight into planning. Opening the board, reconnecting or gaining access shows existing quests without announcing them as new. See the creation and access checks.

Each [new quest](../../src/engine/orders.ts) gets the next local quest number in its own workspace, starting at Q1 for a new workspace. [Numbering](../../src/quest-numbers.ts) continues each existing workspace from its own highest assigned number, including archived workspaces. Removing or permanently deleting a quest keeps its number reserved in that workspace, even after a restart, so gaps on a board are expected. Follow-ups get a fresh local number in the same workspace.

Every quest also has a stable [global quest ID](../../src/quest-id.ts): new quests receive a canonical uppercase TerraScale ULID, while earlier quests keep their legacy IDs. Numbers and IDs are not renumbered or migrated, and existing quest history, references and links remain intact. Because two workspaces can both have a Q1, identify a quest unambiguously with its workspace link, `ichor quest --project Demo Q1`, or its exact full ID with `ichor quest FULL_ID`. The [quest resolver](../../src/quest-ref.ts), CLI and API checks and two-workspace API checks preserve exact ID case, reject wrong-case or wrong-workspace IDs without cross-workspace fallback, report ambiguity when a bare number matches several workspaces, and keep existing access checks. Numbering checks cover local sequences, follow-ups, archives, reservations and restarts; address checks cover address translation, task changes links and old bookmarks.

The [quest header](../../src/web/game/quest/tabs.tsx) keeps Back, the workspace and the quest number together. It shows the tabs you can use. On **Quest**, look beside them for Watch and Chat when available.

Read the current status, then use the [decision or quest controls](../../src/web/game/quest/active.tsx) above **Now** and **Left**. On a phone, a pending release can put the approval card first. A failed check, pending checks or a lost connection keep the warning above that card. Multiple open questions share one guarded rejection. Changing screen size keeps the same editor, selection and draft. For recorded failures, the [summary](../../src/web/game/quest/summary.ts) keeps raw diagnostics in **Details**. A wait inside a stage, such as a busy server, has its own reason.

Tap a running or waiting [part](../../src/web/game/quest/pulse.tsx) in **Now** or **Left** to open its verification details. Future steps without details are plain text. The original request, its contributors and citable text stay together in **What was asked**.

At the top of the quest page, the [Quest summary](../../src/web/game/quest/summary.tsx) shows a concise plain-language overview from the [summary builder](../../src/web/game/quest/summary.ts). It updates automatically as the quest, tasks, questions, proof and connection change, without waiting for a reload:

- **Original wish and amendments.** It keeps the original request and adds the latest request update, such as `Request updated · …`, beside the current plan or result. Earlier amendments and full history stay in **Details**.
- **Progress and proof.** Progress counts finished tasks. **Proof** shows which checks passed, failed, timed out or never ran. A result such as `4 of 5 checks passed · 1 check timed out.` explains the gap even after delivery. If all requested rows passed, the summary still flags missing or failed extra checks. Open historical results for the recorded checks and images. Open **Verification details** and **Recorded note** for the full text behind the delivery headline. Resolved Angel findings appear under **Cleared problems**.
- **Progress, blocker, remaining work and next step.** The summary names the current stage or task progress, the open blocker, what is left and the next action. A required fix names the problem; awaiting approval says `Plan approval needed.` or `Release approval needed.`; a question, pause, stuck task or delivered follow-up says what is needed. When someone else must act, it says `Waiting for the owner.`; otherwise a wait says work continues when the wait ends.
- **Disconnected or missing information.** Without a live connection, progress starts with `Last known` and the next step says `Reconnect for the latest update.` Restricted or guest views hide private request, amendment, question and result prose. Missing fields are omitted, and technical, secret or command-output text is never turned into a summary line.

When a failed check stops work, open **Proof** and expand **Proof checks and output**. Return to **Quest** to choose **Try again** if available. For a failed push or deployment, [check delivery history](recovery.md#recover-a-failed-delivery) before retrying.

The summary is a short preview, not the evidence. Where your permissions show them, open **Proof** for verification details, **Changes** for the diff and expand **Details** for the plan, tasks, timeline and full reasons. The summary model check covers the words produced across states, evidence, recovery, restrictions and disconnection, and the summary card check covers the visible summary.

The [stage strip](../../src/web/game/quest/journey.tsx) shows the current step and estimated progress. When a timeline is available, active and delivered quests can show the latest three milestones with elapsed time. On an active quest, open [**Developer details**](../../src/web/game/quest/sections.tsx) to replace recent milestones with the full timeline. On a [delivered quest](../../src/web/game/quest/victory.tsx), open the parts and history section first. The [Proof meter](../../src/web/game/quest/proof-overview.tsx) separates proven, failed and remaining checks. When original wish wording is available, [`wishProofRows`](../../src/wish-proof.ts) lists each requested promise in the owner's own words inside [Proof overview](../../src/web/game/quest/proof-overview.tsx) and [`ProofList`](../../src/web/proof.tsx), beside its thumbnail, verified command result or explicit `Not proven` status while folded. Tap a promise (or press Enter) to open its exact evidence: the saved picture in the viewer, or the command with lazily loaded output. An unlinked or missing promise stays visibly `Not proven` before and after expansion and prevents a conflicting all-proven headline, even when an unrelated check passed or the quest is delivered. Existing task checks remain reachable in a separate **Proof checks and output** (or **Task checks**) disclosure without duplicating promise pictures. See the promise-row checks and Proof overview browser checks.

| Saved state | What happens next |
| --- | --- |
| `posted` | A wish is on the board. The engine can claim it when eligible. |
| `planning` | A Leader proposes tasks, files, dependencies and ways to prove the result. |
| `asking` | Review the plan on the gold card in chat. **Change something** opens an editor where you can describe the changes you want. Only **Go** approves the plan on this card. |
| `working` | Agents do their parts. Ichor joins and checks their work. A failed part can return here. |
| `judging` | An Angel reviews the combined result and evidence. Required fixes return to the team. |
| `pushing` | Passed work prepares to join the target branch. |
| `push?` | Owner approval is pending before release. Check the changes and proof. |
| `going` | The push succeeded and Ichor is checking the live version. |
| `delivered` | The configured finish condition has been met. A review-only quest delivers a report. |
| `paused` | Work has been deliberately held. Resume returns to the saved stage. |
| `stuck` | Read the diagnosis and [recovery options](recovery.md) before retrying. |
| `stopped` | Work has ended. Check the reason and permissions before starting again. |

On the gold card, choose [**Show full plan**](../../src/web/game/chat/plan-disclosure.tsx) to read it all. **Show less** returns to the preview. Neither action changes the quest or approves the plan. If the card already shows the full plan, neither control appears. See the plan review checks.

A new requirement during Angel review [returns the same quest to the builders](../../src/engine/review-refinement.ts). The quest keeps its number, original wish, authors, history and completed tasks. Look in **Details** for the added task. A paused quest stays paused and resumes with the new work. If Ichor restarts while saving the task, it restores the missing assignment once. See the pause and recovery trial.

When one part stalls a quest, **Try again** or adding instructions keeps [other running tasks and checks](../../src/engine/again.ts) and their [open questions and pending replies](../../src/engine/retry-flight.ts). Ichor checks the original worker before replacing a pending launch. If a replan timed out during launch, the Leader resumes first, even when tasks from the previous plan are still listed. See the retry checks.

A [completed earlier attempt](../../src/prior-worker.ts) with the same title on a different branch can be ruled out when the quest history and worker agree and no work or questions are pending. A saved attempt after a provider failure resumes under a distinct title once Ichor verifies the earlier turn and checkout. An active writer still blocks a replacement. The same-title recovery checks also verify that an unacknowledged writer stays protected. A [first read-only scout](recovery.md) may return to the queue once after two independent checks confirm the work is absent.

When a [recurring defect](recovery.md#when-several-quests-hit-the-same-defect) blocks work, the original quest stays stuck with a saved link to its [repair quest](../../src/stuck/root-repair.ts). Other quests with the same diagnosis can wait on that repair. Once delivery and regression evidence are verified, each eligible quest [returns to the queue](../../src/engine/again.ts) with its own tasks, dependencies, approvals and checks. The original quest still has to pass its own review. See the resumption checks.

A [new request](../../src/god/notes.ts), a finished task or a [change of stage](../../src/engine/record.ts) wakes the engine. A released workshop wakes queued judging or release work, a finished task or proof result schedules a follow-up check for an in-flight quest, and a new release arriving during an active push triggers one follow-up pass after that push succeeds. It checks the normal queue, file locks and approvals before continuing. Repeated status updates, idle workshop releases and failed release passes leave the timer alone. When the last prerequisite delivers, an eligible resumed quest gets a fresh queue check without waiting for the next poll. The [engine](../../src/hear.ts) combines simultaneous signals into one check. An open owner decision still holds the quest. See the wakeup test, scheduler wakeup regressions and request-to-live benchmark, which runs the production scheduler locally with simulated model replies and deployment.

### Who requested and refined the quest

On an active or delivered quest, expand **Details** to see who was involved. The **original requester** appears with the time they sent the wish. The **verified human creator** appears separately with the time the quest was created. Each **contributor** appears with the time their refinement was recorded.

Edits, retries and restarts preserve the recorded times. Replaying a message adds no duplicate credit. Splitting a campaign keeps the original request and its time with each part. Ichor never credits a person for automated work, including the split itself.

[Attribution](../../src/quest-attribution.ts) follows your existing permissions. [Details](../../src/web/game/quest/attribution.tsx) omits entries when evidence is missing or private to someone else. Ichor never guesses who acted on an older quest. See the record checks, access checks and page checks.

## Reuse a delivered method

Once a quest reaches `delivered`, the global owner can choose **Make skill** on its delivery page in an unarchived workspace. Project Owners cannot use this action. Compare the suggested steps and checks with **Proof**. A delivered review establishes what was examined, without implying that a change shipped.

**Save draft** keeps edits private. **Cancel** shares nothing. Reopen **Make skill** on the same quest to resume the saved version or check an interrupted acceptance. Only **Accept and share** adds the exact reviewed revision to the library for owned and rented workers. The quest’s delivery status, history and proof stay intact.

See [review and conflict recovery](automation.md#make-a-skill-from-a-delivered-quest), the [draft editor](../../src/web/game/skill-draft.tsx) and browser checks.

## Reuse a delivered quest

Open a [delivered quest](../../src/web/game/quest/victory.tsx) in **History** and choose **Use as template**. You need access to the source and permission to plan in its active workspace. If the quest is still running, stopped or unavailable, start a new wish with **Plan first** instead.

Each copy opens a [fresh private draft](planning.md#plan-the-next-sdk-release) with the original brief and its **Proof required** checklist in order. Private replies, previous answers, execution results, evidence outcomes and approvals stay out. Editing the copy leaves the original quest, its proof and its history unchanged. No work starts and no permissions transfer.

The SDK release check compares the editable text with a delivered example and checks exclusions, access and the original history.

## Watch a quest

Open a quest you can see in an active workspace and choose **Watch**, even if someone else requested it. Choose **Unwatch** on the same quest to stop milestone alerts. Your [private watch](access.md#private-quest-watches) gives you no extra controls.

Only new [milestones](../../src/quest-watch-push.ts) count. These include a plan becoming ready, work starting, the Angel starting review, requesting a fix or passing the work, and delivery starting or finishing. You can also hear when work gets stuck, pauses, resumes or stops. Routine progress and earlier history stay on the quest. See [missing or repeated alerts](recovery.md#quest-watch-alerts).

### Set a deadline and read a change

On a quest with estimates, the global owner can set a private deadline. Enter a [local date and time](../../src/quest-deadline.ts), such as this Friday at 4 pm. Edit the time to move the deadline or clear it to stop deadline warnings. Neither action changes whether you watch the quest. Unwatching leaves the deadline in place.

A [forecast](../../src/quest-deadline-forecast.ts) that crosses from on time to late warns you once. For a 4 pm deadline, a move from 3:55 to 4:07 is one slip. A further move to 4:10 is still the same slip. If the forecast returns to 3:58 and later crosses 4 pm again, that is a new slip. An unknown finish does not reset the warning. Look for the prerequisite holding up delivery when the forecast identifies one.

Compare the previous estimate with the revised estimate. For example, a move from 3:55 to 4:07 means 12 minutes later. If the history ties that delay to a retry because a server stopped answering, Ichor gives that reason. When history cannot explain the change, Ichor shows the times without guessing why. Neither a revision nor your chosen deadline replaces the [private first estimate](#first-and-current-estimates).

See [saved settings](../../src/quest-watch.ts), watch and deadline permissions, [estimate revisions](../../src/status/eta.ts), deadline and retry checks and handbook checks.

## Set a quest deadline

As the [global owner](access.md#quest-deadline-privacy), open **Deadline** beside the timing information on an active quest.

1. Enter a weekday and time, such as `Friday by 4 pm` or `monday by 9:30 am`. Ichor picks the next Friday at 4 pm, including today if it’s Friday before 4 pm. At 4 pm or later on Friday, it picks the following Friday. For a specific local date and time, use `YYYY-MM-DD HH:mm` or `YYYY-MM-DDTHH:mm`.
2. A new deadline uses your browser’s time zone. Check the weekday, full date, time and zone in the preview, for example `Friday, 2027-01-01 16:00 America/Sao_Paulo`. Choose **Save** to keep that exact instant and zone.
3. To move the deadline, edit it in the saved zone, check the new preview and save again. Even on a device in another zone, the quest shows the original zone. Choose **Clear** to remove the deadline.

The [local time resolver](../../src/quest-deadline.ts) rejects invalid dates, past times and unsupported zones. If a clock change skips that minute or makes it occur twice, choose a different, unambiguous time. See the time checks and [how to recover an interrupted edit](recovery.md#recover-a-deadline-edit).

The deadline is your target. Ichor’s delivery estimate can change independently. Setting, editing or clearing the target leaves scheduling priorities, notification preferences and milestone watching unchanged.

### When the forecast passes your deadline

Look beside **Deadline** for **Past deadline**. Ichor compares the estimated finish with the saved instant and shows the forecast in the saved time zone. It uses the current “about” estimate before rounding it for display. Finishing exactly on target counts as on time. An upper bound alone, an estimate waiting for your decision or an unknown finish cannot establish a miss.

Parallel prerequisites can run at the same time. Ichor names a quest only if removing its wait alone would bring the forecast back on time, with the same workers and queue. If two waits tie or the queue alone would make you late, you can still see the late forecast without a dependency. This comparison is separate from **Takes longer**, the first estimate and milestone watching.

See the [forecast comparison](../../src/status/deadline-forecast.ts), parallel and queue examples and [when another warning can appear](recovery.md#when-a-deadline-warning-returns).

## Read the delivery estimate

On the board, **Checking** means Ichor is compiling or testing the work before Angel review. The board counts those quests separately from agents. When the timing of similar quests varied widely, the board shows an estimated upper bound. Extra reviews or repairs can take longer.

Use the **first estimate** Ichor showed you as the baseline. Compare delivery with that original deadline. A **revised estimate** answers “How much longer from here?” after a change such as a retry or a new dependency. It never resets the comparison. Q53 saves the [first numeric display](#first-and-current-estimates) through revisions. The [reliability report](operations.md#track-first-estimate-reliability) uses that saved promise even if delivery crosses an estimator release.

On the board and quest page, **after you choose Start** means the estimate starts when you approve the plan. The estimate check confirms this is the same forecast as **after your Go** on other surfaces.

In the [quest status](../../src/status/eta.ts), **about** gives the midpoint and **at most** gives the upper bound. A repair or full Angel review can show only an upper bound. **After your Go** or **after you decide** starts the clock at that action. Until then the deadline is pending. Ichor does not predict how long you will take to answer.

When the final **Live** step and the whole quest show the same time, Ichor shows it once. A different step estimate stays visible, including while you decide or wait for a prerequisite.

On the active quest page, the owner sees the previous visible estimate and the revised value beside the current estimate when the expected finish moves. For example, if **about 15 min** becomes **about 17 min** after 10 minutes, only 5 minutes remained on the old clock. The finish is **12 minutes later**. A shorter wait than those 5 minutes means an earlier finish. A normal countdown or a repeated render creates no revision. The [active page](../../src/web/eta-revision.ts) remembers the latest visible number for the next comparison while keeping the last change on screen.

The [comparison](../../src/status/eta-revision.ts) matches **about** with **about** and **at most** with **at most** for the same start and delivery target (Live or Done). Ichor uses the midpoint when both estimates show it, or the upper bound when only that bound is shared or changes on its own. While the same Go or decision is pending, compare durations without subtracting elapsed time. Without a comparable previous display, Ichor shows no difference. It never fills that gap from the private first estimate. See the arithmetic checks.

When the **Takes longer** explanation applies to this change, you might see “12 minutes later because the Angel requested a fix.” Ichor gives a reason only when the quest history ties it to this delay. Ichor says the Angel requested a fix only when the review sent the work back for repair. A failed check, a problem joining changes or a failed live verification can each explain a delay on its own. A retry alone does not identify the cause.

If the evidence is missing, stale or ambiguous, the revised estimate appears without a reason. The private first estimate stays unchanged. See the [delay rules](../../src/status/eta-delay.ts), history examples and quest page replay.

If a prerequisite blocks all remaining work, the [one-hour budget](../../src/engine/hour.ts) pauses. Finished tasks stay on the quest. When the last prerequisite clears, the remaining budget resumes, even if a worker is unavailable. Your deadline and required checks stay in place. See the timed replay.

The [forecast](../../src/eta/forecast.ts) uses information available at forecast time. A wait for another quest is included in the total. When several prerequisites run in parallel, the longest wait sets the delay. Queue position and available capacity matter because ready tasks can share a worker only within its slot and model limits. For a quest waiting for room, the [schedule](../../src/eta/schedule.ts) can start work on free slots while busy workers finish, within the reported capacity. With too little history or a blocker whose finish is unknown, expect **Too early to say**. A missing time never means zero minutes.

Allow time after the builders finish for combined proof, Angel review, any required fixes and release, including live verification where configured. See the [stage estimates](../../src/eta/estimate.ts), display checks, revision checks and [delivery comparisons](delivery.md#compare-estimates-and-completion-time).

## What an estimate promises

The [shared ETA formatter](../../src/status/eta.ts) decides both the words shown and the structured promise recorded beside them. A displayed "about" number gives the rounded midpoint; "at most" gives the rounded upper bound. Conditional text such as "after your Go" or "after you decide" starts only at that decision and shows no upper cap, so it records no upper bound. At-most-only text shows no midpoint. Short labels keep the same start condition and Live or Done target while carrying only the number they display, and waiting for another quest is already included in the totals. Guests, archived workspaces, small or paused quests, stopped, stuck or delivered quests, and too-early estimates show no presentation. Each known estimate exposes its quest, displayed minutes when present, start condition, target, estimator way and explicit version in `presentation` and `shortPresentation` without changing the existing raw estimates or wording. Presentation checks compare those values with the actual full and short strings and verify that repeated formatting changes nothing.

### First and current estimates

The first numeric estimate the owner actually sees is saved as private evidence, separate from the changing forecast. The [shared formatter](../../src/status/eta.ts) supplies the displayed promise in `presentation` or `shortPresentation`: `middleMin` when "about" is shown, `upperMin` when "at most" is shown (upper-only text has no midpoint), the conditional `start` (`shown`, `go` for "after your Go", or `decision` for "after you decide"), the delivery `target` (`live` or `done`), and the estimator `version` (`ETA_ESTIMATOR_VERSION` for current forecasts or `eta-1` for the baseline, plus the estimator way). The [observation receiver](../../src/eta-observation.ts) adds the server `at` timestamp and presenting channel (`page`, `cli` or `api`). It accepts only the exact full or short wording the formatter would produce at the current or immediately previous 30-second step, so callers cannot send their own numbers, times, target, version or channel. Unknown or too-early estimates, guests, archived workspaces, small quests, paused, stopped, stuck or delivered quests, and background calculations not presented to the owner are excluded.

The [first-estimate store](../../src/first-eta.ts) keeps only the winning observation, immutable through later forecasts, concurrent acknowledgements, replanning, retries, pauses, restarts, delivery and stale writes. It adds a private record without rewriting older quest history, while the owner continues to see the current forecast as it changes. A racing writer keeps the first stored observation; permanent quest [deletion](../../src/engine/delete.ts) removes the evidence so old documents or delayed acknowledgements cannot restore it. See the first-estimate checks, observation checks, route checks and command-line checks.

### Authorized presentation and evidence

Only the owner's own presentation is recorded. The same-origin owner page acknowledges through `/eta/seen`; the [command line](../../deploy/eta-cli.ts) acknowledges the full text only after printing it; and an explicit owner API client acknowledges through `/api/eta/seen`. The [presentation routes](../../src/main.ts) require the owner session (or the Ichor bearer key for the command line and API, with the command-line marker selecting the CLI channel), and the [receiver](../../src/eta-seen.ts) enforces request size, exact shape and workspace scope. Ordinary reads such as state, history, quest output polling or event streams record nothing, and guest or member views neither show ETA evidence nor change it. A denied, malformed or stale acknowledgement stores nothing; when storage is unavailable the page gets a retryable service error and the command line ignores the failed acknowledgement instead of failing or retrying a stale estimate.

Quests that first showed a number before this evidence was kept have no saved original. Ichor leaves that history absent instead of reconstructing it from the current quest, forecast or timestamps. Trusted server-side audit code reads the immutable evidence with `firstEta(quest)` in the [first-estimate accessor](../../src/first-eta.ts); it is never added to quest documents, member projections, API state, history, streams or pages, and the guide exposes no private storage location. Handbook checks verify these distinctions and their links, alongside the formatter checks.

### Visible owner page observation

Each quest keeps the first estimate the owner actually saw, with its timestamp, rounded middle and upper minutes when shown, start condition, target, estimator way and version. Once recorded it stays unchanged through later forecasts, concurrent observations, replanning, retries, pauses, restarts and delivery, and is erased with permanent quest deletion. Legacy quests without evidence remain valid, and the private record is only for trusted audit reads, never member or guest projections. See observation checks and first-ETA checks.

The owner's page acknowledges a displayed estimate through same-origin [`POST /eta/seen`](../../src/eta-seen.ts) only for actual mounted, intersecting numeric text in a visible tab on an active global-owner page, using the shared presentation's quest identity. The [page observer](../../src/web/eta-seen.ts) ignores server renders, hidden tabs, hidden or detached elements, off-screen content, guests, read-only try sessions and unknown text. It coalesces by quest, preserves the first pending payload across rerenders, retries transient failures with bounded backoff, and drops pending observations when the account changes. Visible-estimate checks exercise the real EtaLine boundary.

## Campaigns from chat

With [ordinary Send](conversation.md#track-several-outcomes-from-one-message), the God can group one message into several campaigns in the same workspace. A campaign can contain more than five requested outcomes. Open each quest to check its own scope against the original message, author and time. A shared source or position in the list creates no dependency.

Closely related outcomes sharing a release or check stay in one quest with parallel builders. Each outcome keeps its source and requires its own evidence in **Proof**. Separate ticket IDs, unrelated work and different approval boundaries normally get separate quests. One ticket can have several independent deliveries. Explicit grouping instructions apply within permissions. The [grouping checks](../../src/god/outcome-grouping.ts) and regression cover shared delivery, mixed tickets and conflicts. The parallel delivery trial checks six linked outcomes from Send through [Angel verification](../../src/engine/judging.ts) and delivery.

The [readiness check](../../src/engine/coverage-readiness.ts) counts eligible or already active work as ready. Independent quests can run in parallel within worker capacity and model rules. A real prerequisite, shared file conflict, unavailable slot or pending approval can keep a quest waiting. Check its blocker before retrying the request. Planning can overlap while builders wait for a prerequisite to land. Follow the existing quest as the blocker clears.

The owner approved this default across all workspaces on December 28 after [36 scripted benchmark runs](../cut-a-wish.md#shared-delivery-benchmark). These timings describe the scripted workload only.

See [outcome matching](../../src/god/outcome-coverage.ts), engine scenario and [deployed verification](#verify-ordinary-send-after-release).

## How the plan changes

- **Small change.** One clear low-risk result in one area can skip the Leader and go to one builder and a quick Angel review. The test, guide and styles it needs belong to it. The God, the builder and the Angel read [the same scope](../../src/small.ts), and the God decides it for every new quest. [As soon as the builder has pushed](../../src/engine/small-result.ts), Ichor reads which files really changed. When the change shows on a page, the Angel is asked for a picture at 360, 390 and 1440 px, and **Proof** shows it as missing until one is saved. The [builder instructions](../../src/prompts.ts) ask for one focused command that Ichor can run in a fresh checkout. A deletion, more than eight changed files or sensitive work such as authentication, keys, storage, billing, deployment or engine changes sends it through normal planning, where the usual approvals apply. In Ichor’s own workspace that holds for every server file: only the page, its tests and the guides stay in the fast lane. The changed files are read again before the Angel starts. See the recorded request of quest 190 and leaving before anything is joined.
- **Review only.** Every task must explicitly be a scout. Deliver findings without changing code. Splitting the review or leaving part for another quest is rejected.
- **Leader splitting.** The [Leader](../../src/cut.ts) can split an existing quest to deliver the smallest useful result first. Related edits for one outcome stay together. A first plan over four tasks or fifteen distinct files normally prompts a request to split it into two to five smaller quests. For one owner request, [five to fifteen tasks](../../src/engine/plan-parallel.ts) (disjoint builders, plus any disjoint-file testers and file-free read-only scouts) can proceed on the first plan when writers own distinct files (up to fifteen total) and fit in two waves on eligible owned workers. The plan checks require every task and dependency to survive parsing. Explicit splits and approval checks still apply. Asking for one quest keeps all tasks together. The [request](../../src/campaign.ts) “Don’t split” works across line breaks and with either a straight or a curly apostrophe. “One quest per topic” allows a split. A Leader can expand an existing campaign only within the five-quest split limit. This limit never removes outcomes from the God’s original inventory. Campaign checks cover both limits. Independent campaign steps can run together. A true prerequisite can let planning proceed while holding implementation until the earlier work lands. [Splitting a campaign](../../src/engine/cut.ts) updates only that workspace’s steps and dependencies.
- **Named prerequisites.** Once an earlier quest in the same workspace has a plan, the [Leader](../../src/prompts.ts) can plan on top of it. Ichor keeps that plan and [holds builders](../../src/line.ts) until the prerequisite lands. If the Leader replies only with a [wait](../../src/engine/planning.ts), repeated replies count once, even after a restart. When the prerequisite lands, planning resumes if a plan is still missing. The [board](../../src/web/game/board/model.ts) links each group to its own workspace’s prerequisite, leaving missing numbers unlinked. See the dependency checks. When a stuck quest is waiting for several named prerequisites, the [quest card](../../src/web/game/glance/quest-text.ts) and [status](../../src/status/waits.ts) show which ones still block it. If quests 102 and 111 are required and 102 delivers first, the wait now names 111. Check the partial delivery and restart test. The [quest summary](../../src/web/game/quest/summary.ts) shows the number of completed tasks during that wait and keeps your open question first.
- **Parallel work.** The Leader aims for delivery in under ten minutes, including planning, edits, combined checks, Angel review and release. Each independent change gets its own builder when possible. The [scheduler](../../src/engine/record.ts) checks newly registered Leader, builder and Angel turns without waiting for the next poll. Simultaneous starts on the same worker and repository [share one Git refresh](../../src/t3.ts). Later starts fetch again to see new commits. [Queue admission](../../src/line.ts) lets quests start together when their workspaces use separate workers, while shared capacity tests guard against counting the same slot twice. See the one-turn planning test and six-task benchmark with simulated providers and deployment. When slots are scarce, [ready tasks](../../src/engine/ready-tasks.ts) that unblock the longest chain go first. See the two-slot test and delivery benchmark. [Builder rounds](../../src/engine/builder-rounds.ts) give every eligible ready quest one builder before any quest that is already running receives extra builders, then use remaining capacity immediately for additional parallel tasks; a wide quest may receive extra builders later. Running work is never interrupted. If a builder’s start reply is lost, [the scheduler](../../src/engine/builder-dispatch.ts) counts that start while Ichor looks for the original thread, so another ready quest can take the next free slot. Waiting for an owner decision or checking a previous launch does not reserve a new slot on a shared worker. A task name never makes work optional: required builders and independent proof must finish, including tasks whose titles start Check, Verify, Test, Prove, Try, Measure, Benchmark or Compare. Running work, pending launches, edits and questions stay protected. Only explicitly optional, untouched measurement work may be left out safely, when the rest is done and nothing waits on it. Ichor records that omission in the quest history and remaining work; inspect the quest record (`ichor quest Q`), then use **Changes** and **Proof** to check what shipped and the independent evidence. See the [working loop](../../src/engine/working.ts) and safe-omission regression. When slots return, eligible waiting quests take fair turns so none starves, while existing explicit priority, declared dependencies, shared-file turns, permitted models and unavailable capacity still hold. Builder-round tests check those limits. The builder-rounds benchmark test and simulation trial compare identical workloads before and after in simulation, reporting median time to first builder, concurrent quests and overall completion time.
- **Shared files.** Tasks naming the same file take turns. If one task edits two files and two others each edit just one of them, the [planner](../../src/engine/file-order.ts) can start the two independent edits together and give both results to the third builder. It keeps explicit prerequisites. Give each task its own files and proof, including any handbook section it owns. Builders read their diffs and push their assigned branches. [Combined verification](delivery.md) follows.

### How a queued task gets its worker

In any workspace with **Go on with another**, one normal quest can [mix the models you allow](models.md#how-auto-chooses). OpenCode DeepSeek V4.1 Flash is preferred for [bounded routine work](../../src/flash-work.ts) such as tracing callers, editing a named helper or writing focused tests in specified files. The everyday card remains exclusive to God-marked small quests. Sensitive paths, UI work, benchmarks and difficult changes stay with suitable specialists. CLI Proxy Flash receives text-only tool outputs, so give visual or media inspection to a capable worker.

[Dispatch](../../src/task-routing.ts) reassesses waiting tasks at their next start, preserving explicit choices, specialist cards and account routes. Flash needs a current listing on a permitted worker. If unavailable, only a suitable permitted alternative can take over under the workspace’s fallback rules. Otherwise the task waits. Running and finished work stays put. Combined checks and independent DeepSeek Flash Angel review still apply. Verify routing cases and the mixed quest trial.

For one outcome, the [Leader](../../.claude/skills/ichor-parallel-plan/SKILL.md) gives each independent change a small brief with one observable result and one writer per file. The [planner](../../src/engine/plan-parallel.ts) counts each worker slot once per wave with the same choice that dispatch makes. Before an automatic assignment starts, the [placement check](../../src/engine/threads.ts) verifies its exact account and effort again. If the choice changed meanwhile, the task chooses again. See the eight-builder simulation.

### Who made a decision

[Answering a question](../../src/god/apply-quests.ts) alone cannot pause, resume or reprioritize a quest. Ask for that change explicitly.

Open **Details** and find the decision in the [quest timeline](../../src/quest-timeline.ts). Where you have access, the entry shows the action, the person’s display name and role (global owner, project Owner or Member) and the server time when Ichor accepted it. The [saved decision](../../src/quest-decision.ts) keeps that name and role even if the person later changes their name or loses access. The [event history](../../src/engine/record.ts) keeps a limited number of entries. Older events can lack verified evidence. Ichor leaves missing names and roles unknown. A stopped state alone cannot tell you who stopped the quest or whether they rejected it.

- On the [board](../../src/web/game/board/model.ts) or [quest page](../../src/web/game/quest/summary.ts), **Start** approves the plan and begins building. The board checks and summary checks cover both labels. Requesting changes sends it back for revision. A Member can approve a plan or stop work only on their own wish. The [quest permissions](../../src/rights.ts) apply to each control.
- **Reject quest** records the global owner’s confirmed rejection. **Stop** ends work without declaring the wish rejected. Both leave a stopped quest in History.
- Look for accepted instructions, pauses, resumptions, priority and model changes alongside [recovery decisions](recovery.md#check-a-recovery-decision) and [release approval](delivery.md#release). Each entry describes the choice that took effect.

The [quest controls](../../src/engine/orders.ts) record a decision once, whether it came from the quest, Inbox or a [verified conversation](../../src/god/apply-quests.ts). A chat instruction must come from an authorized person and clearly identify the quest and action. Quoted text, an unrelated answer or the God’s own suggestion cannot establish who decided. Ichor never credits autonomous God or engine actions to the person who made the wish.

See the saved history, conversation, timeline and phone and desktop checks.

### Reject a quest

Sent a wish to the wrong God? The owner can choose [**Reject quest**](../../src/web/game/reject-quest.tsx) on the quest, its plan or an open question. Right-click an active quest or hold its card on a phone for the same option before release starts. Check the workspace, quest number and title before confirming. This stops work and closes the quest’s questions, but keeps the quest in **History**. To restart it, open the stopped quest in **History** and choose **Try again**. Rejection checks cover cancellation and confirmation on phone and desktop.

### Delete a quest permanently

Permanent deletion is separate from **Reject quest** and cannot be undone in Ichor. Use it when the owner wants the quest gone instead of kept as a stopped record. Ask the God in the workspace conversation to delete a named quest, confirm its matching deletion question with **Delete it**, or reject it with an explicit instruction to delete rather than keep it. Only the owner of an active workspace can delete, and only one unambiguous target from the owner’s original request or confirmed answer is accepted. Ambiguous, stale, quoted or member requests leave every quest intact. [Conversation guidance](conversation.md) gives examples, and [God deletion handling](../../src/god/delete-quest.ts) with its request checks cover direct requests, confirmations and rejected attempts.

[Engine deletion](../../src/engine/delete.ts) validates the target again and removes an active rejectable quest or a stopped unreleased quest with its tasks from the board and History. It stops work, closes its questions and cleans up its server threads and worktrees. Ichor refuses deletion if release may have started, including delivered work, or if another open quest still depends on this one; resolve the named dependency first. Dependent work is never silently unblocked. The quest number stays reserved in that workspace, and shared messages, unrelated records and repository changes remain. Late agent writes and cleanup retries cannot recreate a deleted quest after a restart, and repeating a completed deletion is safe. A refused deletion keeps the quest and reports the reason, without starting replacement work. Engine deletion checks cover permissions, dependencies, cleanup, stale writes and restart.

After a restart, [each builder resumes](../../src/engine/part.ts) with the task and branch saved for its quest. Delivering, stopping or retrying a quest leaves work in other workspaces unchanged.

Use **Pause** for a temporary hold, **Stop** to end work and **Start anyway** only after checking a named prerequisite. A question from an agent can occur within a stage. It is separate from plan approval.

The [Leader](../../src/prompts.ts) asks for plan approval when a decision is required before work begins. An authorized repair or merge conflict can proceed while publication still requires a later decision. The prompt checks cover both initial and revised plans.

## Quest priority and queue order

When several quests wait for the same work, the [waiting group](../../src/web/game/board/chain-plate.tsx) names the blocking quest. **Show all** reveals the rest of the group. A search already shows every match. Opening the group leaves the queue order alone.

A quest in `judging` runs its checks and Angel review on its own branch (`ichor/q<n>`), independently of other quests. An unrelated deployment [marks main as changed](../../src/engine/turn.ts) without changing queue order, priorities, or resetting active reviews. After a restart, [review](../../src/engine/judging.ts) loads the saved proof files it needs. If storage is temporarily unavailable, the quest keeps its place or its running Angel while Ichor retries. Missing, damaged or wrong-workspace evidence requires fresh checks. Rotating the host’s signing key triggers a compiler-only refresh when the ordinary checks remain valid. Open **Proof** to inspect the evidence. If the work or requirements changed, Ichor checks the affected work again. The Angel must still pass it, and [release checks](delivery.md#release) cover the final merge with main. See the queue and cold restart tests and branch isolation checks.

A project Owner can ask the God to put a new or existing quest first, or tap **This one first** on a waiting quest. The [workspace queue](../../src/project-first.ts) moves that quest and its open prerequisites into the earliest ordinary slots already assigned to that workspace. Other workspaces keep their slots. A new choice replaces the previous one in that workspace. Stopping or delivering the quest clears the choice. The global owner’s override still comes first across all workspaces.

The [server](../../src/engine/project-first.ts) checks the current role when applying the request. For a new quest the [God must quote the queue instruction](../../src/god/apply-quests.ts) from the wish. Without it or without the role, the quest is created in the regular queue. See the chat checks, live permission checks and queue checks.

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
- **Display and privacy.** In the owner view, [quest priority](../../src/web/game/quest/priority.tsx) shows `Critical`, `High`, `Normal` or `Low` and the reason. A non-default priority or a saved reason appears near the active title. The default `Normal` explanation appears with the supporting details. When the release card comes first on a phone, or after delivery, look below the controls for priority. [Member projections](../../src/member.ts) omit priority fields. Restricted views hide private reasons and never invent a default.
- **Failure behavior.** Invalid levels, missing reasons for non-default levels, overlong reasons (over 160 characters), control characters, secrets, or unauthorized notes are ignored by [God priority handling](../../src/god/quest-priority.ts) without changing the stored quest priority or waking the queue.

See the God priority checks, priority dispatch checks and quest page browser checks.

See [state and controls](../../src/status.ts), [engine orders](../../src/engine/orders.ts), [review validation](../../src/review-only.ts), [campaign guidance](../cut-a-wish.md) and task routing tests.

## Multi-repo quests

In a workspace with [additional repositories](conversation.md#multiple-repositories-in-one-workspace), a single quest can branch, build, prove, diff and land across several repositories together ([`repos.ts`](../../src/repos.ts), [`quest-repos.ts`](../../src/engine/quest-repos.ts)). The Leader assigns each task a repository (`repo`), so edits to matching filenames in different repositories run in parallel ([`file-order.ts`](../../src/engine/file-order.ts)). Ichor creates the quest branch (`ichor/q<n>`) in every touched repository, runs proofs per repository, gives the Angel diff commands for every touched repository ([`judging.ts`](../../src/engine/judging.ts)), and exposes per-repository views (`repo-<id>`) in **Changes** ([`route.ts`](../../src/changes/route.ts)). See the multi-repo checks.

## Verify ordinary Send after release

The December 28, 2026 approval covers ordinary God chat in all workspaces. Use only synthetic data in an authorized, isolated disposable test workspace with a disposable repository, harmless work and existing free capacity. No private backlog, Bryta access or modification, paid resources or destructive actions. If isolation or authorization is unavailable, record the live check as unproven.

1. Ichor runs the joined checks once. Regenerate tables with `bun deploy/product-docs.ts --write`, then include `bun deploy/tests/god-coverage-docs.ts`, `bun deploy/tests/product-docs.ts`, `bun run starts`, `bun run check` and automatic full TypeScript verification. Keep normal Angel and release gates. For `bun deploy/trial.ts 'ordinary outcome coverage'`, retain raw before and after output, exit codes and revisions. Confirm the previous engine loses requested work and the joined engine passes. A missing import proves nothing.
2. Run `bun deploy/ichor.ts live COMMIT` with the full release SHA. Record the actual deployed SHA from `/health` before and after the exercise. The command also accepts a later revision containing the commit. Keep evidence for each revision separate.
3. Use the Portuguese fixture exactly as the trial constructs the incoming message. From the repository root run `bun -e 'import { godOutcomes } from "./deploy/fixtures/god-outcomes.ts"; process.stdout.write(godOutcomes().text)'` and paste the exact output into an empty test workspace’s God chat. Verify 8,423 characters, 17 numbered tickets and ticket 17 starting beyond character 8,000. Tap **Send** once. Capture the message ID, pending and processing states, final reply and links after reload. In a separate ambiguous example capture **Needs answer**, answer it and check the pending row disappears on completion.
4. For each linked number run `bun deploy/ichor.ts quest --project WORKSPACE Q1` with the test workspace ID and actual number. Compare the chat with saved records and the workspace board. Expect 19 distinct quests in six campaigns, including one group above five, two outcomes each for tickets 6 and 7, and zero unresolved items. Check author, time, source excerpts and item scope. Record actual created, reused, ready and waiting counts at receipt time. Ready plus waiting must equal created. List every unresolved item and reason on any mismatch.
5. In a fresh synthetic request, send six related edits sharing one verification. Check for six keys linked to one quest, overlapping builders and separate proof for each outcome. Repeat with two related edits on ticket A and one on ticket B. Expect two quests and three outcomes. Verify explicit one-quest and separate-quest instructions in disposable cases.
6. Capture overlapping builder start and finish times on independent quests. Match a real prerequisite to its delivery and the dependent builder’s later start. Check file conflicts and capacity waits clear without bypassing model rules. Reload and compare IDs for duplicates. In separate harmless cases try one explicit single quest, dictation, an attached document and private Plan first. Verify no launch before the author’s reviewed Start. For live recovery, reference a missing synthetic attachment alongside a clear ticket. Capture the unresolved reason, supply the missing text in reply and verify the earlier ticket appears only once.
7. Have an independent Flash Angel inspect raw engine evidence and authorized live chat, persisted records and scheduling evidence directly. Check overflow and interrupted recovery through restart, outstanding items only, stable IDs on replay, rejected invented work, workspace isolation, unauthorized requests and financial and destructive approval holds in the isolated engine trial. Never trigger protected actions live. Record each missing observation as unproven, including live recovery or waits seen only in simulation.

See the handbook check and [release evidence](delivery.md).
