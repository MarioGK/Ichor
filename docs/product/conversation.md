# Conversations and wishes

[Handbook](README.md) · [Voice and attachments](media.md)

## What happens after Send

Send from the [map](../../src/web/atlas/index.tsx) or from chat. When a God’s question already leads the [requests strip](../../deploy/tests/atlas-actions.ts), it appears there once. Open **Answer** to respond or follow the link to chat.

The workspace God receives the speaker’s identity, the conversation and relevant quests. A reply can answer directly, request clarification, update existing work or open a quest. The visible reply streams as it is written. Private reasoning and structured commands stay out of the text stream. In a private workspace try `status Q14` or `what needs me` for a direct lookup from current records.

In a shared chat, use a reply to identify the message you mean. A mention or answer can notify the person addressed. The first unseen entry is marked for each reader across devices. Use **To the end** to skip a long backlog. A member and the owner see the same conversation through [different agent contexts](access.md). Name the destination God explicitly when asking the God to contact another workspace.

## One wish, one place to follow it

| Say this after asking for a larger search button | Expected result |
| --- | --- |
| “Make the search button bigger” again | Point back to the matching quest. |
| “Also make its tap area taller” while work is open | Improve the existing wish and preserve the previous wording and author. |
| Ask for a further change as it ships or after delivery | Create linked follow-up work so the delivered scope stays identifiable. |

The [God’s instructions](../../src/prompts.ts) keep related edits together and carry your constraints and verification steps into the quest. Only requested work belongs in a quest. The God sees nearby matches. A suspected duplicate is held once for reconsideration. The owner can join duplicate quests and use **Take apart** to separate them. For requests with several outcomes that can ship independently, the God aims to put the smallest useful result first in a [campaign](quests.md). Edits for one outcome share a quest and can use parallel builders. Ask for “one quest” to keep the request together. The [request check](../../src/god/apply-quests.ts) limits inferred campaign parts to five and ignores repeated classifications of the same note. Explicitly named separate requests can still proceed. See [scope tests](../../deploy/tests/god-scope.ts).

If clarification fails or answers only another note, the held request stays open. Starting fresh cannot turn a possible duplicate into a quest. A reminder or message from another God cannot replace a missing or stopped quest by reporting a match. See [request handling](../../src/god/apply-quests.ts), [retry tests](../../deploy/tests/intent.ts) and [reminder tests](../../deploy/tests/same-fallback.ts).

## Correct or delete a quest

Ask the God in the workspace conversation to change a wish; a further request can improve its quest or open a linked follow-up. To remove a quest that should not stay in History, name it clearly and ask the God to delete it, for example “Delete quest 3”. If the God asks “Delete quest 3 or keep it as a cancelled record?”, the owner can answer “Delete it”. The God checks the owner’s original message or matching confirmation, not its own suggestion alone, and acts only for one unambiguous quest in an active workspace. If the target is unclear or the confirmation is stale, Ichor asks which quest or refuses and leaves the quest intact. A member’s request, text quoted from someone else, agent instructions or a generic answer to another question never authorizes deletion.

A message that rejects a quest and also explicitly asks to delete it follows this permanent path; an ordinary rejection stays recoverable. A deletion request does not also create a new quest, plan an improvement or retry the old work. Ichor handles it once and reports whether deletion happened or why it refused; resolving a named release or dependency limit may let the owner ask again. See [permanent deletion](quests.md#delete-a-quest-permanently), [God deletion handling](../../src/god/delete-quest.ts) and its [request checks](../../deploy/tests/god-delete-quest.ts).

## Continuity

Use the owner-only to-do list beside Quests for the God’s own follow-ups. It supports automatic wakes, up to 20 open entries, 200 characters per entry and a week of ended history. A to-do can point to a quest. Track the actual implementation and proof on that quest.

Starting fresh replaces the working conversation context. Treat [saved instructions and memory](automation.md) separately. Updated God rules reach an existing thread on its next turn. Check [prompt assembly](../god-prompt.md), [matching](../../src/same.ts), [shared chat](../../src/shared.ts) and [to-dos](../../src/todos.ts). Exercise [joining](../../deploy/tests/quest-joined.ts), [fresh chat](../../deploy/tests/fresh-chat.ts) and [private follow-ups](../../deploy/tests/todo-quest-privacy.ts).
