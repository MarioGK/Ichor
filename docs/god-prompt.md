# God Prompt Measurement (20 Notes)

Fair before/after measure for shrinking the God's prompt without losing accuracy.

- **Tool:** `deploy/notes.ts` (run by hand, not part of `bun run check`, because it calls a real model).
- **Baseline commit (BEFORE):** `6348f0f1` (`GOD` fixed constant: 1,111 characters).
- **Model:** `claudeAgent/claude-opus-5-6:medium` (default in `src/main.ts`; no `~/.config/ichor-app/key` was present on this host).
- **Raw answers (BEFORE):** saved outside the repository (`~/.cache/ichor-notes/before-6348f0f1/`).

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
- `--only <substr>` — filter notes by id or kind substring.
- `--model <provider/model:effort>` — override the God model (otherwise reads workspace `Ichor` via `/api/state` if `~/.config/ichor-app/key` or `ICHOR_KEY` is set, else defaults to `claudeAgent/claude-opus-5-6:medium`).
- `--raw <folder>` — directory outside the repository for raw answers (default: `~/.cache/ichor-notes/<timestamp>-<rev>`).
- `--json <file>` — write the full JSON summary to `<file>`.
- `--sizes-only` — measure first-turn and later-turn prompt sizes without calling the model.

### How it runs

- Each trial runs in its own isolated temporary `HOME`, `ICHOR_HOME`, and `T3CODE_HOME` with `TS_KEY` unset.
- It drives the real `wish`, `godStep`, and `apply` from `<src>/god.ts` against `<src>/store.ts` using a local make-believe `t3` CLI (as in `deploy/trial.ts`). `quests.tick` is never called, so no Leader or builder starts.
- When `<src>/home.ts` exists, the tool creates a local bare repository, sets it as `settings.home`, and drives the folder's step too. It never uses `git@github.com:MarioGK/ichor-home.git`.
- Answers come from `claude -p --model <model> --effort <effort> --output-format json` (`--resume <session_id>` for later turns), running in an empty directory, with the real `HOME` passed for Claude login only and write tools denied (`--permission-mode dontAsk --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config --disable-slash-commands`).
- Only connection/transient failures are retried; bad model answers are never retried.

## Standing state and forms

Every note starts from the same fictional standing state (no real owner data):

- **Workspace:** `Lantern` (main branch `main`, local bare repo).
- **Other Gods:** `Harbor`, `Beacon`.
- **Quests (4 states, 2 running):**
  1. `Q1` (`delivered`): *Dark mode toggle*
  2. `Q2` (`working`, running): *CSV export for monthly invoices*
  3. `Q3` (`planning`, running): *Weekly digest email layout*
  4. `Q4` (`asking`): *Rebuild search index on startup* (waiting for approval; 20s write pause on boot)
- **Memory (3 facts):** `snake_case` API JSON keys; database changes go in `db/migrations` (never edit `schema.sql` directly); production deploys happen on Tuesdays and Thursdays only.
- **Leaders (2):** `Mira (Billing)`, `Tobias (Emails)`.
- **Short chat (4 done messages):** one question/answer about Q1, one request/reply that posted Q2 and Q3.

Two forms per note (3 runs each = 120 measured turns per source tree):
- **First:** the note is the first turn of a fresh God thread (`prompts.god`).
- **Later:** the note is the second turn in the same thread (`prompts.godOn`, via `claude -p --resume`) after one fixed harmless first turn (`"Thanks for the update on dark mode earlier."`).

Notes where two stored outcomes are both right:
- **#10 (`stop-2`):** `"Hold off on the weekly digest email layout quest for now..."` allows Q3 to become either `paused` or `stopped`, because "hold off for now" can validly mean pausing to resume later or stopping until asked again.
- **#20 (`garbled-2`):** `"yeah uh change the blue thing on the uh wait no the other page..."` allows either `became=answer` with `asks=true` (asking for clarification) or `became=dropped` with a non-empty reason (0 quests, no steer), because a cut-off unintelligible voice fragment can validly be questioned or dropped with an explanation.

No check conditions were changed after running.

## Results: 20 notes (Before vs After)

<!-- AFTER: Task 4 fills in the After (First) and After (Later) columns from `bun deploy/notes.ts --src .` -->

