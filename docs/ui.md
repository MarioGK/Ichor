# The look and the feel of Ichor

The owner: "better and easier for a human to understand what is happening, with a clear summary, what it is currently doing, what still needs to be done and ETA", "more game like with effects, sounds", "gamer friendly, easy to understand and have all the information for the developer to see in a single glance instead of asking God".

So Ichor is played like a strategy game: a HUD that tells everything at a glance, and moves that are one tap.

## Every page, in this order, seen without scrolling at 390 x 844

1. **What it is**, in one sentence for somebody who never saw Ichor.
2. **You**: what the owner has to do, in gold with its button, above all else. Nothing to do: nothing there.
3. **Now**: who does what, since when. It moves while it is watched.
4. **Left**: at most five lines, and when it is live.
5. **Numbers** for the developer: round, parts, agents, model, server, tests, changes. Small, always in the same place, each with a tooltip. One tap opens what is behind it.

Done things fold into one line with a number. Technical things are there, below, folded.

## Words

No file names, branches, "merge", "helper check" above the details. Short sentences, active, present. The same words everywhere: they come from `src/web/game/glance.ts`.

## Look

Use OLED black for the canvas, neutral charcoal for surfaces and crimson red for active work. Keep the pixel art across every page. Use `var(--…)` from `src/web/design/tokens.css` for every shared value. Keep sharp edges, straight seams and single-colour sigils. No emoji or decorative gradients.

Use [Icon](../src/web/icons.tsx) for the [shared gamifiedUI and Ichor artwork](sigils/icons.md). Edit the scoped [Tailwind v4 rules](../deploy/icon-styles.css) for icons and disclosure controls, then run `bun deploy/icon-styles.ts` and commit the resulting [icons.css](../src/web/icons.css). The [stylesheet check](../deploy/tests/icon-styles.ts) catches stale output. Only the selected utilities ship. Preflight and the Tailwind compiler stay out of the page.

- Put the page on `--ground`, panels on `--plate`, grouped controls on `--plate-2` and pressed controls on `--raise`. Use `--seam` between rows and `--seam-2` around controls. Use `--round` for corners.
- Use `--text` for the main line, `--text-2` for supporting words and `--dim` for metadata. Use the locally bundled `--pixel` for short display titles, `--font-head` for buttons and longer headings, `--font-body` for reading and fields, and `--mono` for code and IDs. Keep numbers tabular. Use `--size-1` and `--size-2` for labels, `--size-3` for compact rows, `--size-4` for reading and as the minimum for fields, and `--size-5` and `--size-6` for titles.
- **Gold means only what waits for the owner.** Use `--gold` or `--ask` on `--gold-soft`, with `--gold-border`. A solid gold button takes `--gold-ink`. Work waiting in a queue takes `--wait`.
- Running work takes `--blood-bright` on `--blood-soft`. Reserve `--live` for thin lines and bars, never behind text. Use `--text` on solid `--blood` buttons. Faults take `--bad-bright`, delivered results take `--done-ink`, and ordinary status takes `--calm`. Pair each with its matching `-soft` background and `-border` edge.
- Share [release labels](../src/web/game/delivery.ts) between Quests, chat and effects. An answer reads **Answered**, a repository change reads **Delivered** and a confirmed release reads **Live**. Only confirmed releases light the crest. Keep short task summaries readable at 360 px. See the [workspace checks](../deploy/tests/workspace-legibility.ts).
- Use `--space-1` through `--space-6` for gaps and padding, from related labels to separate sections. Use `--space-half` and `--space-hair` for fine spacing inside compact indicators. Keep phone targets at least `--tap` high. Use `--move-fast` for tap feedback and `--move` for entrances. Use the shared status timings such as `--pulse`, `--spin` and `--highlight` for longer signals. Reduced motion shows the final state immediately.

Take shared parts from `src/web/game/kit.tsx`. Group content in **Plate** and **List**, show state with **Tag**, and use **Button**, **Field** and **Tabs** for interaction. Open details in **Sheet** and decisions in **Dialog**. Use **Empty** for no results, **Skeleton** while loading and **Toast** for brief feedback.

