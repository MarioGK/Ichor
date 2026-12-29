# Conversations and wishes

[Handbook](README.md) · [Voice and attachments](media.md)

Use the [control index](capabilities.md) to find the right setting. A comparison alone sends no order and gives the God no standing authority.

For a private discussion before committing to work, tap [Plan first](planning.md) in God chat for a new wish. The God challenges the approach, asks questions and proposes quests for your review. Choose [Continue plan](planning.md#start-or-return-later) for your latest unfinished conversation, tap the number beside it to find an earlier one or choose **New** for a separate wish. Your regular chat draft stays separate. Only **Start** creates the reviewed quests.

## Manage a setting in God chat

In ordinary God chat, sign in and send a private message in the workspace you mean. Name the target and exact value in your own words. You don’t need control IDs or JSON. The God can find a [control](capabilities.md), explain its choices and compare the saved value with what actually applies. Questions and quoted examples change nothing. **Plan first** is read-only for settings.

In private chat, the God looks up only controls you can see in the current workspace. If Ichor cannot validate the input format for one setting, the God cannot offer that change. Other permitted settings and suggestions still work. If Ichor cannot verify your access to the workspace, discovery returns no controls, suggestions or private values. Check your sign-in and workspace before trying again. See the [control catalog](../../src/admin/mcp-catalog.ts) and [catalog checks](../../deploy/tests/ichor-mcp-catalog.ts).

| Ask or say | What to expect |
| --- | --- |
| “Please mute the sounds on this phone” | In private chat, the phone must report that sounds are off before you see a verified receipt. Other devices keep their settings. |
| “Set voice message playback speed to 1.5x on this phone” | Change playback in this browser. If the target or value is unclear, the God asks you to specify it. |
| “Set the Party model to codex/gpt-6.3-astra” | Check the role and full model name. To change only the Angel, say “Set the Angel model to codex/gpt-6.3-astra”. |
| “Set the main branch to develop” | Check the workspace and branch spelling. “Set the repository to https://example.org/repo.git” changes the repository address. |
| “Set the live version address to https://example.org/health” | Check the full address, including the path. This leaves the repository address alone. |
| “Set the quiet hours start time to 23:10” | Change only **From**. “Set the quiet hours end time to 06:30” changes only **To**. |
| “Set quiet hours from 23:10 to 06:30 on this phone” | Review both times together in the phone’s time zone. The interval must save as one change. Check that **Quiet hours** is on for it to apply. |
| “Turn off care at night” | Check the workspace routine. Your phone’s quiet hours are separate. |
| “Set my Inbox priority to High” | Check your own priority in this workspace. Other people keep theirs. |
| “Can you make this workspace ask before it switches to a backup model?” | Inspect or explain model fallback without saving a change. |
| “Why did it switch?” | The God checks available [model and quota evidence](models.md), including any quest override. If the reason is unknown, the reply says so. A fallback setting alone cannot prove why a particular switch happened. |
| “What would happen if I changed it?” | Compare choices and consequences without saving. If two settings fit, the God asks which one you mean. |
| “Stop switching models when I run out of quota” | Review the workspace name and **Go on with another → Ask me** if automatic fallback is on. Work waits for the selected model to return or for you to choose another. |
| “Undo that” | Identify the previous change from your private receipt. If several changes fit, specify which one to restore. |

A clear, permitted one-off request runs directly without creating a coding quest. You can still ask the God to [schedule a wish](automation.md#schedule-a-wish) or edit an existing [to-do](#continuity). Your [current permissions](access.md#who-can-change-a-control) apply in this workspace. Shared messages, quoted instructions, other agents and routines cannot speak for the owner. For a protected step, the God explains who must act and links to the control without revealing private values or claiming success. For example, only the global owner can change a project Owner’s role in **Settings → People**.

With speech enabled, the Ichor owner can ask “Add VelaNova to my voice dictionary” in private God chat. Confirm the exact [new spelling](media.md#voice-dictionary) on the sending device. To change or remove it, open **Settings → Voice**.

Send independent wishes as separate messages. If “Fix the search button” and “Mute sounds on this phone” arrive together, the coding wish continues exactly once while Ichor handles the setting separately. A single ambiguous message such as “Fix the sound button and maybe mute this phone” changes nothing until you clarify. Specify the control, who or what it applies to and the value you want.

Discovery hints describe eligible controls and allowed inputs without exposing saved values, hidden targets or session details. Ichor checks the proposed scope and value against your request. The model cannot pick a hidden target, guess a value, grant access or confirm for you.

1. For a consequential change, review the private card before tapping **Confirm**. Check every target, old and new value and risk in a multi-change preview. Confirmation covers that exact preview and revision once. It expires after five minutes. If it expires, access changes or someone edits the setting, request a fresh preview.
2. Ichor reads back the result before reporting success on a verified receipt. Only you see your private cards, even in a shared workspace. For a device preference such as reading size, the originating device must apply the change and read it back on the same connection. Another device cannot confirm it. If the result is uncertain, [check the original setting](recovery.md#interrupted-administration) before retrying.
3. When nothing needs confirmation, the latest receipt appears without an empty queue above it. Open **View setting** to check the saved choice. After a reload, return to the same workspace and use **Undo** on the receipt when offered. Device receipts and their Undo are available only on the original connection. Ichor rechecks access and the saved revision, restores the previous value and verifies it. A newer edit stays intact. See [recovery if Undo is unavailable](recovery.md#verify-an-administrative-change).

For quiet hours, use private God chat on the signed-in device where notifications and quiet hours are already on. A request for **23:10 through 06:30** uses the subscription’s local time and covers just those two times. Ichor checks both before saving them together. An invalid time stops both changes. You can still change just the start or just the end. This cannot grant notification permission, subscribe another browser or turn quiet hours on for you as part of the pair.

Check both times on the private receipt. Ichor must [read back both saved values](../../src/web/admin-device.ts) on the original connection before reporting success. See the [paired device checks](../../deploy/tests/admin-quiet-device.ts) and [what to do after an interruption](recovery.md#interrupted-administration).

For “Set my Enter key to insert a new line”, check the saved Enter preference after reloading. For “Turn off care at night”, a manual change away and back still requires a fresh preview. See the [signed-in chat checks](../../deploy/tests/god-admin-journey.ts) and [reload cases and evidence limits](../god-admin-evidence.md#signed-in-administration).

After **Confirm** or **Undo**, look for the verified inline receipt in **Private administration**. The title and close button stay clear. If a request fails, read the error before retrying. See [receipt timing checks](../../deploy/tests/admin-receipt-page.ts).

As global owner, send a single private message such as “Draft a policy for this workspace, when Party quota is exhausted for 5 minutes, set fallback to Ask me, duration 7 days, cooldown 1 hour, recovery 10 minutes, max 2 actions, 2 changes, no spending.” For replacement, substitute “switch Party to MODEL if available” using the exact route from Models. “Show policies” lists existing terms. A draft is inactive until you [review and authorize it in Settings](automation.md#standing-policies). See [accepted wording](../../src/god/admin-policy-intent.ts), [private request checks](../../src/admin/mcp-policy.ts) and [draft tests](../../deploy/tests/god-policy-draft.ts).

The owner’s [December 27, 2026 option C approval](recovery.md#option-c) covers [Q135](https://ichor.mariogk.com/ichor/135) for interactive administration. The five [MCP tools](../../src/admin/mcp-contract.ts) are `ichor_search`, `ichor_explain`, `ichor_inspect`, `ichor_preview` and `ichor_execute`. None authorizes or enables a standing policy. Discuss [future rules in Plan first](planning.md#discuss-a-change-without-applying-it).

See [control inputs](../../src/admin/mcp-catalog.ts), [request matching](../../src/god/admin-intent.ts), [proposal validation](../../src/god/admin-proposal.ts), [ordinary wording and substitution checks](../../deploy/tests/god-admin-intent.ts), [message separation](../../src/god/shared.ts) and [mixed wish checks](../../deploy/tests/god-wish-delivery.ts).

See [how the God finds eligible controls](../../src/god/admin-catalog.ts), [discovery checks](../../deploy/tests/god-admin-discovery.ts), [signed-in requests](../../src/admin/intake.ts), [execution and expiry](../../src/admin/execute.ts), [private cards](../../src/web/game/admin.tsx), [device checks](../../deploy/tests/admin-device.ts), [receipt checks](../../deploy/tests/admin-recovery.ts), [phone and desktop receipt journey](../../deploy/god-admin-journey.ts) and [God administration handbook checks](../../deploy/tests/god-admin-handbook.ts).

## What happens after Send

Choose a workspace in **Gods** to open [God chat](../../src/web/game/chat.tsx). Write a wish and tap **Send**. You can switch to Quests and back without losing the next draft. The [outbox](../../src/web/outbox.ts) keeps [send order](../../deploy/tests/outbox-order.ts) across reconnects even if the phone clock moves backwards.

Members and project Owners can [send a wish](../../src/orders/say.ts) in each workspace they belong to. Open the intended workspace and write to its God. The quest appears there under your name. Creating a quest needs no queue permission. A project Owner can also ask to put a new or existing quest [first in that workspace](quests.md#quest-priority-and-queue-order). See the [two-workspace check](../../deploy/tests/project-first.ts).

The workspace God receives the speaker’s identity, the conversation and relevant quests. A reply can answer directly, request clarification, update existing work or open a quest. The visible reply streams as it is written. Private reasoning and structured commands stay out of the text stream. In a private workspace try `status Q14` or `what needs me` for a direct lookup from current records.

In Ichor and Bryta, the [God](../../src/god/prompt.ts) checks the conversation, quest history, evidence and available [recovery steps](recovery.md) before asking. It handles routine technical choices and reuses a current answer for the same decision. If two quests still fit “update it”, expect one focused question about which quest you mean. See the [God prompt checks](../../deploy/tests/human-input-god.ts).

In ordinary chat, the God gives feedback on an idea or an unfinished wish and asks one focused question if the answer could change the result. You can say “no quest yet” to keep exploring. A clear request, an answer or a go-ahead can start work directly. For status questions, the God checks the workspace and answers in chat. Schedules, to-dos and permitted commands keep their normal behavior. Protected decisions about spending, deletion, keys, access and release still wait for you. See the [conversation rules](../../src/god/talk-first.ts), [prompt](../../src/god/talk-rule.ts), [request guard](../../src/god/apply.ts) and [examples](../../deploy/tests/god-talk-first.ts).

When the owner adds a [failed check](../../src/god/review-evidence.ts) to a quest under review and explicitly keeps the scope unchanged, the Angel verifies it in the same review. [A verdict from before that report](../../deploy/tests/god-review-evidence.ts) cannot approve the quest. Separate work and ambiguous requests still go to the God.

Above the chat composer, the signed-in person sees a compact live list of their own pending messages for that workspace ([message progress](../../src/web/game/chat/message-progress.tsx)). Each row shows a preview and only real state from the outbox and workspace: **Queued** before sending, **Waiting for connection** while offline, **Sending** until the server confirms the message, **Waiting** while it is an open note with the God, **Processing** while the workspace is actually reading it, **Needs answer** when the God’s question is open, and **Failed** when sending or handling failed. It never invents percentages or estimated progress. Drafts, reply targets, citations and existing question controls remain in place, and only the signed-in person’s own messages appear.

During clarification, the message stays pending. In [chat requests](../../src/web/game/chat/requests.tsx), tap **Answer**. The question appears once and the list does not add a second answer form. On a short screen, the [pending list](../../src/web/game/chat/message-progress.css) makes room for the [question](../../src/web/game/chat/use-chat-jump.ts) so you can [tap a choice](../../deploy/tests/message-progress-page.ts) while writing your next draft. On completion the [message](../../src/web/game/chat/message-progress.ts) leaves the pending list. The reply and your next draft remain. Read a direct answer in the conversation. For work the God created, matched or updated, follow the quest links in chat. Check each link when there are multiple quests from one message. Answered, converted and dropped messages no longer count as pending.

If the connection is slow or offline, the [outbox](../../src/web/outbox.ts) keeps saved messages across reloads and sends them in [submission order](../../deploy/tests/reply-project.ts) when the connection returns, even if their timestamps match. If storage fills up, keep this tab open. Ichor holds automatic updates while changes exist only in memory. Closing or manually reloading the tab can lose an unsaved wish or restore an older copy. Confirmation and conversion into quests reuse the same message identity, so reloads and live updates do not add duplicate rows. If handling fails in an active workspace, a global or project Owner can tap **Try again** on their own open chat message once the God has stopped reading it. The [same message](../../src/orders/note-retry.ts) keeps its author and completed work. A second tap cannot start the same attempt twice. A rejected outgoing message instead offers **Edit** and **Delete**, so its words can be fixed or removed without losing the draft or creating another entry. No other member’s outgoing messages, drafts or private notes appear in this list. Check [message progress and request checks](../../deploy/tests/chat-home-progress.ts).

God replies open in full by default. When the complete text fits on one or two lines, it stays visible without a button. From the third line, use **Fold message** or **Show full message**. The [message renderer](../../src/web/game/chat.tsx) [counts lines again](../../src/web/game/chat/use-reply-fold.ts) as the width changes or more text streams in. The button works by keyboard and touch, is at least 44 px high, reports its state with `aria-expanded` and keeps visible keyboard focus when you use it.

If a folded reply fits on one or two lines after resizing, you see all of it. Narrow the window again and your fold returns. [Individual choices](../../src/web/saying.ts) stay with the reader, workspace and message for the life of the page, including live updates and reconnects. Jumping to a message by citation or search reopens it. Long human wishes still open as folded previews. See the [rendering checks](../../deploy/tests/chat-look.ts) and [resize, streaming and replay checks](../../deploy/tests/game-chat.ts).

Proactive God notices (`message`, `progress`, `warning`, `request`) render on ordinary God text rows with a distinct icon, text label and dark token styling, and stay expanded as ordinary rows even for short quest acknowledgements. A notice quest link resolves strictly by ID against current same-project quests and omits stale or cross-project links. A `request` notice reuses `asks: true` and the existing **Reply** action without adding a duplicate control or stealing focus. Unknown notice kinds fall back safely to **Message**. Unsolicited notices are a private owner-only exception to shared conversation history; members and guests do not see them. Live arrivals and reconnect replays keep stable message IDs without duplicates and preserve drafts, selection and active answers. Notices follow the same [scrolling rules](#reading-a-conversation) as other messages. Push notification policy stays separate. See [notice rendering](../../src/web/game/chat/notice.tsx), [notice styles](../../src/web/game/chat/notice.css), [message rendering](../../src/web/game/chat.tsx), [rendering checks](../../deploy/tests/chat-look.ts) and [browser checks](../../deploy/tests/game-chat.ts).

A [saved chat reply](../../src/web/reply-draft.ts) keeps its words and target together for the signed-in reader and workspace. Switching workspaces or reconnecting leaves the reply with the original message or quest, even when both workspaces have a Quest 1. Older chat drafts without a reader ID reopen only for the local owner in a private workspace. See the [two-workspace checks](../../deploy/tests/reply-project.ts).

In a shared chat, use a reply to identify the message you mean. A mention or answer can notify the person addressed. A member and the owner see the same conversation through [different agent contexts](access.md). Name the destination God explicitly when asking the God to contact another workspace.

A number such as Q1 means the one matching quest in this workspace. Replies and citations keep their original links, including when two workspaces both have a Q1. If the source is missing, belongs elsewhere or conflicts with the requested quest, open the intended quest and send a fresh message there. A retry uses the saved result of an earlier action. See [reference checks](../../src/god/targets.ts) and [two workspaces and restart](../../deploy/tests/conversation-project.ts).

### Track several outcomes from one message

In every workspace, ordinary **Send** gives the God the complete accepted request, including long text, [dictation and supplied documents](media.md). A clear, authorized request for work needs no extra confirmation. [Permissions](access.md) and protected approvals for spending, deletion, keys, access and release still apply. Questions and examples alone create no work.

The God identifies each distinct requested outcome. Closely related edits that share a release or verification go into one quest with parallel builders. Different ticket IDs, unrelated requests and different approval boundaries get separate quests. Within one ticket, a report and its print layout can share a quest while an independent export can ship separately. Related quests can form [campaigns](quests.md#campaigns-from-chat). Say “one quest” or “separate quests” to choose the grouping within your permissions. Existing quests stay as they are. The God must neither invent extras nor treat requested work as optional.

Check the reply against the quest links. **Created** counts unique new quests saved in this workspace. **Ready** and **waiting** divide that count at the time of the reply. Reused quests count separately. A duplicate or replay points back to existing work. Each linked outcome has its own key, quest number and status at receipt time. Six edits can point to one quest. Open the quest for its current status, source words and proof for each result.

If a document is unreadable, a decision is missing or a processing limit interrupts the list, check each unresolved item and reason. A waiting quest already has a record. An unresolved request still needs attention. Open the original message, answer any question or supply the missing passage with its ticket number. After an interruption use **Try again** on an eligible open note. Check the next reply against the saved links and follow up only on gaps. Automatic recovery stops after at most three attempts.

See [fresh input](../../src/god/prompt.ts), [resumed input](../../src/god/start.ts), [source checks](../../deploy/tests/god-complete-source.ts), [saved outcomes](../../src/god/apply-quests.ts), [attribution and replay checks](../../deploy/tests/god-outcome-persistence.ts), [reply handling](../../src/god/apply.ts) and [overflow and recovery checks](../../deploy/tests/god-coverage-recovery.ts).

If you own the workspace and send one change to your own quest, a **Reused** link can confirm that the change was recorded. It does not mean the quest has shipped. After an interruption, Ichor can restore that link from the exact message, its saved action and the change on the quest, even after automatic retries have stopped. A similar message or a matching item name alone stays open. If the records disagree, check the quest and clarify which change belongs there.

See [addition checks](../../src/god/outcome-coverage.ts), [receipt recovery](../../src/god/coverage-recovery.ts) and [replay and access tests](../../deploy/tests/god-steer-coverage.ts).

When the God returns the same single request twice without a quest proposal, Ichor stops repeating the model call. The request stays saved. If the same current Owner repeats the exact request and Ichor verifies a single matching change saved on a quest, the earlier message links to that quest automatically. An in-progress Angel review continues. A similar subject or a model’s claim alone cannot close the request. See [source and edit checks](../../src/god/outcome-coverage.ts), [automatic recovery](../../src/god/confirm-outcome.ts) and the [retry replay](../../deploy/tests/pending-note.ts). The original stays visible in chat and on the board while Ichor checks the link. It creates no Inbox decision or alert. Requests with missing details still need a reply.

### Asking for choices

For ordinary God and quest questions, the global owner can use an answer the agent recommends even when the answer is written. In a [direct reply](../../src/web/game/reply-suggestion.ts), tap **Use suggestion** or press **Ctrl/Command+Shift+Period** in the message field. Ichor appends the recommendation and selects just the new words. Type to replace them or tap **Clear suggestion** to return to your earlier draft. Your attachments and reply target stay in place. Only **Send** sends the edited reply. No suggestions are offered for credentials, private values, permissions, approvals, spending, deletion or release decisions.

Ask in your own words, for example “Give me seven names for the garden” or “Compare eight ways to water it.” You can request any count from 3–9, including seven and eight. Shorter questions (including 2-choice God questions) and existing longer lists still work, and choice labels up to 100 characters appear inline in God chat, Inbox, quests and Plan first. Ichor picks a compact list for everyday alternatives, a gallery for visual previews (colour swatches, formatted samples or rendered PNG mockups) or a comparison for meaningful trade-offs. There’s no layout to choose.

If the God uses a provider’s question tool, Ichor asks the same thread to repeat the question and choices in a normal reply. The God receives your answer together with those choices. A Member’s question stays with that Member. Permissions and confirmed approvals remain separate, and a repair in progress keeps its destination. See [question recovery](../../src/god/tool-question.ts), [provider checks](../../deploy/trials/god-tool-question.ts) and [choice delivery](../../deploy/tests/god-lost-choices.ts).

When you ask the God to render a mockup or give you an image, [God visuals](../../src/god/visuals.ts) can attach verified PNG/JPEG/WebP files from the God’s server or render inline HTML mockups offline into local PNG images served from Ichor’s media store. Reply images appear inside the question card in both God chat and Inbox, and visual options show a separate **Inspect** preview button so you can zoom fullscreen without submitting an answer.

Ordinary questions can use Markdown and safe HTML for emphasis and structure. Scripts, remote tracking resources and fake controls are blocked. The plain answer labels identify what you send, even with formatted descriptions or previews. If preview details are incomplete, the choices can fall back to a list. While the God prepares a reply or options, the live working row shows its current stage (such as reading workspace files or formatting options).

Ichor fits the choices to the available panel, their number and their length. Short choices and examples can share a row even on a phone. Short pros and cons sit side by side when they fit. Long labels wrap and code can take a full row. Resizing keeps the reading and tab order.

**Recommended** is a suggestion. A check marks your selection without moving the label. Tap a single choice to answer immediately. When several are allowed, check the selected count and tap **Send** once. Your choices go together in the order you selected them. On tall questions the controls stay below the choices until you select one, then stay in reach as you scroll. You can also write your own answer. The controls return to the card while you type or when space is tight so the composer stays clear. After reconnecting, check the original question and your draft before sending again. For a private discussion, use [Plan first](planning.md).

You can leave God chat after sending several choices. When your reply appears in the conversation, Ichor clears the matching selection and keeps any written alternative or newer selection. See [selection recovery](../../src/web/god-picks.ts) and [account and revision checks](../../deploy/tests/god-picks.ts).

See [choice rendering](../../src/web/game/question-options.tsx), [responsive styles](../../src/web/game/question-options.css), [action positioning](../../src/web/game/question-actions.ts), [answer actions](../../src/web/game/question.tsx), [layout checks](../../deploy/tests/adaptive-layout.ts) and [reply delivery](../../deploy/tests/adaptive-page.ts).

See [choice parsing](../../src/quick-answer.ts), [God visuals](../../src/god/visuals.ts), [God questions](../../src/web/game/god-question.tsx), [reply checks](../../deploy/tests/god-question-view.ts), [visual option checks](../../deploy/tests/god-options-visuals.ts), [guide checks](../../deploy/tests/adaptive-docs.ts) and the [private beta exercise](planning.md#private-beta-exercise).

### Who answered a God’s question

Use **Reply** on the God’s question in chat, or answer that same question in **Inbox** if it appears there. For a shared project question, the first valid reply from the global owner or a project Owner wins. If the God asks a Member directly, only that Member can answer. If someone else answers first, you keep your draft. A stale reply or one sent after permission ends cannot replace the answer.

When an agent asks about a quest, a project Owner can use its question card or **Reply** to that card in chat. The [reply is recorded as the answer](../../src/project-answer.ts) at once, with the same checks as the card. Use text only, and send files or quotes in a separate message. Other chat messages from a project Owner do not answer agent questions or approve a release. The God points to the question card, the quest or **Inbox** instead. See the [reply checks](../../deploy/tests/project-owner-god.ts).

Beside the accepted reply, **Answered** shows the sender’s name, role and reply time. Each project Owner appears under their own name, distinct from the global owner. Retries, reconnects and restarts keep one label. You see it only when you can see both the question and the reply under the [existing access rules](access.md#project-ownership).

Ordinary messages and automated responses have no **Answered** label. Older replies get one only when the server can verify who sent the reply and which question it resolved. A nearby message or similar wording is never enough.

See [answer verification](../../src/conversation-answer.ts), the [chat label](../../src/web/game/chat.tsx), [acceptance and history checks](../../deploy/tests/conversation-answer.ts), [rendering checks](../../deploy/tests/conversation-answer-view.ts) and [browser checks](../../deploy/tests/conversation-answer-page.ts).

## Reading a conversation

Hover over a message or quest, or focus it with the keyboard, to see **Reply** and **Copy**. In a [narrow window](../../src/web/reply.css), the buttons use icons so you can still read the quest number and status. On a phone, press and hold the message or quest. See the [mouse, keyboard and touch checks](../../deploy/tests/reply-page.ts).

Ask the God or a quest to show a Markdown document or static HTML preview. For example, ask for a comparison table in a fenced HTML block. Use **Expand** for more space, or **Source** to read and copy the original. Select **Preview** to return. A [complete block](../../src/web/game/output-fence.tsx) labelled `html`, `markdown` or `md` can open in place up to 64,000 characters. Incomplete or oversized blocks stay as source. [Static HTML](../../src/web/game/rich-document.ts) cannot run JavaScript, submit forms or load remote resources. If there is nothing safe to show, the source remains available. See [phone, desktop and isolation checks](../../deploy/tests/rich-output.ts).

When you open chat or return to it, you normally see the latest message. On phones, [recent rows appear first](../../src/web/game/chat/use-opening-rows.ts) in long chats. Earlier rows fill in automatically, and a link to an older message opens its target directly. While you’re at the bottom, chat follows the latest reply as it streams, content expands or the keyboard changes the space available.

The conversation fits above the phone keyboard, follows the visible viewport when Safari pans it, keeps the composer above the safe area and follows a growing multiline draft. Dismissing the keyboard restores the full chat without losing the draft, focus or selection. While you edit an answer, chat keeps the line you’re editing visible above the keyboard and preserves your draft, focus and selection.

When you [cite a passage](../../src/web/cite.css) on a phone, the comment field stays visible alongside pending messages and the composer. You can hold a message or reply quote while older rows load. Citations from plain-text proof output use the same [workspace access checks](../../src/shared.ts) when the file loads on demand. See the [citation checks](../../deploy/tests/cite.ts), [phone and desktop checks](../../deploy/tests/cite-page.ts), [proof output checks](../../deploy/tests/cite-places.ts) and [reply checks](../../deploy/tests/reply-page.ts).

Scroll up to read earlier messages or jump to a quote, search result, notification or question. Chat keeps your place as older history loads, new messages arrive and replies stream or change. If the connection drops and returns, you stay where you were reading. These updates preserve your draft and keep focus and selection in the answer you’re editing.

If the answer bar changes height just after you scroll, [chat keeps the same line in view](../../src/web/game/chat/scroll.tsx). [The browser check](../../deploy/tests/game-chat.ts) also verifies that **Home** still reaches the start.

Tap **To the end** or scroll back to the bottom to resume following live replies. Sending a message from this chat also takes you to the end and resumes following.

When you have unread messages, the [unread count](../../src/web/game/chat/scroll.tsx) reserves [its own strip below the messages](../../src/web/reply.css) in God chat whenever the controls are shown, so it never covers message text or the composer and leaves no empty space when hidden. Tap or click the count, or Tab to it and press Enter or Space. Ichor loads earlier history as needed, takes you to the first unseen entry, and dismisses the count visually once those unread entries are in view. If loading fails, choose **Retry unread** when the connection returns. Your draft, selection, focus, reading anchor and reply target stay in place.

Visual dismissal, new arrivals and read confirmation stay separate: dismissing the count does not advance your [reading mark](../../src/web/game/chat/use-chat-visit.ts) past unread entries you have not read in order. **New since your last visit** stays at the first unread entry from the start of this visit. Your reading mark follows you across devices and is separate for each reader and workspace. Only entries you can see count, and your own messages don’t count. Opening chat, reconnecting and jumping leave skipped entries unread. Reading in order advances your mark. To acknowledge the remaining backlog, deliberately scroll to the bottom or choose **To the end**. New incoming messages bring the unread count back with the updated count and jump target. See the [unread visibility and dismissal check](../../deploy/tests/chat-unread-visible.ts) and the [unread shortcut and recovery check](../../deploy/tests/unread-jump.ts).

See [chat scrolling](../../src/web/game/chat/scroll.tsx), [unread control layout](../../src/web/reply.css), [viewport changes](../../src/web/game/chat/use-chat-viewport.ts), [keyboard layout](../../src/web/game/chat/chat-viewport-layout.ts), [answer visibility](../../src/web/game/chat/chat-answer-visibility.ts), [browser checks](../../deploy/tests/chat-follow.ts), [unread visibility checks](../../deploy/tests/chat-unread-visible.ts), [keyboard checks](../../deploy/tests/chat-keyboard.ts), [answer checks](../../deploy/tests/chat-answer.ts), [reading marks](../../src/web/game/chat/use-chat-visit.ts), [arrival and unread checks](../../deploy/tests/seen.ts) and [reply jumps](../../deploy/tests/reply-page.ts).

When you reply directly to a written God or quest question, the [composer](../../src/web/composer.tsx) can show the owner a suggested answer and a short reason. Tap **Use suggestion** or press **Ctrl/Command+Shift+Period** in the message field. It appends the words to your draft and keeps the attachments and reply target. Edit the text or write your own, then press **Send**. Space still types a space. Approvals, spending, deletion and security decisions have no suggested answer.

The [reply check](../../src/web/game/reply-suggestion.ts) matches the exact question in this workspace and chat. You cannot insert a suggestion while offline or dictating. During a disconnect and reconnect, your draft, target and [reading position](../../src/web/game/chat/use-reply-position.ts) stay in place. If the question changed or closed elsewhere, the old suggestion stays unavailable. See [targeted reply checks](../../deploy/tests/god-question-view.ts) and [chat and reconnect checks](../../deploy/tests/answer-suggestion-chat.ts).

## Quest updates while you type

In workspace God chat, [quest updates](../../src/web/game/chat/god-caption.tsx) appear below the header, away from your answers, controls and composer. You can keep typing with the keyboard open. An arriving update leaves your draft, selection, focus and reading position in place.

Choose **Settings → You → Your account → God chat quest updates**. Your [private choice](navigation.md#quest-updates) follows your account across devices. **Fold into header** is the default. A portrait, a headline such as **Quest #42 posted** and the quest title appear together. After four visible seconds the card folds into a numbered status in the header. When the words won’t fit, look for the icon and number. **Side flag** shows a state icon and quest number at the upper right and stays compact. If there’s no safe gap beside or between controls, a highlighted update slides into the header. Tap it for details. When space returns, the card can move back during its first four visible seconds. The Side flag returns even after four seconds if the same update is still active.

Tap the card, folded status or flag to read the complete caption. You can scroll the details while keeping your answer in focus. Tap again to collapse them. The [timer](../../src/web/effects/god-caption.ts) pauses while details are open, in another tab, in an unfocused window or behind a dialog. Updates appear one at a time until dismissed or replaced by the [next update](../../src/web/effects/caption-queue.ts) after the reading time. Tap **×** at any stage or swipe a compact flag right to clear just that update and let the next one through immediately.

Dismissal leaves [Inbox questions and approvals](recovery.md) open. With reduced motion you can read and dismiss the same updates without animation. Choose **None** under [Strength of effects](navigation.md#effects) to hide captions on this device without losing your [saved style](../../deploy/tests/god-caption-settings.ts). A Leader who levels up without a quest gets the same dismissible update without a quest number. The [artwork](../../src/web/effects/stage.ts) can finish after dismissal without leaving a second label. See the [chat caption browser check](../../deploy/tests/caption-position.ts) and [authenticated post regression](../../deploy/tests/god-caption-posts.ts).

## One wish, one place to follow it

When you refine an open quest, by number or by replying to it, the change belongs to that same quest. The [refinement resolver](../../src/god/refinement.ts) reads only your message and the quest numbers around the reply or addition; the [request check](../../src/god/apply-quests.ts) applies the requirement once under the same number. A God’s differently worded proposal does not turn that clear refinement into a second quest. The original wish, author, history and permissions stay in place.

| Say this | Expected result |
| --- | --- |
| “Update Q42 to also cover Safari”, “quest 42 should cover Safari” or “quest #42: add Safari support” | Apply the requirement to quest 42 under the same number. |
| “Update Q42 to cover Safari, don't create a new quest” | Add “cover Safari” to quest 42. Keep the full message in its history. |
| “Add a page for Q3 results” or “Build a dashboard similar to Q42” | Handle the new request normally. The number identifies results or an example. |
| “Open a repair quest for the quota bug affecting Q43 and Q62” | The [request check](../../src/god/refinement.ts) treats the numbers as examples for one repair. You do not need to choose one quest to edit. See the [routing checks](../../deploy/tests/refinement.ts). |
| “Make this button larger” without a reply | Handle the button request without asking which quest you mean. |
| “The cards are crowded, give them more space”, then “Make it blue”, or “Os números estão apagados, deixa mais claros”, then “Deixa azul” | When the God links your two messages to one proposal, [Ichor checks the original wish](../../src/god/apply-refinement.ts) and keeps the short edit in that quest. If the earlier message only gives a status, asks a question or declines a change, Ichor asks which quest you mean. See [English and Portuguese checks](../../deploy/tests/god-sibling-refinement.ts). |
| Reply “Make this one bigger” to your own single picture | The [request check](../../src/god/apply-refinement.ts) can use the picture directly. [Reply checks](../../deploy/tests/reply.ts) keep clarification for competing attachments. |
| Reply to quest 42 with “also cover Safari” or “update it to cover Safari” | Apply the addition to quest 42, not a new quest. |
| While the Angel reviews Q42, say “Update Q42 to also cover Safari” or reply “Also cover Safari” | Follow the same Q42 link. The builders get the new requirement, then a fresh Angel review checks the result. See the [review routing checks](../../deploy/tests/god-refinement.ts). |
| “Make the search button bigger” again | Point back to the matching quest; a repeat does not create a twin. |
| “Also make its tap area taller” while work is open | Improve the existing wish once and preserve the previous wording and author. |
| “Update Q42 and Q43 to cover Safari” or “Also cover Safari” with several possible reply targets | Ask which quest or what is meant instead of guessing. |
| “Create a separate quest for Safari” or independent work such as a new dashboard | Leave ordinary handling intact for separate work; only clear refinement reaches quest 42. |
| Incidental numbers, status questions, decisions such as “Stop Q42”, and unrelated replies | Leave ordinary handling intact. |
| Ask for a further change as it ships or after delivery | Create linked follow-up work so the delivered scope stays identifiable. [Repeating the same request](../../deploy/tests/god-refinement.ts) points back to that follow-up. |

If the same message is processed again or you send the same correction again while the quest is open, the improved goal stays the same. The original wish, its author and earlier history stay intact. The correction appears once with its author and original words, and the repeated message links to the same quest. See the [routing examples](../../deploy/tests/refinement.ts) and [message replay checks](../../deploy/tests/god-refinement.ts).

The [God’s instructions](../../src/prompts.ts) keep related edits together and carry your constraints and verification steps into the quest. Only requested work belongs in a quest. The God sees nearby matches. A suspected duplicate is held once for reconsideration. The owner can join duplicate quests and use **Take apart** to separate them. See [scope tests](../../deploy/tests/god-scope.ts) and [refinement checks](../../deploy/tests/refinement.ts).

If clarification fails or answers only another note, the held request stays open. Starting fresh cannot turn a possible duplicate into a quest. A reminder or message from another God cannot replace a missing or stopped quest by reporting a match, and a refinement cannot revive a stopped quest. [Review stays open to changes](../../src/same.ts). Once the push starts, further changes go to a linked follow-up. See [request handling](../../src/god/apply-quests.ts), [retry tests](../../deploy/tests/intent.ts) and [reminder tests](../../deploy/tests/same-fallback.ts).

### Who requested and refined the quest

Open an active or delivered quest and expand **Details**. The original requester is the person who sent the wish, shown with the message time. The verified human creator is listed separately with the quest creation time. Each verified contributor appears with the time their refinement was recorded.

Replaying a message adds no duplicate credit. A campaign split carries the original request and its time into each part. Ichor never credits a person for automated work. Your existing permissions still apply. [Details](../../src/web/game/quest/attribution.tsx) omits entries when evidence is missing or private to someone else. Ichor uses [verified messages and amendments](../../src/quest-attribution.ts) without changing how long they are kept. See the [replay checks](../../deploy/tests/quest-attribution.ts), [privacy checks](../../deploy/tests/quest-attribution-access.ts) and [page checks](../../deploy/tests/quest-attribution-page.ts).

## Chat with the God about any quest

Owners can open **Chat** directly from any quest header—across open, waiting, asking, stuck, paused, stopped and delivered states—or go to `#w/WORKSPACE/quest/QUEST/chat`. The control stays separate from **Agents** and from **Add something** / **Change something**, and is hidden from members and guests.

Only the original owner can see [live draft replies](../../src/saying.ts) in a quest chat, including [replay after reconnecting](../../deploy/tests/quest-chat-stream-history.ts). Private notices wait until the reply is complete.

Each quest chat is isolated by both workspace `project` and `Message.questChat` equal to that quest's ID, using the stable draft and outbox key `quest-chat:${person}:${project}:${quest}` and wire target `{ project, questChat }`. Ordinary workspace chat excludes quest-chat messages and streams, and each quest chat excludes other quests and workspaces. The existing quest summary stays accessible in place beside the chat on desktop, and behind a reachable **Summary** toggle button (`aria-expanded`, 44 px minimum height) on narrow screens.

Discussion alone lets the owner ask questions, brainstorm alternatives and draft plans without creating quests or changing running work. Explicit requests update the appropriate existing quest when possible. Pending sends, failures, retries, dictation, voice uploads and attachments retain optional `questChat` through `localStorage` outbox normalization, reload recovery and voice delivery routes. Archived workspaces hide the composer and show the outbox and archived notice with **Bring it back**.

See [Quest Chat](../../src/web/game/quest-chat.tsx), [Quest Page](../../src/web/game/quest.tsx), [outbox](../../src/web/outbox.ts), [live streams](../../src/web/saying.ts), [workspace chat filtering](../../src/web/game/chat/use-chat-stream.ts), [focused checks](../../deploy/tests/quest-chat-page.ts) and [live reply and history checks](../../deploy/tests/quest-chat-stream-history.ts).

## Correct or delete a quest

Ask the God in the workspace conversation to change a wish. A further request can improve its quest or open a linked follow-up. To remove a quest permanently from History, the owner can send **Delete quest 3** using the intended number, or reply **Delete it** directly to a current question such as “Delete quest 3 or keep it as a cancelled record?”

The God checks the owner’s original message or matching confirmation and acts only on one unambiguous quest in an active workspace. A member’s request, quoted text, agent instructions or a generic answer to another question never authorizes deletion. A confirmation applies only to the original question and quest in that workspace. If the target is unclear or the confirmation is stale, the quest stays intact. Send the exact number in a new message. [Quest numbers are local](../../deploy/tests/question-project.ts) to the workspace where you send the request. A confirmation cannot switch to a different quest with the same number.

On a quest question, **Reject and delete this quest** explicitly requests permanent removal. [Reject quest](quests.md) alone keeps a recoverable stopped record. Ichor handles the deletion request once and does not also create a new quest, plan an improvement, restart planning or retry the old work. Check the God’s reply for the result or the reason for refusal. If another quest depends on this one, resolve that dependency before asking again. See [permanent deletion](quests.md#delete-a-quest-permanently), [God deletion handling](../../src/god/delete-quest.ts) and its [request checks](../../deploy/tests/god-delete-quest.ts).

## Continuity

Use the owner-only **To-do** tab beside Quests for the God’s own follow-ups. The list is read-only. Ask the God in private chat to add, rename, prioritize, reschedule, finish, cancel or reopen a request. It supports automatic wakes, up to 20 open entries, 200 characters per entry and a week of ended history. A to-do can point to a quest. The list, its chat lines and wakes are owner-only: members and guests never see them, and member or other-God notes cannot create entries. See [to-do store and wakes](../../src/todos.ts), [God prompt assembly](../../src/god/prompt.ts) and [private follow-up proof](../../deploy/tests/todo-quest-privacy.ts).

### Proactive follow-ups and owner corrections

When you send a wish, it appears on your private To-do list while the God handles it or waits for clarification. Reply to the question to keep the request connected. Posting a quest removes the temporary entry without marking the work done. A direct answer clears it too. Separate follow-ups and previously edited entries stay on the list. See [wish intake](../../src/god/notes.ts) and [handoff checks](../../deploy/tests/todo-progress.ts).

If Ichor replays the same message while you’re answering a question, the wish keeps a single entry. If Ichor restarts after posting the quest but before removing the temporary entry, the next to-do scan removes it.

On every private owner turn the God [reviews all open requests](../../src/god/todo-review.ts), including ones that have not changed. The engine also checks quest progress and performs regular scans. It clears temporary copies after a saved answer, keeps unresolved questions and closes an older, identical God entry only when a newer unscheduled copy from the same source proves it is redundant. Age alone never closes work. See [management and restart checks](../../deploy/tests/todo-management.ts). Without waiting for “remind me”, the God captures implicit commitments, one-off reminders and deferred parts of a wish that are not yet a quest; it updates entries when instructions change and settles them only from real progress. Examples:

| What the owner says or does | What happens |
| --- | --- |
| “Once the export ships, send me a short note on how to use it.” | Implicit commitment: the God adds a follow-up `after` that quest without opening a quest for the note. When the quest delivers, the entry wakes once so the God can act after delivery. If the quest stops or disappears, it wakes to decide. |
| “Print view can wait until I send the layout.” | Deferral: the deferred part is a to-do, not a quest for unrequested work. An undated entry is reviewed once after 3 days without a change. |
| “Actually remind me tomorrow at 09:00 instead.” | Changing instructions: the God edits the existing entry and its schedule instead of adding a duplicate. An explicit date uses the time zone shown in the God’s prompt and wakes once when due; a past date is due now, and unreadable text keeps the entry without a date. |
| “That note belongs to the export quest.” | A linked `with` entry closes on quest delivery. An `after` reminder wakes once at delivery. Its [reason](../../src/todowords.ts) distinguishes a repository delivery, a [verified release](../../src/live-proof.ts) and a report. A stopped quest still wakes the God to decide. A to-do that becomes a quest stays linked `with` it. See [replay and workspace checks](../../deploy/tests/project-todo-wakes.ts). |
| “Remind me about account A”, then “Remind me about account B” | Duplicate handling: the same wording (ignoring case, spacing and punctuation) updates one open entry; different wording stays separate unless the God names an entry by its short tag. Repeated scans, restarts and duplicate events reuse the same wake ID, so reminders are not repeated. |
| “Remind me privately to check the invite wording.” | Privacy: the list, its chat lines and wakes stay owner-only; members and guests never see them, and a quest made from a wake keeps its public title and goal while private original words and to-do text stay out of member views, search and citations. |
| “Mark Review invoices done.” | A direct confirmation naming the item counts as evidence. Otherwise the God needs a verified result such as quest delivery or a saved reminder. Questions and guesses leave the request open. |
| “Move Review invoices to the top.” | The God changes the list order. The quest queue stays as it was. |
| “Cancel Review invoices.” or “Reopen Review invoices.” | The God can drop the item or restore it from recent history. A past reminder does not fire again. An existing open duplicate or a full list prevents reopening. |

Check [wake completion](../../deploy/tests/todo-wake-answer.ts), [conflict handling](../../deploy/tests/todo-conflicts.ts), [progress checks](../../deploy/tests/todo-progress.ts) and [conversation checks](../../deploy/tests/todo-conversation.ts).

Open [**To-do**](../../src/web/todo.tsx) beside Quests to see open items, links to the source chat or quest and reasons for due reminders. The tab count appears only when something is due. Expand **Done** for the past week of completed and dropped entries. If the list is full, an owner-only notice preserves the unsaved request. Ask the God to review open work and retry once space is available.

Keeping the list accurate is separate from starting work on an idle thread. Reviewing a request never authorizes new work or an approval. Shared replies keep existing entries private. In a shared workspace, reply to a private to-do message to discuss the list.

### Picking up to-dos

Earlier entries, reminders and pending pickups keep their schedules. An unscheduled pickup already queued before the change waits for a free turn behind fresh owner messages. The God checks for a matching quest first and may start one if none fits. The item stays open until delivery. A possible duplicate, missing permission, stopped quest or unclear request can leave a private question. Reply to clarify, defer or cancel it.

In **To-do** and **Priorities**, a [missing quest or one from a different workspace](../../deploy/tests/todo-page.ts) has no link. If you see **Quest unavailable**, tell the God the intended quest in this workspace or give a new time.

Crashes, scans and restarts reuse the same wake and quest. Pickups stay idle in manual-only mode and on archived workspaces. See [pickup and recovery](../../src/todos.ts), [priority on a free God turn](../../src/god/start.ts), [quest links and approval holds](../../src/god/apply-quests.ts), [pickup checks](../../deploy/tests/todo-pickup.ts), [priority and restart checks](../../deploy/tests/god-todo-priority.ts) and [quest reuse checks](../../deploy/tests/todo-pickup-work.ts).

## Multiple repositories in one workspace

Under **Settings → Name and repository**, [Repository](capabilities.md#setting.god.general.url) is the primary Git address. Only the global owner can change it or manage [Additional repositories](capabilities.md#setting.god.general.repos). The additional list holds up to 12 other repositories. Changing it replaces the whole list and leaves the primary address alone.

In **Private administration**, check the workspace and compare the saved list with the complete list Ichor would save. For example, if the list is empty and you supply only `https://example.org/docs.git`, the preview shows one entry with the derived name `docs` and default branch `main`. Check that every repository you want to keep is still present. If an address duplicates another repository (including the primary one) or contains embedded credentials, Ichor rejects the change and keeps the saved list.

Tap **Confirm** only if the preview matches your intent. Ichor reads the saved list back before issuing a verified private receipt. Use **View setting** to check it. **Undo** restores and verifies the previous list only if you still have access and the saved revision matches. If someone has edited it since, [review the current list](recovery.md#verify-an-administrative-change) before requesting another change.

See the [Settings editor](../../src/web/settings/repos.tsx), [repository validation and defaults](../../src/project-change.ts), [workspace preview](../../src/capabilities/workspace.ts), [save and verification](../../src/admin/workspace.ts), [repository lifecycle](../../deploy/tests/admin-repositories.ts) and [writer checks](../../deploy/tests/admin-writers.ts).

When a workspace has multiple repositories, the God receives the full repository list — names, URLs, main branches and local checkout paths (`~/ichor/projects/<id>--<repo-id>`) — on its first turn and immediately on the next delta turn whenever repositories change ([`buildTurn`](../../src/god/prompt.ts)). Members never see private repository URLs or additional repository settings ([`member.ts`](../../src/member.ts), [`rights.ts`](../../src/rights.ts)). See the [multi-repo checks](../../deploy/tests/multi-repo.ts).

Starting fresh replaces the working conversation context. Treat [saved instructions and memory](automation.md) separately. Updated God rules reach an existing thread on its next turn. Check [prompt assembly](../god-prompt.md), [matching](../../src/same.ts), [shared chat](../../src/shared.ts) and [to-dos](../../src/todos.ts). Exercise [joining](../../deploy/tests/quest-joined.ts), [fresh chat](../../deploy/tests/fresh-chat.ts) and [private follow-ups](../../deploy/tests/todo-quest-privacy.ts).
