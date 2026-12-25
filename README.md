<p align="center"><img src="src/web/brand/icon.svg" alt="" width="96"></p>

# Ichor

One God for each of your projects. You write what you want; it makes quests of it. A Leader plans, a party builds side by side on all your servers, a judge tests, and the result goes to the main branch.

Ichor is a companion of [T3 Code](https://github.com/pingdotgg/t3code): agents run on your servers there, and everything — agent conversations, diffs, checks and proof — is shown inside Ichor itself. TypeScript on [Bun](https://bun.sh), one process, no build step. The data is at [TerraScale](https://terrascale.tech), and live in every open page.

```sh
bun install
bun run dev                     # http://127.0.0.1:4100, reloads while you write; without TS_KEY the data stays in a local file
bun run check                   # types, and a start with an empty home
bun run ship "what changed"     # check, commit, push; main goes live on beta by itself, in seconds
bun deploy/ichor.ts help        # Ichor on the command line
bun deploy/shots.ts             # before/after sheets and browser checks (needs Chromium)
bun deploy/atlas-shots.ts       # Blood Atlas browser checks, 4x CPU measurements and pictures (needs Chromium)
```

- **The Blood Atlas map is the start page of a God**, showing what runs, what is stuck and what needs you at a glance, with the God's chat and the List one tap away.
- **On beta** one container follows `main` (`deploy/follow.ts`). A version that does not answer is taken back. `deploy/up.sh` makes the container again, `deploy/switch.sh back` brings the Blood version back.
- **Delivered means live** when a workspace sets its live address: after pushing to `main`, Ichor watches that address until the pushed commit (or a later one on `main`) is running, and marks the quest stuck after 30 minutes if it is not.
- **Early merges and short checks.** When a quest reaches `main`, open quests take it in at once, and after a passed Judge a clean merge gets a short check instead of a full new trial.
- **Overlapping and dependent quests wait their turn.** A wish that names an earlier open quest waits for it before planning and before building. Otherwise a quest waits only for quests that are really working right now and touch at least one of the same special files — files touched by more than a third of the workspace's plans (at least four) do not count as special, nor do README, test, trial or smoke files, and one-task trivial quests skip file waits. How many quests run at once has its own server-based limit (at least six; one-task quests and those that have waited over an hour go first; anything waiting for room says "Waits for a free place."). When two quests in a row have a merge conflict in the same file, those two stay apart from then on. Start anyway skips any wait.
- **Same-file tasks run in order.** When two tasks of one plan name the same file, the engine runs them one after the other instead of at the same time.
- **Plain status everywhere.** Every quest says in plain words what happens now, what comes next and whether you have to do something, made in one place (`src/status.ts`) for the page, the God, notifications, API and CLI. To keep the card and the quest page easy to follow, several items were removed or moved:
  - the coloured state band was replaced by the plain sentence and the five-step line;
  - the quest page has four tabs (**Quest**, **Agents**, **Changes**, **Proof**) so state, agents, diffs and proof sit side by side without duplicating blocks; on the **Quest** tab, the graph of tasks, the party list, raw reasons, commit links, leftover work, learned notes, difficulty and the time line live in closed **Details**;
  - on the card, raw reasons, commits and **Open** links to agent pages live inside closed **Details**, and the plan summary appears only while waiting for **Go**;
  - on the quest page, each task shows **Open**, **Open the check**, **Changes** (loaded lazily when scrolled into view) and **Not saved yet** while running, while server, model, branch, commit (linking to that commit in Changes), tries, files, brief and raw reasons stay in closed **Details**, the plan starts folded except while waiting for **Go**, and duplicate state badges and "x of y done" counts were removed.
- **Agents' pages and kept transcripts.** Every agent of a quest (Leader, builder, helper check, Judge and short check, up to 120 per quest) and the last 40 turns of each workspace's God open inside Ichor (`#w/<project>/quest/<quest>/agent/<thread>`, `#w/<project>/god/<started>`, and under `#r/<room>` for the owner). While running, new messages appear automatically and the owner can write to a running quest agent there. When an agent ends, Ichor saves a gzipped copy outside the main documents (capped at 2 MB per transcript and 120,000 characters per message, paged in 60-message / 300 KB slices and 16,000-character parts) so messages stay readable after a server or worktree is gone. Single commands and edits are not shown because the CLI does not expose them. Secrets matched by `looksSecret` are hidden before saving or sending, and guests get neither transcripts nor diffs.
- **Changes view (`@pierre/diffs`, Apache-2.0).** Every quest and task has an in-app **Changes** tab showing the whole quest against `main`, each task, each commit, and any running builder's uncommitted work (**Not saved yet**), read safely from Git on the pool (`src/changes.ts`, keeping `base` and `commit` so diffs still work after branches are deleted). It renders unified and side-by-side diffs, changed words, syntax highlighting, folded large/generated/deleted files, expandable context, before/after pictures (up to 5 MB), file filter and search, with secrets hidden and files holding keys refused before text reaches the browser (at most 1,000 files, 200 commits, 1 MB / 20,000 lines per patch part, 1 MB per whole-file side, 8 MB / 60 s server cache). Ichor still has no build step: `src/bundle.ts` splits `ChangesView` and `@pierre/diffs` out of the first page so opening Ichor stays light, and bundles the library's same-origin syntax worker (`/diff-worker/worker.js`) without WebAssembly so the strict Content Security Policy stays unchanged.
- **No code and no model runs in Ichor itself.** Git and agents work on the servers of the pool.
- **Proof made by Ichor.** Each task names how to prove it; Ichor runs the commands itself in fresh checkouts on its own servers (and on the old code for repairs and new behaviour), keeps the real output with keys hidden, and shows proof first in chat, the God and the quest page.
- **Rented machines never hold a key.** They reach the model proxy and GitHub through `/relay/` (`src/relay.ts`) with a token of their own, which may push only to `ichor/` branches and parked refs. Ichor needs `MODEL_URL`, `MODEL_KEY`, `GITHUB_TOKEN` and `ICHOR_ORIGIN` for it. `bun deploy/relay-test.ts` tries it.
- **Notifications and sharing** reach your phone or browser when Ichor is closed (turn Web Push on in Settings), and sharing text, links or pictures into the installed app drops them into the composer unsent.
- **History** (`bun deploy/ichor.ts history [WORKSPACE]` and the History page in each workspace) shows where each quest's time went, the most frequent reasons for a second try, and what changed against the ten quests before.
- **Nightly improve suggestions** read that history and propose at most three changes — a Leader's skill or memory (with Undo), a workspace setting, or a wish for Ichor itself — as cards from the God with **Do it** and **No**, never applied by themselves and never repeated after a **No**.
- **Search** (`Ctrl+K` or the field in the menu) searches messages, quests, tasks, results, the tavern and memory as you type, and jumps straight there; guests find only what they may see.
- **Cleanup** removes work folders of a finished quest when everything in them is saved elsewhere; the others and any unsettled agents stay and are named on the quest page.
- **Owner routines** in workspace settings send a recurring wish in plain words to the God on a schedule with time zone, on and off switch, and last and next run (at most every 15 minutes, never twice after a restart).
- **The God's own folder and small prompt** keep instructions, skills and delivered quest plans in Git (never shown in rooms with guests, refusing keys), while the fixed God prompt stays within 400 characters and later turns send only open notes and what changed (measured in `docs/god-prompt.md` with `bun deploy/notes.ts`).
- **Quota** reads the owner's model usage and pacing from the Quota gateway (`QUOTA_URL`, default `https://quota.mariogk.com`) for the owner only; the login is typed once in the Quota dialog and stays on the server.
- **Agents that change Ichor** use the skill `babysit-ichor`: they send the wish to Ichor's own God and stay until it is live.

The version before, written in Blood, is on the branch `blood`.
