# Cutting Big Wishes (`cut-a-wish`)

Measurement of how the real God model cuts ten real multi-part Ichor wishes (quests 4, 9, 10, 11, 15, 17, 18, 20, 35, 43) into campaigns of small quests through the real engine (`wish`, `godStep`, `apply`, `store`, and a local bare folder repository containing `skills/cut-a-wish/SKILL.md`), with one read-only Leader model call per cut in a throwaway checkout of this repository to estimate parts, files, missing/duplicate demands, and `after` necessity.

- **Tool:** `deploy/god-cut.ts` (run by hand, not part of `bun run check`, because it calls real models).
- **God model:** `claudeAgent/claude-opus-5-6:medium`
- **Leader estimate model (read-only):** `claudeAgent/claude-opus-5-6:high`
- **Raw answers (outside this public repository):**
  - First measurement (initial `CUT_SKILL` / `CUT_FORM`, 10 wishes × 1 run): `~/.cache/ichor-notes/cut-q48-v2-first/`
  - Final measurement (improved `CUT_SKILL` / `CUT_FORM` and 25-quest apply cap, 10 wishes × 2 runs): `~/.cache/ichor-notes/cut-q48-v2-final/`
- **No wish texts or raw answers are stored in this repository.**

## Shared delivery benchmark

