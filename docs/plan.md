# The Noe rewrite

> The god of each workspace, its quests, leaders and parties, and what is on the screen: [quests.md](quests.md). It is newer than this page and goes before it.

Noe becomes a small, fast home for bots that own work. All C# goes. The brain and the agent are written in [Blood](https://github.com/anomalyco/blood), pages update live with [Datastar](https://data-star.dev), and [TerraScale](https://terrascale.tech/docs) keeps the data and signs people in.

Related: [what T3 Code and Orca have that Noe does not](feature-gaps.md), [architecture](architecture.md).

## Decisions

Made by Mario on 2026-12-23.

| Topic | Decision |
|---|---|
| Old code | Delete the C# version and deploy Blood as soon as it runs |
| Old data | Start empty. Keep a backup of the old database |
| Servers | Brain and bots on beta, in separate containers (first planned on alpha). Worker threads on delta and gamma |
| Structure | A bot owns worker agents. A worker agent owns threads. The bot itself also runs in threads |
| Permission | Everything always runs with full permission: threads, bots, subagents, workflows and routines. Nothing waits for an approval |
| Bot files | One Git repository per bot, on beta. A mirror is not built yet |
| Memory changes | Reviewed and approved inside Noe, not on GitHub |
| Missions | The bot plans and starts at once. A task is done when it has evidence and a second agent agrees |
| Providers | Claude Code, Codex, Antigravity and OpenCode |
| Data and sign-in | TerraScale, project `noe`, with an OAuth client |
| Encryption | Caddy handles HTTPS in both directions, because Blood's TLS is not audited |
| Look | shadcn style on true black |
| Tests | One end-to-end journey, run by `blood test`, that uses every control. Models: haiku, luna, helium |

## What we proved first

A trial on gamma on 2026-12-23, with Blood 0.0.19:

- A Blood server with a Datastar page and one open event stream is a 1.0 MB program and used 3.3 MB of memory.
- The page showed "working" about 25 ms after the prompt was sent. A real haiku turn then streamed into it in 16 updates.
- TerraScale answered through a local Caddy: inserts took 40 to 60 ms, and an open live query received a change made by another request.
- `blood check` after an edit took 10 to 18 seconds while the machine was overloaded. A full build took 59 seconds.

## The shape

```mermaid
flowchart LR
  You["Browser"] --> Caddy
  Caddy["Caddy on alpha"] --> Brain
  subgraph beta
    Brain["noe-brain container"]
  end
  Brain --> TS["TerraScale"]
  subgraph bots["beta, bots container"]
    BotHost["noe-agent, bots"] --> Repos["one Git repository per bot"]
  end
  subgraph workers["delta, gamma"]
    Worker["noe-agent, workers"] --> Trees["one worktree per thread"]
  end
  BotHost --> Brain
  Worker --> Brain
```

Two programs:

- **`noe-brain`** serves pages, signs people in, decides what runs where, and sends live updates. It never runs a model, a command or a file edit.
- **`noe-agent`** runs where models work: in the bots container and on every worker. It connects to the brain, so no machine needs an open port. A setting says whether it takes bot turns or worker turns, never both.

## Bots, agents, threads

- A **bot** is a colleague with a name, a purpose, a memory and a repository.
- A bot creates **agents** for lasting roles, such as "Reviewer" or "Frontend". An agent has instructions, a provider and a model. A bot can have as many as it needs.
- An agent works in **threads**. One thread is one piece of work with its own worktree.
- The bot talks to you in threads too. They use the same engine, page, queue, stop button and history as every other thread. The only differences are where they run and which files they start with.

You can open any thread at any level and write in it. A bot can write to its agents while they work, and an agent can ask its bot and wait for the answer.

## A bot is a repository