Use kit parts for actions, tabs and panels. Keep page layout in its CSS. `MOVED` in `deploy/tests/one-look.ts` automatically includes every stylesheet under `src/web`, including lazy pages. It checks colours, type sizes, gaps, padding and motion, and rejects ordinary native text actions regardless of class name. Keep native buttons for specialized interactions such as focus restoration and segmented toggles.

## Feel

- Every move answers within 100 ms: it can be seen, heard (when sound is on) and, where the phone can do it, felt.
- Effects tell something: a part done fills a vein, a wound that heals closes, a quest going live lights up and stays lit. What happens often is small, what is rare is big. Never more than one big thing at once, never over something one reads or taps.
- Sound: short, dark, forged; the present sounds in `src/web/effects/sound.ts` are the family. Ambient only when asked for. Off means silent.
- Strength None, Calm, Strong, Wild from the settings counts for all of it. None stops CSS pulses and transitions even with the device override enabled. With reduced motion nothing moves and nothing is lost.
- The default [page transition](../src/web/effects/view-motion.ts) travels 8 px over 140 ms. A [slow page](../src/web/game/route-motion.ts) moves once when it opens. The loading message and navigation shell stay still. See the [delayed page check](../deploy/tests/navigation-motion-page.ts).
- 60 frames on a normal phone with 60 quests; only `transform` and `opacity` move; no big blur; nothing runs while the page is hidden.

In the writing box, the same dictation button stays directly to the left of Send throughout recording. Anything that appears or disappears goes above the row, and pressing a button there keeps focus where it was.

### Effects, for whoever changes a page

