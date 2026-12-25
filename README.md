<p align="center"><img src="src/web/brand/icon.svg" alt="" width="96"></p>

# Ichor

One God for each of your projects. You write what you want; it makes quests of it. A Leader plans, a party builds side by side on all your servers, an Angel tests, and the result goes to the main branch.

Ichor is a companion of [T3 Code](https://github.com/pingdotgg/t3code): every agent is a thread there. Ichor only decides who does what, and where. TypeScript on [Bun](https://bun.sh), one process, no build step. The data is at [TerraScale](https://terrascale.tech), and live in every open page.

```sh
bun install
bun run dev                     # http://127.0.0.1:4100, reloads while you write; without TS_KEY the data stays in a local file
bun run check                   # types, and a start with an empty home
bun run phone                   # phone audit across Chromium + WebKit (on gamma); writes $HOME/ichor/shots/phone-sheet.png (`--update-budget` updates deploy/phone-budget.json)
bun run ship "what changed"     # check, commit, push; main goes live on beta by itself, in seconds
bun deploy/ichor.ts help        # Ichor on the command line
bun deploy/shots.ts             # before/after sheets and browser checks (needs Chromium)
bun deploy/atlas-shots.ts       # Blood Atlas browser checks, 4x CPU measurements and pictures (needs Chromium)
```

- **The Blood Atlas map is the start page of a God**, showing what runs, what is stuck and what needs you at a glance, with the God's chat and the List one tap away.
- **On beta** one container follows `main` (`deploy/follow.ts`). A version that does not answer is taken back. `deploy/up.sh` makes the container again, `deploy/switch.sh back` brings the Blood version back.
- **Delivered means live** when a workspace sets its live address: after pushing to `main`, Ichor watches that address until the pushed commit (or a later one on `main`) is running, and marks the quest stuck after 30 minutes if it is not.
- **Early merges and short checks.** When a quest reaches `main`, open quests take it in at once, and after the Angel passes it a clean merge gets a short check instead of a full new trial.
- **Overlapping and dependent quests wait their turn.** A wish that names an earlier open quest waits for it before planning and before building, and a plan that names files existing only on another open quest's branch is put aside until that quest lands (or, if waiting is not possible, the Leader is asked once to plan without them). Otherwise a quest waits only for quests that are really working right now and touch at least one of the same special files — files touched by more than a third of the workspace's plans (at least four) do not count as special, nor do README, test, trial or smoke files, and one-task trivial quests skip file waits. How many quests run at once has its own server-based limit (at least six; one-task quests and those that have waited over an hour go first; anything waiting for room says "Waits for a free place."). When two quests in a row have a merge conflict in the same file, those two stay apart from then on. Start anyway skips any wait. Helper checks note extra files that had to follow a change (such as tests, lists and lock files) instead of failing the task.
- **Same-file tasks run in order.** When two tasks of one plan name the same file, the engine runs them one after the other instead of at the same time.
- **Plain status everywhere.** Every quest says in plain words what happens now, what comes next and whether you have to do something, made in one place (`src/status.ts`) for the page, the God, notifications, API and CLI. To keep the card and the quest page easy to follow, several items were removed or moved:
  - the coloured state band was replaced by the plain sentence and the five-step line;
  - the graph of tasks, the party list and the Angel rounds moved from the card and the top of the quest page into the quest's closed **Details** (together with raw reasons, commit hashes, thread links, leftover work, learned notes, difficulty and the time line);
  - on the card, raw reasons, commits and thread links moved into closed **Details**, and the plan summary appears only while waiting for **Go**;
  - on the quest page, server, model, branch, commit, tries, files, brief, raw reasons and thread links moved into each task's closed **Details**, the plan starts folded except while waiting for **Go**, and duplicate state badges and "x of y done" counts were removed.
- **No code and no model runs in Ichor itself.** Git and agents work on the servers of the pool.
- **Proof made by Ichor.** Each task names how to prove it; Ichor runs the commands itself in fresh checkouts on its own servers (and on the old code for repairs and new behaviour), keeps the real output with keys hidden, and shows proof first in chat, the God and the quest page.
- **The God repairs stuck quests itself.** When a quest gets stuck, Ichor writes its full findings, tasks, answers and diff as files for the workspace's God, which runs a targeted repair, replans smaller, waits, or opens an urgent Ichor quest, asking you only after two tries for the same reason or when a decision deletes, costs money or touches keys.
- **Rented machines never hold a key.** They reach the model proxy and GitHub through `/relay/` (`src/relay.ts`) with a token of their own, which may push only to `ichor/` branches and parked refs. Ichor needs `MODEL_URL`, `MODEL_KEY`, `GITHUB_TOKEN` and `ICHOR_ORIGIN` for it. `bun deploy/relay-test.ts` tries it.
- **Notifications and sharing** reach your phone or browser only when work waits for you (turn Web Push on in Settings, with an optional switch for when something goes live and quiet hours at night), and sharing text, links or any file up to 50 MB into the installed app drops them into the composer unsent. Any file up to 50 MB can be sent to the God, which receives the file itself together with a readable form of its contents (such as text from Word, Excel, PowerPoint and PDF, or the listing of a zip) and is told when something cannot be read. Nothing in an attached file is ever run or opened as a web page.
- **What a member of a God sees and may do** stands in three small tables: `src/rights.ts` (every order and every move on a quest), `src/member.ts` (every field of every document) and `src/quota-member.ts` (how much of the models is left). A new order does not compile without a row, and a new field stays unseen until it is named. `deploy/tests/rights.ts` tries it all on a running Ichor, with a second God whose name must never come out.
- **History** (`bun deploy/ichor.ts history [WORKSPACE]` and the History page in each workspace) shows where each quest's time went, the most frequent reasons for a second try, and what changed against the ten quests before.
- **Nightly improve suggestions** read that history and propose at most three changes — a Leader's skill or memory (with Undo), a workspace setting, or a wish for Ichor itself — as cards from the God with **Do it** and **No**, never applied by themselves and never repeated after a **No**.
- **Search** (`Ctrl+K` or the field in the menu) searches messages, quests, tasks, results, the tavern and memory as you type, and jumps straight there; guests find only what they may see.
- **Reply and Copy** on every message, state line and quest card (hover or keyboard on desktop, holding a message on the phone): replying shows a short line above the composer and on the sent message, and tapping that line jumps to and lights up the original, even when older than what is loaded.
- **Urgent Gods first** orders the list of Gods and rooms by what needs you, then what is running, then the most recently used — steady while you tap or hold `Alt` — with one plain status line per space and `Alt` + a number opening the God showing that number.
- **New since your last visit** places a blood-red line above the first unseen entry in each chat and room across all your devices, opens there with a **To the end** button when much is new, ignores your own messages and jumps, and clears on the next visit once read.
- **Cleanup** removes worktrees of a finished quest when everything in them is saved elsewhere; the others and any unsettled threads stay and are named on the quest page.
- **Owner routines** in workspace settings send a recurring wish in plain words to the God on a schedule with time zone, on and off switch, and last and next run (at most every 15 minutes, never twice after a restart).
- **The God's own folder and small prompt** keep instructions, skills and delivered quest plans in Git (never shown in rooms with guests, refusing keys), while the fixed God prompt stays within 400 characters and later turns send only open notes and what changed (measured in `docs/god-prompt.md` with `bun deploy/notes.ts`).
- **Adding a workspace** checks the repository, finds its main branch and logo, and greets you with three first wishes. With a GitHub key it also lists your repositories to search: on beta put the key in the file `github` in `~/ichor-app/secrets`, elsewhere in `GITHUB_TOKEN` (read once when the container starts, so restart Ichor after changing it).
- **Quota** reads the owner's model usage and pacing from the Quota gateway (`QUOTA_URL`, default `https://quota.mariogk.com`) for the owner only; the login is typed once in the Quota dialog and stays on the server.
- **Phone test and proof sheet.** `bun run phone` (also run inside `bun run check` where browsers are installed, and skipped cleanly on browserless hosts such as beta) checks every routed page from `src/web/routes.ts` plus non-routed states as owner and guest at 360 px and 390 px, also on a phone that is set to light (Ichor is always dark), runs WebKit too where installed (such as gamma), enforces the first-page weight budget (`bun run phone -- --update-budget` updates `deploy/phone-budget.json`), and writes the proof sheet to `$HOME/ichor/shots/phone-sheet.png` for the Angel to inspect and show.
- **Agents that change Ichor** use the skill `babysit-ichor`: they send the wish to Ichor's own God and stay until it is live.

The version before, written in Blood, is on the branch `blood`.
