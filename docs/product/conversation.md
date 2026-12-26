# Conversations and wishes

[Handbook](README.md) · [Voice and attachments](media.md)

## What happens after Send

Send from the [map](../../src/web/atlas/index.tsx) or from chat. When a God’s question already leads the [requests strip](../../deploy/tests/atlas-actions.ts), it appears there once. Open **Answer** to respond or follow the link to chat.

The workspace God receives the speaker’s identity, the conversation and relevant quests. A reply can answer directly, request clarification, update existing work or open a quest. The visible reply streams as it is written. Private reasoning and structured commands stay out of the text stream. In a private workspace try `status Q14` or `what needs me` for a direct lookup from current records.

Every God text reply opens expanded by default—short, long, streamed, completed, newly received or previously unseen—so nothing important hides behind a fold. Each God text reply includes a keyboard- and touch-accessible **Fold message** / **Show full message** button (`aria-expanded`, 44 px minimum height, visible focus ring, focus kept on the toggle). Individual fold choices are remembered per reader, workspace and message through [saying.ts](../../src/web/saying.ts) and survive live updates and reconnect replays; jumping to a message by citation or search reopens it. Long human wishes keep their existing folded preview by default. See [message rendering](../../src/web/game/chat.tsx), [rendering checks](../../deploy/tests/chat-look.ts) and [browser checks](../../deploy/tests/game-chat.ts).

In a shared chat, use a reply to identify the message you mean. A mention or answer can notify the person addressed. The first unseen entry is marked for each reader across devices. Use **To the end** to skip a long backlog. A member and the owner see the same conversation through [different agent contexts](access.md). Name the destination God explicitly when asking the God to contact another workspace.

## One wish, one place to follow it

When you refine an open quest, by number or by replying to it, the change belongs to that same quest. The [refinement resolver](../../src/god/refinement.ts) reads only your message and the quest numbers around the reply or addition; the [request check](../../src/god/apply-quests.ts) applies the requirement once under the same number. A God’s differently worded proposal does not turn that clear refinement into a second quest. The original wish, author, history and permissions stay in place.

| Say this | Expected result |
| --- | --- |
| “Update Q42 to also cover Safari”, “quest 42 should cover Safari” or “quest #42: add Safari support” | Apply the requirement to quest 42 under the same number. |
| Reply to quest 42 with “also cover Safari” or “update it to cover Safari” | Apply the addition to quest 42, not a new quest. |
| “Make the search button bigger” again | Point back to the matching quest; a repeat does not create a twin. |
| “Also make its tap area taller” while work is open | Improve the existing wish once and preserve the previous wording and author. |
| “Update Q42 and Q43 to cover Safari” or “Also cover Safari” with several possible reply targets | Ask which quest or what is meant instead of guessing. |
| “Create a separate quest for Safari” or independent work such as a new dashboard | Leave ordinary handling intact for separate work; only clear refinement reaches quest 42. |
| Incidental numbers, status questions, decisions such as “Stop Q42”, and unrelated replies | Leave ordinary handling intact. |
| Ask for a further change as it ships or after delivery | Create linked follow-up work so the delivered scope stays identifiable. |

The [God’s instructions](../../src/prompts.ts) keep related edits together and carry your constraints and verification steps into the quest. Only requested work belongs in a quest. The God sees nearby matches. A suspected duplicate is held once for reconsideration. The owner can join duplicate quests and use **Take apart** to separate them. For requests with several outcomes that can ship independently, the God aims to put the smallest useful result first in a [campaign](quests.md). Edits for one outcome share a quest and can use parallel builders. Ask for “one quest” to keep the request together. The [request check](../../src/god/apply-quests.ts) limits inferred campaign parts to five and ignores repeated classifications of the same note. Explicitly named separate requests can still proceed. See [scope tests](../../deploy/tests/god-scope.ts) and [refinement checks](../../deploy/tests/refinement.ts).

If clarification fails or answers only another note, the held request stays open. Starting fresh cannot turn a possible duplicate into a quest. A reminder or message from another God cannot replace a missing or stopped quest by reporting a match, and refinement does not revive a stopped or late quest: work that has gone live takes a linked follow-up. See [request handling](../../src/god/apply-quests.ts), [retry tests](../../deploy/tests/intent.ts) and [reminder tests](../../deploy/tests/same-fallback.ts).

## Chat with the God about any quest

Owners can open **Chat** directly from any quest header—across open, waiting, asking, stuck, paused, stopped and delivered states—or go to `#w/WORKSPACE/quest/QUEST/chat`. The control stays separate from **Agents** and from **Add something** / **Change something**, and is hidden from members and guests.