The owner’s December 28 decision for ordinary chat in every workspace used 36 scripted engine runs. For six short related edits, the reported median among completed runs was 27.5 seconds for one parallel quest versus 91.5 seconds for six quests, with 10 versus 19 calls. These figures come from the supplied benchmark report. They do not predict live model latency or justify combining distinct tickets or approvals. See [campaigns from chat](product/quests.md#campaigns-from-chat) for the current rule. The older measurements below describe earlier versions.

## How to run

```sh
bun deploy/god-cut.ts --wishes ~/.cache/ichor-notes/wishes-q48.json --runs 2 --concurrency 8
```

Options:
- `--wishes <file>` — JSON array `[{"n":4,"text":"..."}, ...]` outside the repository.
- `--runs <n>` — runs per wish (default: `1`).
- `--only <nums>` — comma-separated quest numbers (e.g. `--only 4,9`).
- `--src <folder>` — repository root or `src/` directory to load (default: this repo).
- `--concurrency <n>` — max concurrent model calls across cuts and estimates (default: `8`).
- `--model <spec>` / `--leader-model <spec>` — override God / Leader models.
- `--raw <folder>` / `--json <file>` — output paths outside the repository.
- `--help` — print usage without calling any model.

## What changed between first and final

In the first measurement (10 wishes × 1 run, 71 small quests):
- `src/god.ts` silently truncated `a.quests` at 10 entries, dropping quest #11 of Q15 (which caused Q15's missing demand). Raised the cap in `src/god.ts` from 10 to 25.
- `CUT_SKILL` (`src/cut.ts`, now 3,214 / 3,500 chars) and `CUT_FORM` (`src/prompts.ts`) were improved in general terms (never fitted to any of the ten): count shared wiring/test/doc files, do not bundle separate features with "and", split new engine/store from a full new page, split wide "every page / every field / every entity / many style sheets" work into <=10-file slices after a shared foundation, do not chain sibling quests extending the same base quest, and check every wish point before answering.

## First vs final numbers (targets decided before measuring)

| Target | First (10 runs, 71 quests) | Final (20 runs, 300 quests) | Status |
| --- | ---: | ---: | --- |
| Campaign (>= 2 quests, shared id) | 10/10 | 20/20 | Met |
| Skill `cut-a-wish` read first | 10/10 | 20/20 | Met |
| At least one quest can start at once | 10/10 | 20/20 | Met |
| Two-line reply (what first, what then) | 10/10 | 20/20 | Met |
| Every small quest <= 3 parts (estimate) | 10/10 (0/71 > 3) | 18/20 (2/300 > 3) | **Missed** (Q35 app-wide theme quest estimated 4 parts in r1 & r2) |
| No small quest > 15 files (estimate) | 1/10 (17/71 > 15) | 12/20 (12/300 > 15) | **Missed** (8/20 runs had 1–4 quests > 15 files; 7 of 12 were 16–17 files, 4 were Q35 wide CSS/tabs) |
| At least 80% of small quests <= 10 files (estimate) | 30/71 (42.3%) | 236/300 (78.7%; r1 73.0%, r2 84.2%) | **Missed** by 1.3 pp (4 quests short of 240/300) |
| No missing demand of the wish (estimate) | 8/10 | 18/20 | **Missed** in 2/20 runs (Q4 r1 flagged only the "One quest" prefix; Q20 r1 missed two reply-target details) |
| Every `after` needed per estimate | 7/10 | 13/20 | **Missed** in 7/20 runs (14 unneeded `after` edges across 300 quests, mostly shared-convention or existing-helper edges) |

### Per-wish summary (First vs Final r1 & r2)

| Wish | First (quests, <=10 files, max files, miss, after) | Final r1 (quests, <=10 files, max files, max parts, miss, after) | Final r2 (quests, <=10 files, max files, max parts, miss, after) |
| ---: | --- | --- | --- |
| Q4 | 8q, 6/8 <=10, max 20f, 0 miss, after ok | 12q, 12/12 <=10, max 10f, max 2p, 1 miss ("One quest" prefix), 1 unneeded after | 14q, 14/14 <=10, max 10f, max 2p, 0 miss, 2 unneeded after |
| Q9 | 6q, 3/6 <=10, max 21f, 0 miss, after ok | 12q, 11/12 <=10, max 11f, max 2p, 0 miss, after ok | 12q, 12/12 <=10, max 10f, max 2p, 0 miss, after ok |
| Q10 | 3q, 0/3 <=10, max 24f, 0 miss, after ok | 10q, 6/10 <=10, max 14f, max 2p, 0 miss, after ok | 9q, 5/9 <=10, max 14f, max 2p, 0 miss, after ok |
| Q11 | 7q, 4/7 <=10, max 17f, 1 miss, 1 unneeded after | 13q, 11/13 <=10, max 13f, max 2p, 0 miss, after ok | 13q, 12/13 <=10, max 16f, max 3p, 0 miss, after ok |
| Q15 | 10q (11th dropped), 4/10 <=10, max 20f, 1 miss, 1 unneeded after | 19q, 15/19 <=10, max 15f, max 2p, 0 miss, after ok | 22q, 17/22 <=10, max 13f, max 2p, 0 miss, 2 unneeded after |
| Q17 | 8q, 5/8 <=10, max 26f, 0 miss, after ok | 17q, 9/17 <=10, max 16f, max 3p, 0 miss, 2 unneeded after | 18q, 15/18 <=10, max 16f, max 2p, 0 miss, 4 unneeded after |
| Q18 | 7q, 2/7 <=10, max 23f, 0 miss, after ok | 16q, 11/16 <=10, max 14f, max 3p, 0 miss, after ok | 14q, 9/14 <=10, max 17f, max 3p, 0 miss, after ok |
| Q20 | 5q, 3/5 <=10, max 13f, 0 miss, after ok | 8q, 7/8 <=10, max 12f, max 2p, 2 miss, after ok | 10q, 10/10 <=10, max 9f, max 2p, 0 miss, after ok |
| Q35 | 9q, 1/9 <=10, max 43f, 0 miss, 1 unneeded after | 24q, 12/24 <=10, max 43f, max 4p, 0 miss, 2 unneeded after | 24q, 21/24 <=10, max 33f, max 4p, 0 miss, 1 unneeded after |
| Q43 | 8q, 2/8 <=10, max 19f, 0 miss, after ok | 17q, 14/17 <=10, max 17f, max 2p, 0 miss, after ok | 16q, 13/16 <=10, max 16f, max 2p, 0 miss, after ok |

## The ten real wishes and their cuts (Final run 1, estimates)

Each small quest lists `order`, `after` (earlier order numbers, `-` if startable at once), estimated `parts`, and estimated `files`.

| Old quest | Title | As it was | Cut (order, after, parts est., files est., small quest title) |
| ---: | --- | --- | --- |
| Q4 | Nothing lost, nothing untrue | Up to 11 tasks, 3 Angel rounds, about 174 min | **#1** (after `-`, 1p, 4f) A message sent twice counts once; **#2** (after 1, 2p, 5f) The page keeps a message until it arrives; **#3** (after `-`, 2p, 10f) Pasted keys are hidden; **#4** (after `-`, 1p, 4f) See and edit the God's memory; **#5** (after `-`, 1p, 4f) Party and Angel know what fits; **#6** (after `-`, 1p, 5f) Rooms show the God is reading; **#7** (after `-`, 1p, 5f) Delivered says what was built; **#8** (after `-`, 1p, 3f) Open notes on the board; **#9** (after `-`, 2p, 9f) An archived workspace stands still; **#10** (after 9, 1p, 8f) Archive a workspace on the page; **#11** (after 9, 2p, 8f) Archive rooms; **#12** (after 9, 1p, 9f) Archive Leaders |
| Q9 | Easy to follow quests | 7 tasks | **#1** (after `-`, 2p, 7f) One plain sentence for every quest state; **#2** (after `-`, 1p, 5f) Tasks that change the same file never run side by side; **#3** (after `-`, 2p, 10f) Plain reasons when a task starts again; **#4** (after `-`, 1p, 7f) How long each step takes, from real quests; **#5** (after `-`, 2p, 8f) No more "Not known" time in the history; **#6** (after 1, 1p, 9f) The plain sentence on card and quest page; **#7** (after 1, 2p, 11f) The same sentence in chat and notifications; **#8** (after 1, 1p, 7f) The board shows first what needs you; **#9** (after 4, 1p, 9f) One clear line of steps; **#10** (after 3, 1p, 7f) Tasks as a checklist in plain words; **#11** (after 6,8,9, 1p, 6f) A calmer quest card; **#12** (after 6,9,10, 1p, 6f) A calmer quest page |
| Q10 | Workspace logos | 6 tasks, 3 Angel rounds, about 318 min | **#1** (after `-`, 1p, 3f) Find a repository's logo by fixed rules; **#2** (after 1, 2p, 14f) Workspace logo in the rail, served safely; **#3** (after 2, 1p, 6f) Workspace logo on the board; **#4** (after 2, 1p, 6f) Workspace logo in chat head and quest page; **#5** (after 2, 1p, 7f) Workspace logo in history and search; **#6** (after 2, 2p, 11f) Workspace logo in settings and notifications; **#7** (after 2, 1p, 5f) Quiet plate behind logos that would vanish; **#8** (after 2, 1p, 4f) Look again when a logo file changes on main; **#9** (after 2, 2p, 12f) Choose the logo in the workspace settings; **#10** (after 9, 1p, 11f) Own picture as workspace logo |
| Q11 | God folder and small prompt | 19 tasks, 4 Angel rounds, about 567 min | **#1** (after `-`, 1p, 8f) The God's folder in Git: clone and safe saving; **#2** (after 1, 1p, 4f) Folder saves survive when GitHub does not answer; **#3** (after 1, 1p, 5f) The God follows the instructions in its folder; **#4** (after 1, 2p, 9f) The God saves, changes and reads its folder by answering; **#5** (after 1, 1p, 6f) Each quest's plan is written to the folder at delivery; **#6** (after 1, 1p, 6f) Folder history and take back: engine and routes; **#7** (after 6, 1p, 11f) See and read the God's folder in Ichor; **#8** (after 7, 1p, 5f) Change a folder file and take it back in Ichor; **#9** (after `-`, 1p, 10f) The chat shows quest cards, pictures and the logo; **#10** (after `-`, 1p, 5f) The chat shows small tables and charts; **#11** (after 3,9,10, 1p, 3f) First instruction for all Gods: be visual; **#12** (after `-`, 2p, 13f) The God's fixed prompt is at most 400 characters; **#13** (after 12, 1p, 8f) Later God turns send only what is new |
| Q15 | Everything inside Ichor | 8 tasks (still open) | **#1** (after `-`, 2p, 8f) Keep the messages of every agent; **#2** (after `-`, 2p, 8f) Read a quest's changes from Git; **#3** (after 1, 2p, 15f) A page for each agent's work; **#4** (after 2, 2p, 12f) Changes tab on the quest page; **#5** (after 3, 2p, 14f) No link to T3 Code any more; **#6** (after 3, 2p, 8f) New messages appear by themselves; **#7** (after 3, 2p, 8f) Write to a running agent; **#8** (after 3, 2p, 15f) The God's own turns on a page; **#9** (after 3, 1p, 5f) Agents' questions on their page; **#10** (after 4, 1p, 6f) Changes of each task; **#11** (after 4, 1p, 8f) A commit opens its changes; **#12** (after 4, 2p, 7f) What a builder has not committed yet; **#13** (after 4, 1p, 4f) Side by side with changed words; **#14** (after 4, 1p, 5f) More lines between changes; **#15** (after 4, 2p, 6f) Images before and after; **#16** (after 4, 1p, 3f) Find a file and copy its path; **#17** (after 3,4, 1p, 8f) File paths in agents' text open the file; **#18** (after 3,4, 1p, 9f) One clear order on the quest page; **#19** (after 3, 1p, 7f) Single steps of an agent |
| Q17 | Inbox | Not begun | **#1** (after `-`, 1p, 10f) One function decides what waits for the owner; **#2** (after 1, 1p, 14f) The same count everywhere; **#3** (after 1, 2p, 16f) The Inbox page and its way in; **#4** (after 3, 2p, 11f) Answer an agent's question in the inbox; **#5** (after 3, 2p, 9f) Decide on quests in the inbox; **#6** (after 3, 1p, 10f) Suggestions in the inbox; **#7** (after 4, 1p, 8f) A God's open questions in the inbox; **#8** (after 3, 1p, 6f) See the proof inside the entry; **#9** (after 4,5, 2p, 13f) What happened after an answer, with Undo; **#10** (after 3, 1p, 4f) Go through the inbox by thumb or keyboard; **#11** (after 4, 1p, 5f) Half-written answers stay, nothing jumps; **#12** (after 4,5, 2p, 13f) Answers show everywhere at once; **#13** (after 4,5, 2p, 13f) The last answers under "Answered"; **#14** (after 3, 1p, 13f) A notification opens exactly its entry; **#15** (after 3, 1p, 5f) A banner when something new begins to wait; **#16** (after 3, 1p, 6f) The empty inbox shows what is going on; **#17** (after 4,5, 3p, 16f) The inbox without connection |
| Q18 | Great speech to text | 4 tasks (still open) | **#1** (after `-`, 2p, 9f) Dictation gets names right and drops filler words; **#2** (after `-`, 1p, 8f) One dictation component with a big, clear button; **#3** (after `-`, 1p, 5f) Safe path for short pieces of sound; **#4** (after 1,2,3, 3p, 13f) Words appear while you speak; **#5** (after 1, 2p, 11f) Your own word list in settings; **#6** (after 1, 2p, 9f) A small fast model tidies the dictated text; **#7** (after 1,2, 1p, 5f) "As I said it" brings the raw words back; **#8** (after 2, 2p, 12f) The same dictation in rooms and the tavern; **#9** (after 2, 2p, 14f) The same dictation in "Change something" and answers; **#10** (after 3, 2p, 14f) Text comes later by itself when the proxy is away or full; **#11** (after 4, 2p, 9f) The page keeps your sound until it has arrived; **#12** (after 2, 1p, 4f) Hold to talk, slide away to cancel; **#13** (after 2, 1p, 5f) "Send right away" as a choice; **#14** (after 2,5, 1p, 7f) Ichor offers to remember a corrected word; **#15** (after 2, 1p, 5f) A key for dictation on the desktop; **#16** (after 2, 1p, 3f) The screen stays awake while recording |
| Q20 | Easier to follow | 10 tasks (still open) | **#1** (after `-`, 2p, 7f) Urgent Gods first in the list; **#2** (after `-`, 1p, 7f) Copy on every message; **#3** (after `-`, 2p, 6f) The God knows which message a reply means; **#4** (after 2,3, 1p, 8f) Reply in the chat; **#5** (after 4, 1p, 7f) Tap a reply to see the original; **#6** (after 4, 2p, 10f) Reply to a quest card or its picture; **#7** (after `-`, 2p, 12f) Line: New since your last visit; **#8** (after 7, 1p, 9f) Open the chat at what is new |
| Q35 | New settings | Not begun | **#1** (after `-`, 3p, 14f) Settings page with tabs, full width; **#2** (after 1, 2p, 19f) Remaining Ichor tabs; **#3** (after 1, 3p, 15f) God settings: General, Going live, Models, Servers; **#4** (after 3, 2p, 22f) God settings: Memory, Routines, Archive; **#5** (after 1, 2p, 10f) A "?" tooltip for every setting; **#6** (after 1, 1p, 6f) Search in the settings; **#7** (after 1, 2p, 13f) Settings save at once and say "Saved"; **#8** (after 1, 2p, 9f) "Back to usual" and asking before danger; **#9** (after 3, 2p, 12f) Setting: quests at once; **#10** (after 3, 2p, 12f) Setting: agents for each server; **#11** (after 3, 1p, 4f) Setting: go live alone or ask first; **#12** (after 11, 2p, 14f) Quiet times for going live; **#13** (after 1, 1p, 7f) Setting: start page map or chat; **#14** (after 1, 1p, 10f) Setting: what Enter does; **#15** (after 1, 3p, 42f) Setting: text size; **#16** (after 1, 1p, 4f) Setting: how strong effects are; **#17** (after 1, 1p, 5f) Setting: how strong sound is; **#18** (after 2, 2p, 9f) Own words for dictation; **#19** (after 1, 2p, 11f) Keys tab: there or missing; **#20** (after 1, 1p, 5f) Costs tab: spent and limits; **#21** (after 1, 2p, 11f) About tab: version and what was new; **#22** (after 1, 2p, 7f) Download of one's own data; **#23** (after `-`, 1p, 10f) One shared set of colours; **#24** (after 1,23, 4p, 43f) Setting: dark, light or as the device |
| Q43 | Same skills and Ichor agent | Not begun | **#1** (after `-`, 2p, 13f) Every skill says where it may go; **#2** (after 1, 2p, 7f) Bring the skills to the own servers; **#3** (after 2, 1p, 5f) Skill changes arrive within a minute; **#4** (after 2, 1p, 5f) Skills on a rented machine before its first thread; **#5** (after 2, 2p, 17f) A Skills page by server; **#6** (after 5, 2p, 10f) Take a skill into the library; **#7** (after 5, 1p, 5f) Choose where a skill goes and accept proposals; **#8** (after `-`, 1p, 4f) Machine keys and join codes; **#9** (after 8, 2p, 9f) The Ichor agent joins and connects; **#10** (after 9, 1p, 6f) Taking a key back cuts the connection; **#11** (after 9, 2p, 7f) Run scripts through the agent; **#12** (after 11, 1p, 5f) Measure a machine through the agent; **#13** (after 2,11, 1p, 7f) Bring files and skills through the agent; **#14** (after 9, 2p, 13f) Add a server with one line; **#15** (after 10, 1p, 9f) See who joined and take a key back; **#16** (after 11, 2p, 9f) The Ichor agent on Agent 37 machines; **#17** (after 9, 2p, 8f) The agent updates itself safely |

## Four-wish re-measurement (Q4, Q17, Q20, Q35)

Follow-up refinement of `CUT_SKILL` (`src/cut.ts`, 3,348 / 3,500 chars; fixed `prompts.GOD` remains 399 / 400 chars) adding a concrete general procedure for widespread changes: enumerate affected pages, fields, entities or style sheets and count wiring, tests and docs; put only the smallest useful shared base first and split the rest into named bounded groups of at most about 10 files running side by side; never hide a sweep in the base, a setting or a final catch-all; recount every group and split again above 15 files or 3 parts; reserve room within the 25-quest limit by grouping related small items within budget; for every `after`, identify the new thing that would be absent without that earlier quest (never shared naming habits/conventions, already existing helpers, order or incidental file overlap); and check every demand, qualifier, edge case and proof against the resulting goals before replying.

- **Measure and publish commands (Angel):** measure into a fresh external directory outside the repository, then publish from its summary:

```sh
bun deploy/god-cut.ts --wishes ~/.cache/ichor-notes/wishes-q48.json --only 4,17,20,35 --raw ~/.cache/ichor-notes/cut-q82-<run>
bun deploy/cut-report.ts ~/.cache/ichor-notes/cut-q82-<run>/summary.json
```

- **Raw answers:** stored outside this repository under `~/.cache/ichor-notes/` once run. No wish texts, replies, titles, raw answers, or private paths are committed.
- **Failed measurement attempt (separate record):** Angel run at revision `4a96ecb8` failed with HTTP 429 (monthly spending limit reached) before a complete four-wish measurement could finish; no partial, simulated, or substituted numbers were published.
<!-- cut-report:q82:start -->
- **Measurement status:** **Unmeasured** (pending a complete four-wish run via the two commands above; once measured, `deploy/cut-report.ts` fills every cell below and marks any missed targets).

### Targets vs previous baseline (Q4, Q17, Q20, Q35)

| Target | Old Final r1 (4 runs, 61 quests) | Old Final r2 (4 runs, 66 quests) | New (1 run, 4 wishes) | Status |
| --- | ---: | ---: | ---: | --- |
| Campaign (>= 2 quests, shared id) | 4/4 | 4/4 | Unmeasured | Unmeasured |
| Skill `cut-a-wish` read first | 4/4 | 4/4 | Unmeasured | Unmeasured |
| At least one quest can start at once | 4/4 | 4/4 | Unmeasured | Unmeasured |
| Two-line reply (what first, what then) | 4/4 | 4/4 | Unmeasured | Unmeasured |
| No small quest > 15 files (estimate) | 2/4 (max 43f) | 2/4 (max 33f) | Unmeasured | Unmeasured |
| No small quest > 3 parts (estimate) | 3/4 (max 4p) | 3/4 (max 4p) | Unmeasured | Unmeasured |
| At most 2 unneeded `after` edges total | 5 unneeded (1/4 ok) | 7 unneeded (1/4 ok) | Unmeasured | Unmeasured |
| No missing demand of the wish (estimate) | 2/4 (3 missing) | 4/4 (0 missing) | Unmeasured | Unmeasured |
| Small quests <= 10 files (estimate) | 40/61 (65.6%) | 60/66 (90.9%) | Unmeasured | Unmeasured |

### Per-wish comparison (Old Final r1 & r2 vs New)

| Wish | Old Final r1 | Old Final r2 | New (1 run) |
| ---: | --- | --- | --- |
| Q4 | 12q, 12/12 <=10, max 10f, max 2p, 1 miss, 1 unneeded after | 14q, 14/14 <=10, max 10f, max 2p, 0 miss, 2 unneeded after | Unmeasured (pending post-integration run) |
| Q17 | 17q, 9/17 <=10, max 16f, max 3p, 0 miss, 2 unneeded after | 18q, 15/18 <=10, max 16f, max 2p, 0 miss, 4 unneeded after | Unmeasured (pending post-integration run) |
| Q20 | 8q, 7/8 <=10, max 12f, max 2p, 2 miss, after ok | 10q, 10/10 <=10, max 9f, max 2p, 0 miss, after ok | Unmeasured (pending post-integration run) |
| Q35 | 24q, 12/24 <=10, max 43f, max 4p, 0 miss, 2 unneeded after | 24q, 21/24 <=10, max 33f, max 4p, 0 miss, 1 unneeded after | Unmeasured (pending post-integration run) |
| **Total** | **61q, 40/61 <=10, max 43f, max 4p, 3 miss, 5 unneeded after** | **66q, 60/66 <=10, max 33f, max 4p, 0 miss, 7 unneeded after** | **Unmeasured (pending post-integration run)** |
<!-- cut-report:q82:end -->
