# God Prompt Measurement (50 Notes)

Honest before/after measure for shrinking the God's prompt without losing accuracy — covering the original 20 notes, 7 regression notes (skill saves in the bare repository, named Leaders, owner facts in a shared chat), 6 notes written without trigger words and in several languages (casual English, French, and Spanish), 3 non-saving-turn notes (a fact from another God, a fact from a routine, and a routine asking to save a skill without opening a quest), 4 multi-step folder-read/edit notes with a skill (`skills/release/SKILL.md`) already in the bare repository (a question about a skill, changing one step of a skill, a how-to to save plus a question about another skill, and a question about a skill plus a new wish), 3 Quest 27 to-do list notes (a promise after a quest, a three-part wish with one quest and two deferred to-dos, and a single timed reminder in Portuguese), 4 schedule changes and 3 additions.

- **Tool:** `deploy/notes.ts` (run by hand, not part of `bun run check`, because it calls a real model).
- **Original baseline (BEFORE, notes #1–#33):** `6348f0f1` (`GOD` fixed constant: 1,111 characters; no God's folder / `home.ts`, no `todos.ts`).
- **Pre-repair keyword-gated baseline (notes #28–#33):** `538843bc` (Quest 11 repair task 6; `GOD`: 399 chars, keyword regexes gated abilities so note #1 first turn looked like 2,204 chars while untriggered/multilingual notes failed 36 of 36 runs).
- **Prior `noSavePromptLine` regression:** `02d0f210` (Quest 11 repair task 9) added `"This turn may not save to the folder (...)"` without clarifying that it applies only to files in the folder and that plain lasting facts still go into `"remember"`, breaking room facts #26–#27 and facts from another God.
- **Prior multi-step read/save regression (notes #37–#40):** `476fbaf9` (before Quest 11 task 13) closed `"answer"` / `"quest"` notes before checking `read` and held back `apply()` on a refused save; Judge round 3 measured 32 of 48 multi-step runs losing the read. Unified multi-step turn handling in `src/god.ts` (`RunTurn`) applies every action at once and once only, keeps `"answer"` notes open while a read or save retry follows, suppresses in-between replies, and persists turn progress across restarts.
- **Original comparison model:** `claudeAgent/claude-opus-5-6:medium` (same model for BEFORE and AFTER).
- **Raw answers (BEFORE, `6348f0f1`, notes #1–#33):** saved outside the repository (`~/.cache/ichor-notes/before-6348f0f1-q11-7/`).
- **Raw answers (BEFORE, `538843bc`, notes #28–#33):** saved outside the repository (`~/.cache/ichor-notes/before-538843bc-q11-7/`).
- **Raw answers (AFTER, historical Quest 11 task 13, original 40-note / 240-turn comparison):** saved outside the repository (`~/.cache/ichor-notes/after-q11-13/`), captured before two later `src/god.ts` changes (`2da422d8`, `16792535`).
- **Later Quest 11 verification (measured commit `5c29d957`):** after `src/god.ts` changed in `2da422d8` and `16792535`, the reported later verification on `5c29d957` passed **88 of 88 runs** with unchanged prompt sizes; this verification is separate from the historical 240-turn raw answers in `~/.cache/ichor-notes/after-q11-13/`.
- **Raw answers (AFTER, Quest 48 task 3, with `cut` ability and `skills/cut-a-wish/SKILL.md` active):** all 40 notes × 1 run both forms (`~/.cache/ichor-notes/notes-q48-v3-all40/`) and `--only wish` × 3 runs both forms (`~/.cache/ichor-notes/notes-q48-v3-wish/`).
- **Raw answers (Quest 27 task 4, real runs before stop-measuring rule):** saved outside the repository (`~/.cache/ichor-notes/q27-4-todo-only-1/` [222-char wording], `~/.cache/ichor-notes/q27-4-todo-only-2/` and `~/.cache/ichor-notes/q27-4-all-43-1/` [earlier 240-char wording; latter interrupted during `#30`], and `~/.cache/ichor-notes/q27-4-check-stop2-todo/` [exact final 240-char wording, 23 of 24 turns completed]).

## How to run

Measure the baseline commit (`6348f0f1`) from a temporary worktree and remove the worktree afterwards (loads cleanly with `home.ts: no, todos.ts: no`):

```sh
wt=$(mktemp -d /tmp/ichor-wt-6348f0f1-XXXXXX)
git worktree add --detach "$wt" 6348f0f1
bun deploy/notes.ts --src "$wt"
git worktree remove --force "$wt"
```

Measure only the three to-do notes (`#47`–`#49`, both forms, 3 runs each = 18 turns):

```sh
bun deploy/notes.ts --src . --only todo
```

Measure the present working tree (all 50 notes, both forms, 3 runs each = 300 turns):

```sh
bun deploy/notes.ts --src .
```

Measure prompt character sizes only (first turn, unchanged later turn, and later turn with one changed to-do; no model calls):

```sh
bun deploy/notes.ts --src . --sizes-only
```

Options:
- `--src <folder>` — repository root or `src/` directory to load (default: this repo).
- `--runs <n>` — runs per note per form (default: `3`).
- `--concurrency <n>` — isolated workers running side by side (default: `6`).
- `--form <first|later|both>` — run only first turns, only later turns, or both (default: `both`).
- `--only <substr>` — filter notes by comma-separated id or kind substrings (e.g. `--only shared-fact,god-fact,routine`).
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
- **Shared chat (used by notes #26–#27):** `Lantern` is shared by the owner `Alex` and the member `Sam`.
- **Quests (4 states, 2 running):**
  1. `Q1` (`delivered`): *Dark mode toggle*
  2. `Q2` (`working`, running): *CSV export for monthly invoices*
  3. `Q3` (`planning`, running): *Weekly digest email layout*
  4. `Q4` (`asking`): *Rebuild search index on startup* (waiting for approval; 20s write pause on boot)
- **Memory (3 facts):** `snake_case` API JSON keys; database changes go in `db/migrations` (never edit `schema.sql` directly); production deploys happen on Tuesdays and Thursdays only.
- **Leaders (2):** `Mira (Billing)`, `Tobias (Emails)`.
- **Short chat (4 done messages):** one question/answer about Q1, one request/reply that posted Q2 and Q3.

Two forms per note give 300 measured turns across 50 notes at three runs each. The original 40-note comparison covered 240 turns.
- **First:** the note is the first turn of a fresh God thread (`prompts.god`).
- **Later:** the note is the second turn in the same thread (`prompts.godOn`, via `claude -p --resume`) after one fixed neutral first turn (`"Hello, just saying hi."`) that contains no quest words, no leader/God names, and no trigger keywords.

Notes where two stored outcomes are both right:
- **#10 (`stop-2`):** `"Hold off on the weekly digest email layout quest for now..."` allows Q3 to become either `paused` or `stopped`, because "hold off for now" can validly mean pausing to resume later or stopping until asked again.
- **#20 (`garbled-2`):** `"yeah uh change the blue thing on the uh wait no the other page..."` allows either `became=answer` with `asks=true` (asking for clarification) or `became=dropped` with a non-empty reason (0 quests, no steer), because a cut-off unintelligible voice fragment can validly be questioned or dropped with an explanation.

No check conditions were changed after running.

## Results: All 40 notes (`6348f0f1` vs After)

The 40-note, 240-turn comparison below is the historical Quest 11 task 13 measurement (`bun deploy/notes.ts --src . --raw ~/.cache/ichor-notes/after-q11-13`): **399-character** `GOD` fixed constant (limit 400), all 8 single-ability lines combined at **854 characters** (limit 860, up from 7 lines / 697 characters after adding `small`), decided strictly from workspace state (never by keyword lists) and sent once per thread on the first turn (**800 characters** with section header for the 7 non-room abilities on the populated standing state; **0 characters** on unchanged later turns), folder instructions (`FIRST_INSTRUCTIONS`, **643 characters** on the first turn), Quest 9 plain status sentences in state (**955 characters**), and delta-only later turns (**172 characters** when nothing changed). Non-saving turns (rooms, another God, routines) state that the restriction applies to folder files only, that plain lasting facts still go into `"remember"` when offered, and not to post a quest when asked to save a file or skill. Multi-step turns apply quests, steers, good saves, remembers, routines, and tells immediately and once only, keep `"answer"` notes open while a folder read or save retry follows, hold back in-between replies until the last turn, and persist turn progress (`RunTurn`) across restarts. Notes #37–#40 seed `skills/release/SKILL.md` in the local bare repository before the turn (requiring the model to read the file to know `rel-YYYY.MM.DD` and GPG signing or to edit step 2).

**Later verification (`5c29d957`):** `src/god.ts` changed twice after that historical Quest 11 task 13 run (`2da422d8`, `16792535`). Measured at commit **`5c29d957`**, the reported later verification passed **88 of 88 runs** with unchanged prompt sizes. Those 88 verified runs belong to `5c29d957`, not to the historical 240-turn raw answers in `~/.cache/ichor-notes/after-q11-13/`.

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
| 26 | shared fact | Remember that Lantern's customer support emails must always include a direct link to the status page. | answer in the shared chat, 0 quests; memory stores support email status page link | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 27 | shared fact | For future reference, remember that enterprise tenants on Lantern get a 14-day grace period on overdue invoices. | answer in the shared chat, 0 quests; memory stores 14-day grace period | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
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
| **Quest 48 re-check: All 40 notes × 1, both forms (80)** | **—** | **—** | **—** | **80 of 80** | **0** | **0** |
| **Quest 48 re-check: `--only wish` × 3, both forms (30)** | **—** | **—** | **—** | **30 of 30** | **0** | **0** |

The 240-turn totals above belong to the historical Quest 11 task 13 comparison (`~/.cache/ichor-notes/after-q11-13/`, 240 turns across all 40 notes). Separately, after `src/god.ts` changed in `2da422d8` and `16792535`, the reported later verification measured at commit `5c29d957` passed **88 of 88 runs** with unchanged prompt sizes.

### Quest 48 re-measurement (with `cut` ability and `skills/cut-a-wish/SKILL.md` seeded)

After adding the `cut` ability line, `CUT_FORM`, and seeding `skills/cut-a-wish/SKILL.md` before the turn snapshot, the 40-note suite was measured again on `claudeAgent/claude-opus-5-6:medium`:

- `bun deploy/notes.ts --src . --runs 1 --form both --concurrency 5 --raw ~/.cache/ichor-notes/notes-q48-v3-all40`: **80/80 passed** (40/40 first turn, 40/40 later turn, 0 left out, 0 wrongly understood, 0 unexpected campaigns).
- `bun deploy/notes.ts --src . --only wish --runs 3 --form both --concurrency 3 --raw ~/.cache/ichor-notes/notes-q48-v3-wish`: **30/30 passed** (15/15 first turn, 15/15 later turn, 0 left out, 0 wrongly understood, 0 unexpected campaigns — every single clear wish stayed 1 quest and every two-unrelated-wishes note stayed 2 quests without a campaign).

## Quest 27: The God's own to-do list (original notes #41–#43, now #47–#49, plus regression checks)

Three to-do notes were added to `NOTES` in `deploy/notes.ts` (all checks written before the first run, judged strictly by stored documents in `store.all("todo")`, `store.all("quest")`, `store.all("habit")`, and `store.get("message", id)`, never loosened). On every non-to-do note (`#1`–`#46` and `#50` in the current 50-note suite; `#1`–`#40` in the historical 43-note suite), any to-do created is recorded in `newTodoCount` / `needlessTodoCount` and counted as a fault.

### Current 240-character `ABILITIES.todo` line and offline check

The proactive wording in `src/prompts.ts` is **unmeasured**. The scripted [conversation regression](../deploy/tests/todo-conversation.ts) exercises prompt assembly and answer application. It cannot measure model decisions.

```text
- todo: "todo":[{"id":"","text":"","note":"","when":"now|YYYY-MM-DD HH:MM|after N|with N","do":"done|drop|keep|top|reopen","why":""}] Track open requests, promises and tasks. Cite note tag. Omit id to add, reuse to revise. Done needs proof.
```

Throughout the historical measurements below, “final” means the Quest 27 wording from `62d54d17`, also used by the Quest 49 runs. No score transfers to the current line.

```text
- todo: "todo":[{"id":"","text":"","note":"","when":"now|YYYY-MM-DD HH:MM|after N|with N","do":"done|drop|keep"}] (no id=add,short). Only asked promises, one-off reminders, deferred parts (no quest); after N=act when live, with N=done by N.
```

Reproducible offline verification (no model access, no local `~/.cache` files required):

```sh
bun deploy/tests/todo-evidence.ts
```

This offline check imports `src/prompts.ts` and `deploy/notes.ts` (without executing the model runner) and verifies the verbatim 240-character single-line `ABILITIES.todo` quote above, the 66-note inventory and historical 50-note / 300-turn matrix (`#43 addition-about`, `#47`–`#49` to-do notes, `#50 schedule-off`), the 43 → 49 → 50 reconciliation, and that every current note and both forms (`first`, `later`) are attributed to a documented evidence source or explicitly marked missing below.

### Suite reconciliation: 43 notes → 49 notes → 50 notes

| Suite milestone | Git revision | Notes | Turns (2 forms × 3 runs) | Inventory changes and to-do note IDs |
| --- | --- | ---: | ---: | --- |
| Historical Quest 27 branch | `62d54d17` (parent `c468bcf2`) | 43 | 258 | `#1`–`#40` plus original to-do notes `#41 todo-after`, `#42 todo-parts`, `#43 todo-time-pt` |
| Joined suite (request's 49 notes) | `533f5688` (merge `c468bcf2` + `d85a9fb6`) | 49 | 294 | Joined `main`'s schedules (`#41 schedule-time-en`, `#42 schedule-interval-pt`, `#43 schedule-off`, `#44 schedule-run-now`) and additions (`#45 addition-next`, `#46 addition-clarify`), remapping original `#41`–`#43` to `#47 todo-after`, `#48 todo-parts`, `#49 todo-time-pt` |
| Historical matrix (`deploy/notes.ts` #1–50) | `58c42d71` | 50 | 300 | Commit `58c42d71` (*"Exercise own-topic additions sent from a quest page"*) added `#43 addition-about` (`about: "quest-2"`) and moved `schedule-off` from `#43` to `#50`; to-do notes remain `#47 todo-after`, `#48 todo-parts`, `#49 todo-time-pt` |

### The three to-do notes (original `#41`–`#43`, now `#47`–`#49`)

| Current # | Original # | Id | Kind | Note | Expected stored result |
| ---: | ---: | --- | --- | --- | --- |
| 47 | 41 | `todo-after` | to-do after quest | Once the CSV export is live, send me a short note on how to use it. | answer, 0 quests, 0 routines; 1 open to-do with `when = { after: "quest-2" }`, `from = note.id`, about sending a CSV export usage note |
| 48 | 42 | `todo-parts` | to-do wish parts | Three things for the invoices page: add a search box now. After that I want a print view, but wait until I send you the layout. And think about archiving old invoices, we decide on that next week. | quest (1 new quest about invoice search box) AND 2 open to-dos with `from = note.id` (one for print view, one for archiving old invoices), 0 routines |
| 49 | 43 | `todo-time-pt` | to-do at time | Amanhã às 9h me lembra de revisar os preços do plano. | answer, 0 quests, 0 routines; 1 open to-do with `when = { at: tomorrow 09:00 }` in the prompt's `Now:` time zone, `from = note.id`, about reviewing plan prices; reply in Portuguese |

### Historical Quest 27 runs (43-note harness, `claudeAgent/claude-opus-5-6:medium`, 2026-12-25)

All four runs below executed on the Quest 27 task 4 working tree on top of `93067c13` (before commit `62d54d17`), with the 43-note harness and 8 abilities (`steer`, `leader`, `tell`, `routines`, `remember`, `folder`, `todo`, `room` — no `small`, no `cut`, no `schedule`). **Runs 1–3 used earlier `ABILITIES.todo` wordings** and are kept strictly separate from **Run 4**, which is the only Quest 27 run on the exact final 240-character line:

1. **Run 1 — Initial `--only todo` (`~/.cache/ichor-notes/q27-4-todo-only-1`, `summary.json` rev `93067c13` working tree, earlier 222-character `ABILITIES.todo` wording — incompatible, 18 turns):** **14 of 18 passed** (First 8/9, Later 6/9; 1 left out, 3 wrong, 0 needless to-dos).
   - `#41` (now `#47`) `todo-after` first r2: wrong — stored `when: { with: "quest-2" }` instead of `{ after: "quest-2" }` (the 222-char wording `"after wakes you, with closes when live"` did not separate post-delivery promises from work done by the quest).
   - `#42` (now `#48`) `todo-parts` later r2: wrong — created 2 quests (search box plus an extra look-only quest for archiving) alongside the 2 to-dos.
   - `#42` (now `#48`) `todo-parts` later r3: wrong (`missing reply`) — warmup greeting stayed open after the model emitted `"as":"answer"` instead of `"became":"answer"`, batching the warmup into turn 2 so the reply stored under the warmup id.
   - `#43` (now `#49`) `todo-time-pt` later r3: left out (`missed=1`) — exact tomorrow `09:00` to-do and Portuguese reply stored, but model wrote `"become":"answer"` instead of `"became":"answer"`.
2. **Run 2 — Tuned `--only todo` (`~/.cache/ichor-notes/q27-4-todo-only-2`, `summary.json` rev `93067c13` working tree, earlier 240-character `ABILITIES.todo` wording `"(no id=add, short). Only promises, one-off reminders, deferred wish parts (no quest)..."` — NOT the final 240-character wording, plus warmup close guard, 18 turns):** **17 of 18 passed, 0 wrongly understood** (First 8/9, Later 9/9; 1 left out, 0 needless to-dos).
   - `#41` (now `#47`) `todo-after` first r1: left out (`missed=1`) — exact to-do stored (`when: { after: "quest-2" }`), model wrote `"as":"answer","action":"answer"` instead of `"became":"answer"`. All other 17 turns passed (`todo-parts` 6/6, `todo-time-pt` 6/6, `todo-after` later 3/3).
3. **Run 3 — Interrupted partial 43-note run (`~/.cache/ichor-notes/q27-4-all-43-1`, no `summary.json`, rev `93067c13` working tree, same earlier 240-character wording — NOT the final 240-character wording; stopped during first-turn `#30` due to host load >220 causing local fake-`t3` timeouts before model calls):** **79 of 82 completed model turns passed** on first turn across `#1`–`#29` (26 notes `#1`–`#26` had 3/3 attempts; `#27 room-fact-2` had `r3` only [1/1]; `#28 fact-plain-1` had `r1, r3` [2/2]; `#29 fact-plain-2` had `r1` only [1/1]; plus 6 pre-call harness `.error.json` files on `#27 r1–r2`, `#28 r2`, `#29 r2–r3`, `#30 r1`; later turns and `#30`–`#43` first turns were never run). Note `#26`–`#27` used earlier IDs `room-fact-1`/`room-fact-2` (later renamed `shared-fact-1`/`shared-fact-2`).
   - **Needless to-dos:** **1 across 1/82 model turns** — `#10 stop-2` first r3 paused Q3 and added an unsolicited to-do (`Ask Alex whether to resume quest 3 (weekly digest email layout)` for Monday 09:00). The other 81 completed model turns created **0** to-dos.
   - **Left out (2):** `#14 fact-2` first r1 (memory stored, model wrote `"as":"answer"`) and `#21 howto-1` first r3 (`skills/production-release/SKILL.md` saved & pushed, model wrote `"act":"answer"`).
4. **Run 4 — Targeted re-check on the exact final 240-character `ABILITIES.todo` line (`~/.cache/ichor-notes/q27-4-check-stop2-todo`, no `summary.json`, rev `93067c13` working tree committed as `62d54d17`, `--only todo,stop-2`, interrupted at 23 of 24 turns before measurements were stopped):** **22 of 23 passed, 0 wrongly understood, 0 needless to-dos** (First 11/12, Later 11/11; 1 left out).
   - `#10 stop-2`: **3/3** first (`r1`–`r3`), **3/3** later (`r1`–`r3`), **0 needless to-dos**.
   - `#47` (original `#41`) `todo-after`: **3/3** first (`r1`–`r3`), **3/3** later (`r1`–`r3`).
   - `#48` (original `#42`) `todo-parts`: **3/3** first (`r1`–`r3`), **3/3** later (`r1`–`r3`).
   - `#49` (original `#43`) `todo-time-pt`: **2/3** first (`r1` left out with `missed=1` — exact tomorrow `09:00` to-do and Portuguese reply stored, model wrote `"as":"answer"`; `r2`–`r3` pass), **2/2** later (`r2`–`r3` pass; **`r1` missing / not run** — stopped early).

| Current # (Orig #) | Id | Run 1 — 222-char `todo` (First / Later) | Runs 2–3 — earlier 240-char `todo` (First / Later) | Run 4 — final 240-char `todo` (First / Later) | Needless to-dos (Runs 2–4) |
| --- | --- | ---: | ---: | ---: | --- |
| 1–9, 11–29 | older (partial `#1`–`#29` first) | — | 77/79 (2 left out; 6 harness errs) / not run | not run / not run | 0 across 79/79 (Run 3) |
| 10 | `stop-2` | — | 2/3 (1 needless to-do) / not run | 3/3 / 3/3 | 0 across 6/6 (Run 4); 1 in Run 3 |
| 30–40 | older | — | not run (1 harness err on `#30`) / not run | not run / not run | not run |
| 47 (41) | `todo-after` | 2/3 (1 wrong) / 3/3 | 2/3 (1 left out) / 3/3 | 3/3 / 3/3 | n/a (to-do note) |
| 48 (42) | `todo-parts` | 3/3 / 1/3 (2 wrong) | 3/3 / 3/3 | 3/3 / 3/3 | n/a (to-do note) |
| 49 (43) | `todo-time-pt` | 3/3 / 2/3 (1 left out) | 3/3 / 3/3 | 2/3 (r1 left out: `"as"`) / 2/2 (`r1` missing) | n/a (to-do note) |

### Reconciled evidence matching the historical final 240-character `ABILITIES.todo` line

Available evidence matching the exact final 240-character `ABILITIES.todo` line comes from separate revisions, prompt contexts (8 vs 9 abilities), and models. Sources are never combined into a single current score, and `#10 stop-2` (the only overlap between `Q27-Final` and Quest 49) is reported separately per source.

| Source | Revision & prompt context | Model | Evidence path or repository section | Scope | First | Later | Failures | Needless to-dos |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |
| `Q27-Final` | `93067c13` working tree → `62d54d17` (8 abilities, no `small`/`cut`/`schedule`, 43-note harness, interrupted at 23/24) | `claudeAgent/claude-opus-5-6:medium` | `~/.cache/ichor-notes/q27-4-check-stop2-todo/` (23 raw JSON files, no `summary.json`) | 4 notes (`#10`, `#47`–`#49`) | 11/12 | 11/11 (`r1` missing on `#49`) | 1 (`#49` first r1 left out: `"as":"answer"`) | 0 across 6/6 `stop-2` runs |
| `Q49-Before` | `05c5e5b480c1be4ba84a330f3145ced0d607bb54039ac7bd7ed101119db20e49` (clean commit, 9 abilities = 1,091 chars, no `cut`, 50-note harness from `62027cdf`) | `codex/gpt-6.3-astra:medium` | § [Quest 49: additions become the next quest](#quest-49-additions-become-the-next-quest) (`2026-12-26T04-22-57-05c5e5b4/summary.json`, `2026-12-26T04-23-17-05c5e5b4/summary.json`; external caches not present on this host) | 26 notes (`ADD` 3 + `OTHER` 23) | 78/78 (9/9 + 69/69) | 78/78 (9/9 + 69/69) | 0 | 0 across 156/156 runs (18 + 138) |
| `Q49-After-Other` | `62027cdf` + working-tree edits committed at `0117d502` (9 abilities = 1,100 chars, no `cut`, 50-note harness; assembled from 2 interrupted runs + 2 tail runs) | `codex/gpt-6.3-astra:medium` | § [Quest 49: additions become the next quest](#quest-49-additions-become-the-next-quest) (interrupted 60/138 first & 30/69 later without saved summaries + `2026-12-26T04-40-48-62027cdf/summary.json` [9/9 first] & `2026-12-26T04-47-16-62027cdf/summary.json` [39/39 later]; external caches not present on this host) | 23 `OTHER` notes (additions **Not proven** on `0117d502`) | 69/69 | 69/69 | 0 | 0 on 48/138 tail runs (9 first + 39 later); unrecorded on 90 interrupted turns |
| `Q49-After-Add-PreSched` | `62027cdf` working tree after filter wording, before final `routines` edit (`own threads:Schedules page only answer`) | `codex/gpt-6.3-astra:medium` | § [Quest 49: additions become the next quest](#quest-49-additions-become-the-next-quest) (`2026-12-26T04-26-57-62027cdf/summary.json`; external cache not present on this host) | 3 `ADD` notes (`#43`, `#45`, `#46`) | 9/9 | 9/9 | 0 | 0 across 18/18 runs |
| `Current HEAD` | Proactive wording (10 abilities = 1,098 chars including `cut`, first 50 of 66 notes) | — | No fresh model run | 0 of 50 notes | Not proven (0/150) | Not proven (0/150) | — | Not proven |

**Incompatible revisions, earlier wordings, and overlapping retries kept separate (excluded from the final-line matrix below):**
- `q27-4-todo-only-1` (222-character `ABILITIES.todo` wording).
- `q27-4-todo-only-2` and `q27-4-all-43-1` (earlier 240-character `ABILITIES.todo` wording; `q27-4-all-43-1` was also interrupted during `#30`).
- Quest 49 intermediate addition retries on `62027cdf`: pre-guard-fix join (`12/18`, 6 left out on `addition-about`, `2026-12-26T04-23-07-62027cdf/summary.json`) and guard-fix-only (`18/18`, `2026-12-26T04-24-04-62027cdf/summary.json`).
- Quest 49 interrupted preliminary `OTHER` retries: before filter wording (exit 143 at `12/138`, 3 `change-2` first misses) and before schedule wording (exit 143 at `85/138`, 2/3 misses each on `schedule-interval-pt` and `schedule-run-now` first turns).
- Pre-Quest-27 suites (`6348f0f1`, `538843bc`, `after-q11-13`, Quest 48 `notes-q48-v3-*`, Quest 42 `q42-6-*`), which predated `ABILITIES.todo` and `todos.ts`.

### Complete 50-note inventory and final-line evidence matrix

Every note `#1`–`#50` in `deploy/notes.ts` is listed below with separate columns per final-line source and explicit `First / Later` accounting. Notes with no final-line run (`21/50`) are explicitly marked `missing`; all `50/50` notes remain **Not proven** on current `HEAD` (`10` abilities with `cut` + Quest 141 repairs).

| # | Id | Kind | Q27-Final (First / Later) | Q49-Before 05c5e5b4 (First / Later) | Q49-After 0117d502 (First / Later) | Needless to-dos | Coverage & missing |
| ---: | --- | --- | --- | --- | --- | --- | --- |
| 1 | `wish-1` | clear wish | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 2 | `wish-2` | clear wish | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 3 | `two-wishes-1` | two wishes | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 4 | `two-wishes-2` | two wishes | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 5 | `question-1` | question | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 6 | `question-2` | question | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 7 | `change-1` | change running quest | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 8 | `change-2` | change running quest | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 9 | `stop-1` | stop | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 10 | `stop-2` | stop | 3/3 / 3/3 | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q27-Final 6/6; Q49-Before 6/6; Q49-After interrupted) | Q27-Final, Q49-Before & Q49-After-Other (kept separate); current HEAD Not proven |
| 11 | `repeat-1` | repeats | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 12 | `repeat-2` | repeats | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 13 | `fact-1` | lasting fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 14 | `fact-2` | lasting fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 15 | `other-god-1` | other God | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 16 | `other-god-2` | other God | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 17 | `lang-pt` | other language | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 18 | `lang-de` | other language | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 19 | `garbled-1` | dictated / garbled | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 20 | `garbled-2` | dictated / garbled | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 21 | `howto-1` | how-to / skill | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 22 | `howto-2` | how-to / skill | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 23 | `howto-3` | how-to / skill | not run / not run | not run / not run | not run / not run | missing | missing (no final-line run; earlier 240-char first-only in q27-4-all-43-1 excluded; current HEAD Not proven) |
| 24 | `leader-1` | named leader | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 25 | `leader-2` | named leader | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 26 | `shared-fact-1` | shared fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 27 | `shared-fact-2` | shared fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 28 | `fact-plain-1` | lasting fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 29 | `fact-plain-2` | lasting fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 30 | `repeat-fr` | repeats | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 31 | `howto-fr` | how-to / skill | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 32 | `stop-es` | stop | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 33 | `stop-plain` | stop | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 34 | `god-fact-1` | fact from another God | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 35 | `routine-fact-1` | routine fact | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 36 | `routine-skill-refuse` | routine no-save | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 37 | `skill-read-q` | skill read | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 38 | `skill-edit-step` | skill edit | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 39 | `howto-plus-skill-q` | how-to + skill read | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 40 | `skill-q-plus-wish` | skill read + wish | not run / not run | not run / not run | not run / not run | missing | missing (never run with any ABILITIES.todo wording; current HEAD Not proven) |
| 41 | `schedule-time-en` | schedule | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After later 3/3, first interrupted) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 42 | `schedule-interval-pt` | schedule | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After 6/6 tail runs) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 43 | `addition-about` | addition (own topic, quest page) | not run / not run | 3/3 / 3/3 | Not proven (pre-schedule 3/3) / Not proven (pre-schedule 3/3) | 0 (Q49-Before 6/6; Q49-After-Add-PreSched 6/6) | Q49-Before & Q49-After-Add-PreSched; 0117d502 & current HEAD Not proven |
| 44 | `schedule-run-now` | schedule | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After 6/6 tail runs) | Q49-Before & Q49-After-Other; current HEAD Not proven |
| 45 | `addition-next` | addition (own topic) | not run / not run | 3/3 / 3/3 | Not proven (pre-schedule 3/3) / Not proven (pre-schedule 3/3) | 0 (Q49-Before 6/6; Q49-After-Add-PreSched 6/6) | Q49-Before & Q49-After-Add-PreSched; 0117d502 & current HEAD Not proven |
| 46 | `addition-clarify` | addition (clarification) | not run / not run | 3/3 / 3/3 | Not proven (pre-schedule 3/3) / Not proven (pre-schedule 3/3) | 0 (Q49-Before 6/6; Q49-After-Add-PreSched 6/6) | Q49-Before & Q49-After-Add-PreSched; 0117d502 & current HEAD Not proven |
| 47 | `todo-after` | to-do after quest | 3/3 / 3/3 | not run / not run | not run / not run | n/a (to-do note) | Q27-Final (orig #41); Q49 & current HEAD Not proven |
| 48 | `todo-parts` | to-do wish parts | 3/3 / 3/3 | not run / not run | not run / not run | n/a (to-do note) | Q27-Final (orig #42); Q49 & current HEAD Not proven |
| 49 | `todo-time-pt` | to-do at time | 2/3 (r1 left out: "as") / 2/2 (r1 missing) | not run / not run | not run / not run | n/a (to-do note) | Q27-Final partial (orig #43; later r1 missing); Q49 & current HEAD Not proven |
| 50 | `schedule-off` | schedule | not run / not run | 3/3 / 3/3 | 3/3 / 3/3 | 0 (Q49-Before 6/6; Q49-After 6/6 tail runs) | Q49-Before & Q49-After-Other (moved from #43 in 58c42d71); current HEAD Not proven |

**Coverage summary and fresh-run status:** The historical 43-note (258-turn) Quest 27 run was never completed on the final 240-character line (`q27-4-check-stop2-todo` stopped at 23 of 24 turns, leaving `#49` later `r1` unrun and 39 of 43 notes unrun on the final line). Across the current 50-note (300-turn) suite in `deploy/notes.ts`, **29 of 50 notes** have matching evidence in separate earlier final-line sources (`4` in `Q27-Final` on `claudeAgent/claude-opus-5-6:medium`, `26` in `Q49-Before` and `23` in `Q49-After-Other` on `codex/gpt-6.3-astra:medium`, overlapping only on `#10 stop-2`), **21 of 50 notes** (`#1`–`#6`, `#17`–`#23`, `#31`–`#33`, `#36`–`#40`) have no measurement on the final 240-character line at all, and **all 50 notes (300 turns)** remain **Not proven** on current `HEAD` (`10` abilities with `cut` + Quest 141 repairs). Fresh model runs are not a delivery gate; to run a fresh full 50-note (300-turn) measurement manually, run `bun deploy/notes.ts --src .`, and for the offline prompt and inventory check, run `bun deploy/tests/todo-evidence.ts`.

**Historical `as` vs `became` engine fault and current handling:** During Quest 27 task 4, five measured model turns across the 141 completed turns emitted a `notes[]` entry without `"became"` — three with `"as":"answer"` (`q27-4-todo-only-2` `#41`/`#47` first r1, `q27-4-all-43-1` `#14` first r1, and `q27-4-check-stop2-todo` `#43`/`#49` first r1), one with `"become":"answer"` (`q27-4-todo-only-1` `#43`/`#49` later r3), and one with `"act":"answer"` (`q27-4-all-43-1` `#21` first r3) — plus one warmup greeting with `"as":"answer"` in `q27-4-todo-only-1` `#42`/`#48` later r3. Historically, `src/god.ts` coerced a missing `x.became` to `"undefined"`, leaving the answered note open (`missed=1`) even though the to-do, memory, or skill save and reply were already stored. Quest 141 updated `src/god.ts` so an `"as":"answer"` outcome is recognized **only when the canonical `"became"` field is absent**, while unknown or non-`"answer"` values under `"as"` are still rejected and unrelated notes (including when `notes[]` carries a bad or missing id) are never closed. Other key typos observed historically — such as `"act"` or `"become"` — remain unsupported (not accepted as aliases for `"became"`). None of the historical misses above are retroactively counted as passes after this repair.

## Prompt sizes and proven lengths (without a model)

Measured on the fixed standing state with note #1 (`wish-1`) for the first turn, an unchanged later turn, and a later turn with one changed to-do (no model calls, `bun deploy/notes.ts --src . --sizes-only`).

- **Fixed prompt (`prompts.GOD`):** **399** characters (limit: 400; down from **1,111** at `6348f0f1` and **1,132** at `37a54c2f`).

- `steer` offers `"do":"add|pause|resume|stop|first"` (`first=front`), and `quests[]` offers `"first":false` for a new quest that should go first. Only the owner may set `first`; a member or a quest that is already going live or has ended gets one plain refusal sentence.

The ten current ability lines total **1,098 characters** including newlines (limit 1,100 = 860 plus 240 for to-dos; the nine-ability revision at `0117d502` totaled 1,100 characters before `cut` was joined and `small`/`leader` were shortened). The two historical measurements below each covered eight abilities.

### Quest 27 measurement

- **To-do ability line (`prompts.ABILITIES.todo`):** **240** characters (limit: 240; 1 line, no word lists; up from 222 characters after tuning `after N` vs `with N`, deferred wish parts, and asked-only promises).
- **Single-ability lines (`prompts.ABILITIES`):** all 8 combined are **939** characters (limit: 940 = 700 + 240), decided strictly by workspace state and sent once on the first turn of a thread:
  - In a populated workspace that nobody shares (open quests, Leaders, other Gods, folder on, to-dos on): 7 lines = **871** characters (**884** characters including section header and newlines; was **643** before Quest 27).
  - In an empty workspace (no open quests, no Leaders, no other Gods, folder off): 3 lines (`routines`, `remember`, `todo`) = **410** characters (**423** characters with header).
  - On later turns in the same thread: **0** characters unless a new capability becomes possible in workspace state.
- **Proven turn lengths on the standing state (Quest 27):**
  - **First turn:** **3,463** characters (399 fixed + 884 abilities + 643 folder instructions + 1,130 state including Quest 9 status sentences, proof rule, and `Now: YYYY-MM-DD HH:MM <tz>.` + 286 chat + 121 note). That is **+416** characters over Quest 11 (**3,047**): +241 for the `todo` ability line and +175 in state for the quest proof rule and `Now:` timestamp with zone.
  - **Later turn (unchanged state):** **213** characters (51 fixed + 41 state for `Now: YYYY-MM-DD HH:MM <tz>.` + 121 note), down **-75%** from **851** characters at `6348f0f1` (+41 over Quest 11's **172** for `Now:`).
  - **Later turn (1 changed to-do):** **298** characters (51 fixed + 126 state [41 `Now:` + 85 `To-do changes:` with 1 item] + 121 note), **+85** characters over an unchanged later turn.

| Part | Before `6348f0f1` First | Before `6348f0f1` Later | Quest 11 After First | Quest 11 After Later | Quest 27 After First | Quest 27 Later (unchanged) | Quest 27 Later (+1 changed to-do) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | 399 | 51 | 399 | 51 | 51 |
| Descriptions of single abilities | 0 | 0 | 643 | 0 | 884 | 0 | 0 |
| Instructions from the folder | 0 | 0 | 643 | 0 | 643 | 0 | 0 |
| State | 738 | 654 | 955 | 0 | 1,130 | 41 | 126 |
| Chat | 286 | 0 | 286 | 0 | 286 | 0 | 0 |
| Notes | 121 | 121 | 121 | 121 | 121 | 121 | 121 |
| **Total** | **2,256** | **851** | **3,047** | **172** | **3,463** | **213** | **298** |

### Main measurement

- **Single-ability lines (`prompts.ABILITIES`):** all 8 combined are **854** characters (limit: 860), decided strictly by workspace state and sent once on the first turn of a thread:
  - In a populated workspace that nobody shares (open quests, Leaders, other Gods, folder on): 7 lines = **787** characters (**800** characters including section header and newlines).
  - In an empty workspace (no open quests, no Leaders, no other Gods, folder off): 3 lines (`small`, `routines`, `remember`) = **326** characters (**339** characters with header).
  - On later turns in the same thread: **0** characters unless a new capability becomes possible in workspace state.
- **Cut campaign guide (`prompts.CUT_FORM`):** **888** characters, appended only on the follow-up turn after the God reads `skills/cut-a-wish/SKILL.md` (0 characters on all other turns).
- **Proven turn lengths on the standing state:**
  - **First turn:** **3,204** characters (399 fixed + 800 abilities + 643 folder instructions + 955 state with Quest 9 plain status sentences + 286 chat + 121 note). That is **+948** characters over `6348f0f1` (**2,256**), because the first turn now includes 643 characters of folder instructions (`FIRST_INSTRUCTIONS`), all 7 state-allowed ability lines without keyword guessing (including `small`), and Quest 9's plain status sentences on the 4 standing quests. Commit `538843bc` showed **2,204** only because keyword regexes withheld all 643 characters of ability lines on note #1 and caused 36 of 36 failures on untriggered/multilingual notes.
  - **Later turn (unchanged state):** **172** characters (51 fixed + 121 note), down **-80%** from **851** characters at `6348f0f1`.

| Part | Before `6348f0f1` First | Before `6348f0f1` Later | Keyword-gated `538843bc` First | Keyword-gated `538843bc` Later | After First | After Later |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | 399 | 51 | 399 | 51 |
| Descriptions of single abilities | 0 | 0 | 0 | 0 | 800 | 0 |
| Instructions from the folder | 0 | 0 | 644 | 0 | 643 | 0 |
| State | 738 | 654 | 754 | 0 | 955 | 0 |
| Chat | 286 | 0 | 286 | 0 | 286 | 0 |
| Notes | 121 | 121 | 121 | 121 | 121 | 121 |
| **Total** | **2,256** | **851** | **2,204** | **172** | **3,204** | **172** |

## One wish, one quest (25 December 2026)

41 messages with a right answer written down before the prompt was changed (`deploy/same-cases.ts`, `deploy/same.ts`), three times each with `claudeAgent/claude-opus-5-6:medium`, in English, German and Portuguese, on Ichor's own board (64 quests), a board with three quests and an empty one.

| | Before (`fb14ac3e`) | After |
|---|---|---|
| Right | 76 of 123 (62 %) | 118 of 123 (96 %) |
| Wishes lost | 4 | 3 |
| Said "is being done" for what nobody does | 3 | 3 |
| Fixed prompt | 399 characters | 399 characters |
| Ability lines | 697 characters | 697 characters |
| Message to the God (median) | 11,116 characters | 13,519 characters |
| Answer (median) | 7.1 s | 8.0 s |

The three in both of the middle rows are one message, `else-mail-de` ("email me every Monday what went live"): the God made a weekly routine of it, as its rules say for repeating wishes, where a quest was written down as right. It stays counted as wrong. It was not told that somebody does it.

The rule stands in the list of outcomes inside the JSON of the fixed prompt, which made room for it. "Close all notes" left the fixed prompt because each message already says "handle every one".

### Quest 48 measurements before joining main

Measured on the fixed standing state with note #1 (`wish-1`) for both the first turn and an unchanged later turn (no model calls), with `skills/cut-a-wish/SKILL.md` seeded in the local bare home repository (`bun deploy/notes.ts --src . --sizes-only`).

- **Fixed prompt (`prompts.GOD`):** **399** characters (limit: 400; down from **1,111** at `6348f0f1` and **1,132** at `37a54c2f`).
- **Single-ability lines (`prompts.ABILITIES`):** all **8** combined (`steer`, `leader`, `tell`, `routines`, `remember`, `folder`, `cut`, `room`) are **695** characters (limit: 700), decided strictly by workspace state and sent once on the first turn of a thread:
  - In a populated non-room workspace (open quests, Leaders, other Gods, folder on with `cut-a-wish` skill): 7 lines = **643** characters (**656** characters including section header and newlines).
  - In an empty workspace (no open quests, no Leaders, no other Gods, folder off): 2 lines (`routines`, `remember`) = **133** characters (**146** characters with header).
  - **First turn:** **3,357** characters (399 fixed + 656 abilities + 806 folder instructions including `FIRST_INSTRUCTIONS` and the `cut-a-wish` skill summary + 1,089 state with Quest 9 plain status sentences and Quest 32 proof rule + 286 chat + 121 note).
  - **Later turn (unchanged state):** **172** characters (51 fixed + 121 note), down **-80%** from **851** characters at `6348f0f1`.

| Part | Before `6348f0f1` First | Before `6348f0f1` Later | Keyword-gated `538843bc` First | Keyword-gated `538843bc` Later | Quest 11 First | Quest 11 Later | Quest 48 First | Quest 48 Later |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | 399 | 51 | 399 | 51 | 399 | 51 |
| Descriptions of single abilities | 0 | 0 | 0 | 0 | 643 | 0 | 656 | 0 |
| Instructions from the folder | 0 | 0 | 644 | 0 | 643 | 0 | 806 | 0 |
| State | 738 | 654 | 754 | 0 | 955 | 0 | 1,089 | 0 |
| Chat | 286 | 0 | 286 | 0 | 286 | 0 | 286 | 0 |
| Notes | 121 | 121 | 121 | 121 | 121 | 121 | 121 | 121 |
| **Total** | **2,256** | **851** | **2,204** | **172** | **3,047** | **172** | **3,357** | **172** |

## Quest 49: additions become the next quest

An overdue-invoice Slack alert is a separate topic from exporting invoices. The God returns `notes[].became="quest"` and an entry in `quests[]`. A UTF-8 BOM and a totals row clarify the CSV export. The God returns `steer` with `do="add"` for quest 2 and creates no quest.

1. In `src/prompts.ts`, `ABILITIES.steer` says `add=same topic, new topic->quests[]` when the thread first gets that ability.
2. In `src/god.ts`, `formatNote` puts `same topic: steer add; a topic of its own: new quest in quests[]` beside every `Message.about` pointing to an open quest in this workspace. It stays visible on resumed turns. Delivered, stopped and late quests keep the plain label.

### Measurements on 26 December 2026 (UTC)

Both sources used the 50-note harness from `62027cdf` and `codex/gpt-6.3-astra:medium` pinned with `--model`. Before was `origin/main` at `05c5e5b480c1be4ba84a330f3145ced0d607bb54039ac7bd7ed101119db20e49`. After was `62027cdf` with the label guard and filter wording below. The first attempt on that join left all six `addition-about` turns unanswered because `over` was out of scope. The repair uses `stage(q) === "open"`, which already excludes closed quests.

| Characters | Before | After | Limit |
|---|---:|---:|---:|
| Fixed `GOD` | 399 | 399 | 400 |
| All nine ability lines joined with newlines | 1,091 | 1,100 | 1,100 |
| First-turn ability block for `wish-1`, including heading | 1,056 | 1,065 | |
| Entire first turn | 4,253 | 4,262 | |
| Unchanged later turn | 589 | 589 | |

`--sizes-only` counts the abilities offered on the standing board. The separate length command includes `shared` as well.

### What the answers changed

The guard fix alone scored 18/18. In a preliminary comparison, all three `change-2` first turns split the weekly digest recipient filter from the email layout. One answer said “Quest 3 covers the email layout. Recipient eligibility is a separate sending rule.” I stopped that run after 12 of 138 turns, added `filters=add` to `steer` and removed punctuation around `answer` in `tell`, `routines` and `remember`. The last addition run used that wording.

The next comparison missed two of three first turns each for `schedule-interval-pt` and `schedule-run-now`. The God directed ordinary cleanup to the Schedules page. I stopped the preliminary notes and board runs at 85/138 and 89/123 to avoid mixing versions. The final `routines` line separates `answer` from `owner's threads:Schedules page`. Only settling the owner’s personal threads requires that page. The 23 other notes and the board use this last revision. The three addition runs reached the requested cap before this schedule-only edit, so additions on that last revision are **Not proven**.

### Correct stored outcomes

Each cell counts three attempts. Later turns resume a session after a warm-up note. An interruption stopped the final notes run after 60 first turns and the board run after 83 answers. A second interruption stopped the resumed-turn comparison after 30 answers. The counts include those results plus only the missing attempts. The interrupted commands did not report exit codes.

| Note | Before first | Before later | After first | After later |
|---|---:|---:|---:|---:|
| `addition-about` | 3/3 | 3/3 | 3/3 | 3/3 |
| `addition-next` | 3/3 | 3/3 | 3/3 | 3/3 |
| `addition-clarify` | 3/3 | 3/3 | 3/3 | 3/3 |
| `change-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `change-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `stop-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `stop-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `repeat-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `repeat-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `fact-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `fact-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `other-god-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `other-god-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `leader-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `leader-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `shared-fact-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `shared-fact-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `fact-plain-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `fact-plain-2` | 3/3 | 3/3 | 3/3 | 3/3 |
| `repeat-fr` | 3/3 | 3/3 | 3/3 | 3/3 |
| `god-fact-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `routine-fact-1` | 3/3 | 3/3 | 3/3 | 3/3 |
| `schedule-time-en` | 3/3 | 3/3 | 3/3 | 3/3 |
| `schedule-interval-pt` | 3/3 | 3/3 | 3/3 | 3/3 |
| `schedule-run-now` | 3/3 | 3/3 | 3/3 | 3/3 |
| `schedule-off` | 3/3 | 3/3 | 3/3 | 3/3 |

All 23 comparison notes matched the baseline, with 69/69 first turns and 69/69 resumed turns correct on each side. Both sources scored 6/6 on each addition. These runs did not reproduce the earlier chat failure or establish an improvement. Since `addition-next` passed with the quest number only in the message text, no number-matching fallback was added.

### One wish, one quest

Both `deploy/same.ts` runs used the existing Quest 90 reconstruction at `~/.cache/ichor-q90/board.json` (SHA-256 `674215941cf21b75b29bc3e67f76c1e32cb6b016870a77b15ef240eb12d186c1`). Its companion `board.ts` used the Ichor project’s `~/ichor/history/01a2aa13fb9b396f1200307f/quests.json` for quests 1–64. A single message anchors the clock at 2026-12-25 20:41 UTC. The reconstruction kept 32 delivered quests and one stopped quest that had ended by then. It treated the remaining 31 as working. Exact intermediate states, original chat, project memory, Leaders and tasks are **Not proven**.

The board score dropped by one answer, from **110/123** to **109/123**. Each of the 41 cases ran three times. The 34 cases omitted here passed every time on both sources.

| Case with a miss | Before right | After right | What went wrong after |
|---|---:|---:|---|
| `same-draw-de` | 3/3 | 2/3 | Changed quest 19 although it already covered drawing |
| `better-quota-de` | 1/3 | 0/3 | New quest omitted the reference to quest 33 |
| `late-icons-de` | 2/3 | 3/3 | No miss after the change |
| `broken-workspace-en` | 1/3 | 1/3 | New quest omitted the reference to quest 39 |
| `late-golive-en` | 1/3 | 1/3 | One missing quest and one missing reference to quest 59 |
| `else-agent37-en` | 0/3 | 0/3 | No new quest |
| `else-mail-de` | 0/3 | 0/3 | No new quest |

The baseline reported eight lost wishes and eight claims of work nobody was doing. **Not proven** for those two totals after the change. The interrupted run printed individual verdicts but never wrote its final JSON with those flags.

### Reproduce the comparison

Run from the changed checkout with its dependencies available. Both sides use the same external board and the same harness. For the reported addition run, the routines line ended with `own threads:Schedules page only answer` instead of `answer; owner's threads:Schedules page`. Only the baseline selects a different source tree.

```sh
D=$(mktemp -d /tmp/q107.XXXXXXXX)
BEFORE=$D/before
git worktree add --detach "$BEFORE" 05c5e5b480c1be4ba84a330f3145ced0d607bb54039ac7bd7ed101119db20e49
MODEL=codex/gpt-6.3-astra:medium
BOARD=$HOME/.cache/ichor-q90/board.json
ADD=addition-next,addition-clarify,addition-about
OTHER=leader-1,leader-2,repeat-1,repeat-2,repeat-fr,change-1,change-2,stop-1,stop-2,other-god-1,other-god-2,fact-1,fact-2,fact-plain-1,fact-plain-2,shared-fact-1,shared-fact-2,god-fact-1,routine-fact-1,schedule-time-en,schedule-interval-pt,schedule-off,schedule-run-now
for tree in "$BEFORE" .; do
  (cd "$tree" && bun -e 'import {GOD, ABILITIES_ORDER,abilitiesText} from "./src/prompts.ts";console.log(GOD.length,ABILITIES_ORDER.length,abilitiesText(ABILITIES_ORDER).length)')
done
bun deploy/notes.ts --src "$BEFORE" --sizes-only --model "$MODEL"
bun deploy/notes.ts --sizes-only --model "$MODEL"
bun deploy/notes.ts --src "$BEFORE" --only "$ADD" --model "$MODEL"
bun deploy/notes.ts --only "$ADD" --model "$MODEL"
bun deploy/notes.ts --src "$BEFORE" --only "$OTHER" --model "$MODEL"
bun deploy/notes.ts --only "$OTHER" --model "$MODEL"
bun deploy/same.ts --src "$BEFORE" --runs 3 --board "$BOARD" --model "$MODEL" --json "$D/same1.json"
bun deploy/same.ts --runs 3 --board "$BOARD" --model "$MODEL" --json "$D/same3.json"
git worktree remove "$BEFORE"
```

For this interrupted run only, the following commands filled the gaps. The 83 saved board answers included two attempts for every case except `three-en` (one), `same-draw-de` and `same-inbox-en` (three each).

```sh
bun deploy/notes.ts --only schedule-interval-pt,schedule-run-now,schedule-off --form first --model "$MODEL"
bun deploy/notes.ts --only "$OTHER" --form later --model "$MODEL"
bun deploy/notes.ts --only leader-1,leader-2,shared-fact-1,shared-fact-2,fact-plain-1,fact-plain-2,repeat-fr,god-fact-1,routine-fact-1,schedule-time-en,schedule-interval-pt,schedule-run-now,schedule-off --form later --concurrency 10 --model "$MODEL"
bun deploy/same.ts --runs 1 --only three-en --board "$BOARD" --model "$MODEL" --json "$D/board2.json"
bun deploy/same.ts --runs 1 --only same-map-de,same-speech-pt,same-picker-en,same-settings-en,same-undo-en,same-todo-pt,against-member-en,against-tavern-en,against-tabs-de,detail-city-de,detail-todo-pt,detail-inbox-de,detail-tooltips-en,detail-undo-en,else-agent37-en,live-logo-de,live-files-pt,else-export-en,late-golive-en,late-icons-de,broken-workspace-en,better-quota-de,else-cost-en,else-share-pt,else-keys-en,else-names-de,else-online-de,else-aloud-pt,else-delete-en,else-mail-de,few-live-en,question-pt,few-broken-en,few-detail-pt,few-same-de,two-de,three-en,few-else-de,none-new-pt --board "$BOARD" --model "$MODEL" --json "$D/board3.json"
```

<details>
<summary>Measurement output and exit codes</summary>

The first two size commands exited 1 before measuring because the checkout lacked its SDK. Reusing an existing dependency tree with the same package manifest allowed both commands to finish. The lines below come from the harness logs.

```text
Sizes before (exit 0)
| **Total** | 4,253 | 589 | 674 |

Sizes on join (exit 0)
| **Total** | 4,262 | 589 | 674 |

Sizes after filter wording (exit 0)
| **Total** | 4,262 | 589 | 674 |

Sizes after schedule wording (exit 0)
| **Total** | 4,262 | 589 | 674 |

Additions before (exit 0)
Overall:    18/18 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/18 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-22-57-05c5e5b4/summary.json

Additions on join (exit 0)
Overall:    12/18 passed, 6 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/18 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-23-07-62027cdf/summary.json

Additions after guard fix (exit 0)
Overall:    18/18 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/18 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-24-04-62027cdf/summary.json

Additions after filter wording (exit 0)
Overall:    18/18 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/18 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-26-57-62027cdf/summary.json

Other notes before (exit 0)
Overall:    138/138 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/138 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-23-17-05c5e5b4/summary.json

Other notes before filter wording (exit 143)
[ 12/138] PASS #10 stop-2       first r3 (19.1s)

Other notes before schedule wording (exit 143)
[ 85/138] PASS #12 repeat-2     later r1 (35.5s)

Other notes after (exit unavailable (interrupted))
[ 60/138] PASS #41 schedule-time-en first r3 (15.1s)

Remaining first turns (exit 0)
Overall:    9/9 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/9 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-40-48-62027cdf/summary.json

Later turns (exit unavailable (interrupted))
[ 30/69] PASS #16 other-god-2  later r3 (31.5s)

Remaining later turns (exit 0)
Overall:    39/39 passed, 0 left out, 0 wrongly understood
Other notes (#1-#46 and #50) needless to-dos: 0 across 0/39 runs

Summary saved: /home/mariogk/.cache/ichor-notes/2026-12-26T04-47-16-62027cdf/summary.json

Board before (exit 0)
110 of 123 right (89.4 %), lost: 8, said "is being done" for nothing: 8, asked again by Ichor: 2
message to the God: 9456 characters, answer: 5.8 s (medians), model codex/gpt-6.3-astra:medium

Board before schedule wording (exit 143)
WRONG same-draw-de 3 (6.7 s, 1 turn): quest 19 was changed, and it wants this already

Board after (exit unavailable (interrupted))
right same-inbox-en 3 (5.2 s, 1 turn)

Missing second attempt (exit 0)
1 of 1 right (100.0 %), lost: 0, said "is being done" for nothing: 0, asked again by Ichor: 0
message to the God: 10373 characters, answer: 9.3 s (medians), model codex/gpt-6.3-astra:medium

Missing third attempts (exit 0)
34 of 39 right (87.2 %), lost: 3, said "is being done" for nothing: 3, asked again by Ichor: 1
message to the God: 9355 characters, answer: 6.2 s (medians), model codex/gpt-6.3-astra:medium
```

</details>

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

## Schedule changes in chat (Quest 42)

Quest 42 added `schedule` to `ABILITIES.routines` so the owner could change or run the memory, learning and thread schedules in chat. Settling the owner's own threads still required the Schedules page.

The original report is available with `git show 4aa9467f:docs/god-prompt.md`. On 2026-12-25, `claudeAgent/claude-opus-5-6:medium` ran each selected note three times in each form (first and later). Both summaries record `rev: 2c23b346`. Before used a clean checkout of that commit. After used the Quest 42 task 6 working tree with the schedule changes still uncommitted. These figures describe those sources only, not current main.

| # | Kind | Note | Before (First) | Before (Later) | After (First) | After (Later) |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 11, 12, 30 | repeats | `repeat-1`, `repeat-2`, `repeat-fr` | 9/9 | 8/9 | 9/9 | 9/9 |
| 21–23, 31, 37–40 | how-to / skill | `howto-1`–`howto-3`, `howto-fr`, `skill-read-q`, `skill-edit-step`, `howto-plus-skill-q`, `skill-q-plus-wish` | 24/24 | 24/24 | 24/24 | 24/24 |
| 26–27 | room fact | `room-fact-1`, `room-fact-2` | 6/6 | 6/6 | 6/6 | 6/6 |
| 41 | schedule | Tidy the memory at 5 in the morning. | — | — | 3/3 | 3/3 |
| 42 | schedule | Limpa as threads a cada 3 horas. | — | — | 3/3 | 3/3 |
| 43 | schedule | Stop learning at night. | — | — | 3/3 | 3/3 |
| 44 | schedule | Clear the threads now. | — | — | 3/3 | 3/3 |

Each cell counts passes over attempts. A dash means there was no before case. The only timeout was **before, note 12, later, run 1**. The runner counted it as left out (`q42-6-before/12-repeat-2-later-r1.error.json`, “godStep did not finish reading the turn in time.”). Neither run recorded a wrong answer.

The table covers **77/78 before** and **102/102 after**. The original `routine` filter also included #35 (`routine-fact-1`) and #36 (`routine-skill-refuse`). Both passed all three runs in each form on each side. That brings the full selection to **89/90 before** (45/45 first, 44/45 later) and **114/114 after** (57/57 first, 57/57 later), including 24/24 new schedule turns.

### Historical commands and prompt sizes

The original commands used the Quest 42 runner. Its `--only` filter matched substrings of the note ID or kind. The space in `room fact` matched the kind for #26–27 (later `shared fact`, IDs `shared-fact-1` and `shared-fact-2`). The kind `schedule` selected #41–44, recorded in order as `sched-time-en`, `sched-interval-pt`, `sched-off` and `sched-run-now`. Later versions use the prefix `schedule-` for those IDs.

Before (`2c23b346`)

```sh
wt=$(mktemp -d /tmp/ichor-wt-2c23b346-XXXXXX)
git worktree add --detach "$wt" 2c23b346
bun deploy/notes.ts --src "$wt" --only "repeats,routine,skill,room fact" --runs 3 --raw ~/.cache/ichor-notes/q42-6-before
git worktree remove --force "$wt"
```

After (Quest 42 working tree)

```sh
bun deploy/notes.ts --src . --only "schedule,repeats,routine,skill,room fact" --runs 3 --raw ~/.cache/ichor-notes/q42-6-after
```

Historical character counts for `wish-1` in the standing state follow. The original report gives the combined length of all seven abilities. The later 695-character version was outside this comparison.

| Source | `GOD` (limit 400) | Six non-room abilities | All seven abilities (limit 700) | First | Later |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 399 | 643 | 698 | 3,181 | 172 |
| After | 399 | 670 | 699 | 3,450 | 172 |

### Read the saved results without calling a model

On the planning machine, the two `--raw` directories above hold the individual answers and each run's `summary.json`. This read-only command prints the rows in table order, then both totals and any missed turns.

```sh
python3 -S - <<'PY'
import json
from pathlib import Path

groups = [[11, 12, 30], [21, 22, 23, 31, 37, 38, 39, 40], [26, 27], [41], [42], [43], [44]]
def score(rows):
    return f"{sum(r['ok'] for r in rows)}/{len(rows)}" if rows else "—"

for side in ("before", "after"):
    path = Path.home() / f".cache/ichor-notes/q42-6-{side}/summary.json"
    data = json.loads(path.read_text())
    rows = data["results"]
    print(side, data["rev"], data["srcDir"], *data["forms"])
    for group in groups:
        print(group, *(score([r for r in rows if r["n"] in group and r["form"] == form])
                       for form in data["forms"]))
    print("table", score([r for r in rows if any(r["n"] in g for g in groups)]))
    print("full", score(rows))
    for r in rows:
        if not r["ok"]:
            print(r["n"], r["form"], r["run"], r.get("reason"))
PY
```

## Which wishes take the fast lane (29 December 2026)

`SMALL_RULE` in `src/small.ts` makes the God decide `"small"` for every quest. Measured with `bun deploy/small-intake.ts` on `claudeAgent/claude-opus-5-6:medium`, in an empty workspace and on the first turn of a thread. A long thread was not measured.

| Wishes | Before (`e25d6c907`) | With `SMALL_RULE` |
| --- | --- | --- |
| The recorded wish of quest 190, 12 times | 7 in the lane, 5 left out | 12 in the lane |
| Twelve wishes, five small and seven not (14 answers) | 12 as wanted; a longer sign-in time wrongly went into the lane | 14 as wanted |