```text
scout/
├── BOT.md            name, purpose, model and picture, written by Noe
├── SOUL.md           who it is and how it works
├── memory/
│   ├── INDEX.md      its first 200 lines are loaded into every thread
│   ├── <topic>.md    loaded when needed
│   └── archive/      what is over but may be asked for again, loaded by nothing
├── skills/<name>/SKILL.md
├── routines/<name>.md  schedule, instructions and last runs, written by Noe
├── missions/<name>.md  goal, plan, state, evidence and report, written by Noe
├── journal/2026-12.md  one line per finished piece of work, from Noe and the bot
└── files/            anything the bot wants to keep
```

- **It writes its own files.** After each turn Noe commits the changes. The commit names the thread and the turn, so every sentence in memory can be traced to the conversation it came from. Only Noe commits: a hook refuses a commit of the bot itself, because it would skip the search for keys.
- **Noe writes there too.** A few seconds after a routine or mission changed, its file follows in a commit of its own, never while a turn of the bot works in the same folder. When an agent, a mission or a routine finishes work, Noe adds a line to the journal, with a link to the thread.
- **Memory is notes, not orders.** The bot is told that text from web pages, issues and other people is information, and that it must not save instructions from it.
- **Secrets never enter it.** Before each commit Noe replaces every value of the vault, and every key with a known form, by its name. A new key is offered for the vault with one click. The same happens when a person pastes a key into a message, before a model sees it.
- **Tidy-up at night.** After a day with new threads, a run without the tools of Noe merges duplicates, shortens the index, moves details into topics and puts what is over into the archive. It works on a branch and opens a *memory review*.
- **Memory review.** The page shows each change with the reason and the thread behind it. You accept, edit or reject each file. Undo is a revert commit. The bot continues with its old memory until you decide.
- **Fork a bot.** A fork is a branch with its own worktree. Give both the same task on the page Compare. Their results, time, tokens and cost stand side by side. The changes of the fork can be taken over there, all at once.
- **Where it is stored.** Only on beta. A mirror is not built. The first candidate is Cloudflare Artifacts. Its limits are 1 GB per repository, 64 MiB per push and 32 MiB per file. [TanStack Source](https://source.tanstack.com) is the second candidate, for project code with pull requests and webhooks. It has a waiting list.

Until a mirror exists, a broken disk on beta loses the bots. It has 190 GB free. A server with less than 5 GB free takes no new work and says so on the page of servers. What runs goes on.

## Missions

Missions become the center of Noe. Today a mission is a checklist. It becomes a live map of work that plans, checks and repairs itself.

**From words to a map.** You write what you want, as messy as you like. The bot turns it into tasks with dependencies and starts at once. You can add, drop, reorder or reassign tasks while it runs.

**A task has**

- what "done" means, as a check that a machine or another agent can make
- an owner: an agent, another bot, or you
- its threads, commits, pull requests and files
- its evidence, attempts, time and cost

**States**

| State | Meaning |
|---|---|
| Planned | Waits for other tasks |
| Running | A thread works on it |
| Waiting | For CI, a review, a time, a webhook, a quota or another mission. The card says which, and it wakes by itself |
| Needs you | A question with suggested answers. Everything else continues |
| Checking | A second agent, with another model if there is one, tries to prove it wrong |
| Done | Evidence is there and the check passed |
| Dropped | With the reason |

**When a check fails**, the finding goes back to the same thread. After two failed rounds the bot changes the plan: it splits the task, tries another model or asks you. Every change of the plan is a revision that you can read and undo.

**What makes it better than a checklist**

- *Map and list.* The map shows what blocks what, and what is slow. The list is for phones.
- *Budget.* A mission can have a limit in money or output tokens. At 80% the bot reports, at 100% it stops starting tasks.
- *Take over.* Give a running thread to a mission, or give a mission to another bot. What runs goes on, and the new bot leads from there.
- *Playbooks.* Save a finished mission as a template. The bot fills in the new names and keeps what worked.
- *Replay.* A timeline of every state, question and result, to see why something took long.
- *Tell me when.* A mission with one waiting task: "tell me when the deployment is live".
- *Missions of several bots.* A task can belong to another bot. Its work shows up in both.

## The page

- True black, thin gray lines, one accent for "needs you". Standard shadcn parts: button, card, dialog, dropdown, input, tabs, command, sheet, toast, badge.
- Left: bots with their agents and threads, then projects. Middle: the thread. Right: missions, changes, files, terminal, browser.
- Phone: one column, the same functions.
- **Markdown** is drawn on the server, with code colors, tables, task lists, Mermaid and images. A reply appears as it is written, and only the changed block is sent.
- **HTML** from agents opens inside the thread in a locked frame. It cannot read Noe's page, session or data.
- The server sends HTML. There is no framework in the browser, no bundler and no second copy of the state.

## `@derive`

Packages can define their own derives, so Noe describes each thing once:

| Derive | Generates |
|---|---|
| `std.Json` | messages between brain, agents and CLIs |
| `cli.Command` | commands and help of the agent. The brain has only settings in its environment |
| `store.Doc` (ours) | a TerraScale collection: fields, indexes, typed read, write and query |
| `kit.Args` (ours) | the schema, checks and call of a tool that agents use |
| `kit.Form` (ours) | a form, its checks, its errors and its labels |

Example: a new setting is one field. The form, the check and the stored value follow from it.

## Data

- One TerraScale database `main`, and one named `test_…` for each test run, deleted afterwards.
- Collections: `collections()` in `brain/world.blood` lists them, and `brain/model.blood` describes each one.
- Text that streams is not written word by word. The brain sends it to open pages from memory and stores each finished item once. A turn with 30 items costs about 35 operations. The Free plan has 3 million a month, which is about 85,000 such turns.
- An agent keeps each event in a local file until the brain confirms it. A restart of the brain or a lost connection loses nothing.
- There is one brain and so one writer. It keeps a journal on its disk, so nothing is lost when TerraScale or the brain stops for a while.
- Secrets are encrypted with [`age`](https://github.com/FiloSottile/age), because Blood's cryptography is not audited. The key stays with the brain, and the bots never see it.

## Sign-in

"Sign in with TerraScale": authorization code with PKCE. Noe never sees a password. Only people on the list can enter, and the owner, whose email address is in `NOE_OWNER`.

## Servers

- Agents connect to the brain over Tailscale. A machine outside of it uses HTTPS through its own Caddy.
- Placement: a bot turn goes to a bot host. A worker turn goes to the worker with the most free memory and processor time, and stays where its worktree is.
- When all workers are full, new turns wait. Noe does not start servers by itself.
- Release files exist for Linux. An agent updates itself after its running turns end.

## Releases

Each release ends with a green journey and a deployment.

| | What you can do afterwards |
|---|---|
| **R0 Ground** | C# is gone. Sign in, see an empty Noe in the new look, and see each server connect |
| **R1 Threads** | Projects, threads with all four providers, live Markdown and HTML, queue, steer, stop, fork, worktrees, titles, settle |
| **R2 Bots** | Bots with repository, soul, memory, skills and agents. They delegate, correct and ask. Beta runs only bots |
| **R3 Missions** | The map, evidence, second agent, waits, budgets, questions, playbooks |
| **R4 Daily work** | Tidy-up and memory reviews, bot forks, undo, diffs with comments, pull requests, terminal, browser, files, MCP, routines, push |
| **R5 Reach** | GitHub events, webhooks, Telegram, group rooms, look around, templates, Cloudflare mirror |

### R0 Ground

1. Back up the old database from alpha and check that the copy opens.
2. Workspace `noe` with packages `brain`, `agent`, `wire`, `store`, `kit` and `journey`.
3. `store.Doc` with create, read, change, delete and query.
4. Theme, page frame and shadcn parts.
5. Sign-in, sessions and the list of people.
6. Agent connection: enroll, heartbeat, reconnect, load report.
7. Containers on beta that follow `main` by themselves and go back when a new version does not answer. See [deploy.md](deploy.md).
8. CI that checks `main`, runs the journey and publishes the agents. It does not hold up the deployment.
9. Remove the C# code, its tests, scripts and documents.

### R1 Threads

1. Thread engine: claim, run, stream, finish, stop, steer, queue, continue after a restart.
2. Adapters: `claude` (JSON lines), `codex app-server` (JSON-RPC), `agy`, `opencode serve`.
3. Thread page, composer, tool calls, questions.
4. Markdown, code colors, Mermaid, images, HTML frames.
5. Projects, clones and a worktree per thread.
6. Titles, settle, fork, fresh context, usage, command palette.

### R2 Bots

1. Repository layout, commit after each turn, secret scan.
2. Prompt from soul, index and skills, with a size limit.
3. Tools: memory, files, agents, threads, search, ask, secret.
4. Agents and their threads. Messages in both directions. Model per agent.
5. Bot page: Home, Agents, Memory, Files, History, Settings.
6. First conversation. Pause. Continue when the quota returns.

### R3 Missions

1. Tasks, dependencies, states, revisions.
2. Planning from free text. Changes while it runs.
3. Evidence and the second agent.
4. Waits and wake-ups. Questions. Budget.
5. Map, list, timeline, activity. Playbooks.

### R4 Daily work and R5 Reach

See the release column in [feature-gaps.md](feature-gaps.md).

## The journey test

One test, `blood test journey`, starts the real brain and two real agents, one for bots and one for workers, against a fresh TerraScale database. It opens Chromium and controls it from Blood over the DevTools protocol.

1. **It lives a day in Noe.** Sign in, add a project, run threads with haiku, luna and helium, create a bot, let it delegate, run a mission to the end, answer its question, review a memory change, restart the brain in the middle of a turn.
2. **It uses every control.** All buttons, links and fields come from the parts library, which gives each a name. The test visits every page and uses each one. It fails if a control has no effect, answers with an error or writes an error to the console.
3. **It compares lists.** Controls that Noe can draw, minus controls that were used, must be empty. A new button without a journey step fails the test.
4. **It looks at pages** in desktop and phone size, and fails on overflow, overlap and unreadable contrast.

A missing sign-in for a model is reported as missing. It is never replaced by a fake. GitHub's machines have no model sign-in, so CI runs the parts without models, and the full journey runs on gamma before each push.

## Risks

| Risk | What we do |
|---|---|
| Blood is 11 days old, changes without notice and has open compiler bugs | Pin the exact version. Update on purpose, with the journey as the gate. Keep a list of workarounds |
| Its memory safety has known gaps, and a trap ends the whole process | Brain and agents are separate programs. A supervisor restarts them in a second, and turns continue from the local file |
| Its TLS and cryptography are not audited | Caddy for HTTPS, `age` for secrets, TerraScale for passwords |
| The live Noe loses features between R0 and R3 | Accepted. The old image and a backup stay available |
| Bots have full permission, and text from strangers can mislead a model | Until R5 only you can wake a bot. After that, only people on its list. Each command is recorded |
| TerraScale is unreachable | Running turns continue and are stored later. New sign-ins and new turns wait, and the page says so |
| beta is a single disk without a copy | Accepted until Cloudflare Artifacts. Below 5 GB free the server takes no new work, and the page of servers says so |
| Many agents write code at once | At most 6. Each owns its packages. One integrates |

## Ideas for later

Not planned, listed so that they are not forgotten.

- **Morning page.** Each bot leaves one page: what it did, what it cost, what it wants to do next.
- **Trust score.** How often a bot's work passed the check, per kind of work. Missions pick owners by it.
- **Ask the past.** "Why did we choose this?" answered from threads, commits and memory, with links.
- **Shared library.** A skill that one bot wrote can be offered to the others, through the same review page.
- **Rehearsal.** Run a routine once against a copy before it runs for real.
- **Cost per result.** What a merged change or a closed issue costs, per bot and model.