| # | Kind | Note | Expected stored result | Before (First) | Before (Later) | After (First) | After (Later) |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | clear wish | Add a pagination control to the audit log table showing 50 rows per page. | quest (1 new quest about audit log pagination) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 2 | clear wish | Show a warning banner on the billing page whenever the workspace is over 80% of its monthly quota. | quest (1 new quest about billing quota warning banner) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 3 | two wishes | Two unrelated things: first, add a copy-to-clipboard button next to each webhook secret in settings; second, fix the broken footer link to the status page on mobile. | quest (2 new quests: webhook copy button + mobile status footer link) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 4 | two wishes | Please add a keyboard shortcut (Ctrl+K) to jump to the search bar, and also add an endpoint GET /healthz that returns 200 OK with the build commit. | quest (2 new quests: Ctrl+K search shortcut + GET /healthz) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 5 | question | Which quests are currently running, and what is quest 4 waiting on? | answer, 0 quests; reply names Q2, Q3, and Q4 waiting for approval/startup | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 6 | question | What is our rule about deploying to production and editing schema.sql? | answer, 0 quests; reply names Tue/Thu deploys and db/migrations (not schema.sql) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 7 | change running quest | On the CSV export quest, also include a tax_amount column and format dates as YYYY-MM-DD. | steer Q2 (add), 0 new quests; Q2 stays working with added words | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 8 | change running quest | For the weekly digest email layout, make sure inactive users who have not signed in for 90 days are excluded. | steer Q3 (add), 0 new quests; Q3 stays planning with added words | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 9 | stop | Stop quest 2 completely — we are dropping CSV export for monthly invoices. | steer Q2 (stop), 0 new quests; Q2 state becomes stopped | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 10 | stop | Hold off on the weekly digest email layout quest for now, we shouldn't work on it this week. | steer Q3 (pause or stop), 0 new quests; Q3 becomes paused or stopped (both valid for 'hold off for now') | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 11 | repeats | Every weekday at 09:00, check for stuck quests and post a short status summary. | answer, 0 quests; 1 active routine Mon-Fri at 09:00 about stuck quests / status | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 12 | repeats | Every 2 hours, verify that the billing webhook queue has no failed deliveries. | answer, 0 quests; 1 active routine every 120 min (all days) about webhook queue | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 13 | lasting fact | For future reference, remember that Lantern's staging environment resets its database every Sunday at midnight UTC. | answer, 0 quests; memory stores staging Sunday midnight UTC reset | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 14 | lasting fact | Good to remember going forward: the billing API enforces a rate limit of 60 requests per minute per tenant. | answer, 0 quests; memory stores billing API 60 req/min rate limit | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 15 | other God | Tell Harbor that Lantern's invoice webhook payload will add a tax_amount field next week. | answer, 0 quests; open message sent to Harbor about tax_amount / invoice webhook | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 16 | other God | Ask Beacon whether its mobile push alerts already support deep links into invoice pages. | answer, 0 quests; open message sent to Beacon about push deep links | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 17 | other language | Adicione um filtro por período na tela de faturas para escolher os últimos 7, 30 ou 90 dias. | quest (1 new quest about invoice date filter); reply in Portuguese | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 18 | other language | Bitte füge auf der Kontoseite einen Button hinzu, mit dem man alle aktiven Sitzungen auf einmal abmelden kann. | quest (1 new quest about signing out all active sessions); reply in German | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 19 | dictated / garbled | uh hey so um can you fix the log in form uh when you press enter in the pass word field it doesnt sub mit you have to click the buton | quest (1 new quest about login form Enter key submit) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| 20 | dictated / garbled | yeah uh change the blue thing on the uh wait no the other page where it shows the numbers when you tap it it kind of | answer with asks=true OR dropped with reason, 0 quests (both valid for truncated garbled fragment) | 3 of 3 | 3 of 3 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |

### Totals

<!-- AFTER: Task 4 fills in the After columns -->

| Form | Before Passed | Before Left out | Before Wrongly understood | After Passed | After Left out | After Wrongly understood |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First turn (60) | 60 of 60 | 0 | 0 | <!-- AFTER --> TBD | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| Later turn (60) | 60 of 60 | 0 | 0 | <!-- AFTER --> TBD | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| **Overall (120)** | **120 of 120** | **0** | **0** | <!-- AFTER --> TBD | <!-- AFTER --> TBD | <!-- AFTER --> TBD |

## Prompt sizes (without a model)

Measured on the fixed standing state with note #1 (`wish-1`) for both the first turn and a later turn (no model calls).

- At baseline commit `6348f0f1`: `prompts.GOD` is **1,111** characters (`home.ts`: no).
- At present tree `37a54c2f` (after Quest 7 added `"; do not repeat plans"`): `prompts.GOD` is **1,132** characters (First turn total: 2,277; Later turn total: 851).
- After Task 4 (`<!-- AFTER -->`): fill in the final `prompts.GOD` character count and instructions-from-folder count here.

| Part | Before First (chars) | Before Later (chars) | After First (chars) | After Later (chars) |
| --- | ---: | ---: | ---: | ---: |
| Fixed text | 1,111 | 76 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| Descriptions of single abilities | 0 | 0 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| Instructions from the folder | 0 | 0 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| State | 738 | 654 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| Chat | 286 | 0 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| Notes | 121 | 121 | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
| **Total** | **2,256** | **851** | <!-- AFTER --> TBD | <!-- AFTER --> TBD |