Each quest chat is isolated by both workspace `project` and `Message.questChat` equal to that quest's ID, using the stable draft and outbox key `quest-chat:${person}:${project}:${quest}` and wire target `{ project, questChat }`. Ordinary workspace chat excludes quest-chat messages and streams, and each quest chat excludes other quests and workspaces. The existing quest summary stays accessible in place beside the chat on desktop, and behind a reachable **Summary** toggle button (`aria-expanded`, 44 px minimum height) on narrow screens.

Discussion alone lets the owner ask questions, brainstorm alternatives and draft plans without creating quests or changing running work. Explicit requests update the appropriate existing quest when possible. Pending sends, failures, retries, dictation, voice uploads and attachments retain optional `questChat` through `localStorage` outbox normalization, reload recovery and voice delivery routes. Archived workspaces hide the composer and show the outbox and archived notice with **Bring it back**.

See [Quest Chat](../../src/web/game/quest-chat.tsx), [Quest Page](../../src/web/game/quest.tsx), [outbox](../../src/web/outbox.ts), [live streams](../../src/web/saying.ts), [workspace chat filtering](../../src/web/game/chat/use-chat-stream.ts) and [focused checks](../../deploy/tests/quest-chat-page.ts).

## Correct or delete a quest

Ask the God in the workspace conversation to change a wish. A further request can improve its quest or open a linked follow-up. To remove a quest permanently from History, the owner can send **Delete quest 3** using the intended number, or reply **Delete it** directly to a current question such as “Delete quest 3 or keep it as a cancelled record?”

The God checks the owner’s original message or matching confirmation and acts only on one unambiguous quest in an active workspace. A member’s request, quoted text, agent instructions or a generic answer to another question never authorizes deletion. If the target is unclear or the confirmation is stale, the quest stays intact. Send the exact number in a new message.

On a quest question, **Reject and delete this quest** explicitly requests permanent removal. [Reject quest](quests.md) alone keeps a recoverable stopped record. Ichor handles the deletion request once and does not also create a new quest, plan an improvement, restart planning or retry the old work. Check the God’s reply for the result or the reason for refusal. If another quest depends on this one, resolve that dependency before asking again. See [permanent deletion](quests.md#delete-a-quest-permanently), [God deletion handling](../../src/god/delete-quest.ts) and its [request checks](../../deploy/tests/god-delete-quest.ts).

## Continuity

Use the owner-only to-do list beside Quests for the God’s own follow-ups. It supports automatic wakes, up to 20 open entries, 200 characters per entry and a week of ended history. A to-do can point to a quest. Track the actual implementation and proof on that quest.

### Picking up to-dos

A newly added owner to-do without a date is picked up on the God’s next free turn. A turn already sent finishes first, and a new owner message or request goes ahead of waiting pickups. Pickups run one at a time in the order shown in the list, so **Move to top** changes which is next. Giving a newly added to-do a time (**At a time**) or a quest dependency (**After a quest**) protects it from pickup; quest-linked entries keep their existing behavior. Older undated entries and God-created follow-ups keep their existing schedule and three-day check.

The pickup wake asks the God to check for a matching quest first and reuse it, or start one when none fits. A pickup links to only one quest. Starting or linking a quest is not delivery: the to-do stays open and shows the quest until that quest delivers, or the owner marks the to-do done. A possible duplicate, a stopped quest, an ambiguous request or a quest waiting on an owner decision or approval (such as push) keeps the item open with a question instead. A pickup cannot grant permission, change priority, answer an owner decision or mark its own work done.

When a pickup is blocked, the to-do stays open and visible in the list without a schedule, and an owner-only question asks what to do. The owner can reply to the question, give the item a time or quest dependency, or drop it. To defer a pending pickup, edit it to a time or **After a quest**; its waiting wake is cancelled. To cancel it, mark it done or **Drop** it. An owner edit also wins over a wake already being prepared, and a turn already sent is never interrupted. Crashes, scans and restarts reuse the same wake and quest, so work is not duplicated. Pickups stay idle in manual-only mode and on archived workspaces.

The list, its wake messages and pickup questions are owner-only. Members and guests never see them, and private to-do or original wording stays out of member views. See [to-do pickup and recovery](../../src/todos.ts), [priority on a free God turn](../../src/god/start.ts), [quest links and approval holds](../../src/god/apply-quests.ts), [pickup checks](../../deploy/tests/todo-pickup.ts), [priority and restart checks](../../deploy/tests/god-todo-priority.ts) and [quest reuse checks](../../deploy/tests/todo-pickup-work.ts).

Starting fresh replaces the working conversation context. Treat [saved instructions and memory](automation.md) separately. Updated God rules reach an existing thread on its next turn. Check [prompt assembly](../god-prompt.md), [matching](../../src/same.ts), [shared chat](../../src/shared.ts) and [to-dos](../../src/todos.ts). Exercise [joining](../../deploy/tests/quest-joined.ts), [fresh chat](../../deploy/tests/fresh-chat.ts) and [private follow-ups](../../deploy/tests/todo-quest-privacy.ts).
