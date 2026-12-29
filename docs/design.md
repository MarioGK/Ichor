# How the code of Ichor is divided

Read this before you write code. It says where a new thing goes, so that two quests at the same time do not meet in the same file.

**The one rule: a new thing is a new file.** Change an old file only where the new thing is called, with as few lines as possible.

## The parts, and what each may know

| Part | Where | What it does | May import |
|---|---|---|---|
| Words and sums | `src/status.ts`, `src/words.ts`, `src/clock.ts`, `src/needs.ts`, `src/need-rules.ts` | Decide and say, without waiting for anything | only each other and types |
| Store | `src/store.ts`, `src/schema.ts` | Keeps every document | types |
| Hands | `src/git.ts`, `src/t3.ts`, `src/servers.ts` | Git, agents and commands on the servers | store, words |
| Engine | `src/engine/`, one file for each step; `src/quests.ts` is its door and its clock | Takes each quest one step further | store, hands, words, and the God to tell it |
| God | `src/god.ts`, `src/prompts.ts`, `src/prompt-folder.ts` | Answers people and makes quests | engine, store, words |
| Door | `src/main.ts`, `src/orders/` | Signing in, the API; what the page may ask for | all of `src/`; nothing imports `src/main.ts` |
| Page | `src/web/` | What one sees | itself, and words and sums |
| Tests and tools | `deploy/` | Try and ship | everything; nothing imports them |

Checked by `deploy/tests/design.ts`:

- `src/main.ts` holds no order and `deploy/trial.ts` no scenario: they only find them.
- What runs in the browser never loads the store, a server or a key.
- The server takes only drawings and words from the page that both must have the same.
- A file that both sides need goes into `src/`, without store and without waiting.

## Where new things go

| You add | Do this | Touch in shared files |
|---|---|---|
| A test | `deploy/tests/NAME.ts`. It is found by itself. | nothing |
| A trial of the engine | `deploy/trials/NAME.ts`: `await scenario("what it shows", async c => { … })`. What it can use is in `deploy/trial-kit.ts`. It is found by itself. | nothing |
| A setting | One file in `src/web/settings/tabs/`, as `docs/ui.md` says | its import and its place in `src/web/settings/tabs.ts` |
| A page or a part of one | `src/web/game/NAME.tsx`, and `NAME.css` beside it | a line in `src/web/routes.ts`, and where it is shown |
| An order of the page | `src/orders/NAME.ts`: `export const orders = { "thing.do"(x, me) { … } } satisfies Orders`. It is found by itself. What the page sends is checked with `src/asked.ts`. The work itself is in `src/NAME.ts`. | one line in `src/rights.ts` |
| A step or a rule of the engine | A step: `src/engine/NAME.ts`. A rule: `src/NAME.ts`, which decides without the store, as `src/turn.ts` does. Others import from `src/quests.ts`, the engine itself from its own files. | the line in the step that asks, or in `tick` in `src/quests.ts` |
| A prompt, or a rule in one | The text as a constant in the file of your feature | one `${…}` in `src/prompts.ts` |
| A kind of document | Its type in the file of your feature | a line in `src/types.ts`, `src/schema.ts`, `src/member.ts` |
| A sentence people read | With its feature; the state of a quest only in `src/status.ts` | |

Put your line into a shared list where it belongs by its meaning, not at the end: at the end everybody meets.

## Modularity for parallel work

- Split by responsibility so concurrent quests and subagents own disjoint files instead of colliding in one giant file; there is no arbitrary line-count cap—let a cohesive file be as large as it needs to be.
- Keep functions focused so two quests rarely edit the same lines.
- One line, one thing. A list of many fields or names in one line is changed by everybody.

### Map ownership before splitting work

`deploy/ownership.ts` is a read-only map for choosing file owners before editing. Run it from the repository root:

- `bun deploy/ownership.ts features` lists the actual entry families and their shared registration files: orders in `src/orders/` with `src/rights.ts`, settings tabs in `src/web/settings/tabs/` with `src/web/settings/tabs.ts`, engine steps in `src/engine/` with `src/quests.ts`, page parts in `src/web/game/` with `src/web/routes.ts`, and the auto-found files in `deploy/tests/` and `deploy/trials/`.
- `bun deploy/ownership.ts hotspots` ranks the files in `src/` that entry files import directly, by how many entry families and entry files depend on each. Shared files such as `src/store.ts`, `src/status.ts` and `src/rights.ts` need one owner, not one per feature.
- `bun deploy/ownership.ts changes --base main` compares every local branch and existing worktree with `main` without switching branches, creating worktrees, pruning missing ones or writing files. It lists changed files per line of work and every file changed by two or more lines of work.
- `bun deploy/ownership.ts` prints all three sections. Add `--json` for scripts, `--root PATH` for another checkout or temporary fixture, `--limit N` for shorter lists, or `--help` for usage. Worktree labels use the branch or detached commit, never a machine path or thread ID.

Use the output before dividing a feature: give each entry family, owned file and overlap hotspot a single editor. If one shared file appears in several lines of work, choose one owner or make a new boundary file before both edit it. Keep `ENTRY_FAMILIES` in `deploy/ownership.ts` matched to real Ichor paths. `deploy/tests/ownership.ts` proves the real entry map and hotspots, and checks multiple branches and worktrees, spaces in file names, a missing worktree, an unknown base and read-only behavior on temporary repositories.

## Moving code

Moving by hand throws back every open quest. So each move is a script in `deploy/moves/`:

1. `deploy/moves/NAME.ts` says which pieces go where. Pieces keep their text; only `export` and the imports change. What gets better comes later, in small steps.
2. `bun deploy/moves/run.ts NAME` does it, on the newest main, the same way each time.
3. `bun deploy/moves/join.ts COMMIT` is `git merge` for a branch that still has the old shape. It brings the branch, and what both came from, into the new shape first. A new piece goes where the piece above it goes.
4. One move at a time, when few quests are in their last stage. This page changes with it.

Active pure extractions:
- `deploy/moves/legacy-todos.ts` isolates historical owner edits in `deploy/legacy-todos.ts` for restart and compatibility tests. Only the God can update requests in Ichor.
- `deploy/moves/need-rules.ts`: moves `RuleEntry` and `RULE` from `src/needs.ts` to `src/need-rules.ts` and re-exports them from `src/needs.ts`.
- `deploy/moves/prompt-folder.ts`: moves folder prompt limits and formatting (`FOLDER_LIMIT`, `FOLDER_HEAD`, `FOLDER_BODY_LIMIT`, `cutAtLine`, `FolderInput`, `formatFolder`) from `src/prompts.ts` to `src/prompt-folder.ts` and re-exports public symbols from `src/prompts.ts`.

`deploy/tests/moves.ts` proves it, and `deploy/tests/design.ts` checks what this page says.
