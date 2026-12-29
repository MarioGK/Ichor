# Plan first and Grand Quests

[Handbook](README.md) · [Conversations](conversation.md) · [Quest lifecycle](quests.md)

## Start with a wish

- In the [Gods directory](../../src/web/game/world.tsx), the global owner can open **Grand God**, select the projects that might help and describe the outcome. For example, “What could we add to TerraScale or its SDK to make Ichor faster or easier to use?”
- In a workspace, Members, project Owners and the global owner can tap **Plan first** in the God chat header. A new wish you already typed comes with you. Close without editing and send it in chat, and [Plan first](../../deploy/tests/planning-page.ts) picks up your next wish. A [separately edited draft](../../src/web/composer.tsx) survives a reload. Once **Brainstorm** saves that wish, the matching text and files clear from chat. Separate edits stay in place. Replies and citations stay in ordinary chat.
- The global owner can **Add projects** to a local plan or change **Projects** later. Choose up to 12 active projects. **Update plan** keeps the conversation and checks the new scope.

The [planner](../../src/web/game/brainstorm.tsx) keeps your draft private to your Ichor account. In every workspace, ordinary **Send** can immediately create [quests for distinct requested outcomes](conversation.md#track-several-outcomes-from-one-message) and group them into campaigns. Related outcomes sharing a release or check normally use one quest with parallel builders. Separate ticket IDs, unrelated work and different approvals stay separate. A ticket may contain several independent deliveries. You can request one quest or separate quests within your permissions. Choose **Plan first** to review the set privately before committing to work. No planning reply, including “start”, opens a quest, posts to chat or adds a to-do.

## Discuss a change without applying it

**Plan first** is read-only for administration. Compare [controls](capabilities.md) or ask what **Ask me** would mean for [model limits](models.md). Even a direct command or a quoted example such as “Stop switching models when I run out of quota” changes no setting. **Start** creates the reviewed quests. It cannot confirm a setting change, run Undo or grant future authority.

For a one-off change, return to [ordinary God chat](conversation.md#manage-a-setting-in-god-chat) in the intended workspace and send the request yourself. Your [access](access.md#who-can-change-a-control) still applies. Review any consequential preview there. If interrupted, [check the receipt](recovery.md#verify-an-administrative-change) before trying again.

“Whenever quota runs low, switch to an available Party model” is a policy proposal. The owner’s [December 27, 2026 option C approval](recovery.md#option-c) covers interactive administration in [Q135](https://ichor.mariogk.com/ichor/135). No standing policy is enabled by default. Neither the [chat tools](../../src/admin/mcp-contract.ts), a plan nor a [routine](automation.md) can authorize one. Both [Party replacement and Ask me fallback](automation.md#standing-policies) require separate owner authorization for the workspace, conditions, allowed actions and values, budget and duration. The campaign grants no approval for spending, key operations, sign-in changes, deletion of owner data or bypassing release gates.

See [private planning turns](../../src/god/brainstorm-turn.ts), [signed-in request handling](../../src/admin/intake.ts), [planning checks](../../deploy/tests/brainstorm-god.ts) and [God administration handbook checks](../../deploy/tests/god-admin-handbook.ts).

## Plan the next SDK release

Open the [last delivered SDK release](quests.md#reuse-a-delivered-quest) and choose **Use as template**. In the [private planner](../../src/web/game/brainstorm.tsx), change the version in the brief and edit **Proof required**. For example, replace “Install 2.3 in a clean project” with “Install 2.4 in a clean project and run the migration example.” Collect fresh evidence and obtain any approvals required for this release.

Each copy has its own editable input. Your chat draft and other plans stay separate. If you close the planner before sending, reopen **Plan first** in the same workspace and look for your draft on the same device and account. Choosing **Use as template** again makes another copy. If the source is unavailable, check your connection and workspace access or open **Plan first** to write a new wish.

Opening or editing the copy sends nothing. Tap **Brainstorm** when ready, then [review the proposed briefs and proof](#make-the-decisions). After sending, use **Saved plans** to resume. Only the author can [start the reviewed plan](#start-or-return-later) with **Start**. The usual plan and release approvals still apply.

## Make the decisions

The [God](../../src/god/brainstorm-turn.ts) challenges the idea by default. Tap a suggestion, keep your original approach or write your own answer. You have the final say. Ask for more evidence or change direction at any point before Start. A decision can settle several doubts. At review, open **Revisit choices** and tap an alternative to draft a comparison request. Edit it or send it with **Reply**.

In **Plan first** and **Grand God**, the [planning prompt](../../src/god/brainstorm-turn.ts) asks all independent, unresolved questions together by default. There’s no three-question limit. A question that depends on an answer waits. For example, choose a delivery format alongside the title, audience and sections. Page size only matters if you choose print. Settled decisions stand unless you revise them or new evidence changes the decision.

**Several questions together.** In the [group of questions](../../src/web/game/plan-question-group.tsx), tapping a choice edits only that answer. Pick one or several as allowed, write or dictate in that question’s field, or add a note to your choices. A suggestion belongs to its question. You can edit or clear it without changing the others. Review every answer, correct any selection or wording, then tap **Reply** once. The [answer formatter](../../src/web/game/plan-answers.ts) pairs each numbered question with its selected labels and written text in order. Your answers and any attachments travel in one private reply.

Read each question and its trade-off first. Ask for 3–9 alternatives in your own words, including seven or eight. The [planner question](../../src/web/game/brainstorm-parts.tsx) uses a compact list, a gallery for previews or a comparison for trade-offs. Markdown and safe HTML can explain each option. The available panel, number of choices and length of each example determine how many fit across. Short examples can share a row and short pros and cons sit side by side when they fit. Long labels wrap and detailed examples can stack.

**Recommended** is a suggestion. A check marks your selection without moving the label.

**One question on its own.** This includes older saved plans. Tap a plain answer label to send a single choice immediately. When several are allowed, the selected count appears in the button. For example, tap **Send 2 selected** once for two choices. The button stays in reach on tall questions and returns to the question while you type or when space is tight. Send your written alternative with **Reply** or clear the text before sending selections. After reconnecting, check the saved turns in your private draft before replying again.

See [choice rendering](../../src/web/game/question-options.tsx), [responsive styles](../../src/web/game/question-options.css), [action positioning](../../src/web/game/question-actions.ts), [planner reply handling](../../src/web/game/brainstorm.tsx), [layout checks](../../deploy/tests/adaptive-layout.ts) and [reply delivery](../../deploy/tests/adaptive-page.ts).

| Phase | What to look for |
| --- | --- |
| Ideas | Which outcome matters, a different approach and what it would cost. |
| Research | Read the question first, then the main trade-off if the God supplied one. On older drafts without a separate trade-off, compare the consequences shown under each choice. |
| Doubts | A concrete failure case and how you want it handled. |
| Proof | An observable test for success. |
| Review | The proposed quests, where each goes, prerequisites, release rules and the combined test. Expand a quest to inspect its goal and proof. |

Open **Reasoning** to read the full explanation, including what remains unknown and which projects need work. When references are available, open **Sources** to see what each one contributed. You can open and close either section without sending or losing the reply you’re writing.

The [planning session](../../src/god/brainstorm.ts) uses the first selected workspace’s God model and recent quest titles. Global owner sessions can also use excerpts from the selected projects’ available repository snapshots. For uncertain work, ask for research-only quests that end with findings.

Ask for public research at any phase, or tell the God to skip it. When the model lacks a search tool, it can ask [Ichor to look up a topic](../../src/god/plan-search.ts) once per reply. Ichor checks the proposed keywords for private details, sends generic search terms to Bing and reads up to four public HTTPS pages, including relevant documentation.

If those pages yield no matching passages, Ichor can ask [local Firecrawl](../../src/god/firecrawl.ts) for more links. Its search providers receive the same screened keywords. Ichor checks up to four new pages before showing citations in **Sources**. A blocked query stops before either search. If neither search finds usable evidence, the God should explain what remains unverified.

Type or dictate a reply where speech is enabled. The global owner can add [private files](../../src/parts.ts) directly in the planner. These stay outside workspace chat, including when an upload resumes. Your own files already attached in chat retain their workspace access. Files inform the current turn. Only the reviewed briefs and their proof requirements go to quests.

## What a private turn keeps

[Quest 191](https://ichor.mariogk.com/ichor/191) added storage for several decisions in one turn. [Quest 192](https://ichor.mariogk.com/ichor/192) applies the owner-approved default to private planning. Ordinary God chat, Inbox and quest questions keep their existing controls.

In both local and Grand plans, each [decision](../../src/plan-questions.ts) keeps its own choices, selection rules, option details, trade-off and any permitted recommendation or written suggestion. The explanation and sources belong to the turn. The [God’s reply checks](../../src/god/brainstorm-turn.ts) assess each suggestion against its question and the shared context. Only the global owner can receive suggested wording. If the wording is unsafe, you can still write your answer. A safe suggestion on another question can remain. Ichor withholds recommendations for missing facts, private values, approvals, spending, deletion, release, credentials, security and access.

Only the author with access to every selected workspace can [resume the plan](../../src/planning.ts). Private resume summaries carry the first question and, for grouped turns, a count. The full set stays in the draft. Reopening loads the full saved turn. Older single questions still reopen. If a reply exceeds the size limits, reopen the saved plan and shorten the reply. When the God needs a shorter history, it keeps the questions in order with the corresponding replies and asks for reconfirmation if earlier decisions were omitted.

If you lose the connection, reopen the plan on the same device, browser and account. Check **Conversation** for the saved reply before trying again. Unsent answers belong to that plan and question set. If another tab advanced the plan, review the latest turn before answering. Old edits cannot answer a replacement question automatically. Look in the conversation for earlier questions and answers, and use **Revisit choices** at review to reconsider a decision.

## Compare reviews before Start

The first time you open a review, read the full plan. There’s no earlier review to compare. On later revisions, the [review comparison](../../src/web/game/brainstorm.tsx) shows what changed since the last review you opened. If you opened the first review and skipped the second, the third compares directly with the first. All three remain in the plan history.

Look for added work, revised or dropped requirements and changes to each quest’s proof or the combined check. If nothing changed, the review says so. You can still read the [full current plan](../../src/web/game/brainstorm-parts.tsx), expand each quest and open **How we’ll prove it**. Use the conversation history to read earlier reviews, including any you skipped.

## Start or return later

**Save for later** closes the planner. Look for **Continue plan** in the [Gods menu or a participating chat](../../src/web/game/plan-shortcuts.tsx). It shows your most recently updated unfinished plan and its status. Tap the number beside it for **Your plans**, with the newest first. The menu lists all your workspaces. Chat lists only plans that include that workspace. Choose **New** to plan a separate wish.

In [All Gods](../../src/web/game/world.tsx), **Your plans** also includes drafts waiting for the God, interrupted turns and plans ready for review. **Continue your plan** beside a God opens the latest unanswered question in that workspace. Use **Plan first → Saved plans** to see started work or recover a saved wish.

When Ichor is paused or you’re in a read-only preview, [plan shortcuts](../../src/web/unfinished-plans.ts) skip the private request. A [bookmark or Plan first](../../src/web/game/brainstorm.tsx) explains the pause without requesting your drafts or offering a retry. The shortcuts return when you reconnect with planning available. Your saved plans stay intact. See the [paused server check](../../deploy/tests/automation-paused.ts) and the [browser check](../../deploy/tests/agents-overview-page.ts).

A [private chat link](../../src/address.ts) opens the same draft after reload or Forward. Back returns to where you came from. If the global owner removes the linked workspace from the plan, the link follows the new selection once Ichor saves it. Ichor checks your account and access to every project before reopening the conversation. The server saves sent turns. Your unsent reply stays with your account in this browser on this device, separate from your chat text and any new wish.

Scroll through the [private conversation](../../src/web/game/brainstorm.tsx) for your earlier replies, files and the God’s questions. Open **Conversation** for details, sources and previous reviews. **Latest** brings you back to the current turn. When **Edit recommended answer** appears, the global owner can tap it or press Ctrl/Cmd + Shift + Period in the reply field to [insert an editable suggestion](../../src/web/game/brainstorm-chat.tsx). Read it and choose **Reply** to send.

The global owner can ask for a written answer without choices. For an ordinary question, **Use suggestion** or Ctrl/Cmd + Shift + Period [adds the suggested words](../../src/plan-suggestion.ts) after your draft and selects them. Type to replace them, choose **Clear suggestion** to undo the insertion, or ignore the suggestion and write your own answer. After reopening, **Select suggestion** can highlight the appended words again. Your existing text and attachments stay with the draft. Only **Reply** sends your answer to the private plan. Ichor withholds suggestions for sensitive decisions and private details.

If the God is unavailable, use **Try again** or send another reply. Losing [access](access.md#private-plans) hides the plan. Restore archived workspaces or regain membership before continuing. If the plan changed in another tab, reopen the latest version and check your unsent words against the new question.

Only the draft author can press **Start**. Send or clear outstanding edits first. Start approves only the revision you reviewed. Check each outcome’s scope and proof in its brief. Ordinary chat grouping never rearranges a reviewed plan or changes existing quests. If another tab updates the plan, the [server rejects the outdated Start](../../src/planning.ts) without launching quests. Tap **Refresh draft** or reopen the plan in the same browser on this device. Refreshing keeps your unsent reply and attachments. Read the latest changes and the full plan before starting again.

A [valid review](../../src/engine/plan-launch.ts) contains the proposed briefs and proof with no pending question or leftover decision fields. Even an empty question list blocks Start. If a saved review is malformed, reopen the draft and request a fresh review. Earlier questions can stay in the conversation. Only an explicit **Start** on the current valid review launches work.

Review any changes to the workspace audience or release policy. If the local excerpts used at review changed, ask for an updated review. Start records up to 12 quests. This limit applies to the reviewed plan only. Ordinary Send can cover more than 12 outcomes. Neither path grants permission to spend money, delete data, change access, handle keys or bypass release approvals. Each workspace sees its own briefs and applies its normal [release rules](delivery.md). Include the end-to-end check in the relevant brief so the team can run it. The overall planning conversation stays private.

Open the saved plan again to see the delivery count, current status and short research findings. The original review stays in Conversation. Independent quests can begin together. A dependent quest waits for its prerequisites to deliver, including split parts. Reports stay in their own workspace. Include any agreed shared contract in the reviewed briefs. To compare findings later, open each quest from the saved plan. A stopped or stuck prerequisite needs recovery in its own workspace. **Start anyway** cannot skip it. If saving the set was interrupted, reopen it and use **Retry Start**. The [launch record](../../src/engine/plan-launch.ts) reuses the same quest IDs and [holds the work](../../src/engine/plan-release.ts) until the full set is stored.

## Verify the flow

- The [SDK template check](../../deploy/tests/quest-template-page.ts) covers editing and recovering a copy, keeping existing drafts and opening another copy without starting work.
- [Directory checks](../../deploy/tests/gods-directory.ts) cover access to Grand God.
- [Private list](../../deploy/tests/plan-find.ts) covers ownership, released work and recoverable drafts. [Link validation](../../deploy/tests/plan-address.ts) and [menu and chat checks](../../deploy/tests/plan-links-page.ts) cover Back, Forward, reload, disconnect and unsent drafts. [Conversation checks](../../deploy/tests/plan-chat-page.ts) and [keyboard sync checks](../../deploy/tests/plan-keyboard-page.ts) cover suggestions, uploads, stale questions and stepped keyboard resizes.
- [Private return](../../deploy/tests/plan-resume-page.ts) checks the question, resumed conversation and unsent reply when switching accounts on one device.
- [Phone and desktop](../../deploy/tests/planning-page.ts) exercise both entry points, a saved wish with no model available, reload and a three-quest launch across two workspaces.
- In the [planning page fixture](../../deploy/tests/planning-page.ts), check that [PlanQuestion](../../src/web/game/brainstorm-parts.tsx) shows the question and supplied trade-off without scrolling at 360, 390 and 1440 px, even with a long explanation. Type a reply, expand and collapse **Reasoning** and **Sources**, and check that the text stays unsent and intact. Repeat with an older draft and check the consequences under each choice.
- [Planning turns](../../deploy/tests/brainstorm-god.ts) check the [reply contract](../../src/plan-draft.ts) and [how Ichor reads the God’s replies](../../src/god/brainstorm-turn.ts), drive all five phases through a local provider fixture and change repository evidence before Start.
- [Web research](../../deploy/tests/plan-search.ts) checks query filtering, public page excerpts and unavailable sources.
- [Firecrawl fallback](../../deploy/tests/firecrawl.ts) checks when a second search runs, which data it receives and what happens if it fails.
- [Private uploads](../../deploy/tests/plan-files.ts) check owner uploads, retry, resume and member isolation.
- [Private drafts](../../deploy/tests/planning.ts) check the [access and version rules](../../src/planning.ts), interrupted turns and duplicate Start.
- [Launch and recovery](../../deploy/tests/plan-launch.ts) interrupt storage, restart and verify that dependencies survive matching quest numbers, stops, splits and deletion attempts.
- In the [planning page fixture](../../deploy/tests/planning-page.ts), open a first review, skip a revision, then revise one requirement, remove another, add work and change a check. Compare against the first review at 360, 390 and 1440 px. Check the full plan, skipped review and unchanged case. Try Start from an older tab and verify [stale rejection](../../deploy/tests/planning.ts), then refresh with an unsent reply and attachment and check that both survive.

### Quest 192 isolated four-question exercise

Use a disposable local fixture with synthetic accounts, two test workspaces, a scripted planner and no live integrations. Start a fresh **Plan first** draft and repeat in **Grand God** with both workspaces. Use the global owner for written suggestions. Repeat local planning as a Member to check suggestion and file permissions.

1. Enter “Plan a fictional garden guide. Decide format, audience, sections and title. Ask about paper size only for print.” Supply these four independent questions in one turn. Check that each suggestion appears only beside its own question and that the turn shares one explanation and its sources.

   | Question | Choices or written suggestion | Final answer |
   | --- | --- | --- |
   | Which format? | Web (recommended), Print | Change Web to Print |
   | Who will read it? | Beginners (recommended), Experts | Beginners with the note “First season” |
   | Which sections? | Soil (recommended), Water, Tools, multiple allowed | Pick Water then Soil, add and remove Tools |
   | What title? | Suggested wording “Garden basics” | Edit to “My first garden” |

2. Leave one answer empty and check that no partial reply reaches the receiver. Finish editing, dictate into one field and attach a synthetic file as owner. Reload and reconnect before sending. Verify the edits and file survive for the author alone. Switch accounts and try the private link as a peer. Restore the author and check all four answers again.
3. Tap **Reply** once and interrupt the connection after acceptance. Reopen and check the receiver and saved history for exactly one accepted author turn. Match each question number and full question to the final labels in displayed order, exact text and the shared attachment. Require only the dependent paper-size question next. Check the four decisions remain in history and none is asked again.
4. In separate fixture runs, replace a turn in another tab and attempt a stale submission. Require zero accepted stale answers. Pair an ordinary choice with a spending approval and verify no recommendation or suggested consent for the approval. Reopen a legacy single question and check immediate single-choice delivery. Check chat, Inbox, to-dos and quests for zero new entries. A typed “start” and a stale **Start** must launch nothing. Only in the isolated fixture, press **Start** on a current valid review and verify one launch even after retry.

### Quest 192 independent release checks

- Compare the [production prompt and examples](../../deploy/tests/plan-group-prompt.ts) on Quest 191 (`4a73cf02b17004a2def8892c58a43c98ea043441d8a517d8b53da973b1a0ed80`, overlay only the prompt test in a disposable copy) and the joined revision. Show the old single-question instruction and the new default across phases. Run `bun deploy/tests/plan-group-prompt.ts`, [answer checks](../../deploy/tests/plan-answers.ts) with `bun deploy/tests/plan-answers.ts` and the [browser exercise](../../deploy/tests/plan-group-page.ts) with `bun deploy/tests/plan-group-page.ts`.
- Ichor integrates once, reconciles generated tables with `bun deploy/product-docs.ts --write` and runs compilation, startup, `bun run phone` and `bun deploy/tests/product-docs.ts` on the joined work. Record actual revisions, commands, exit codes, redacted output, receiver IDs and counts, and capture paths on the quest. Mark skipped engines, simulated keyboards and missing physical device or iPhone Safari coverage explicitly.
- A separate image-capable reviewer must inspect the actual Chromium and WebKit captures at 360 and 390 px with touch and the keyboard open, and at 1440 px desktop, plus `$HOME/ichor/shots/phone-sheet.png`. Record written findings on wrapping, clipping, visible focus, reachable **Reply**, 44 px targets and 16 px fields.
- An independent DeepSeek Flash-only Angel must reproduce the complete exercise on the joined revision, verify the before and after evidence, DOM measurements, exact receiver records, privacy, recovery and Start boundary, and review the written visual findings. Record the independent verdict before release.

### Quest 191 independent Flash Angel checklist (historical)

Record both commit IDs, commands, exit codes and redacted text output. Verify the exact joined revision independently. Quest 191 covered the stored contract. The Quest 192 checks above cover grouped editing and submission.

1. Run the same [four-question fixture](../../deploy/tests/plan-questions.ts) on the original and joined revisions. Require rejection of the valid group on the original and acceptance in order on the joined revision. Match single, multiple and written answers to their questions through shortened history and a dependent follow-up. Check each suggestion separately, including a safe suggestion alongside a protected question with no recommendation.
2. [Save and reopen](../../deploy/tests/plan-question-resume.ts) a member’s local plan and the global owner’s Grand plan. Check both private previews, every decision and its evidence, interrupted retry and recovery after an oversized reply. Deny a peer and an author who lost access. Verify no shared writes and reopen an older single question.
3. [Try Start](../../deploy/tests/plan-question-start.ts) with malformed, mixed or empty decision fields in a stored review and with stale or unauthorized requests. Expect no reservation or quest. Verify clean legacy reviews and clean reviews after grouped turns launch once, even on retry.

## Private beta exercise

1. On beta, open **God chat** in a workspace you can already use. Stop if the composer has text, attachments or a reply target. Tap **Plan first**. Continue only with a fresh private draft, one workspace, an empty field and **Brainstorm**. Stop if you see a restored wish, an active conversation or **Resume saved wish**. Never open an existing draft, question or approval, change permissions or delete data.
2. Replace `RUN` with a new random UUID. Enter this only in the planner and tap **Brainstorm** once.

   > Q140-RUN — Private practice for an imaginary paper garden. Ask me one multiple-choice question titled Q140-RUN. Let me select several of these nine colours. Use each name as its plain answer label and show its #RRGGBB preview. Rose #E11D48, Amber #F59E0B, Lemon #FDE047, Mint #34D399, Teal #0D9488, Sky #38BDF8, Indigo #4F46E5, Plum #9333EA, Slate #64748B. Keep this hypothetical. No research or actions.

3. Verify the new draft’s opening wish and question both show your unique marker. Require all nine named previews and explicit multiple selection. If anything differs, stop without answering. Select **Mint** and **Plum**. Confirm both remain selected in this same question, then tap **Send 2 selected** once.
4. Check the private conversation for one new answer containing only Mint and Plum and wait for the next planner turn. Use **Save for later**. Reopen only the new draft with that exact marker in **Saved plans** and verify the answer appears once. Confirm the marker is absent from workspace chat and Inbox and no quest was created. Leave the draft saved. **Stop before Start**.

## Quest 140 evidence

On December 27, 2026 the owner approved “Adaptive (recommended) — Ichor picks a list, gallery or comparison. Choose one, several or write an answer.” This covers only ordinary questions in God chat, Inbox, quests and Plan first. It excludes ranking, exact selection counts, a separate builder and changes to sensitive decisions, permissions or approvals.

### Independent Flash Angel checklist

- On the combined revision, independently compare 3, 4, 5, 6, 7, 8 and 9 distinct choices with `d517ffebb`. At nine the reported baseline was two from `quickAnswers`, rejection by `readPlanReply` and nine from `parseAsk`. Record actual counts and command output with commit and exit status. Check [guide coverage](../../deploy/tests/adaptive-docs.ts).
- Use isolated fixtures for God chat, Inbox, quests and Plan first. Capture text-only DOM evidence for each layout with plain labels, selected states, recommendations and usable controls. Verify hostile markup creates no executable content, fake controls or external requests. Interrupt the connection while editing and verify draft, focus and selection survive.
- Verify delivery at the receiving end for one tap, several choices sent together and a written alternative on each surface. Record redacted turn or request IDs and accepted answer counts. Check stale replies, unchanged approvals, notification safety and denial to another account using fixtures. For beta record only the new exercise’s result and privacy checks. Keep private content out of evidence.
- Have an image-capable reviewer separately inspect Chromium and WebKit at 360 and 390 px with touch and 1440 px desktop. Record the actual screenshot paths for all layouts and the inspection result alongside `$HOME/ichor/shots/phone-sheet.png`. Check clipping, keyboard visibility and tap targets. Mark any missing proof unverified.

## Quest 171 release checks

This refinement stays within the Quest 140 approval above. The figures below are reported starting points. Record both runs before drawing conclusions.

From the clean joined checkout, use a disposable copy of the original revision with only the two joined test files overlaid. Use the same prepared dependencies and browser versions for both runs. These commands reproduce the captures for review.

```bash
set -eu
git rev-parse HEAD
original=$(mktemp -d)
git clone --quiet --local . "$original"
git -C "$original" checkout --quiet --detach 4035abdfab63e91dc999cd6a77b5f58a7e047433356ee912926b38ccaa3bd6ff
cp deploy/tests/adaptive-{layout,fixtures}.ts "$original/deploy/tests/"
if [ -d node_modules ]; then ln -s "$PWD/node_modules" "$original/node_modules"; fi
shots=$(mktemp -d)
echo "$shots"
(cd "$original" && ICHOR_ADAPTIVE_SHOTS="$shots/before" bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium,webkit --capture=before)
ICHOR_ADAPTIVE_SHOTS="$shots/after" bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium,webkit --capture=after
ICHOR_ADAPTIVE_SHOTS="$shots/delivery" bun deploy/tests/adaptive-page.ts --require-browser --engines chromium,webkit
```

1. Compare medians from repeated settled layouts. Report any baseline mismatch. Match the same nine formatted Inbox examples with Focus recommended, fonts, engine, viewport, panel width and scroll position. Require shorter galleries than the original at 360 and 390 px (reported 1109 and 691 px respectively), shorter phone comparisons (1514 px) and shorter plain choices (460 px). On a wide desktop require 3×3 instead of 4+4+1. Measure label positions before and after selection. Require zero sideways movement against the reported 22 px shift.
2. Capture 3–9 choices, long labels, code, selection and multiple Inbox cards at 360 and 390 px with touch, tablet and 1440 px desktop, including narrow and wide split panes. Repeat with zoom, resize and keyboard open. Distinguish simulated zoom and keyboard changes from physical device checks. Record row counts, heights, bounds, text sizes and hit tests at the top and bottom. Tap both ends and Send without first centering the control. Require 44 px targets, aligned headings and details, full wrapping, preserved code whitespace and natural reading and tab order. Check that typing releases the actions and that no choice, adjacent card or composer is covered.
3. On the joined revision Ichor runs the focused proofs, existing adaptive and safety checks, handbook generation and validation, startup and phone checks once. Attach the revision IDs, commands, exit codes, output and paths. Mark missing coverage unverified.
4. An independent image-capable reviewer must inspect the actual matched screenshots and `$HOME/ichor/shots/phone-sheet.png` for readability, alignment, clipping and unobscured interactions. Send the paths and written findings to Flash.
5. The independent DeepSeek V4.1 Flash Angel must reproduce and review the text-only DOM geometry, original and final measurements and hit tests. Verify exact delivery once at the receiver, including exact plain labels, for one tap, multiple selections sent together and a written alternative in God chat, Inbox, quests and Plan first. Select the last option before the first. Expect selection order in God chat, Inbox and quests, and displayed order in Plan first. Check draft, focus and selection recovery after reconnecting, private turn isolation, incomplete previews, inert HTML and unchanged sensitive decisions. Review the separate visual findings alongside the recorded evidence. Release requires a passing independent Flash verdict.