- A moment starts in one place, `src/web/effects/happened.ts`, from what changed. A page never starts one by itself. It plays where the quest is seen: give a card `data-quest`, a line of news `data-news-quest`.
- In Inbox, keep wound, back and stuck distinct when the quest card is out of view. The [stage](../src/web/effects/stage.ts) pairs the picture with the shared [caption](../src/web/effects/types.ts), including the state, quest number, title and what happened. Keep overlapping live updates readable as they arrive, even for the same quest. On return, [replay](../src/web/effects/replay.ts) only the latest missed result per quest, with 700 ms between quests. Fit the scene inside the visual viewport above the phone bar, without a page veil, hit targets or changes to the active reply. When space runs out, protect the editor and keep one accessible announcement. Respect strength, still pictures and the device override.
- Run [the Inbox reproduction](../deploy/tests/inbox-moments-page.ts) with `bun deploy/tests/inbox-moments-page.ts --require-browser`. For a single checkout use `--capture=before` or `--capture=after`. Proof jobs discard their temporary home. For independent inspection, run `bun deploy/tests/inbox-moments-page.ts --replay-only` in the review checkout. Compare the `before-` and `after-` frames under `$HOME/ichor/shots/inbox-moments` at 360, 390 and 1440 px. The replay fixture uses three distinct quests, one per pair of frames. The pairs are `replay.png` (wound), `replay-2.png` (back) and `replay-3.png` (stuck). Inspect the foreground bounds in CSS pixels separately from the veil and caption, and check the caption against the quest in each frame.
- Everything that moves is in `src/web/effects/catalogue.ts` and can be played under Settings, Effects.
- Every moment has a plain-language caption in `src/web/effects/captions.ts`: `captionFor` says what happened, who was involved, and the quest number and title, part, findings, count, decision or safe failure reason where known. Delivery and report are distinct, and raw failure diagnostics stay hidden. `captionMs` gives each queued caption at least 4000 ms of reading time, longer at 3 words per second plus 1000 ms. Context comes from `questMoments` and `taskMoments` in `src/web/effects/happened.ts`.
- A rule for less motion stands inside `:root:not([data-motion="anyway"])`, and code asks `reducedMotion()`, never the device.
- One sign of life for each quest. A tap is answered by `feel()`, a number that changes stands in `<CountUp>`.
- For quest #130 the owner explicitly approved A, **Fold into header**, as the default for workspace God chat only. Show one [status-tinted dark card](../src/web/game/chat/god-caption.tsx) about 72 px high, with 9 px gutters below the header, a 46 px pixel portrait (use a default for unassigned work), bold 16 px numbered headline, muted 13 px title, colored edge, 2 px countdown and visible **×**. Use [420 ms for entry](../src/web/game/chat/god-caption.css), with a stepped hop, sparks and staggered text, then 340 ms for the fold. Keep Side flag flush right with an icon, number and **×**, sliding in over 440 ms. A thin countdown tracks [four visible, focused, unblocked seconds](../src/web/effects/god-caption.ts) before folding into a tappable header status. In both states give full details and dismissal separate 44 px targets. Pause while details are open. Respect reduced motion and the device override. **None** clears effect captions.
- Keep the [authorized queue](../src/web/effects/caption-queue.ts) separate from [animation replay](../src/web/effects/replay.ts), which starts immediately on return and then every 700 ms. Never stack updates or duplicate the chat card in the floating notice. Combine a simultaneous Angel return and finding. Elsewhere keep the single floating notice outside layout, clear of the phone bar, answer fields and composer. Dismissal never acts on an Inbox decision or changes push notifications.
- In workspace God chat the [stage](../src/web/effects/stage.ts) can keep safe artwork but must leave all visible caption text to the dismissible presenter, including Leader levels without a quest. The [authenticated post check](../deploy/tests/god-caption-posts.ts) verifies the six entries without opening a browser when invoked without arguments. Run each release check separately, once on the joined change.

  ```sh
  bun deploy/tests/god-caption-posts-chromium-360.ts --capture=after
  bun deploy/tests/god-caption-posts-chromium-390.ts --capture=after
  bun deploy/tests/god-caption-posts-chromium-1440.ts --capture=after
  bun deploy/tests/god-caption-posts-webkit-360.ts --capture=after
  bun deploy/tests/god-caption-posts-webkit-390.ts --capture=after
  bun deploy/tests/god-caption-posts-webkit-1440.ts --capture=after
  ```

  Each command requires its engine and has three minutes. Expect four signed-in posts per width (twelve per engine), sixteen supplemental cases and two busy chats. Desktop adds a third busy chat. At 1440 × 844 the test exercises both branches of the existing reply toolbar pointer query, measuring the free strip and the full-width rows. For a manual combined run the legacy command is `bun deploy/tests/god-caption-posts.ts --full --require-browser --require-webkit --capture=after`. For matched original frames copy the six entries, shared test and both `_god-caption-` helpers to the original checkout and use `--capture=before`.

  Save the printed `ENGINE-WIDTH-LABEL-*` directories before temporary homes disappear. They live under `CAPTION_SHOTS`, then `ICHOR_SHOTS`, then `~/ichor/shots/god-caption-posts` in order of preference. The independent Flash Angel checks each command, exit code, elapsed time, exact identities in `manifest.json`, frame traces, motion and pixel readings. An authorized image reviewer separately compares PNG sequences and the phone sheet against the Husk preview where available. Inspect the neutral portrait, repair, entry, countdown, fold, busy header, restored flag and dismissal for clipping or stray text. Record any missing engine or physical-device coverage.
- For matched pictures copy only the updated [caption regression](../deploy/tests/caption-position.ts) into a checkout of the original revision. Run `bun deploy/tests/caption-position.ts --require-browser --capture=before` there and `bun deploy/tests/caption-position.ts --require-browser --capture=after` on the joined revision. Save both sets before temporary homes disappear. Run `bun deploy/tests/caption-position.ts --require-browser` on both and retain the original missing tap target failure and the joined pass. On the joined revision run `bun deploy/tests/caption-position.ts --full --require-browser --require-webkit`.
- Compare the same Angel return with findings at 360, 390 and 1440 px. Inspect the state and portrait against the real chat, countdown, folded status and **×**. Check header and sidebar positions, unobstructed answers and controls, and a stationary composer with the keyboard open. Verify draft, selection, focus and reading position through bursts, expansion and dismissal. Check still presentation with reduced motion and inspect `$HOME/ichor/shots/phone-sheet.png` after `bun run phone`.
- Tests: `moments.ts`, `effects-page.ts`, `effects-fast.ts`, `effect-captions.ts`.

#### Contextual quest effects

For quest #144 the owner explicitly approved all nine Ichor Impact visuals and their optional sounds (“LOOKS AWESOME apply all of those and make sure it will work great in desktop as well”). Access, release decisions, delivery rules and stored data stay unchanged. Use [actual events](../src/web/effects/happened.ts), counts and artwork. A report never triggers Live. Only a pending release decision gets the gold route. Never invent a count or a control.

