# Getting around

[Handbook](README.md) · [Route and tab tables](reference.md)

## From home to a change

1. Pick a God on the home screen. Work that needs your attention comes first, followed by running work and recently used Gods. On desktop, hold Alt and use the displayed number to switch. On a phone use the menu and bottom bar. On a wide screen the [menu](../../src/web/app.tsx) keeps All Gods visible beside the navigation rail. The [Add workspace sheet](../../src/web/add.tsx) loads when opened. [Back closes it and keeps the draft](../../deploy/tests/add-page.ts).
2. A workspace opens on its Blood Atlas. Switching to another workspace’s settings [keeps its unread messages](../../deploy/tests/seen.ts). The level meter tracks deliveries. Tap the central Citadel to see the release policy, progress toward the next level, project specialties and [city upgrades](../../deploy/tests/atlas-growth-page.ts). [Map motion](../../deploy/tests/atlas-motion.ts) pauses when hidden. Write a wish at the bottom of the map or tap **Answer** at the top to handle a question. Pick a city for its quests or use **List** for the whole workspace. The owner also has a private to-do list.
3. Open a quest. **Quest** tells you what is happening, what comes next and whether you need to act. [Problems found](../../src/web/game/quest-summary.tsx) previews up to three unresolved problems and counts cleared ones. Open [Verification details](../../deploy/tests/game-quest.ts) for the evidence. Expand Details for the plan, tasks, timeline and reasons. **Agents** shows who worked on it. The owner can inspect individual conversations and write to a running quest agent.
4. **Changes** compares the quest with its base. Narrow it to a task or commit, switch between unified and side-by-side views, or inspect **Not saved yet** for a running builder. Saved base and commit IDs keep comparisons useful after branch cleanup. **Proof** holds the evidence for [delivery](delivery.md).

**[Heroes](../../src/web/game/heroes.tsx)** groups Leaders by field. Their [pixel portraits](../../src/web/game/sigil/pixel-being.ts) change as they level up. **Trophies** collects achievements. Use the campaign picker on a phone to filter them. History explains time spent and repeat attempts, compares recent quests with the preceding ten, and includes notes outside quests. [Old links to quest notes](../../deploy/tests/game-notes.ts) open the right quest and let you return to the board without reopening the note. Use History for patterns and the individual quest for a specific delay. In the [History summary](../../src/web/game/history.tsx), tap **Jump to quests** or press Enter on the link to [move focus to Single quests](../../deploy/tests/history-page.ts) below the charts without leaving History.

Use the [bottom-right controls](../../src/web/atlas/world-map.tsx) to zoom out or in. Tap the map icon between them to restore **Whole world**. [Small screens](../../deploy/tests/atlas-sky.ts) keep the same three controls. When the cities need more space, the map switches to a grid you can pan.

The map shows up to eight [traveling parties](../../src/web/atlas/party-journey.tsx), one per city. Each follows a running quest when possible, otherwise the highest-priority quest. Roomy maps include the Leader and quest number on city labels when they fit. Its position advances with [reported progress](../../deploy/tests/atlas-journey.ts). Waiting parties hold their place. While the same party stays on the map, retries leave it at its furthest checkpoint. Reopening the map uses current progress.

During a delivery, [the map pauses background motion](../../deploy/tests/atlas-effects.ts) so you can still pan and zoom while the delivery plays. The delivery seal heads toward the visible Citadel and the scenery resumes afterward.

## Settings and links

Use workspace setup for the name, repository, people, models, servers and release policy of one God. Global Settings covers the account, notifications, appearance, sound, voice and fleet. Open **Teach models** directly in Settings. Look under **More settings** for effects. Use Back to return to the previous screen. Search settings by purpose. See [settings checks](../../deploy/tests/settings-priority.ts). Wait for the server to confirm **Saved** before relying on a change. The owner can put a God to rest and find it under Archive.

A readable link such as `/lantern/83-make-it-faster` identifies quest 83 in Lantern. The number survives a title change. Internally the app uses workspace and quest IDs. Older room links lead into the associated workspace. A bookmark still goes through [access checks](access.md).

Check [address translation](../../src/address.ts), [diff collection](../../src/changes.ts), the [citadel route test](../../deploy/tests/atlas-citadel-route.ts) and the [quest page test](../../deploy/tests/questpage.ts). When changing navigation, try a direct link after reload and Back on both phone and desktop.
