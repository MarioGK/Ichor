# Decisions and recovery

[Handbook](README.md) · [Detailed wait conditions](../waits.md)

## Major changes to Ichor

When a proposal substantially changes how Ichor works, the agent asks the owner before implementation. A quest uses the usual question card. A direct thread asks in that conversation. Approving the described scope also covers the corresponding handbook update. If the impact grows, expect a new question. Release approval remains separate.

The [quest prompts](../../src/prompts.ts) carry the repository rule and prior answers. The [question tests](../../deploy/tests/ask.ts) check both. See [how to decide](README.md) for examples.

## Work needs a person

The owner’s **Inbox** collects open questions and decisions across workspaces, including pre-release approvals. The phone bar and desktop menu share a count. Open a notification to reach the relevant decision. You can also answer on the map or quest. The same question can appear in the God’s conversation. These are views of one request. When both kinds are waiting, switch between **All**, **Questions** and **Decisions**. [Unsent replies](../../deploy/tests/inbox-touch.ts) survive switching tabs and reloading.

Only the signed-in global owner can open the Inbox or use **Project priorities**; members and guests see neither the Inbox nor saved priorities. Open **Project priorities** in the Inbox header and choose **Normal**, **High** or **Highest** for a project. Choose another level to change it, or **Normal** to reset it. The choice is saved on your account, so it survives a restart and follows you when you sign in on another device, while other people never receive it. Higher-ranked projects’ pending questions and decisions appear first: **Highest**, then **High**, then **Normal**, which also covers projects without a saved rank. Within the same rank the existing order stays: questions before decisions, then oldest first. See the [Inbox](../../src/web/game/inbox.tsx), the [Project priorities control](../../src/web/game/inbox-priority.tsx), the [priority storage regression](../../deploy/tests/inbox-priority-store.ts), which checks owner-only writes, private live updates, resets, sign-in and restart, the [page ordering regression](../../deploy/tests/inbox-page.ts) and the [touch browser regression](../../deploy/tests/inbox-touch.ts).

Project and type filters narrow this same ordered list without changing saved priorities. Priority changes only the order shown in the Inbox; they do not change quest work order, model choice, delivery or notifications. An explicit notification or link still brings its item into view at the top of the Inbox, even when its project is lower priority, it is beyond the first page or a filter would hide it, without changing saved ranks. If Ichor is offline or refuses a save, the previous order stays and Ichor shows the connection or error notice; reconnect and choose the level again.

1. Open **Answer** on the map, in Inbox or on a quest. Read all parts and the choices. For ordinary questions you can choose a marked recommendation or write your own answer. Spending, deletion and release decisions require your judgment. For a [stuck quest](../../deploy/tests/help-answer.ts), the suggested retry and **Write a different answer** appear above **Why it stopped**. Open it for a short reason, then **Full details** for the report. See [answer checks](../../deploy/tests/questions.ts). Put credentials in Settings. If the agent’s question could not be read, use **Try again** to recover it.
2. Tap a single choice to send it immediately. For a question with several parts, fill them all and send once. A recommendation is a suggestion. On a phone, Return adds a line and **Send answer** submits. [Decision notes](../../deploy/tests/inbox-composer.ts) also accept line breaks on a phone.
3. Check that the answer reached the waiting agent. Its clock pauses while waiting for the owner. Independent work continues. A restart uses the saved request identity to avoid posting the same question twice.
4. For **Go live**, inspect the proposed release before approving. **Update repository** sends the approved changes to the branch in Details. Without a live version address, delivery ends there. A response in chat to an unrelated question does not resolve that decision.

While you are actively answering a question on the map, in Inbox, on a quest or via a targeted reply in chat, live updates, incoming questions, priority changes, quest changes and reconnects do not replace the editor, move pending cards, reset Inbox filters, steal focus, clear the active draft or jump the scroll position. The [active answer guard](../../src/web/answer-session.ts) protects the editor even during temporary blur across [Inbox](../../src/web/game/inbox.tsx), the [atlas sheet](../../src/web/atlas/index.tsx), [chat scroll](../../src/web/game/chat/scroll.tsx) and the [composer](../../src/web/composer.tsx). Unsent text and multi-part choices stay saved until you submit or cancel. Once you send or intentionally leave, pending list updates and priority changes catch up without replaying obsolete focus jumps. If another device answers the same question first, your draft is kept instead of silently discarded and the stale answer is refused. Verified by the [answer stability regression](../../deploy/tests/answer-stability.ts) and the [two-session Inbox priority regression](../../deploy/tests/inbox-priority-live.ts).

If a wish went to the wrong God, choose [**Reject quest**](quests.md) on the plan or a regular question. This closes all open questions for that quest. If the [stage or question has changed](../../src/orders/quest.ts), open the quest again before deciding. [Access checks](../../deploy/tests/rights.ts) cover outdated confirmations and member restrictions.

A God can ask a member directly. Owner approvals stay with the owner. In Notifications, enable Web Push per device, choose whether to hear about delivery and set quiet hours. The switch turns on when the browser and Ichor confirm. A [temporary subscription failure](../../deploy/tests/notify-subscription.ts) retries once. Choose **Try again** to reconnect. If an embedded browser cannot connect, open Ichor in a full browser. On iPhone, open it in Safari, use **Share** then **Add to Home Screen**, and open the new icon. Member alerts are scoped to their wishes, questions, mentions and replies. Unread chat and pending decisions have separate meanings.

## Work appears stationary

| Observation | Check first |
| --- | --- |
| Waiting for another quest | Read the named dependency and check whether it has delivered or stopped. |
| Waiting for a server or model | Check [placement](fleet.md), free resources, [provider access and limits](models.md). A transient wait can clear on its own. |
| Waiting for access or spending approval | Read the owner action. Repeated agent attempts cannot grant permission. |
| Already pushed | Compare the live version with the target commit before attempting another release. |
| Stuck | Inspect the last task, findings, diff and prior answers. Check whether the God is already repairing or replanning it. |

A [recovery turn](../../src/god/prompt.ts) points to the stalled quest’s diagnostic files. The next conversation still gets all pending updates. See the [recovery prompt check](../../deploy/tests/recovery-prompt.ts). Owner waits are reported immediately. Ordinary uninterrupted waits generally reach chat after ten minutes and related waits can be grouped. A dropped connection gets one automatic retry after 15 seconds. The quest clock targets an hour excluding owner waits. A replacement can continue from the first agent’s work. Preserve the saved branch and evidence before restarting. Optional Angel findings remain available through **Make a quest of it**.

See [question delivery](../questions.md), [push counts](../push-count.md), [stuck handling](../../src/stuck.ts), [answer race tests](../../deploy/tests/answer-delivery-races.ts) and [Inbox approvals](../../deploy/tests/inbox-golive.ts).