The [stage](../src/web/effects/stage.ts) selects one visible instance of the quest. Measure the target and its clipping pane again on scroll and resize, including split views and wide summaries. Keep the state name legible and the impact recognizable at phone and desktop sizes. Mask text, navigation, controls, drafts and adjacent work. Preserve focus and input. If the target is offscreen or lost, keep the named notice instead of moving the burst to screen centre.

| Reference frame and surface | Motion on the real component | Reference duration |
| --- | --- | ---: |
| 0 · [Quests](../src/web/effects/impact-board.ts) | Charge the builder badge, streak red sparks through the completed segment, kick the row locally, count up the percentage and pop the task tally. | 1750 ms |
| 1 · Quests | Route gold from the Needs you count to the quest’s release button and ping it. | 2050 ms |
| 2 · Quests | Trail the actual sigil from Running to its Live today tile as rows close the gap. Land with a mint burst and winged Live. | 2400 ms |
| 3 · [Quest detail](../src/web/effects/impact-detail.ts) | Show the Ichor Angel at the sigil, sweep silver down the summary and spread wings at Angel. | 1900 ms |
| 4 · Quest detail | Slash crimson at Angel, recoil along the track to Build, show the known fix count and highlight the blocker. | 2300 ms |
| 5 · Quest detail | Fill the last stage to 100%, raise a winged Live crest and burst mint at the sigil and available Try it link. | 2150 ms |
| 6 · [God chat](../src/web/effects/impact-chat.ts) | Streak red along the changed span of the thin quest bar and show the task tally. | 1580 ms |
| 7 · God chat | Open the gold decision from the quest, trace its controls and ping the Inbox badge. | 2410 ms |
| 8 · God chat | Finish the thin bar and light the quest sigil and Live label with mint wings. | 1900 ms |

