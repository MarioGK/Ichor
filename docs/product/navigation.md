# Getting around

[Handbook](README.md) · [Route and tab tables](reference.md)

## From home to a change

[**Opening Ichor…**](../../src/web/game/gate.tsx) appears while Ichor waits for the first update. As soon as it arrives, [Ichor takes you straight to your destination](../../src/web/app.tsx). If the connection fails while you wait, Ichor [retries automatically](../../src/web/connection.ts). Tap **Try now** to retry immediately. See the [opening and recovery checks](../../deploy/tests/world.ts).

The [Gods directory](../../src/web/game/world.tsx) lists the workspaces you can access. With one workspace you can go straight to its chat. With several workspaces, `/` opens the directory. Sharing to Ichor can reopen the last workspace you still have access to. The global owner can open [Grand God](planning.md) from the directory to plan across projects. See the [directory checks](../../deploy/tests/gods-directory.ts).

In **All Gods**, tapping a God still opens its chat. **Continue your plan** is a separate link beside each God where your [private plan](planning.md#start-or-return-later) awaits a reply. If several of your drafts in that workspace await a reply, the link shows the latest unanswered question from the most recently updated one. Open **Saved plans** for the others or to return to review. See the [directory resume check](../../deploy/tests/plan-resume-page.ts).

When you open **All Gods**, **Needs you** lists decisions waiting for you across workspaces you can access. It appears above **Since you left**. Once you clear the last decision, **Since you left** shows unread releases first. Resolving a decision leaves those releases unread. Tap **Got it** to mark them as seen. See the [release and decision checks](../../deploy/tests/news.ts).

1. Open **All Gods** and choose a God. Use search to narrow the list. Work that needs your attention comes first, followed by running work and recently used Gods. On desktop, hold Alt and use the displayed number to switch. On a phone use the menu and bottom bar. Ichor [opens the selected pane first](../../src/web/game/workspace-pane.tsx). Switching between God and Quests [keeps the draft and receives edits while chat is hidden](../../deploy/tests/phone-opening.ts). On a wide screen the [menu](../../src/web/app.tsx) keeps All Gods visible beside the navigation rail. The [Add workspace sheet](../../src/web/add.tsx) loads when opened. [Back closes it and keeps the draft](../../deploy/tests/add-page.ts).
2. A workspace opens in **God chat**. Send a wish, choose [Plan first](planning.md) for a private draft or choose **Decisions** and then **Answer** to [respond to a question](recovery.md). Choose **Quests** to see work across the workspace. [Read tracking](../../src/web/chat-seen.ts) follows the visible conversation. Switching to another workspace’s settings [keeps its unread messages](../../deploy/tests/seen.ts).
3. Open a quest. **Quest** tells you what is happening, what comes next and whether you need to act. [Problems found](../../src/web/game/quest-summary.tsx) previews up to three unresolved problems and counts cleared ones. Open [Verification details](../../deploy/tests/game-quest.ts) for the evidence. Expand Details for the plan, tasks, timeline and reasons. **Agents** shows who worked on it. The global owner can inspect individual conversations, write to a running quest agent or open [Mission control and Agent tree](fleet.md#following-several-agents) for live activity and delegated threads.
4. **Changes** compares the quest with its base. Narrow it to a repository, task or commit, switch between unified and side-by-side views, or inspect **Not saved yet** for a running builder. Saved base and commit IDs keep comparisons useful after branch cleanup. **Proof** holds the evidence for [delivery](delivery.md).

On multi-repository workspaces, the owner sees every connected repository in **Settings → Name and repository** ([repository manager](../../src/web/settings/repos.tsx), with primary overview, GitHub picker, inline edit, copy/open links and branch detection), in the **God chat** header (**Repos** chip and info sheet), in **All Gods** search and counts, in the **Quests** repository filter bar and card badges, and in quest **Parts map**, **Developer details** and **Changes** repository tabs ([shared helpers](../../src/web/game/repo-ui.ts), [browser checks](../../deploy/tests/multi-repo-page.ts)). Members keep existing repository-address privacy.

Ichor [reserves the address](../../src/address.ts) `/eta` for reporting. A workspace named ETA uses [`/eta-2`](../../deploy/tests/address.ts). The [service worker](../../src/web/sw.js) also keeps reporting requests out of the [app shell](../../deploy/tests/address-page.ts).

## Agents across workspaces

As the global owner, choose **Agents** after **Gods**, **God**, **Quests** and **Inbox** on the phone bar, or choose **Agents** in the desktop navigation. Open or reload `/menu/agents` to go straight to the [read-only overview](fleet.md#reading-the-agents-dashboard). **Back** returns to the previous page in your history.

In **Activity**, follow **Quest**, **Agents** or **Proof** when the run has a matching quest in that workspace. **Agents** here opens just that quest’s participants. For live thread activity, choose [Mission control](fleet.md#following-several-agents) there. Use **Back** to return to the dashboard.

See the [navigation controls](../../src/web/game/menu.tsx), [route](../../src/web/routes.ts), [page loading](../../src/web/app.tsx) and [navigation checks](../../deploy/tests/world.ts).

## Find a past decision

Open **Search → Decisions** and type words from the topic, such as “release timing”. Search the current workspace or choose **All Gods** to include other workspaces you can access. If nothing matches, try fewer words or check the workspace.

Check the workspace and [who answered and when](recovery.md#read-a-past-decision), then follow the result’s link to open the affected work. [Access rules](access.md#decision-visibility) apply even to an old link. For an unanswered question, use **Decisions** in God chat.

See [Search](../../src/web/game/search.tsx), the [decision journal](../../src/decision-journal.ts), [journal checks](../../deploy/tests/decision-journal.ts) and [Search page checks](../../deploy/tests/decision-journal-page.ts).

## Quests

The filter buttons show the workspace totals once. Choose **All**, **Needs you** (**For owner** for guests), **Running**, **Waiting** or **Done**. Search narrows the results without changing the totals. As work changes state, the totals and matching rows update while your filter stays selected. **All** and **Needs you** include other requests for your attention, such as an open God question. Suggestions appear separately under **All** and don’t count toward the totals.

Only the owner sees the [next expected delivery](../../src/web/game/board/model.ts) above the filters when running work has a current forecast. **Live** estimates when a change will go live and **Done** estimates when work will finish. Without a valid forecast the line disappears. An issue alert can still appear there. See the [board filter checks](../../deploy/tests/game-board.ts) and [forecast checks](../../deploy/tests/eta-compact-seen.ts).

## List warnings and server availability

On **Quests**, the owner sees **Work is waiting for server capacity** only when the scheduler confirms that a visible quest in this workspace is waiting for capacity. High load or an offline server alone won’t trigger it. The warning clears when the wait ends. The separate issue alert still counts stuck quests, quests at a model limit and unanswered notes. Tap it to filter to **Needs you**.

For load, memory, availability, offline reasons and active agents, open **Servers** (`#servers`) with [the usual access](fleet.md). See the [capacity check](../../src/web/game/board/capacity.ts), [board model](../../src/web/game/board/model.ts), [scheduler fixtures](../../deploy/tests/board-capacity.ts), [board checks](../../deploy/tests/game-board.ts) and [Servers checks](../../deploy/tests/phone-servers.ts).

**[Heroes](../../src/web/game/heroes.tsx)** groups Leaders by field. Each Leader keeps their saved face and a distinct [set of gear](../../src/web/game/sigil/wardrobe.ts). Their [pixel portraits](../../src/web/game/sigil/pixel-being.ts) gain [details at levels 5, 10 and 20](../../deploy/tests/hero-wardrobe.ts). **Trophies** collects achievements. Use the campaign picker on a phone to filter them. History explains time spent and repeat attempts, compares recent quests with the preceding ten, and includes notes outside quests. [Old links to quest notes](../../deploy/tests/game-notes.ts) open the right quest and let you return to the board without reopening the note. Use History for patterns and the individual quest for a specific delay. In the [History summary](../../src/web/game/history.tsx), tap **Jump to quests** or press Enter on the link to [move focus to Single quests](../../deploy/tests/history-page.ts) below the charts without leaving History. To expand a row, tap its arrow or tab to **Show details for quest** and press Enter or Space. Expanding a row in **Single quests** shows verified contributors with the same labels, ordering and timestamps as quest Details when attribution is recorded and the viewer may see those users; historical gaps and automated actions stay unattributed. **Requested by** shows the original requester’s name and the time they sent the wish. **Created by** shows the verified human creator’s name and the time the quest was created. **Contributed by** shows each contributor’s name and the time each retained refinement was recorded. History follows the same [evidence and privacy rules as Details](quests.md#who-requested-and-refined-the-quest). It omits entries when evidence is missing or private, never guesses who acted on older quests and gives no one credit for automatic actions. See the [History attribution checks](../../deploy/tests/history-attribution.ts).

## Make a skill from a Hero

1. As the [global owner](access.md#private-skill-drafts), open **[Heroes](../../src/web/game/heroes.tsx)** in an active workspace. A direct link selects a Hero when you arrive. If you choose another Hero from the roster, **Make skill** opens that Hero’s draft.
2. Check when to use the method, the steps and how to verify the result. Ichor looks for completed work on that Hero’s delivered quests in the same workspace with matching proof. A portrait, level or claim alone cannot establish a method. If there is too little verified evidence, check **Proof** on the Hero’s deliveries or choose another Hero.
3. Edit the name and instructions in the [private editor](../../src/web/game/skill-draft.tsx). **Save draft** keeps your changes private across sessions. **Cancel** discards unsaved edits, keeps the last save and shares nothing.
4. Switching Heroes closes the editor without canceling. To resume, select the original Hero and reopen **Make skill** in the same browser. Ichor restores any unfinished edits still stored there for your account and that Hero. If a newer save exists, compare it with your edits before saving again.
5. Review the path and full saved file under **What will be shared**. Save and review again after any edit. Only **Accept and share** sends that exact revision to the shared library for owned and rented workers. If interrupted, reopen the draft to [check acceptance](automation.md#make-a-skill-from-a-hero).

See the [Hero selection and draft browser checks](../../deploy/tests/skill-draft-page.ts), [draft order](../../src/orders/skill-drafts.ts) and [Hero recovery and worker checks](../../deploy/tests/skill-drafts.ts).

## Bookmarks and Back

Both `/lantern` and `/lantern/chat` open Lantern’s conversation. Explicit links to Quests, History, settings and individual quests keep their destination. Old map, Atlas and Citadel bookmarks open the same workspace’s chat. A city bookmark with an accessible quest in that workspace opens the quest. Otherwise it opens that workspace’s chat. A link grants no access and never selects another project’s quest by number.

This also works for [encoded bookmarks](../../deploy/tests/address.ts). Once the updated [service worker](../../src/web/sw.js) controls the page, [retired images](../../deploy/tests/sw-retired-images.ts) return 404 even if a browser cached them. Ichor replaces the old address so Back skips the redirect. An old start preference is ignored without clearing other preferences. See [routes](../../src/web/routes.ts), [view and Escape behavior](../../src/web/workspace-view.ts) and [bookmark checks](../../deploy/tests/workspace-home.ts).

## Priorities, progress and Angel review

In **Quests**, the global owner can expand **Priorities** to see up to three important quests, with decisions first. [Estimates](../../deploy/tests/game-board.ts) use past deliveries just like the rest of the board. Your [private priorities](../../src/web/game/board/priorities.tsx) and the **To-do** tab are [read-only](../../deploy/tests/workspace-priorities.ts). Ask the God in chat to change a [follow-up](conversation.md#continuity). [**All**](../../deploy/tests/workspace-priorities-page.ts) opens the full list with links and recent history. Moving a to-do leaves the quest queue unchanged. To change which quest runs next, use [This one first](quests.md#quest-priority-and-queue-order).

Expand the level row (**Lv**) in **Quests** to check [workspace progress](../../src/web/game/board/progress.tsx) for level, specialties and release policy. Open a quest for the current stage, [estimated finish](quests.md#read-the-delivery-estimate) and any dependency holding it up. Guests do not see [Leader names or specialties](../../deploy/tests/board.ts). If a search returns no matches, [Show all quests](../../src/web/game/board.tsx) clears the filter and restores suggestions. A new estimate can change after a retry. Only **Delivered** confirms completion.

The global owner can expand the same row to see **Angel reviews**. For each [active Angel review](../../src/web/game/board/reviews.ts), check the round when available, check totals, missing evidence and any waiting or failed reason. Open the quest or **Proof** in that workspace to inspect failures, then use Back to return. A failed push or deployment is a [delivery issue](delivery.md#release) even if a previous check failed. See the [review checks](../../deploy/tests/workspace-reviews.ts).

## Quest updates

The [effects checks](../../deploy/tests/retained-effects.ts) cover chat, quest cards, the board and Inbox. The [quest creation animation](../../src/web/effects/posted.ts) plays when [new work arrives](../../deploy/tests/quest-posted.ts). Gold marks decisions, rose marks progress, silver marks review, crimson marks repairs and mint marks confirmed delivery. The [effect stage](../../src/web/effects/stage.ts) runs one foreground scene at a time. [Target placement and masking](../../src/web/effects/places.ts) keep effects clipped inside visible cards and panes without covering labels, the bottom bar, [controls or active drafts](../../deploy/tests/effect-stage-safety.ts). If a caption cannot fit safely, it stays available to screen readers.

In **Inbox**, a new problem found by the Angel, work sent back for changes or a stuck quest can arrive while you’re answering an unrelated question. Even when its card is out of sight, the [effect stage](../../src/web/effects/stage.ts) keeps the picture together with the state, quest number, title and explanation. You can keep typing, tapping and scrolling without the rest of Inbox going dark. If the keyboard or controls leave too little room, the [status](../../src/web/effects/say.ts) remains available to screen readers. Open the quest for details or follow [Decisions and recovery](recovery.md) to resume work. See the [Inbox browser check](../../deploy/tests/inbox-moments-page.ts) and [how to compare replay pictures](../ui.md#effects-for-whoever-changes-a-page).

While the tab is visible and focused, [live updates](../../src/web/effects.tsx) still play as they arrive. If you switch tabs or the window loses focus, quest data keeps updating. When you return, Ichor [replays only the latest result for each affected quest](../../src/web/effects/replay.ts). If a quest went through five states and ended at **Delivered**, you see **Delivered** once. The first result starts when the page is ready. Results for different quests start 700 ms apart.

If you leave again, pending results wait. If a waiting quest changes again, you’ll see only its newest result. Results you’ve already seen won’t repeat on your next return. See the [replay timing checks](../../deploy/tests/effects-replay.ts) and [browser checks](../../deploy/tests/effects-replay-page.ts).

Replay leaves every saved event intact. Open the quest and expand **Details** for the full **Timeline**, including intermediate changes. Open [**Decisions**](recovery.md#work-needs-a-person) for outstanding requests. Replay keeps your active answer in focus and preserves your draft and selections.

After a disconnect, [board highlights](../../src/web/effects/back.ts) mark news you missed. Effects stop when [idle or hidden](../../deploy/tests/effects-fast.ts).

With effects enabled, every animation on a quest card, including progress, Angel reviews, failures, deliveries and rewards, shows a plain-language [caption](../../src/web/effects/captions.ts) explaining what happened and who was involved. When a quest changes state, the [state name](../../src/web/effects/transition-label.ts) appears in bold alongside the quest number, title and explanation, even if its card is offscreen. With reduced motion, both live and replayed updates show a still picture with the same readable caption.

**Question requested** means someone needs an answer. **Plan approval requested** asks whether work can begin. **Release approval requested** asks whether it can go live. **Broken** signals a failure, **Stuck** means work is blocked and **Waiting** means a prerequisite such as a free server is pending. Open the quest for the next step available to you. See the [state mapping checks](../../deploy/tests/effect-transition-labels.ts) and [caption recordings](../../deploy/tests/effect-caption-page.ts) for Chromium and WebKit at 360, 390 and 1440 px.

Choose **Settings → You → Your account → God chat quest updates** for workspace God chat. The [setting](../../src/web/settings/tabs/you.tsx) is [private to your signed-in account](../../src/orders/god-caption-style.ts) and follows you across sessions and devices. Other people using the same browser keep their own choices. If a save fails, the last saved choice still applies. Tap **Try again** to retry. See the [account checks](../../deploy/tests/god-caption-account.ts) and [browser checks for switching accounts and retrying](../../deploy/tests/god-caption-settings.ts).

- **Fold into header** is the default for new and existing accounts without a choice. A card below the header shows the state, quest number, title and a pixel portrait when available. A thin line counts down four seconds before the status folds into the header.
- **Side flag** slides in below the header at the upper right with a state icon, quest number and **×**. Swipe the flag right to dismiss it.

Tap either [update](../../src/web/game/chat/god-caption.tsx) for [full details](conversation.md#quest-updates-while-you-type), or tap **×** to dismiss it. When space is tight, either style can start in the header. Your choice leaves [device effects](#effects), push notifications and [Inbox decisions](recovery.md) unchanged.

The [caption queue](../../src/web/effects/caption-queue.ts) shows one authorized update at a time. An Angel return and its simultaneous findings share one notice. Each notice gets at least four seconds before the next replaces it, or one second plus reading time at three words per second if longer. The [reading time](../../deploy/tests/effect-caption-queue.ts) pauses when you switch tabs or the window loses focus, independently of the 700 ms replay interval. On other pages, the [floating notice](../../src/web/effects.css) stays above the bottom controls and moves to keep [answer fields clear](../../deploy/tests/effect-caption-page.ts) as you scroll or temporary labels disappear. The [header and sidebar stay in place](../../deploy/tests/caption-position.ts) as updates appear and you dismiss them.

In the Inbox, a finding, return for repair or stalled quest shows one [illustrated notice](../../src/web/effects/inbox-moment.ts) with its state, quest and explanation, whether its card is visible or offscreen. [Phone and desktop checks](../../deploy/tests/inbox-moments-page.ts) cover an open draft, focus, reduced motion and overlapping arrivals.

## Quick actions

Right-click a quest to open it, view proof or copy its link. [Actions](../../src/web/game/context-menu.tsx) depend on the item and your access. Hold a quest or navigation item on a phone, or press Shift+F10 on a focused item. Enter activates the focused menu item. Shift+right-click keeps the browser menu. [Text selections and input fields](../../deploy/tests/context-menu.ts) keep their usual menus. The [icon guide](../sigils/icons.md) lists the [tested command icons](../../deploy/tests/icons.ts).

## Effects

Follow the quest number to see what changed. A gold release prompt means the Angel passed the work and a decision is still needed. Only [confirmed delivery](delivery.md#release) gets the mint **Live** celebration. A finished report stays a report.

- On [Quests](../../src/web/effects/impact-board.ts), the builder badge charges. A rose streak sparks across the newly completed segment as the percentage counts up and the task tally pops. Gold travels from **Needs you** to that quest’s release button and pings it. On delivery the quest’s sigil leaves a trail from **Running** to its own **Live today** tile. The rows close the gap and a mint burst frames a winged **Live**.
- In [quest detail](../../src/web/effects/impact-detail.ts), the Ichor Angel appears at the sigil, a silver scan crosses the summary and wings mark **Angel**. A crimson slash recoils from **Angel** to **Build** on return. Look for the fix count when known and the highlighted blocker. On delivery the final stage reaches 100%, a winged **Live** crest appears and mint sparks mark the sigil and **Try it** when available.
- In [God chat](../../src/web/effects/impact-chat.ts), a rose streak follows the new progress on the quest’s thin bar with its actual task count. The gold release decision opens from that quest, highlights the available controls and signals the Inbox badge. On delivery the last stretch fills and mint wings light up the sigil and **Live** label. You can keep reading and typing.

A [new quest notice](../../src/web/effects/caption-queue.ts) leaves the [quest row visible](../../deploy/tests/quest-posted.ts) when there is room. If a target is out of view, look for the named state notice with the quest number and title. No burst plays in the middle of unrelated work. Open the quest to check its current state or [answer a decision](recovery.md). See the [quest effect checks](../../deploy/tests/moments.ts) and [browser comparison](../../deploy/tests/impact-page.ts).

Under Settings → **Look and sound**, choose **Strength of effects** on this device. **None** turns off effect captions and animations while quest states and decisions remain available. **Calm** gives gentle emphasis. **Strong** uses the demo’s Arcade intensity for frequent updates and larger impacts for milestones. **Wild** gives the full treatment, including brief pauses on impact. **Previous** is only a demo comparison.

[Sounds](../../src/web/effects/sound.ts) are independent of visual strength and off by default. The first delivery offers sound once. Enable **Sounds** and adjust **Loudness** on this device for short cues timed to the action. With reduced motion, ongoing labels and enabled captions stay readable without movement. Choose **Show effects anyway** to override that [device preference](../../src/web/effects/prefs.ts) in Ichor or **Follow my device again** to restore it.

To preview the catalogue, open Settings → **Look and sound** → **All effects** → **See and play all effects** (`#settings/effects`). The [Effects page](../../src/web/game/effects-page.tsx) lists every moment in the [catalogue](../../src/web/effects/catalogue.ts), every answer to a tap and everything that moves, with what each tells, where it is met and today's real counts. Selecting a motion replaces the preview on the page. A real quest update keeps priority. **Play all** runs them in order without changing a quest or counting as met. See the [effects page check](../../deploy/tests/effects-page.ts) and the [caption browser check](../../deploy/tests/effect-caption-page.ts).

## Search for quests

Open **Search** from the menu or press Ctrl+K (⌘K on Mac). Try `my delivered quests last week with screenshots`. Search shows four filters. A quest must match all four.

- **My** means you sent the original wish. Owning the workspace or helping refine the quest doesn’t make you its requester.
- **Delivered** means the quest is in the Delivered state.
- **Last week** runs from 00:00 on the previous Monday up to, but excluding, 00:00 this Monday in your device’s local time. With Delivered selected, Search checks when the quest was delivered. Without a delivery filter, it checks when the quest was posted.
- **With screenshots** means you can see at least one screenshot in the quest’s **Proof**. Mentioning a screenshot in the wish doesn’t count.

Select a filter to inspect or change its value. You can also remove individual filters without retyping your query. For example, remove **My** to include other requesters in the [same search scope](access.md#what-search-can-show). Switch to literal search to look for the original words instead. Quoted searches, conflicting filters and ordinary text fall back to regular search. Quest numbers and commands still work.

While offline, results can be incomplete. Leave Search open and it checks again with your current filters when you reconnect.

See the [Search panel](../../src/web/game/search.tsx), [filter checks](../../deploy/tests/search-filter-panel.ts) and [phone keyboard check](../../deploy/tests/webkit-search-keyboard.ts).

## Settings and links

Use workspace setup for the name, repository, people, models, servers and release policy of one God. Global Settings covers the account, notifications, appearance, sound, voice and fleet. Open **Teach models** directly in Settings. Look under **More settings** (or **Look and sound**) for [effect preferences](../../src/web/effects/prefs.ts) and [controls](../../src/web/game/effects-controls.tsx): choose effect strength (**None**, **Calm**, **Strong**, **Wild**), sound and loudness per device. When your phone or computer requests reduced motion, Ichor stops movement and shows still status pictures unless you choose **Show effects anyway** for Ichor on that device. Open [the Effects page](../../src/web/game/effects-page.tsx) to preview every moment, tap answer and motion cue on demand without changing live counts, verified by [the Effects page check](../../deploy/tests/effects-page.ts) and [effects performance check](../../deploy/tests/effects-fast.ts). With sound enabled, [action cues vary](../../deploy/tests/sound-variety.ts) slightly with each tap. [Switching Gods](../../deploy/tests/sound-gods.ts) by touch or Alt and a number plays a short bell. Use Back to return to the previous screen. Search settings by purpose. See [settings checks](../../deploy/tests/settings-priority.ts). Wait for the server to confirm **Saved** before relying on a change. The owner can put a God to rest and find it under Archive.

Quest #83 in Lantern opens at `/lantern/83`. [Quest numbers](../../src/quest-numbers.ts) are local to each workspace: a new workspace starts at Q1, existing workspaces continue from their own highest assigned number, and gaps or numbers reserved after removal stay reserved. Renaming the quest leaves its link unchanged. Older links that include a title still open the same quest and show the shorter address. Each quest also keeps a [global quest ID](../../src/quest-id.ts): new quests get a canonical uppercase TerraScale ULID and earlier quests keep their legacy IDs, so existing identities and links stay valid. Internally the app uses workspace and quest IDs. Older room links lead into the associated workspace. A bookmark still goes through [access checks](access.md).

Two workspaces can both have a Q1. Distinguish equal numbers using the workspace link, `ichor quest --project Demo Q1`, or `ichor quest FULL_ID`, and preserve the exact case of an ID. Quest numbers belong to the workspace in the link. If Lantern has no quest #83, or a link pairs Lantern with another workspace’s quest ID, you’ll see **This quest is gone**. Ichor won’t open the other workspace or offer actions for its quest. Choose the correct workspace, open **Quests** and copy the link from the quest there. Bookmarks using a former workspace name still work. See the [quest resolver](../../src/quest-ref.ts), [address checks](../../deploy/tests/address.ts), [CLI and API checks](../../deploy/tests/quest-project-cli.ts), [two-workspace API checks](../../deploy/tests/quest-project-api.ts) and [owner and member browser checks](../../deploy/tests/address-page.ts).

Check [address translation](../../src/address.ts), [diff collection](../../src/changes.ts), the [workspace routing test](../../deploy/tests/workspace-home.ts) and the [quest page test](../../deploy/tests/questpage.ts). When changing navigation, try a direct link after reload and Back on both phone and desktop.
