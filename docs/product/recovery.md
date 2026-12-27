# Decisions and recovery

[Handbook](README.md) · [Detailed wait conditions](../waits.md)

## Major changes to Ichor

When a proposal substantially changes how Ichor works, the agent asks the owner before implementation. A quest uses the usual question card. A direct thread asks in that conversation. Approving the described scope also covers the corresponding handbook update. If the impact grows, expect a new question. Release approval remains separate.

The [quest prompts](../../src/prompts.ts) carry the repository rule and prior answers. The [question tests](../../deploy/tests/ask.ts) check both. See [how to decide](README.md) for examples.

## Work needs a person

The global owner’s **Inbox** collects open questions and decisions across workspaces, including pre-release approvals. A [project Owner](access.md#project-ownership) sees only the projects they own in Inbox. They can answer all pending and new questions in those projects, including sensitive approvals. A God can also ask a Member directly. That question stays with its recipient. The phone bar and desktop menu share a count. Open a notification to reach the relevant decision. You can also answer on the map or quest. The same question can appear in the God’s conversation. These are views of one request. When both kinds are waiting, switch between **All**, **Questions** and **Decisions**. [Unsent replies](../../deploy/tests/inbox-touch.ts) survive switching tabs and reloading.

1. Open **Answer** on the map, in Inbox or on a quest. Read all parts and the choices. For ordinary questions you can choose a marked recommendation or write your own answer. Spending, deletion and release decisions require your judgment. For a [stuck quest](../../deploy/tests/help-answer.ts), the suggested retry and **Write a different answer** appear above **Why it stopped**. Open it for a short reason, then **Full details** for the report. See [answer checks](../../deploy/tests/questions.ts). Put credentials in Settings. If the agent’s question could not be read, use **Try again** to recover it.
2. Tap a single choice to send it immediately. For a question with several parts, fill them all and send once. A recommendation is a suggestion. On a phone, Return adds a line and **Send answer** submits. [Decision notes](../../deploy/tests/inbox-composer.ts) also accept line breaks on a phone.
3. Check that the answer reached the waiting agent. Its clock pauses while waiting for the owner. Independent work continues. A restart uses the saved request identity to avoid posting the same question twice.
4. For **Go live**, inspect the proposed release before approving. **Update repository** sends the approved changes to the branch in Details. Without a live version address, delivery ends there. A response in chat to an unrelated question does not resolve that decision.

Use the question card or reply directly to the God’s question. The first valid answer wins. The [answer handler](../../src/orders/answer.ts) checks the request against the [current question](../../src/ask.ts). If someone else answered, the question changed or your permission ended, a stale reply cannot replace the answer. After reconnecting, reopen the quest if you still have access and check what remains open before sending again. Ichor checks queued answers again on reconnect. After demotion or removal, open pages drop decisions you can no longer make. Leave outstanding approvals to a current Owner. See the [scoped decision checks](../../deploy/tests/project-owner-decisions.ts), [answer race tests](../../deploy/tests/answer-delivery-races.ts) and [access checks](../../deploy/tests/rights.ts).

While you still have access and are actively answering a question on the map, in Inbox, on a quest or via a targeted reply in chat, live updates, incoming questions, quest changes and reconnects do not replace the editor, reset Inbox filters, steal focus, clear the active draft or jump the scroll position. The [active answer guard](../../src/web/answer-session.ts) protects the editor even during temporary blur across [Inbox](../../src/web/game/inbox.tsx), the [atlas sheet](../../src/web/atlas/index.tsx), [chat scroll](../../src/web/game/chat/scroll.tsx) and the [composer](../../src/web/composer.tsx). Unsent text and multi-part choices stay saved until you submit or cancel. Once you send or intentionally leave, pending list updates catch up without replaying obsolete focus jumps. If another device answers the same question first, your draft is kept instead of silently discarded and the stale answer is refused. Verified by the [answer stability regression](../../deploy/tests/answer-stability.ts).

If a wish went to the wrong God, choose [**Reject quest**](quests.md) on the plan or a regular question. This closes all open questions for that quest. If the [stage or question has changed](../../src/orders/quest.ts), open the quest again before deciding. [Access checks](../../deploy/tests/rights.ts) cover outdated confirmations and member restrictions.

In Notifications, enable Web Push per device, choose whether to hear about delivery and set quiet hours. The switch turns on when the browser and Ichor confirm. A [temporary subscription failure](../../deploy/tests/notify-subscription.ts) retries once. Choose **Try again** to reconnect. If an embedded browser cannot connect, open Ichor in a full browser. On iPhone, open it in Safari, use **Share** then **Add to Home Screen**, and open the new icon. Member alerts are scoped to their wishes, questions, mentions and replies. Unread chat and pending decisions have separate meanings.

## Work appears stationary

| Observation | Check first |
| --- | --- |
| Waiting for another quest | Read the named dependency and check whether it has delivered or stopped. |
| Waiting for a server or model | Check [placement](fleet.md), free resources, [provider access and limits](models.md). A transient wait can clear on its own. |
| Waiting for access or spending approval | Read the owner action. Repeated agent attempts cannot grant permission. |
| Already pushed | Compare the live version with the target commit before attempting another release. |
| Stuck | Inspect the last task, findings, diff and prior answers. Check whether the God is already repairing or replanning it. |

A [saved wait](../../src/wait-chain.ts) follows the original quest ID even if its displayed number changed. Older waits with only a number need exactly one match in the same workspace. If an ordinary link is missing, ambiguous or points outside the workspace, the [recovery check](../../src/stuck/tick.ts) retries the waiting quest. Timed waits keep their deadline. Older urgent Ichor repairs can cross workspaces when both quests identify each other. Delivery resumes work. A stopped or unverifiable repair asks the owner what to do.

Ichor checks the workspace, quest and open request before [preparing diagnostics](../../src/stuck/files.ts) or [applying a recovery answer](../../src/stuck/answer.ts). An expired answer cannot restart work. See the [workspace recovery checks](../../deploy/tests/project-recovery-waits.ts) and [circular wait checks](../../deploy/tests/wake-chain.ts).

If the quest says it is checking whether an agent started, Ichor looks for the original thread on the named server. [Worker recovery](../../src/engine/worker-start.ts) uses the saved workspace, title, branch and model even after a restart or a change to the allowed servers. Ichor resumes an exact match before preparing another checkout or picking up parked changes. When the initial lookup failed before submission, a successful empty lookup returns the task to the normal queue. An unacknowledged submission stays protected even when the list is empty. Older records without a submission phase require at least five minutes and [two checks on the original worker](../../src/engine/legacy-start.ts) at least 15 seconds apart confirming no matching launch, local branch, remote-tracking branch or worktree. An unavailable worker or ambiguous match keeps the attempt pending. The quest shows the launch check separately from server capacity. [Recovery tests](../../deploy/tests/worker-recovery-outage.ts) cover competing lookups and cleanup during recovery.

When a filtered lookup of saved work fails, [pickup](../../src/park.ts) checks the full remote listing. If both checks fail, the retry reports the Git exit code and keeps the saved work. See the [pickup regression](../../deploy/tests/park-pickup.ts). See [interrupted start checks](../../deploy/tests/worker-dispatch.ts).

A [recovery turn](../../src/god/prompt.ts) points to the stalled quest’s diagnostic files. The next conversation still gets all pending updates. See the [recovery prompt check](../../deploy/tests/recovery-prompt.ts). Owner waits are reported immediately. Ordinary uninterrupted waits generally reach chat after ten minutes and related waits can be grouped. A dropped connection gets one automatic retry after 15 seconds. The quest clock targets an hour excluding owner waits. A replacement can continue from the first agent’s work. Preserve the saved branch and evidence before restarting. Optional Angel findings remain available through **Make a quest of it**.

## Flash Angel review stops without a verdict

A short or full review can ask once in its own thread for missing evidence or a complete answer. If DeepSeek Flash rejects an image tool result (`input_image`), Ichor retires that thread immediately. A fresh Angel checks the work independently using text-only tools. A second image failure or three unsuccessful reviews of the same commit stop automatic review. A restart or automatic repair cannot renew that allowance. The quest keeps the earlier threads, findings, screenshots and proof. See [review recovery](../../src/engine/flash-recovery.ts) and the [bounded recovery trials](../../deploy/trials/flash-verdict-bounded.ts).

Before choosing **Try again**, check the cause in the review history, confirm the fix is live and verify there is no running review or unanswered owner decision. This explicit retry allows a fresh review. Delivery still requires an independent Angel verdict with evidence.

### Live verification for the God and independent Flash Angel

1. Inspect all six Quest 7 attempts, including the activity errors after PNG reads. Record each thread, model and outcome. Preserve the branch, tested commit, proof records, findings and screenshot paths.
2. After the fix is live, check for active work and pending decisions again. If clear, resume Quest 7 through normal recovery. Repeat these checks on another affected quest. Leave an active review alone and wait for any required owner answer.
3. For each quest record the actual DeepSeek Flash model and thread, reviewed commit, number of review attempts and corrections, independent DOM measurements or shell pixel observations returned as text, and screenshot paths for the owner. Check the new activity for the absence of `unsupported tool output part type "input_image"; tool messages carry text only`. Record the verdict accepted by Ichor and its evidence. If no verdict arrives, record the stop reason. Never supply a verdict for the Angel or mark a quest passed manually.

See [question delivery](../questions.md), [push counts](../push-count.md), [stuck handling](../../src/stuck.ts), [answer race tests](../../deploy/tests/answer-delivery-races.ts) and [Inbox approvals](../../deploy/tests/inbox-golive.ts).
