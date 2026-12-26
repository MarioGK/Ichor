# Decisions and recovery

[Handbook](README.md) · [Detailed wait conditions](../waits.md)

## Major changes to Ichor

When a proposal substantially changes how Ichor works, the agent asks the owner before implementation. A quest uses the usual question card. A direct thread asks in that conversation. Approving the described scope also covers the corresponding handbook update. If the impact grows, expect a new question. Release approval remains separate.

The [quest prompts](../../src/prompts.ts) carry the repository rule and prior answers. The [question tests](../../deploy/tests/ask.ts) check both. See [how to decide](README.md) for examples.

## Work needs a person

The owner’s **Inbox** collects open questions and decisions across workspaces, including pre-release approvals. The phone bar and desktop menu share a count. Open a notification to reach the relevant decision. You can also answer on the map or quest. The same question can appear in the God’s conversation. These are views of one request. When both kinds are waiting, switch between **All**, **Questions** and **Decisions**. [Unsent replies](../../deploy/tests/inbox-touch.ts) survive switching tabs and reloading.

1. Open **Answer** on the map, in Inbox or on a quest. Read all parts and the choices. For ordinary questions you can choose a marked recommendation or write your own answer. Spending, deletion and release decisions require your judgment. For a [stuck quest](../../deploy/tests/help-answer.ts), the suggested retry and **Write a different answer** appear above **Why it stopped**. Open it for a short reason, then **Full details** for the report. See [answer checks](../../deploy/tests/questions.ts). Put credentials in Settings. If the agent’s question could not be read, use **Try again** to recover it.
2. Tap a single choice to send it immediately. For a question with several parts, fill them all and send once. A recommendation is a suggestion. On a phone, Return adds a line and **Send answer** submits. [Decision notes](../../deploy/tests/inbox-composer.ts) also accept line breaks on a phone.
3. Check that the answer reached the waiting agent. Its clock pauses while waiting for the owner. Independent work continues. A restart uses the saved request identity to avoid posting the same question twice. A [saved answer or correction](../../src/answer-delivery.ts) stays with its original workspace, quest and question, even when [two workspaces both have Q1](../../deploy/tests/question-project.ts).
4. For **Go live**, inspect the proposed release before approving. **Update repository** sends the approved changes to the branch in Details. Without a live version address, delivery ends there. A response in chat to an unrelated question does not resolve that decision.

While you are actively answering a question on the map, in Inbox, on a quest or via a targeted reply in chat, live updates, incoming questions, quest changes and reconnects do not replace the editor, reset Inbox filters, steal focus, clear the active draft or jump the scroll position. The [active answer guard](../../src/web/answer-session.ts) protects the editor even during temporary blur across [Inbox](../../src/web/game/inbox.tsx), the [atlas sheet](../../src/web/atlas/index.tsx), [chat scroll](../../src/web/game/chat/scroll.tsx) and the [composer](../../src/web/composer.tsx). Unsent text and multi-part choices stay saved until you submit or cancel. Return with the same sign-in to resume the [original question](../../src/web/game/question.tsx), even if another workspace has the [same quest number](../../deploy/tests/reply-project.ts). Once you send or intentionally leave, pending list updates catch up without replaying obsolete focus jumps. If another device answers the same question first, your draft is kept instead of silently discarded and the stale answer is refused. Verified by the [answer stability regression](../../deploy/tests/answer-stability.ts).

If a wish went to the wrong God, choose [**Reject quest**](quests.md) on the plan or a regular question. This closes all open questions for that quest. If the [stage or question has changed](../../src/orders/quest.ts), open the quest again before deciding. [Access checks](../../deploy/tests/rights.ts) cover outdated confirmations and member restrictions.

A God can ask a member directly. Owner approvals stay with the owner. In Notifications, enable Web Push per device, choose whether to hear about delivery and set quiet hours. The switch turns on when the browser and Ichor confirm. A [temporary subscription failure](../../deploy/tests/notify-subscription.ts) retries once. Choose **Try again** to reconnect. If an embedded browser cannot connect, open Ichor in a full browser. On iPhone, open it in Safari, use **Share** then **Add to Home Screen**, and open the new icon. Member alerts are scoped to their wishes, questions, mentions and replies. Unread chat and pending decisions have separate meanings.

### When two workspaces both have a Q1

Open an alert to reach the quest or question in its original workspace. A quick answer replies to the original question. Answering one Q1 leaves the other open, including any saved draft. A grouped alert stays open until all its requests are settled. Quiet hours and scheduled reminders still apply.

If a choice is stale, open the question again to see what still needs an answer. When Ichor cannot verify access, a quick action opens Home without naming the workspace. After a restart, Ichor checks queued alerts against current access, skips deliveries already recorded for that device and keeps a submitted reply from being posted twice.

See [open requests](../../src/needs.ts), [delivery and answers](../../src/push.ts), [notification taps](../../src/web/sw.js), [two-workspace restart checks](../../deploy/tests/push-project.ts) and [offline tap checks](../../deploy/tests/notify-page.ts).

## Work appears stationary

| Observation | Check first |
| --- | --- |
| Waiting for another quest | Read the named dependency and check whether it has delivered or stopped. |
| Waiting for a server or model | Check [placement](fleet.md), free resources, [provider access and limits](models.md). A transient wait can clear on its own. |
| Waiting for access or spending approval | Read the owner action. Repeated agent attempts cannot grant permission. |
| Already pushed | Compare the live version with the target commit before attempting another release. |
| Stuck | Inspect the last task, findings, diff and prior answers. Check whether the God is already repairing or replanning it. |

If the quest says it is checking whether an agent started, Ichor looks for the original thread on the named server. [Worker recovery](../../src/engine/worker-start.ts) uses the saved workspace, title, branch and model even after a restart or a change to the allowed servers. A missing or ambiguous result keeps the quest waiting. Ichor resumes an exact match before preparing another checkout or picking up parked changes. See [interrupted start checks](../../deploy/tests/worker-dispatch.ts).

A [recovery turn](../../src/god/prompt.ts) points to the stalled quest’s diagnostic files. The next conversation still gets all pending updates. See the [recovery prompt check](../../deploy/tests/recovery-prompt.ts). Owner waits are reported immediately. Ordinary uninterrupted waits generally reach chat after ten minutes and related waits can be grouped. A dropped connection gets one automatic retry after 15 seconds. The quest clock targets an hour excluding owner waits. A replacement can continue from the first agent’s work. Preserve the saved branch and evidence before restarting. Optional Angel findings remain available through **Make a quest of it**.

See [question delivery](../questions.md), [push counts](../push-count.md), [stuck handling](../../src/stuck.ts), [answer race tests](../../deploy/tests/answer-delivery-races.ts) and [Inbox approvals](../../deploy/tests/inbox-golive.ts).
