# Getting around

[Handbook](README.md) · [Route and tab tables](reference.md)

## From home to a change

[**Opening Ichor…**](../../src/web/game/gate.tsx) appears while Ichor waits for the first update. As soon as it arrives, [Ichor takes you straight to your destination](../../src/web/app.tsx). If the connection fails while you wait, Ichor [retries automatically](../../src/web/connection.ts). Tap **Try now** to retry immediately. See the opening and recovery checks.

The [Gods directory](../../src/web/game/world.tsx) lists the workspaces you can access. With one workspace you can go straight to its chat. With several workspaces, `/` opens the directory. Sharing to Ichor can reopen the last workspace you still have access to. The global owner can open [Grand God](planning.md) from the directory to plan across projects. See the directory checks.

The [Gods menu](../../src/web/game/menu.tsx) shows [counts](../../src/web/game/navigation-counts.tsx) for decisions you can act on, running quests and waiting quests. When there’s no work update, the last message helps you pick up the conversation. On a phone, tap **Gods** to switch workspaces, **God** for chat or **Quests** for the board. [Inbox](capabilities.md#control.nav.inbox) and [Agents](capabilities.md#control.nav.agents) appear according to your [access](access.md#sharing-a-workspace).

In **All Gods**, tap a God for chat or choose a decision by its title or the action beside it. **Find a God** shows how many workspaces match. **Show all** clears an empty search. The [delivery labels](../../src/web/game/delivery.ts) distinguish confirmed live changes, other deliveries and answers. See the navigation and reconnect checks and keyboard and retry checks.

Choose **Your plans** for all your unfinished [private plans](planning.md#start-or-return-later). **Continue your plan** beside a God opens the most recent unanswered question in that workspace. The Gods menu and chat show **Continue plan** for your latest draft, even if it has reached review. Tap the number to see the others. A private plan link reopens in the participating chat after an access check.

When you open **All Gods**, **Needs you** lists decisions waiting for you across workspaces you can access. It appears above **Since you left**. Once you clear the last decision, **Since you left** shows unread releases first. Resolving a decision leaves those releases unread. Tap **Got it** to mark them as seen. See the release and decision checks.

1. Open **All Gods** and choose a God. Use search to narrow the list. Work that needs your attention comes first, followed by running work and recently used Gods. On desktop, hold Alt and use the displayed number to switch. On a phone use the menu and bottom bar. Ichor [opens the selected pane first](../../src/web/game/workspace-pane.tsx). Switching between God and Quests keeps the draft and receives edits while chat is hidden. On a wide screen the [menu](../../src/web/app.tsx) keeps All Gods visible beside the navigation rail. The [Add workspace sheet](../../src/web/add.tsx) loads when opened. Back closes it and keeps the draft. After you add or restore a workspace, its chat opens. The [Add sheet](../../src/web/add-state.ts) clears its history marker so Back can return to the previous page.
2. A workspace opens in **God chat**. Send a wish, choose [Plan first](planning.md) for a private draft or choose **Decisions** and then **Answer** to [respond to a question](recovery.md). Choose **Quests** to see work across the workspace. [Read tracking](../../src/web/chat-seen.ts) follows the visible conversation. Switching to another workspace’s settings keeps its unread messages.
3. Open a quest. **Quest** tells you what is happening, what comes next and whether you need to act. [Problems found](../../src/web/game/quest-summary.tsx) previews up to three unresolved problems and counts cleared ones. Open Verification details for the evidence. Expand Details for the plan, tasks, timeline and reasons. **Agents** shows who worked on it. The global owner can inspect individual conversations, write to a running quest agent or open [Mission control and Agent tree](fleet.md#following-several-agents) for live activity and delegated threads.
4. **Changes** compares the quest with its base. Narrow it to a repository, task or commit, switch between unified and side-by-side views, or inspect **Not saved yet** for a running builder. Saved base and commit IDs keep comparisons useful after branch cleanup. **Proof** holds the evidence for [delivery](delivery.md).

When a [sheet or dialog](../../src/web/game/kit/overlay.tsx) opens, the page behind it stops accepting focus. You can read [Plan first](planning.md) immediately without the conversation showing through. Close it to use chat again. The browser check covers the opening frames, the reply field and both links beneath a wish that became a quest.

On a phone, a long draft [scrolls inside the message field](../../src/web/reply.css) to keep the conversation reachable above the keyboard. You can read earlier messages and choose **To the end** without losing the draft. The phone check covers both positions.

On multi-repository workspaces, the owner sees every connected repository in **Settings → Name and repository** ([repository manager](../../src/web/settings/repos.tsx), with primary overview, GitHub picker, inline edit, copy/open links and branch detection), in the **God chat** header (**Repos** chip and info sheet), in **All Gods** search and counts, in the **Quests** repository filter bar and card badges, and in quest **Parts map**, **Developer details** and **Changes** repository tabs ([shared helpers](../../src/web/game/repo-ui.ts), browser checks). Members keep existing repository-address privacy.

When you open a quest, its contents step in from the right. Going back reverses the movement. On a phone, switch between **God** and **Quests** without losing your draft. When you type in God chat or edit a folder file, the [page fits above the keyboard](../../src/web/style.css) and keeps your draft in focus. On a wide screen, filtering quests leaves the conversation in place. A short line marks the selected tab or filter. You can switch again immediately, even while the previous view is moving.

Ichor [reserves the address](../../src/address.ts) `/eta` for reporting. A workspace named ETA uses `/eta-2`. The [service worker](../../src/web/sw.js) also keeps reporting requests out of the app shell.

## Agents across workspaces

Only the global owner can open the [read-only Agents dashboard](fleet.md#reading-the-agents-dashboard). In the navigation menu footer, **Servers** and **Quota** share the top row. Choose **Agents** on the bottom row, immediately left of **Settings**.

On a phone, the separate **Agents** tab opens the same dashboard. It’s the fifth tab on the bottom bar, after **Gods**, **God**, **Quests** and **Inbox**. Open or reload `/menu/agents` to go straight to the dashboard. **Back** and Escape return to the previous page you can still open with this account. Returning from a quest you opened here preserves that destination. If you opened the dashboard directly or lost access to the previous page, you return to **All Gods** or your default workspace.

In [**Activity**](../../src/web/game/agents-overview-activity.tsx), choose a task or quest title to open the quest, the portrait or name for its **Agents**, or **Proof** for its evidence. These links appear only for a quest in the matching workspace. Choose [Mission control](fleet.md#following-several-agents) from the quest’s Agents tab for live thread activity. Use **Back** to return to the dashboard. See the return and refresh checks and browser checks.

Opening **Agents** loads the page code while Ichor connects. With a good connection, Ichor can also prepare the code while the owner is idle. Each visit requests a fresh owner-only snapshot. If a page fails to download, choose **Try again** to retry it in place. See the dashboard checks and [connection rules](../../src/web/net-budget.ts).

See the [navigation controls](../../src/web/game/menu.tsx), [route](../../src/web/routes.ts), [page loading](../../src/web/app.tsx) and navigation checks.

## Find a past decision

Open **Search → Decisions** and type words from the topic, such as “release timing”. Search the current workspace or choose **All Gods** to include other workspaces you can access. If nothing matches, try fewer words or check the workspace.

Check the workspace and [who answered and when](recovery.md#read-a-past-decision), then follow the result’s link to open the affected work. [Access rules](access.md#decision-visibility) apply even to an old link. For an unanswered question, use **Decisions** in God chat.

See [Search](../../src/web/game/search.tsx), the [decision journal](../../src/decision-journal.ts), journal checks and Search page checks.

## Quests

The filter buttons show the workspace totals once. Choose **All**, **Needs you** (**For owner** for guests), **Running**, **Waiting** or **Done**. Search narrows the results without changing the totals. As work changes state, the totals and matching rows update while your filter stays selected. **All** and **Needs you** include other requests for your attention, such as an open God question. Suggestions appear separately under **All** and don’t count toward the totals.

On the [Quests board](../../src/web/game/board.tsx), open a row to read its full title, stage, next step and available actions. When a quest has a question for you, its choices appear directly in the row. **Proof** opens the evidence separately where your access permits. The card checks cover those links and the browser checks cover touch and keyboard use.

Use **Find quests** to narrow the current list. Clearing the search keeps your other filters. Tap the active state or repository again to clear that filter. **Reset** clears combined filters or a Leader choice. When nothing matches, **Show all quests** restores the list. **Done** shows the matching results without a second disclosure. See the [filter controls](../../src/web/game/board/filters.tsx) and filter checks.

Only the owner sees the [next expected delivery](../../src/web/game/board/model.ts) above the filters when running work has a current forecast. **Live** estimates when a change will go live and **Done** estimates when work will finish. Without a valid forecast the line disappears. An issue alert can still appear there. See the board filter checks and forecast checks.

To keep opening fast, Ichor [loads open quests and recent finished quests first](../../src/quest-window.ts) and omits auto-generated proof text rows from the initial feed. Older finished quests (with their tasks, notes and attachments) load on demand through [the older-quests order](../../src/orders/quests-older.ts) when you tap **Load older quests** / **Load older relics** in Quests, Trophies or History, or when you open a direct link to an older quest. In [History](../../src/web/game/history-older.tsx), a failed load explains why it did not load and turns the button into **Try again**, clearing automatically once the connection returns or the quests arrive. On a [direct quest link](../../src/web/game/quest/use-older-quest.ts), an offline or failed lookup shows **This quest could not be loaded** with **Try again** and retries when the connection returns instead of reporting the quest as gone; [only a confirmed server answer without the quest](../../src/web/game/quest/missing.tsx) shows **This quest is gone**, and workspace access checks still apply. See the lazy-loading checks and older quest recovery checks.

## List warnings and server availability

On **Quests**, the owner sees **Work is waiting for server capacity** only when the scheduler confirms that a visible quest in this workspace is waiting for capacity. High load or an offline server alone won’t trigger it. The warning clears when the wait ends. The separate issue alert still counts stuck quests, quests at a model limit and unanswered notes. Tap it to filter to **Needs you**.

For load, memory, availability, offline reasons and active agents, open **Servers** (`#servers`) with [the usual access](fleet.md). See the [capacity check](../../src/web/game/board/capacity.ts), [board model](../../src/web/game/board/model.ts), scheduler fixtures, board checks and Servers checks.

**[Heroes](../../src/web/game/heroes.tsx)** groups Leaders by field. Each Leader keeps their saved face and a distinct [set of gear](../../src/web/game/sigil/wardrobe.ts). Their [pixel portraits](../../src/web/game/sigil/pixel-being.ts) gain details at levels 5, 10 and 20. **Trophies** collects achievements. Use the campaign picker on a phone to filter them. History explains time spent and repeat attempts, compares recent quests with the preceding ten, and includes notes outside quests. Old links to quest notes open the right quest and let you return to the board without reopening the note. Use History for patterns and the individual quest for a specific delay. In the [History summary](../../src/web/game/history.tsx), tap **Jump to quests** or press Enter on the link to move focus to Single quests below the charts without leaving History. To expand a row, tap its arrow or tab to **Show details for quest** and press Enter or Space. Expanding a row in **Single quests** shows verified contributors with the same labels, ordering and timestamps as quest Details when attribution is recorded and the viewer may see those users; historical gaps and automated actions stay unattributed. **Requested by** shows the original requester’s name and the time they sent the wish. **Created by** shows the verified human creator’s name and the time the quest was created. **Contributed by** shows each contributor’s name and the time each retained refinement was recorded. History follows the same [evidence and privacy rules as Details](quests.md#who-requested-and-refined-the-quest). It omits entries when evidence is missing or private, never guesses who acted on older quests and gives no one credit for automatic actions. See the History attribution checks.

## Make a skill from a Hero

1. As the [global owner](access.md#private-skill-drafts), open **[Heroes](../../src/web/game/heroes.tsx)** in an active workspace. A direct link selects a Hero when you arrive. If you choose another Hero from the roster, **Make skill** opens that Hero’s draft.
2. Check when to use the method, the steps and how to verify the result. Ichor looks for completed work on that Hero’s delivered quests in the same workspace with matching proof. A portrait, level or claim alone cannot establish a method. If there is too little verified evidence, check **Proof** on the Hero’s deliveries or choose another Hero.
3. Edit the name and instructions in the [private editor](../../src/web/game/skill-draft.tsx). **Save draft** keeps your changes private across sessions. **Cancel** discards unsaved edits, keeps the last save and shares nothing.
4. Switching Heroes closes the editor without canceling. To resume, select the original Hero and reopen **Make skill** in the same browser. Ichor restores any unfinished edits still stored there for your account and that Hero. If a newer save exists, compare it with your edits before saving again.
5. Review the path and full saved file under **What will be shared**. Save and review again after any edit. Only **Accept and share** sends that exact revision to the shared library for owned and rented workers. If interrupted, reopen the draft to [check acceptance](automation.md#make-a-skill-from-a-hero).

See the Hero selection and draft browser checks, [draft order](../../src/orders/skill-drafts.ts) and Hero recovery and worker checks.

## Bookmarks and Back

Tap a notification to open the related question, message or quest. Ichor prefers the active tab and [keeps the address while it loads your workspaces](../../src/web/where.ts). A second tap brings the target back into view. An old link never grants access to another project. See notification navigation checks.

An unknown address or an unavailable page can show **That place is not here**. The address stays in place so you can correct it. Choose **Back to All Gods**, press Escape or open **Search**. On a wide screen, `/menu` highlights **All Gods** beside the rail. A workspace is marked only on its own pages. See the address checks and owner and member browser checks.

Both `/lantern` and `/lantern/chat` open Lantern’s conversation. Both `/lantern/board` and `/lantern/quests` open Lantern’s Quests board on an accessible workspace, replacing `/quests` with `/board` while leaving unknown subpaths such as `/lantern/quests/bogus` as **That place is not here**. Explicit links to Quests, History, settings and individual quests keep their destination. Old map, Atlas and Citadel bookmarks open the same workspace’s chat. A city bookmark with an accessible quest in that workspace opens the quest. Otherwise it opens that workspace’s chat. A link grants no access and never selects another project’s quest by number.

This also works for encoded bookmarks. Once the updated [service worker](../../src/web/sw.js) controls the page, retired images return 404 even if a browser cached them. Ichor replaces the old address so Back skips the redirect. An old start preference is ignored without clearing other preferences. See [routes](../../src/web/routes.ts), [view and Escape behavior](../../src/web/workspace-view.ts) and bookmark checks.

## Priorities, progress and Angel review

At the top of **Quests**, the global owner can open **Lv**, **Priorities** or **History**. Expand **Priorities** to see up to three important quests, with decisions first. Estimates use past deliveries just like the rest of the board. Your [private priorities](../../src/web/game/board/priorities.tsx) and the **To-do** tab are read-only. Ask the God in chat to change a [follow-up](conversation.md#continuity). **All** opens the full list with links and recent history. Moving a to-do leaves the quest queue unchanged. To change which quest runs next, use [This one first](quests.md#quest-priority-and-queue-order).

Expand the level row (**Lv**) in **Quests** to check [workspace progress](../../src/web/game/board/progress.tsx) for level, specialties and release policy. Open a quest for the current stage, [estimated finish](quests.md#read-the-delivery-estimate) and any dependency holding it up. Guests do not see Leader names or specialties. If a search returns no matches, [Show all quests](../../src/web/game/board.tsx) clears the filter and restores suggestions. A new estimate can change after a retry. For finished work, check the [delivery label](delivery.md#release).

The global owner can expand the same row to see **Angel reviews**. For each [active Angel review](../../src/web/game/board/reviews.ts), check the round when available, check totals, missing evidence and any waiting or failed reason. Open the quest or **Proof** in that workspace to inspect failures, then use Back to return. A failed push or deployment is a [delivery issue](delivery.md#release) even if a previous check failed. See the review checks.

## Quest updates

The effects checks cover chat, quest cards, the board and Inbox. The [quest creation animation](../../src/web/effects/posted.ts) plays when new work arrives. Gold marks decisions, rose marks progress, silver marks review, crimson marks repairs and mint marks confirmed delivery. The [effect stage](../../src/web/effects/stage.ts) runs one foreground scene at a time. [Target placement and masking](../../src/web/effects/places.ts) keep effects clipped inside visible cards and panes without covering labels, the bottom bar, controls or active drafts. If a caption cannot fit safely, it stays available to screen readers.

On the [quest board](../../src/web/effects.css), updates have their own row below the list. Tap **Dismiss quest update** (×) to clear just that update. If another is waiting it appears next. The list and buttons stay reachable while you read.

On a quest, a [status update](../../src/web/effects/caption-queue.ts) has its own row below the scrolling content and above the bottom controls. You can still read the quest and edit an answer while another quest changes. When the phone keyboard opens or moves, the [quest pane](../../src/web/game/quest/answer-viewport.ts) keeps the [line you’re editing](../../src/web/game/answer-visibility.ts) visible without changing your selection. When the row clears, the reading area expands again. See the focused answer and scrolling checks in the caption browser test.

In **Inbox**, a new problem found by the Angel, work sent back for changes or a stuck quest can arrive while you’re answering an unrelated question. Even when its card is out of sight, the [effect stage](../../src/web/effects/stage.ts) keeps the picture together with the state, quest number, title and explanation. You can keep typing, tapping and scrolling without the rest of Inbox going dark. If the keyboard or controls leave too little room, the [status](../../src/web/effects/say.ts) remains available to screen readers. Open the quest for details or follow [Decisions and recovery](recovery.md) to resume work. See the Inbox browser check and [how to compare replay pictures](../ui.md#effects-for-whoever-changes-a-page).

While the tab is visible and focused, [live updates](../../src/web/effects.tsx) still play as they arrive. If you switch tabs or the window loses focus, quest data keeps updating. When you return, Ichor [replays only the latest result for each affected quest](../../src/web/effects/replay.ts). If a quest went through five states and ended at **Delivered**, you see **Delivered** once. The first result starts when the page is ready. [Card reactions](../../src/web/effects/quest-reaction.ts) show their first frame immediately. Results for different quests start 700 ms apart.

If you leave again, pending results wait. If a waiting quest changes again, you’ll see only its newest result. Results you’ve already seen won’t repeat on your next return. See the replay timing checks and browser checks.

Replay leaves every saved event intact. Open the quest and expand **Details** for the full **Timeline**, including intermediate changes. Open [**Decisions**](recovery.md#work-needs-a-person) for outstanding requests. Replay keeps your active answer in focus and preserves your draft and selections.

After a disconnect, [board highlights](../../src/web/effects/back.ts) mark news you missed. If the quest you had open finished during the break, [replay](../../src/web/effects.tsx) checks its current result. An unseen, confirmed delivery plays **Live** once when you reconnect. Reports stay reports. Effects stop when idle or hidden and reuse cached [glow sprites](../../src/web/effects/glow-sprite.ts) and adaptive elapsed clocks across quest views.

With effects enabled, every animation on a quest card, including progress, Angel reviews, failures, deliveries and rewards, shows a plain-language [caption](../../src/web/effects/captions.ts) explaining what happened and who was involved. When a quest changes state, the [state name](../../src/web/effects/transition-label.ts) appears in bold alongside the quest number, title and explanation, even if its card is offscreen. With reduced motion, both live and replayed updates show a still picture with the same readable caption.

**Question requested** means someone needs an answer. **Plan approval requested** asks whether work can begin. **Release approval requested** asks whether it can go live. **Broken** signals a failure, **Stuck** means work is blocked and **Waiting** means a prerequisite such as a free server is pending. Open the quest for the next step available to you. See the state mapping checks and caption recordings for Chromium and WebKit at 360, 390 and 1440 px.

Choose **Settings → You → Your account → God chat quest updates** for workspace God chat. The [setting](../../src/web/settings/tabs/you.tsx) is [private to your signed-in account](../../src/orders/god-caption-style.ts) and follows you across sessions and devices. Other people using the same browser keep their own choices. If a save fails, the last saved choice still applies. Tap **Try again** to retry. See the account checks and browser checks for switching accounts and retrying.

- **Fold into header** is the default for new and existing accounts without a choice. A [dark card](../../src/web/game/chat/god-caption.css) below the header shows a numbered headline and the quest title. A default pixel portrait appears until a Leader is known. A thin line counts down four visible seconds before the status folds into the header.
- **Side flag** keeps **×** at the right edge below the header while the state icon and quest number slide in. Swipe the flag right or tap **×** to dismiss it. See the authenticated checks for both styles.

Tap either [update](../../src/web/game/chat/god-caption.tsx) for [full details](conversation.md#quest-updates-while-you-type), or tap **×** to dismiss it. When space is tight, either style can start in the header. Your choice leaves [device effects](#effects), push notifications and [Inbox decisions](recovery.md) unchanged.

The [caption queue](../../src/web/effects/caption-queue.ts) shows one authorized update at a time. In God chat, dismissing it leaves no second label, even when a Leader levels up without an active quest. An Angel return and its simultaneous findings share one notice. Each notice gets at least four seconds before the next replaces it, or one second plus reading time at three words per second if longer. The reading time pauses when you switch tabs or the window loses focus, independently of the 700 ms replay interval. On other pages, the [floating notice](../../src/web/effects.css) stays above the bottom controls and moves to keep answer fields clear as you scroll or temporary labels disappear. The header and sidebar stay in place as updates appear and you dismiss them.

In the Inbox, a finding, return for repair or stalled quest shows one [illustrated notice](../../src/web/effects/inbox-moment.ts) with its state, quest and explanation, whether its card is visible or offscreen. Phone and desktop checks cover an open draft, focus, reduced motion and overlapping arrivals.

## Quick actions

Right-click a quest to open it, view proof or copy its link. [Actions](../../src/web/game/context-menu.tsx) depend on the item and your access. Hold a quest or navigation item on a phone, or press Shift+F10 on a focused item. Enter activates the focused menu item. Shift+right-click keeps the browser menu. Text selections and input fields keep their usual menus. Overlay owners animate their own menu open and close transitions without duplicating disclosure feedback. The [icon guide](../sigils/icons.md) lists the tested command icons.

## Effects

The [black canvas and crimson accents](../../src/web/design/tokens.css) keep text and status labels legible. Heroes keep their identities in [128 × 128 pixel portraits](../../src/web/game/sigil/pixel-being.ts), and the Angel’s poses distinguish waiting, reviewing and passed work. [Page motion](../../src/web/effects/view-motion.ts) settles when you start answering. [Hidden tabs](../../src/web/effects/page-activity.ts) pause repeating effects. Check portraits, contrast and answer stability.

When a workspace has no logo or its image won’t load, its [badge](../../src/web/sigils.ts) keeps the same shape and uses the crimson and silver palette. A [contrast check](../../src/web/plate.ts) adds a backing to hard-to-see logos, including on the selected workspace.

If a [portrait download](../../src/web/game/sigil/being.ts) fails, Ichor tries once more and waits for a connection if the device is offline. In **Heroes**, [Change being](../../src/web/game/heroes.tsx) keeps the portraits that loaded. If the list is incomplete, reopen it to retry. Your current portrait stays selected.

Follow the quest number to see what changed. A gold release prompt means the Angel passed the work and a decision is still needed. Only [confirmed delivery](delivery.md#release) gets the mint **Live** celebration. A finished report stays a report.

With the default **Strong** setting, a [new quest](../../src/web/live.ts) lights up its own row or chat card, sigil, progress bar and matching visible totals. On **Quests**, look for **All** and the quest’s group to light up together. A quest that starts in **Planning** gets one arrival with that state. Opening a workspace, gaining access, reconnecting or receiving another copy of the same record does not turn older quests into new arrivals.

Look beside the quest for [short pixel reactions](../../src/web/effects/happened.ts) when a Leader takes it, work starts, a task advances, the Angel reviews or returns work, a wait or blocker appears, a decision is needed or work finishes. The state tells you what happened even if you missed the motion. You can keep typing and selecting text. When the quest is out of sight, the [reaction](../../src/web/effects/quest-reaction.ts) lights up the edge of the named notice. The words stay clear as the effect plays. If space is tight, the announcement remains available to screen readers. Compare the live updates on the board, in quest detail and in God chat.

- On [Quests](../../src/web/effects/impact-board.ts), the builder badge charges. A rose streak sparks across the newly completed segment as the percentage counts up and the task tally pops. Gold travels from **Needs you** to that quest’s release button and pings it. On delivery the quest’s sigil leaves a trail from **Running** to its own **Live today** tile. The [rows settle in their new places](../../src/web/game/glide.ts) immediately so you can tap a neighbouring quest throughout the transition. A mint burst frames a winged **Live**.
- In [quest detail](../../src/web/effects/impact-detail.ts), the Ichor Angel appears at the sigil, a silver scan crosses the summary and wings mark **Angel**. A crimson slash recoils from **Angel** to **Build** on return. Look for the fix count when known and the highlighted blocker. On delivery the final stage reaches 100%, a winged **Live** crest appears and mint sparks mark the sigil and **Try it** when available.
- In [God chat](../../src/web/effects/impact-chat.ts), a rose streak follows the new progress on the quest’s thin bar with its actual task count. The gold release decision opens from that quest, highlights the available controls and signals the Inbox badge. On delivery the last stretch fills and mint wings light up the sigil and **Live** label. You can keep reading and typing.

When a task finishes with its quest open, look for **Done** and the updated progress there. On the board, **Angel review** appears beside the quest when there is room or in the update below the list. In God chat, a return highlights the quest that needs repair, even when a task restarts immediately. A [new quest state](../../src/web/effects/reaction-route.ts) cancels a scene that no longer applies. You can keep typing in the same draft.

After a disconnect, Ichor checks the [latest result](../../src/web/effects/replay-result.ts) for each quest. An unseen confirmed delivery can play once when you reconnect. If the running row was out of view, the effect appears at the visible delivery instead. Earlier history and repeated connections don’t replay the celebration. See [how Ichor chooses the visible quest](../../src/web/effects/impact-route.ts), [delivery recovery](../../src/web/effects.tsx) and the live connection check.

A [new quest notice](../../src/web/effects/caption-queue.ts) leaves the quest row visible when there is room. If a target is out of view, look for the named state notice with the quest number and title. No burst plays in the middle of unrelated work. Open the quest to check its current state or [answer a decision](recovery.md). See the quest effect checks and browser comparison.

Under Settings → **Look and sound**, choose **Strength of effects** on this device. **None** turns off effect captions and animations while quest states and decisions remain available. **Calm** gives gentle emphasis. **Strong** uses the demo’s Arcade intensity for frequent updates and larger impacts for milestones. **Wild** gives the full treatment, including brief pauses on impact. **Previous** is only a demo comparison.

[Press feedback](../../src/web/effects/answer.ts) dims the button briefly. The full touch target stays in place throughout the effect.

[Sounds](../../src/web/effects/sound.ts) are independent of visual strength and off by default. The first delivery brings a [one-time sound invitation](../../src/web/effects/say.ts) on this device. The [delivery animation](../../src/web/effects/stage.ts) keeps playing when the invitation appears. The [invitation has its own row](../../src/web/effects.css), so you can keep using the page while it’s open. On any page, a tap, mouse click or keypress already in progress stays with the control where it began. To enable sound, choose **Sound on** in a separate action. **Not now** leaves sound off. You can always change **Sounds** and **Loudness** under Settings → **Look and sound** on this device.

With reduced motion, ongoing labels and enabled captions stay readable without movement. Choose **Show effects anyway** to override that [device preference](../../src/web/effects/prefs.ts) in Ichor or **Follow my device again** to restore it.

[Page navigation](../../src/web/game/route-motion.ts) and [tabs, filters and comparison views](../../src/web/game/local-view-motion.ts) share the same [motion settings](../../src/web/effects/view-motion.ts). **Strong** is the default. **Calm** takes smaller steps and **Wild** travels farther. **None** or reduced motion without the override switches views immediately without movement. Opening a bookmark or choosing the current tab again skips the animation. See the navigation browser checks.

Open Settings → **Look and sound** → **All effects** → **See and play all effects** (`#settings/effects`). On the [Effects page](../../src/web/game/effects-page.tsx), tap any of the nine **Contextual scenes** to see it on a sample quest row, quest detail or God chat card. The [catalogue](../../src/web/effects/catalogue.ts) also lets you try individual moments, answers to a tap and motion on the pages. **Play all** runs the nine scenes first, then every moment. Choose another sample to replace playback or **Stop** to end the sequence. Leaving the page, hiding the tab or receiving a real quest update interrupts playback.

If **None** or reduced motion prevents movement, the page explains why. Previewing keeps your settings. Choose **Show effects anyway** to override reduced motion. Turn on **Sound** to hear cues after a tap. Samples leave your quests, Inbox, notifications, delivery receipts and today's counts unchanged. See the scene playback check, effects page check and caption browser check.

Shared disclosures, toggles and local save outcomes use [committed control-state feedback](../../src/web/effects/control-state.ts), installed once from [the shared kit](../../src/web/game/kit.tsx). It plays only after a real committed change, captures collapsing disclosures before removal, and keeps preview samples, routed selections and menu owners separate. Settings rows use the existing [Keeper state](../../src/web/settings/row.tsx) and kit toasts use their supplied tone and identity to distinguish pending, confirmed **Saved**, device-only saves, waiting, lost storage, rejections, retries and neutral notices without inferring success from a click, timeout or idle state. Labels, values, announcements, Undo, retry, drafts and storage behavior stay intact. See the control feedback browser checks.

## Search for quests

Open **Search** from the menu or press Ctrl+K (⌘K on Mac). Try `my delivered quests last week with screenshots`. Search shows four filters. A quest must match all four.

- **My** means you sent the original wish. Owning the workspace or helping refine the quest doesn’t make you its requester.
- **Delivered** means the quest is in the Delivered state.
- **Last week** runs from 00:00 on the previous Monday up to, but excluding, 00:00 this Monday in your device’s local time. With Delivered selected, Search checks when the quest was delivered. Without a delivery filter, it checks when the quest was posted.
- **With screenshots** means you can see at least one screenshot in the quest’s **Proof**. Mentioning a screenshot in the wish doesn’t count.

Select a filter to inspect or change its value. You can also remove individual filters without retyping your query. For example, remove **My** to include other requesters in the [same search scope](access.md#what-search-can-show). Switch to literal search to look for the original words instead. Quoted searches, conflicting filters and ordinary text fall back to regular search. Quest numbers and commands still work.

While offline, results can be incomplete. Leave Search open and it checks again with your current filters when you reconnect.

See the [Search panel](../../src/web/game/search.tsx), filter checks and phone keyboard check.

## Settings and links

As the global owner, open a workspace and choose **Settings**. Search by name or choose a section. On a phone, **Back** returns to the Settings list. On a wide screen, choose another section in the sidebar.

- **God’s folder** opens the selected God’s private files. Choose **Full page** for more room or **Files** to return to the tree on a phone. When a repository is connected, **Open shared library** shows shared instructions, skills and plans. See [waiting changes and draft recovery](automation.md#which-instructions-apply).
- **Skills** opens the [inventory](automation.md#review-skills-and-check-mcp) in Settings. The badge counts proposals awaiting review. Search for “skills” or “proposals”.
- **Schedules** opens [built-in care, recurring wishes and proposals](automation.md#schedule-a-wish) in Settings. The badge shows **Failed** or **Waiting**. Use **Routines and care** for one workspace. Members keep **History**.
- **Servers** opens from old About and Rented machines bookmarks for the global owner. Other accounts return to their permitted Settings list. Find the version in the menu. See [bookmark handling](../../src/web/settings/legacy-redirect.ts), browser checks and workspace search checks.

If you see **Offline**, keep unfinished edits open. Reconnect and check the latest proposal or saved routine before trying again.

**Back** from a shared file’s history returns to the file, then to the list. At the top of each full page, **Back** returns to the Settings section that opened it for this account and workspace while you still have access. Browser Back and Forward follow your actual visits. Direct bookmarks such as `#folder`, `#folder/local`, `#folder/god%2FINSTRUCTIONS.md`, `#skills` and `#schedules` still work without adding a Settings visit. Members keep their existing workspace controls. A link grants no access to these owner pages.

Escape follows the same path as **Back**. From the file list or **God’s files**, it returns to the Settings section you came from, or to **All Gods** for a direct bookmark. If a setting is missing or unavailable to you, **That setting is not here** appears beside the list. Choose another setting there.

See the [Settings tabs](../../src/web/settings/tabs.ts), [folder controls](../../src/web/settings/tabs/folder.tsx), [file navigation](../../src/web/folder.tsx), [full-page routes](../../src/web/routes.ts), [return behavior](../../src/web/settings/origin.ts) and checks for folder navigation, Settings Back and workspace and account scope.

Use workspace setup for the name, repository, people, models, servers and release policy of one God. Global Settings covers the account, notifications, appearance, sound, voice and fleet. Open **Teach models** directly in Settings. Look under **More settings** (or **Look and sound**) for [effect preferences](../../src/web/effects/prefs.ts) and [controls](../../src/web/game/effects-controls.tsx): choose effect strength (**None**, **Calm**, **Strong**, **Wild**), sound and loudness per device. When your phone or computer requests reduced motion, Ichor stops movement and shows still status pictures unless you choose **Show effects anyway** for Ichor on that device. Open [the Effects page](../../src/web/game/effects-page.tsx) to preview every moment, tap answer and motion cue on demand without changing live counts, verified by the Effects page check and effects performance check. With sound enabled, action cues vary slightly with each tap. Switching Gods by touch or Alt and a number plays a short bell. Use Back to return to the previous screen. Search settings by purpose. See settings checks. Wait for the server to confirm **Saved** before relying on a change. The owner can put a God to rest and find it under Archive.

Quest #83 in Lantern opens at `/lantern/83`. [Quest numbers](../../src/quest-numbers.ts) are local to each workspace: a new workspace starts at Q1, existing workspaces continue from their own highest assigned number, and gaps or numbers reserved after removal stay reserved. Renaming the quest leaves its link unchanged. Older links that include a title still open the same quest and show the shorter address. Each quest also keeps a [global quest ID](../../src/quest-id.ts): new quests get a canonical uppercase TerraScale ULID and earlier quests keep their legacy IDs, so existing identities and links stay valid. Internally the app uses workspace and quest IDs. Older room links lead into the associated workspace. A bookmark still goes through [access checks](access.md).

Two workspaces can both have a Q1. Distinguish equal numbers using the workspace link, `ichor quest --project Demo Q1`, or `ichor quest FULL_ID`, and preserve the exact case of an ID. Quest numbers belong to the workspace in the link. If Lantern has no quest #83, or a link pairs Lantern with another workspace’s quest ID, you’ll see **This quest is gone**. Ichor won’t open the other workspace or offer actions for its quest. Choose the correct workspace, open **Quests** and copy the link from the quest there. Bookmarks using a former workspace name still work. See the [quest resolver](../../src/quest-ref.ts), address checks, CLI and API checks, two-workspace API checks and owner and member browser checks.

Check [address translation](../../src/address.ts), [diff collection](../../src/changes.ts), the workspace routing test and the quest page test. When changing navigation, try a direct link after reload and Back on both phone and desktop.