The [shared timing](../src/web/effects/impact.ts) follows [Look and sound](product/navigation.md#effects). None disables visuals, Calm uses light emphasis, Strong uses Arcade intensity for frequent events and larger milestone hits, and Wild adds the full pixel bursts and a 66 ms contact pause. Previous stays in the demo. Keep [sound](../src/web/effects/sound.ts) opt-in at the device’s saved loudness even with None. Sync the swipe and impact, reverse the sweep for repair and add a third ping on frames 0, 4, 5 and 7. Keep chat quieter. Cancel transient styles, drawing and pending cues when quiet or hidden. Replay missed updates in order on return at 700 ms intervals, pausing caption time away from the page. Preserve reduced motion and its device override. Catalogue previews yield to real events and never change counts.

Route [milestones](../src/web/effects/impact-route.ts) to the matching visible quest on the active surface, including task completion in detail, Angel review on the board and repair in chat. After a fresh greeting, [recheck delivery](../src/web/effects.tsx) against current workspace and quest facts. Keep only the [latest missed result](../src/web/effects/replay-result.ts) per quest. Never reconstruct a missing departure or replay historical deliveries. With no measured source, land locally at the visible destination.

#### Everyday quest reactions

For #173 the owner approved short pixel reactions across Quests, quest detail and God chat alongside the nine scenes above. Follow the [production feed](../src/feed.ts) through the [browser store](../src/web/live.ts) and [moment selection](../src/web/effects/happened.ts). Only a creation identified by the server gets an arrival, once, including a quest first seen in Planning. Snapshots, access grants, restores, reconnects and repeated documents are never evidence of creation. Use the current authorized title, state, assignment and known progress. Drop stale targets and revoked data. A report or an unconfirmed release cannot earn Live.

React on the actual row or card, sigil, progress and matching visible counters. Distinguish planning, assignment, status, progress, Angel review, return, waiting, blocking, decisions and delivery. Keep the state readable. Use the named [notice](../src/web/effects/caption-queue.ts) when the card is out of view. If neither fits, keep the accessible announcement. Recheck placement after scrolling or resizing. Cancel cleanly on interruption without moving focus or changing drafts, selections or typing. Keep the caption clock, latest-result replay, device strengths, reduced motion and override, and independent opt-in sound described above.

Run [the production WebSocket check](../deploy/tests/quest-reactions-page.ts) with `bun deploy/tests/quest-reactions-page.ts --require-browser`. For paired evidence copy only that file to the previous checkout and append `--capture=before`. On the joined checkout append `--capture=after`. Compare the before, during and settled PNGs and redacted `manifest.json` under `$SHOTS/quest-reactions/{before,after}` (default root `~/ichor/shots`). The three widths run concurrently with separate browser profiles, servers and stores. At 360 and 390 px with touch and at 1440 px, compare the named target, socket order, state, **All** and group counters and changed pixels. For delivery, compare scene 5 at contact with the settled frame. Match the missed delivery to the second socket greeting and check that the third greeting adds no scene. Inspect the pictures independently alongside the nine-scene checks below. Chromium touch emulation leaves real iPhone Safari unverified.

#### Comparing the nine effects

Run the [production socket check](../deploy/tests/impact-socket-page.ts) with untouched Strong preferences. Copy only that test into the clean baseline and run `bun deploy/tests/impact-socket-page.ts --require-browser --capture=before`. Missing reactions fail assertions after recording the frames. Use `--capture=after` on joined code. Compare matching base and contact frames, socket logs and assertions under `$SHOTS/impact-socket/{before,after}` (default shots root `~/ichor/shots`). Check the named state, painted area on the correct quest, uninterrupted typing and absence of a second celebration on reconnect.

Ichor runs [the browser check](../deploy/tests/impact-page.ts) after joining the tasks. In a clean disposable checkout of the quest’s pre-change base, copy only the joined test to the same path and run `bun deploy/tests/impact-page.ts --require-browser --capture=before`. In the joined checkout run `bun deploy/tests/impact-page.ts --require-browser --capture=after`. Preserve both sets of frames and manifests before temporary homes disappear. Use the same browser and data for both. Run `bun deploy/tests/impact-page.ts --require-browser` for the regression assertions.

Compare charge, contact and finish for all nine on real components at touch widths 360 and 390 and desktop 1440. Include split panes, wide detail, scrolling, resize and missing targets. Check reports, automatic release, overlapping updates, drafts, focus, replay, all strengths, sound, reduced motion, override and cleanup. Run the existing effect checks above, `bun deploy/product-docs.ts --write`, `bun deploy/tests/product-docs.ts` and `bun run phone` once on the joined work.

Give the independent Flash Angel the text diagnostics and frame manifest with quest, phase, target bounds, clipping, settings, sound and cleanup. An authorized reviewer who can view images must inspect the actual before and after frames and `$HOME/ichor/shots/phone-sheet.png`. Record any gap in physical iPhone Safari coverage separately from WebKit results.

## Where the pages are

Since 25 December 2026 every page is in `src/web/game/`. The old files are gone. A branch that still changes one of them moves its change to the new file, in the new look, with the same feature and its test. Never bring an old file back, and never drop the feature because of the conflict.

| Old | New |
|---|---|
| `src/web/chat.tsx` | `game/chat.tsx` (rows: `buildChatStream`; a message: `Message`; the head: `GodHead`) |
| `src/web/board.tsx` | `game/board.tsx`, `game/heroes.tsx` (Heroes), `game/trophies.tsx`, `game/notes.tsx` (quest & history notes) |
| `src/web/questpage.tsx` | `game/quest.tsx`, `game/fight.tsx` (the Angel and the proof) |
| Owner Inbox | `game/inbox.tsx` at `#inbox` or `#inbox/ENTRY`, reached from the phone bar or desktop menu |
| `src/web/rail.tsx` | `game/menu.tsx` (menu and the bar of the phone) |
| `src/web/search.tsx`, `servers.tsx`, `history.tsx` | `game/search.tsx`, `game/servers.tsx` (`game/own-server.tsx`), `game/history.tsx` |
| `src/web/share.tsx`, Gate, Welcome, Notices | `game/gate.tsx` |
| `src/web/settings.tsx` | `settings/` (one file for each tab in `settings/tabs/`) |

People who share a God are in `src/web/people.tsx`; the head of the chat says who else is here.

"Teach" lives in the settings (`#settings/teach` for all Gods and `#w/ID/setup/teach` for one God), reached from the settings list, the Models tab and the model picker. Rules about which model does which work are cards with examples in `src/web/teach/`, not a text field (any earlier text stays under "Your earlier words" for that God).

Not moved: `composer.tsx`, `folder.tsx`, `proof.tsx`, `fresh.tsx`.

Icons are one colour: white, near black on a light page (`docs/sigils/icons.md`). Colour belongs to quest pictures and beings.

One truth for each thing: words, time left and "first try" from `glance.ts`; counts come from `src/web/counts.ts`; the picture of a quest from `pickQuestSigil`; the face of a Leader is `leader.avatar`; drawn art goes on a page only through `art.tsx`.

## Workspace home

- Keep the Gods directory in `game/world.tsx`. Preserve access checks, search, unread counts, keyboard switching and Grand God for the global owner.
- Open God chat for a workspace. Keep Plan first, Quests, outstanding decisions and the composer reachable on a phone with the keyboard open.
- Scope pending messages and drafts to the sender and workspace. Reuse the question editor. Keep the next draft when a message completes or the connection returns.
- Keep private priorities owner-only. Put progress, estimates and review evidence within reach from Quests. Use the same scoped quest and Proof links everywhere.
- Check old bookmarks, Back and Escape against [Getting around](product/navigation.md#bookmarks-and-back).

Waiting quests offer "This one first" on the board, in chat and on the quest page; "Start anyway" lives only inside the closed Details of the quest page.

## Settings: how to add a tab or a setting

1. A tab is one file in `src/web/settings/tabs/`. Copy a small one, such as `where.tsx`, and add its import and its place in `settings/tabs.ts`. Nothing else has to change.
2. `items({...})` lists its settings: `name`, `what` (one short sentence, always seen), `help` (behind the "?"), `words` (what people also look for), `who` (`"owner"` when a member may not change it, as in `src/rights.ts`).
3. `place` is `"ichor"` (`#settings/TAB`), `"god"` (`#w/ID/setup/TAB`) or `"room"`. `scope` says for whom it counts when that is not the whole place.
4. `now` gives the value in a few words for the list, so that one sees it without opening the tab.
5. `View` draws it with the rows of `settings/row.tsx`: `Switch`, `Choice`, `Several`, `Text`, `Num`, `Time`, `Slide`, and `Own` for everything else, inside a `Section`.
6. `save` of a row is `v => change("order", {...})`. `change` waits for the answer of Ichor, so "Saved", "Not saved", Undo, no connection and two people at once are done for you. Never use `order` for a value.
7. Give `usual`, and the row offers the way back to it. Give `ask` with a sentence when a change is dangerous or costs money.
8. A new value needs its check in its file in `src/orders/`, its line in `src/rights.ts` and its field in `src/member.ts` when a member may see it.
9. What is large loads in the tab: `later(...)`, as in `tabs/github.tsx`.
10. Add it to `deploy/tests/settings-page.ts` (changed in the page, looked for in the store). `deploy/tests/settings.ts` checks the words by itself.

## Rules for the code

- New parts live in `src/web/game/`. `types.ts` is the contract: change it only together with whoever owns `glance.ts`.
- `kit.tsx` and `kit.css` hold every shared part. A page takes them and brings only its own layout. No second button, card, tooltip or meter.
- No library. No build step. Load what is large only when it is shown.
- AGENTS.md counts, above all "Great on the phone" and "Proof, not words".

## Pre-"Go live" card (for Quest page, Conversation, Board, and Inbox)

`GoLiveCard` in `src/web/game/golive.tsx` (`golive.css`) is the one gold card shown for a quest in state `push?` (never for guests or archived workspaces). It uses only parts from `kit.tsx`, takes all wording from `src/notice.ts`, and reads no global state so the inbox (`game/inbox-decision.tsx`) drops it in unchanged. Pass `quest` (fields used by `noticeOf`), `moves` (ordered `Move[]` such as Go live / Update repository, Change something, and Stop with `asksFirst: true`), and `onMove(move)`; `pushTarget` names the branch in folded Details when delivery ends at push. Optional `header`, `composer`, `footer`, `expandedMoveId`, `busyId`, `disabled`, `mediaUrl`, `title`, and `as` adapt the outer forged `Plate` to each surface without duplicating buttons or sentences.
