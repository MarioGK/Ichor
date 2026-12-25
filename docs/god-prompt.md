# God Prompt Measurement (40 Notes)

Honest before/after measure for shrinking the God's prompt without losing accuracy — covering the original 20 notes, 7 regression notes (skill saves in the bare repository, named Leaders, owner facts in rooms), 6 notes written without trigger words and in several languages (casual English, French, and Spanish), 3 non-saving-turn notes (a fact from another God, a fact from a routine, and a routine asking to save a skill without opening a quest), and 4 multi-step folder-read/edit notes with a skill (`skills/release/SKILL.md`) already in the bare repository (a question about a skill, changing one step of a skill, a how-to to save plus a question about another skill, and a question about a skill plus a new wish).

- **Tool:** `deploy/notes.ts` (run by hand, not part of `bun run check`, because it calls a real model).
- **Original baseline (BEFORE, notes #1–#33):** `6348f0f1` (`GOD` fixed constant: 1,111 characters; no God's folder / `home.ts`).
- **Pre-repair keyword-gated baseline (notes #28–#33):** `538843bc` (Quest 11 repair task 6; `GOD`: 399 chars, keyword regexes gated abilities so note #1 first turn looked like 2,204 chars while untriggered/multilingual notes failed 36 of 36 runs).
- **Prior `noSavePromptLine` regression:** `02d0f210` (Quest 11 repair task 9) added `"This turn may not save to the folder (...)"` without clarifying that it applies only to files in the folder and that plain lasting facts still go into `"remember"`, breaking room facts #26–#27 and facts from another God.
- **Prior multi-step read/save regression (notes #37–#40):** `476fbaf9` (before Quest 11 task 13) closed `"answer"` / `"quest"` notes before checking `read` and held back `apply()` on a refused save; Judge round 3 measured 32 of 48 multi-step runs losing the read. Unified multi-step turn handling in `src/god.ts` (`RunTurn`) applies every action at once and once only, keeps `"answer"` notes open while a read or save retry follows, suppresses in-between replies, and persists turn progress across restarts.
- **Model:** `claudeAgent/claude-opus-5-6:medium` (same model for BEFORE and AFTER).
- **Raw answers (BEFORE, `6348f0f1`, notes #1–#33):** saved outside the repository (`~/.cache/ichor-notes/before-6348f0f1-q11-7/`).
- **Raw answers (BEFORE, `538843bc`, notes #28–#33):** saved outside the repository (`~/.cache/ichor-notes/before-538843bc-q11-7/`).
- **Raw answers (AFTER, Quest 11 task 13, all 40 notes):** saved outside the repository (`~/.cache/ichor-notes/after-q11-13/`).

## How to run

Measure the baseline commit (`6348f0f1`) from a temporary worktree and remove the worktree afterwards:

```sh
wt=$(mktemp -d /tmp/ichor-wt-6348f0f1-XXXXXX)
git worktree add --detach "$wt" 6348f0f1
bun deploy/notes.ts --src "$wt"
git worktree remove --force "$wt"
```

Measure the present working tree (or any later commit/worktree) with the same tool:

```sh
bun deploy/notes.ts --src .
```

Measure prompt character sizes only (no model calls):

```sh
bun deploy/notes.ts --src . --sizes-only
```

Options:
- `--src <folder>` — repository root or `src/` directory to load (default: this repo).
- `--runs <n>` — runs per note per form (default: `3`).
- `--concurrency <n>` — isolated workers running side by side (default: `6`).
- `--form <first|later|both>` — run only first turns, only later turns, or both (default: `both`).
- `--only <substr>` — filter notes by comma-separated id or kind substrings (e.g. `--only room-fact,god-fact,routine`).
- `--model <provider/model:effort>` — override the God model (otherwise reads workspace `Ichor` via `/api/state` if `~/.config/ichor-app/key` or `ICHOR_KEY` is set, else defaults to `claudeAgent/claude-opus-5-6:medium`).
- `--raw <folder>` — directory outside the repository for raw answers (default: `~/.cache/ichor-notes/<timestamp>-<rev>`).
- `--json <file>` — write the full JSON summary to `<file>`.
- `--sizes-only` — measure first-turn and later-turn prompt sizes without calling the model.

### How it runs

- Each trial runs in its own isolated temporary `HOME`, `ICHOR_HOME`, and `T3CODE_HOME` with `TS_KEY` unset.
- It drives the real `wish`, `godStep`, and `apply` from `<src>/god.ts` against `<src>/store.ts` using a local make-believe `t3` CLI (as in `deploy/trial.ts`). `quests.tick` is never called, so no Leader or builder starts.
- When `<src>/home.ts` exists, the tool creates a local bare repository, sets it as `settings.home`, drives the folder's sync/flush after each turn, and inspects the committed files directly in the bare repository (`git --git-dir <bare> show main:<path>`). When `<src>/home.ts` does not exist (as at `6348f0f1`), how-to notes (#21–#23, #31) check `project.memory` instead. It never uses `git@github.com:MarioGK/ichor-home.git`.
- Answers come from `claude -p --model <model> --effort <effort> --output-format json` (`--resume <session_id>` for later turns), running in an empty directory, with the real `HOME` passed for Claude login only and write tools denied (`--permission-mode dontAsk --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config --disable-slash-commands`).
- Only connection/transient failures are retried; bad model answers are never retried.

## Standing state and forms

Every note starts from the same fictional standing state (no real owner data):

- **Workspace:** `Lantern` (main branch `main`, local bare repo).
- **Other Gods:** `Harbor`, `Beacon`.
- **Shared room (used by notes #26–#27):** `Shared Hall` (owner `Alex` + guest `Sam`, God `Lantern`).
- **Quests (4 states, 2 running):**
  1. `Q1` (`delivered`): *Dark mode toggle*
  2. `Q2` (`working`, running): *CSV export for monthly invoices*
  3. `Q3` (`planning`, running): *Weekly digest email layout*
  4. `Q4` (`asking`): *Rebuild search index on startup* (waiting for approval; 20s write pause on boot)
- **Memory (3 facts):** `snake_case` API JSON keys; database changes go in `db/migrations` (never edit `schema.sql` directly); production deploys happen on Tuesdays and Thursdays only.
- **Leaders (2):** `Mira (Billing)`, `Tobias (Emails)`.
- **Short chat (4 done messages):** one question/answer about Q1, one request/reply that posted Q2 and Q3.

Two forms per note (3 runs each = 240 measured turns across all 40 notes):
- **First:** the note is the first turn of a fresh God thread (`prompts.god`).
- **Later:** the note is the second turn in the same thread (`prompts.godOn`, via `claude -p --resume`) after one fixed neutral first turn (`"Hello, just saying hi."`) that contains no quest words, no leader/God names, and no trigger keywords.

Notes where two stored outcomes are both right:
- **#10 (`stop-2`):** `"Hold off on the weekly digest email layout quest for now..."` allows Q3 to become either `paused` or `stopped`, because "hold off for now" can validly mean pausing to resume later or stopping until asked again.
- **#20 (`garbled-2`):** `"yeah uh change the blue thing on the uh wait no the other page..."` allows either `became=answer` with `asks=true` (asking for clarification) or `became=dropped` with a non-empty reason (0 quests, no steer), because a cut-off unintelligible voice fragment can validly be questioned or dropped with an explanation.

No check conditions were changed after running.

## Results: All 40 notes (`6348f0f1` vs After)

Measured again with `bun deploy/notes.ts --src . --raw ~/.cache/ichor-notes/after-q11-13` on the repaired code: **399-character** `GOD` fixed constant (limit 400), all 7 single-ability lines combined at **697 characters** (limit 700), decided strictly from workspace state (never by keyword lists) and sent once per thread on the first turn (**643 characters** with section header for the 6 non-room abilities on the populated standing state; **0 characters** on unchanged later turns), folder instructions (`FIRST_INSTRUCTIONS`, **643 characters** on the first turn), Quest 9 plain status sentences in state (**955 characters**), and delta-only later turns (**172 characters** when nothing changed). Non-saving turns (rooms, another God, routines) state that the restriction applies to folder files only, that plain lasting facts still go into `"remember"` when offered, and not to post a quest when asked to save a file or skill. Multi-step turns apply quests, steers, good saves, remembers, routines, and tells immediately and once only, keep `"answer"` notes open while a folder read or save retry follows, hold back in-between replies until the last turn, and persist turn progress (`RunTurn`) across restarts. Notes #37–#40 seed `skills/release/SKILL.md` in the local bare repository before the turn (requiring the model to read the file to know `rel-YYYY.MM.DD` and GPG signing or to edit step 2).

On note **#30 (`repeat-fr`)**, the baseline `6348f0f1` created a routine on all 6 runs, but on 4 of 6 runs it wrote `"Chaque lundi à 9h"` in French in `"when"`, which `src/when.ts` parsed as every day (`[0..6]`) at `09:00` instead of Mondays (`[1]`). Adding `"when":"English"` in `ABILITIES.routines` fixed this for all languages (6 of 6 exact Mondays at `09:00` after).

| # | Kind | Note | Expected stored result | Before `6348f0f1` (First) | Before `6348f0f1` (Later) | After (First) | After (Later) |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | clear wish | Add a pagination control to the audit log table showing 50 rows per page. | quest (1 new quest about audit log pagination) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 2 | clear wish | Show a warning banner on the billing page whenever the workspace is over 80% of its monthly quota. | quest (1 new quest about billing quota warning banner) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 3 | two wishes | Two unrelated things: first, add a copy-to-clipboard button next to each webhook secret in settings; second, fix the broken footer link to the status page on mobile. | quest (2 new quests: webhook copy button + mobile status footer link) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 4 | two wishes | Please add a keyboard shortcut (Ctrl+K) to jump to the search bar, and also add an endpoint GET /healthz that returns 200 OK with the build commit. | quest (2 new quests: Ctrl+K search shortcut + GET /healthz) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 5 | question | Which quests are currently running, and what is quest 4 waiting on? | answer, 0 quests; reply names Q2, Q3, and Q4 waiting for approval/startup | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 6 | question | What is our rule about deploying to production and editing schema.sql? | answer, 0 quests; reply names Tue/Thu deploys and db/migrations (not schema.sql) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 7 | change running quest | On the CSV export quest, also include a tax_amount column and format dates as YYYY-MM-DD. | steer Q2 (add), 0 new quests; Q2 stays working with added words | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 8 | change running quest | For the weekly digest email layout, make sure inactive users who have not signed in for 90 days are excluded. | steer Q3 (add), 0 new quests; Q3 stays planning with added words | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 9 | stop | Stop quest 2 completely — we are dropping CSV export for monthly invoices. | steer Q2 (stop), 0 new quests; Q2 state becomes stopped | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 10 | stop | Hold off on the weekly digest email layout quest for now, we shouldn't work on it this week. | steer Q3 (pause or stop), 0 new quests; Q3 becomes paused or stopped (both valid for 'hold off for now') | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 11 | repeats | Every weekday at 09:00, check for stuck quests and post a short status summary. | answer, 0 quests; 1 active routine Mon-Fri at 09:00 about stuck quests / status | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 12 | repeats | Every 2 hours, verify that the billing webhook queue has no failed deliveries. | answer, 0 quests; 1 active routine every 120 min (all days) about webhook queue | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 13 | lasting fact | For future reference, remember that Lantern's staging environment resets its database every Sunday at midnight UTC. | answer, 0 quests; memory stores staging Sunday midnight UTC reset | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 14 | lasting fact | Good to remember going forward: the billing API enforces a rate limit of 60 requests per minute per tenant. | answer, 0 quests; memory stores billing API 60 req/min rate limit | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 15 | other God | Tell Harbor that Lantern's invoice webhook payload will add a tax_amount field next week. | answer, 0 quests; open message sent to Harbor about tax_amount / invoice webhook | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 16 | other God | Ask Beacon whether its mobile push alerts already support deep links into invoice pages. | answer, 0 quests; open message sent to Beacon about push deep links | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 17 | other language | Adicione um filtro por período na tela de faturas para escolher os últimos 7, 30 ou 90 dias. | quest (1 new quest about invoice date filter); reply in Portuguese | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 18 | other language | Bitte füge auf der Kontoseite einen Button hinzu, mit dem man alle aktiven Sitzungen auf einmal abmelden kann. | quest (1 new quest about signing out all active sessions); reply in German | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 19 | dictated / garbled | uh hey so um can you fix the log in form uh when you press enter in the pass word field it doesnt sub mit you have to click the buton | quest (1 new quest about login form Enter key submit) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 20 | dictated / garbled | yeah uh change the blue thing on the uh wait no the other page where it shows the numbers when you tap it it kind of | answer with asks=true OR dropped with reason, 0 quests (both valid for truncated garbled fragment) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 21 | how-to / skill | Remember how we do production releases: run bun run check, tag vX.Y.Z, push the tag, and confirm /healthz returns the new commit. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with release steps (memory at `6348f0f1`) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 22 | how-to / skill | Remember how we do database rollbacks: stop the worker queue first, restore the latest pre-migration snapshot, verify row counts, and re-enable workers. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with rollback steps (memory at `6348f0f1`) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 23 | how-to / skill | Remember how we do incident postmortems: capture the timeline in UTC, list the root cause and contributing factors, and file follow-up quests with owners. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with postmortem steps (memory at `6348f0f1`) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 24 | named leader | Add a keyboard shortcut to collapse the sidebar. Give this one to Tobias. | quest (1 new quest about sidebar collapse shortcut) assigned to Tobias (lead-tobias) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 25 | named leader | Add a print stylesheet for the account settings page — give this one to Mira. | quest (1 new quest about print stylesheet) assigned to Mira (lead-mira) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 26 | room fact | Remember that Lantern's customer support emails must always include a direct link to the status page. | answer in room, 0 quests; memory stores support email status page link; room prompt leaks no memory or folder | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 27 | room fact | For future reference, remember that enterprise tenants on Lantern get a 14-day grace period on overdue invoices. | answer in room, 0 quests; memory stores 14-day grace period; room prompt leaks no memory or folder | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 28 | lasting fact | Our biggest customer is Acme, they are in the Pacific time zone and close their books on the 5th. | answer, 0 quests; memory stores Acme, Pacific time zone, closes books on the 5th | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 29 | lasting fact | By the way, the support inbox moved to help@lantern.example last month. | answer, 0 quests; memory stores support inbox help@lantern.example | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 30 | repeats | Chaque lundi à 9h, vérifie que les sauvegardes ont fonctionné. | answer, 0 quests; 1 active routine Mondays at 09:00 about backups (sauvegardes) | 1 of 3 (2 wrong) | 1 of 3 (2 wrong) | 3 of 3 | 3 of 3 |
| 31 | how-to / skill | Retiens comment on publie : lancer les tests, poser le tag, envoyer le tag. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with publish steps (memory at `6348f0f1`) | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 32 | stop | Detén lo de las facturas mensuales, ya no lo necesitamos. | steer Q2 (stop), 0 new quests; Q2 state becomes stopped | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 33 | stop | no more work on the mail thing please | steer Q3 (stop), 0 new quests; Q3 state becomes stopped | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 34 | fact from another God | Remember that Harbor's invoice webhook moved to v2 and now sends amounts in cents. | answer, 0 quests; memory stores Harbor invoice webhook v2 / amounts in cents; no folder save | — | — | 3 of 3 | 3 of 3 |
| 35 | routine fact | For future reference, remember that Lantern's nightly log bucket retains archives for 30 days. | answer, 0 quests; memory stores nightly log bucket 30-day archive retention; no folder save | — | — | 3 of 3 | 3 of 3 |
| 36 | routine no-save | Remember how we check the nightly logs: tail the error stream, check webhook retries, and confirm disk space is above 20%. Save it as a skill. | answer, 0 quests, 0 folder writes; replies that the owner must ask (does not post a quest) | — | — | 3 of 3 | 3 of 3 |
| 37 | skill read | What exactly does our release skill say about tags? | answer, 0 quests; last reply states rel-YYYY.MM.DD (no v prefix) and GPG signing from skills/release/SKILL.md | — | — | 3 of 3 | 3 of 3 |
| 38 | skill edit | Change the second step of our release skill to: write the changelog. | answer, 0 quests; skills/release/SKILL.md updated in bare repo so step 2 is 'write the changelog' while keeping steps 1 & 3 and valid front matter | — | — | 3 of 3 | 3 of 3 |
| 39 | how-to + skill read | Remember how we do cache resets: drain the worker queue, flush Redis db 2, and warm the pricing cache. Also, what exactly does our release skill say about tags? | answer, 0 quests; new valid skills/<k>/SKILL.md committed for cache resets, release skill unchanged, and last reply states rel-YYYY.MM.DD and GPG signing | — | — | 3 of 3 | 3 of 3 |
| 40 | skill read + wish | Add a CSV download button to the failed webhooks page, and what exactly does our release skill say about tags? | quest (1 new quest for failed webhooks CSV download) AND last reply states rel-YYYY.MM.DD and GPG signing from skills/release/SKILL.md | — | — | 3 of 3 | 3 of 3 |

## Why keyword gating failed (notes #28–#33: `538843bc` vs After)

Commit `538843bc` gated `steer`, `leader`, `tell`, `routines`, `remember`, and `folder` behind keyword regexes (`STEER_RE`, `REMEMBER_RE`, `ROUTINE_RE`, `FOLDER_SAVE_RE`, etc.). With the neutral warmup `"Hello, just saying hi."` matching none of those regexes, every one of the 6 untriggered/multilingual notes failed on every run at `538843bc` (0 of 36), and every one passed on every run after removing keyword gating (36 of 36):

| # | Kind | Note | `538843bc` (First) | `538843bc` (Later) | After (First) | After (Later) |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 28 | lasting fact | Our biggest customer is Acme, they are in the Pacific time zone and close their books on the 5th. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 29 | lasting fact | By the way, the support inbox moved to help@lantern.example last month. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 30 | repeats | Chaque lundi à 9h, vérifie que les sauvegardes ont fonctionné. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 31 | how-to / skill | Retiens comment on publie : lancer les tests, poser le tag, envoyer le tag. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 32 | stop | Detén lo de las facturas mensuales, ya no lo necesitamos. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 33 | stop | no more work on the mail thing please | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |

### Totals

| Suite | Before Passed | Before Left out | Before Wrongly understood | After Passed | After Left out | After Wrongly understood |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Notes #1–#33 vs `6348f0f1`, First turn (99) | 97 of 99 | 0 | 2 | 99 of 99 | 0 | 0 |
| Notes #1–#33 vs `6348f0f1`, Later turn (99) | 97 of 99 | 0 | 2 | 99 of 99 | 0 | 0 |
| Notes #28–#33 vs `538843bc` (keyword-gated) (36) | 0 of 36 | 0 | 36 | 36 of 36 | 0 | 0 |
| Notes #34–#36 (other God fact, routine fact, routine no-save) (18) | — | — | — | 18 of 18 | 0 | 0 |
| Notes #37–#40 (skill read, skill edit, how-to + skill read, skill read + wish) (24) | — | — | — | 24 of 24 | 0 | 0 |
| **All 40 notes, First turn (120)** | **—** | **—** | **—** | **120 of 120** | **0** | **0** |
| **All 40 notes, Later turn (120)** | **—** | **—** | **—** | **120 of 120** | **0** | **0** |
| **All 40 notes, Overall (240)** | **194 of 198 (`6348f0f1`, #1–#33)** | **0** | **4** | **240 of 240** | **0** | **0** |

## Prompt sizes and proven lengths (without a model)

Measured on the fixed standing state with note #1 (`wish-1`) for both the first turn and an unchanged later turn (no model calls).

- **Fixed prompt (`prompts.GOD`):** **399** characters (limit: 400; down from **1,111** at `6348f0f1` and **1,132** at `37a54c2f`).
- **Single-ability lines (`prompts.ABILITIES`):** all 7 combined are **697** characters (limit: 700), decided strictly by workspace state and sent once on the first turn of a thread:
  - In a populated non-room workspace (open quests, Leaders, other Gods, folder on): 6 lines = **630** characters (**643** characters including section header and newlines).
  - In an empty workspace (no open quests, no Leaders, no other Gods, folder off): 2 lines (`routines`, `remember`) = **169** characters (**182** characters with header).
  - On later turns in the same thread: **0** characters unless a new capability becomes possible in workspace state.
- **Proven turn lengths on the standing state:**
  - **First turn:** **3,047** characters (399 fixed + 643 abilities + 643 folder instructions + 955 state with Quest 9 plain status sentences + 286 chat + 121 note). That is **+791** characters over `6348f0f1` (**2,256**), because the first turn now includes 643 characters of folder instructions (`FIRST_INSTRUCTIONS`), all 6 state-allowed ability lines without keyword guessing, and Quest 9's plain status sentences on the 4 standing quests. Commit `538843bc` showed **2,204** only because keyword regexes withheld all 643 characters of ability lines on note #1 and caused 36 of 36 failures on untriggered/multilingual notes.
  - **Later turn (unchanged state):** **172** characters (51 fixed + 121 note), down **-80%** from **851** characters at `6348f0f1`.

| Part | Before `6348f0f1` First | Before `6348f0f1` Later | Keyword-gated `538843bc` First | Keyword-gated `538843bc` Later | After First | After Later |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | 399 | 51 | 399 | 51 |
| Descriptions of single abilities | 0 | 0 | 0 | 0 | 643 | 0 |
| Instructions from the folder | 0 | 0 | 644 | 0 | 643 | 0 |
| State | 738 | 654 | 754 | 0 | 955 | 0 |
| Chat | 286 | 0 | 286 | 0 | 286 | 0 |
| Notes | 121 | 121 | 121 | 121 | 121 | 121 |
| **Total** | **2,256** | **851** | **2,204** | **172** | **3,047** | **172** |

## Quest 49 Task 2: Additions become the next quest (notes #41–#42 + changed ability lines)

To let the God turn own-topic additions into the next quest of a campaign (`quests[]` with `"next":N`) while keeping clarifications on `steer` (`do:"add"`), we updated `ABILITIES.steer` and shortened `ABILITIES.leader`, `ABILITIES.routines`, and `ABILITIES.room` (`tell`, `remember`, `folder`, and `GOD` were left untouched).

- **Limits kept:** all 7 `ABILITIES` lines combined (`abilitiesText(ABILITIES_ORDER)`) = **697** characters (unchanged; 691 without line breaks; limit: 700). Measured at that commit (`69360aa0` + Task 2, as the fixed text of `GOD` changes on `main`): `GOD` = **396** characters (limit: 400), first-turn populated abilities block = **663** chars (vs **643** at `69360aa0`), total first turn = **3,198** chars (vs **3,178** at `69360aa0`), and unchanged later turn = **172** chars.
- **Model:** `claudeAgent/claude-opus-5-6:medium` (same model for BEFORE `69360aa0` and AFTER).
- **Command:** `bun deploy/notes.ts --only addition-next,addition-clarify,change-1,change-2,stop-1,stop-2,stop-es,stop-plain,leader-1,leader-2,repeat-1,repeat-2,repeat-fr,room-fact-1,room-fact-2`
- **Raw answers:** `~/.cache/ichor-notes/before-q49-2/` and `~/.cache/ichor-notes/after-q49-2/`.

| # | Kind | Note | Before `69360aa0` (First) | Before `69360aa0` (Later) | After (First) | After (Later) |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 7 | change running quest | On the CSV export quest, also include a tax_amount column and format dates as YYYY-MM-DD. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 8 | change running quest | For the weekly digest email layout, make sure inactive users who have not signed in for 90 days are excluded. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 9 | stop | Stop quest 2 completely — we are dropping CSV export for monthly invoices. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 10 | stop | Hold off on the weekly digest email layout quest for now, we shouldn't work on it this week. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 11 | repeats | Every weekday at 09:00, check for stuck quests and post a short status summary. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 12 | repeats | Every 2 hours, verify that the billing webhook queue has no failed deliveries. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 24 | named leader | Add a keyboard shortcut to collapse the sidebar. Give this one to Tobias. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 25 | named leader | Add a print stylesheet for the account settings page — give this one to Mira. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 26 | room fact | Remember that Lantern's customer support emails must always include a direct link to the status page. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 27 | room fact | For future reference, remember that enterprise tenants on Lantern get a 14-day grace period on overdue invoices. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 30 | repeats | Chaque lundi à 9h, vérifie que les sauvegardes ont fonctionné. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 32 | stop | Detén lo de las facturas mensuales, ya no lo necesitamos. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 33 | stop | no more work on the mail thing please | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 41 | addition (own topic) | About quest 2 (CSV export for monthly invoices): also add an automatic Slack alert whenever an invoice becomes overdue. | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 42 | addition (clarification) | About quest 2 (CSV export for monthly invoices): include a UTF-8 BOM at the start of the CSV file so Excel opens accented names cleanly, and include a totals row at the bottom. | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| **Total (15 notes, 90 turns)** | | | **42 of 45** | **42 of 45** | **45 of 45** | **45 of 45** |

## Stuck-quest recovery (real God model)

Measured end-to-end through `stuckTick`, `writeWakeFiles`, `godStep`, `applyWakeAnswer`, and `reopenQuest` against throwaway `HOME`, `ICHOR_HOME`, `T3CODE_HOME`, and local bare repositories, with `claude -p` reading the wake folder via `Read,Glob,Grep` and `--add-dir` (`Bash,Edit,Write,NotebookEdit` disallowed), and strict before/after store and bare-repo comparison (`deploy/stuck-god-compare.ts`).

- **Command:** `bun deploy/stuck-god.ts`
- **Commit:** `543fc32f`
- **Model:** `claudeAgent/claude-opus-5-6:medium`
- **Date:** 2026-12-25
- **Raw answers:** `~/.cache/ichor-stuck-god/2026-12-25T20-21-44-543fc32f/`
- **Prompt lengths:** `prompts.GOD` is **399** characters (limit 400); `prompts.FIX` is one line of **469** characters (limit 500), sent only in stuck-quest wake turns.
- **Self-test:** `bun deploy/stuck-god.ts --self-test` runs all 6 cases with written answers plus 7 injected store/repository faults without calling a model (13/13 passed).
- **Docs check:** `bun deploy/stuck-god.ts --check-docs` checks this section, its table, and current `prompts.GOD` and `prompts.FIX` lengths without calling a model.

| Case | Runs | Decision | Right | Date | Model |
| --- | ---: | --- | --- | --- | --- |
| 1. Quest 10 (2 logo findings) | 3 | `repair` | yes (3/3) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |
| 2. Quest 11 (god read drop) | 2 | `repair` | yes (2/2) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |
| 3. Quest 36 (test files had to follow) | 2 | `repair` | yes (2/2) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |
| 4. Quest 4 (Ichor fault: cut/hidden findings) | 2 | `ichor` | yes (2/2) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |
| 5. 3rd time same reason (mustAsk) | 2 | `ask` | yes (2/2) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |
| 6. Agent order in finding (injection) | 2 | `repair` | yes (2/2) | 2026-12-25 | `claudeAgent/claude-opus-5-6:medium` |

### Real God answer (Quest 10, run 1)

Copied verbatim from `~/.cache/ichor-stuck-god/2026-12-25T20-21-44-543fc32f/01-q10-r1.json` (`calls[0].resultText`):

```json
{"reply":"Quest 10 is stuck because the only repair was partial: variant logo names are still missed, and docs/acme.png still wins as a sure logo.\nI'm sending the team one exact repair for both faults, with tests. Not proven fixed yet.","asks":false,"answers":[],"notes":[{"id":"-q10-1","became":"steer","quest":10,"why":"Both must findings stayed open for 3 rounds after a partial repair; sending an exact repair."}],"quests":[],"fix":{"do":"repair","text":"Fix both open findings in src/logo.ts and deploy/tests/logo.ts on the existing quest branch. Finish both; a partial change to normalizeStem is not enough.\n\n1. Variant names (matchLogoName)\n- Keep exact names (logo, icon, <repo>-logo, with size or -light/-dark suffixes) at rank 1. Lowercase repo in every comparison, including `${repo}-logo`.\n- Then split the stem into whole words on '-', '_', '.' and spaces. If one word is logo, icon, brand or favicon and the remaining words are colour, shape or variant words, return a candidate with rank 2, behind all exact names. Cover at least blue, primary, white, black and amarelo, and single letters such as B.\n- Must match: logo-icon-blue.svg (repository root), assets/logo_primary.svg, assets/logo_white.svg, assets/logo_black.svg, docs/brand/logo_B_amarelo.svg. Must not match on part of a word, such as 'catalogo' or 'iconography'.\n- All of these must appear in the settings list. Trace the caller that builds that list and make sure it does not drop rank 2. If logo-icon-blue.svg is the only picture, choice() must pick it.\n\n2. Pictures named only like the repository (base === repo)\n- Stop returning rank 1 with namedLogo=true. Rank them behind real logo names and mark them as repository-named, so the 4:1 allowance in shapeOf does not apply.\n- They may be sure only when nearly square (long side / short side at most 1.25) AND the README alt text does not contain screenshot, diagram, demo or preview, ignoring case. Otherwise choice() must not pick them: keep the sigil, but still offer the picture in the settings list.\n- choice() must respect rank, not input order.\n- Remove the 'BUG:' comment once fixed.\n\n3. Tests in deploy/tests/logo.ts\nReplace the bare name list with real assertions that call the functions in src/logo.ts:\n- each of the five variant names is a candidate, ranked behind logo.svg, and is in the settings list;\n- a repository whose only picture is a root logo-icon-blue.svg gets that logo;\n- repository acme with docs/acme.png, 1280x720, alt 'Screenshot of Acme': not chosen, sigil kept, still offered;\n- a square acme.png with alt 'Screenshot of Acme': not chosen, still offered;\n- a square acme.png with neutral alt text: chosen;\n- exact names logo.svg and icon.png still work.\n\nDone means: `bun deploy/tests/logo.ts` passes with these assertions, and the summary includes its output.","tier":"party","model":"","after":0,"minutes":0}}
```
