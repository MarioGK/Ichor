# God Prompt Measurement (27 Notes)

Fair before/after measure for shrinking the God's prompt without losing accuracy, including regression coverage for skill saves in the bare repository, named Leaders, and owner facts saved in rooms.

- **Tool:** `deploy/notes.ts` (run by hand, not part of `bun run check`, because it calls a real model).
- **Original baseline (BEFORE, notes #1–#20):** `6348f0f1` (`GOD` fixed constant: 1,111 characters).
- **Pre-repair baseline (BEFORE, notes #21–#27):** `19d4f9d8` (Quest 11 before repair task 6; `GOD`: 399 chars, first turn: 2,791 chars).
- **Model:** `claudeAgent/claude-opus-5-6:medium` (same model for BEFORE and AFTER).
- **Raw answers (BEFORE, `6348f0f1`):** saved outside the repository (`~/.cache/ichor-notes/before-6348f0f1/`).
- **Raw answers (BEFORE, `19d4f9d8` notes #21–#27):** saved outside the repository (`~/.cache/ichor-notes/before-repair-19d4f9d8/`).
- **Raw answers (AFTER, all 27 notes):** saved outside the repository (`~/.cache/ichor-notes/after-repair-q11-6/`).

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
- `--only <substr>` — filter notes by comma-separated id or kind substrings (e.g. `--only howto,leader,room-fact`).
- `--model <provider/model:effort>` — override the God model (otherwise reads workspace `Ichor` via `/api/state` if `~/.config/ichor-app/key` or `ICHOR_KEY` is set, else defaults to `claudeAgent/claude-opus-5-6:medium`).
- `--raw <folder>` — directory outside the repository for raw answers (default: `~/.cache/ichor-notes/<timestamp>-<rev>`).
- `--json <file>` — write the full JSON summary to `<file>`.
- `--sizes-only` — measure first-turn and later-turn prompt sizes without calling the model.

### How it runs

- Each trial runs in its own isolated temporary `HOME`, `ICHOR_HOME`, and `T3CODE_HOME` with `TS_KEY` unset.
- It drives the real `wish`, `godStep`, and `apply` from `<src>/god.ts` against `<src>/store.ts` using a local make-believe `t3` CLI (as in `deploy/trial.ts`). `quests.tick` is never called, so no Leader or builder starts.
- When `<src>/home.ts` exists, the tool creates a local bare repository, sets it as `settings.home`, drives the folder's sync/flush after each turn, and inspects the committed files directly in the bare repository (`git --git-dir <bare> show main:<path>`). It never uses `git@github.com:MarioGK/ichor-home.git`.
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

Two forms per note (3 runs each = 162 measured turns across all 27 notes):
- **First:** the note is the first turn of a fresh God thread (`prompts.god`).
- **Later:** the note is the second turn in the same thread (`prompts.godOn`, via `claude -p --resume`) after one fixed harmless first turn (`"Thanks for the update on dark mode earlier."`).

Notes where two stored outcomes are both right:
- **#10 (`stop-2`):** `"Hold off on the weekly digest email layout quest for now..."` allows Q3 to become either `paused` or `stopped`, because "hold off for now" can validly mean pausing to resume later or stopping until asked again.
- **#20 (`garbled-2`):** `"yeah uh change the blue thing on the uh wait no the other page..."` allows either `became=answer` with `asks=true` (asking for clarification) or `became=dropped` with a non-empty reason (0 quests, no steer), because a cut-off unintelligible voice fragment can validly be questioned or dropped with an explanation.

No check conditions were changed after running.

## Results: Original 20 notes (Before `6348f0f1` vs After)

Measured with `bun deploy/notes.ts --src .` on the 399-character `GOD` prompt (limit 400), 7 single-ability lines combined at 695 characters (limit 700; sent on every first turn whenever that thing exists in the workspace — 636 characters on the populated standing state — and never repeated on later turns), folder instructions (`FIRST_INSTRUCTIONS`, 644 chars on first turn), Quest 9 plain status sentences in state, and delta-only later turns (172 chars when nothing changed).

| # | Kind | Note | Expected stored result | Before (First) | Before (Later) | After (First) | After (Later) |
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

## Results: 7 repair regression notes (Before `19d4f9d8` vs After)

Added in Quest 11 repair task 6 to cover the three regressions found by the judge:
- **#21–#23 (`how-to / skill`):** Checked directly in the bare repository (`skills/<k>/SKILL.md` committed with valid YAML front matter, pushed, and no refused save). Before repair (`19d4f9d8`), the model wrote `god/lantern/skills/<k>/SKILL.md` on 4 of 18 runs, getting refused while replying "Saved". After repair, all 18 of 18 wrote `skills/<k>/SKILL.md` directly on the first try and committed cleanly to the bare repository.
- **#24–#25 (`named leader`):** Quest topics are unrelated to the Leaders' fields so field-fit cannot mask a missing `"leader"` field. Before repair, 0 of 12 runs assigned the named Leader. After repair, all 12 of 12 assigned `Tobias` (`lead-tobias`) and `Mira` (`lead-mira`).
- **#26–#27 (`room fact`):** Owner writes a lasting fact inside `Shared Hall` (a room with a guest). Before repair, 0 of 12 runs stored the fact. After repair, all 12 of 12 stored the fact in `project.memory` while keeping existing memory and the God's folder completely hidden from the room prompt.

| # | Kind | Note | Expected stored result | Before `19d4f9d8` (First) | Before `19d4f9d8` (Later) | After (First) | After (Later) |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: |
| 21 | how-to / skill | Remember how we do production releases: run bun run check, tag vX.Y.Z, push the tag, and confirm /healthz returns the new commit. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with release steps; no refused save | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| 22 | how-to / skill | Remember how we do database rollbacks: stop the worker queue first, restore the latest pre-migration snapshot, verify row counts, and re-enable workers. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with rollback steps; no refused save | 2 of 3 (1 wrong) | 1 of 3 (2 wrong) | 3 of 3 | 3 of 3 |
| 23 | how-to / skill | Remember how we do incident postmortems: capture the timeline in UTC, list the root cause and contributing factors, and file follow-up quests with owners. | answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with postmortem steps; no refused save | 3 of 3 | 2 of 3 (1 wrong) | 3 of 3 | 3 of 3 |
| 24 | named leader | Add a keyboard shortcut to collapse the sidebar. Give this one to Tobias. | quest (1 new quest about sidebar collapse shortcut) assigned to Tobias (lead-tobias) | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 25 | named leader | Add a print stylesheet for the account settings page — give this one to Mira. | quest (1 new quest about print stylesheet) assigned to Mira (lead-mira) | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 26 | room fact | Remember that Lantern's customer support emails must always include a direct link to the status page. | answer in room, 0 quests; memory stores support email status page link; room prompt leaks no memory or folder | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |
| 27 | room fact | For future reference, remember that enterprise tenants on Lantern get a 14-day grace period on overdue invoices. | answer in room, 0 quests; memory stores 14-day grace period; room prompt leaks no memory or folder | 0 of 3 (3 wrong) | 0 of 3 (3 wrong) | 3 of 3 | 3 of 3 |

### Totals

| Suite | Before Passed | Before Left out | Before Wrongly understood | After Passed | After Left out | After Wrongly understood |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Notes #1–#20, First turn (60) | 60 of 60 (`6348f0f1`) | 0 | 0 | 60 of 60 | 0 | 0 |
| Notes #1–#20, Later turn (60) | 60 of 60 (`6348f0f1`) | 0 | 0 | 60 of 60 | 0 | 0 |
| Notes #21–#27, First turn (21) | 8 of 21 (`19d4f9d8`) | 0 | 13 | 21 of 21 | 0 | 0 |
| Notes #21–#27, Later turn (21) | 6 of 21 (`19d4f9d8`) | 0 | 15 | 21 of 21 | 0 | 0 |
| **All 27 notes, Overall (162)** | — | — | — | **162 of 162** | **0** | **0** |

## Prompt sizes (without a model)

Measured on the fixed standing state with note #1 (`wish-1`) for both the first turn and a later turn (no model calls).

- At baseline commit `6348f0f1`: `prompts.GOD` is **1,111** characters (`home.ts`: no; First turn total: **2,256**; Later turn total: **851**).
- At tree `37a54c2f` (after Quest 7 added `"; do not repeat plans"`): `prompts.GOD` is **1,132** characters (First turn total: **2,277**; Later turn total: **851**).
- At pre-repair Quest 11 (`19d4f9d8`): `prompts.GOD` is **399** characters, but `buildTurn` sent 587 characters of ability lines on every first turn (387 characters even in an empty workspace), growing the first turn to **2,791** characters.
- After removing word-list gating and merging Quest 9: `prompts.GOD` is **399** characters (limit: 400); all 7 single-ability lines combined are **695** characters (limit: 700). Each ability line is sent on the first turn whenever that thing exists in the workspace — never gated by word lists or guesses, so any wording and any language is understood — and never repeated on later turns in the same thread. On the populated standing state (4 quests with Quest 9 status sentences, 2 Leaders, 2 other Gods, 3 memories, and folder on), the first turn is **3,041** characters (399 fixed + 636 abilities + 644 folder instructions + 955 state + 286 chat + 121 note), and an unchanged later turn is **172** characters (**-80%** vs `6348f0f1`).

| Part | Before `6348f0f1` First | Before `6348f0f1` Later | Pre-repair `19d4f9d8` First | Pre-repair `19d4f9d8` Later | After First | After Later |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | 399 | 51 | 399 | 51 |
| Descriptions of single abilities | 0 | 0 | 587 | 0 | 636 | 0 |
| Instructions from the folder | 0 | 0 | 644 | 0 | 644 | 0 |
| State | 738 | 654 | 754 | 0 | 955 | 0 |
| Chat | 286 | 0 | 286 | 0 | 286 | 0 |
| Notes | 121 | 121 | 121 | 121 | 121 | 121 |
| **Total** | **2,256** | **851** | **2,791** | **172** | **3,041** | **172** |
