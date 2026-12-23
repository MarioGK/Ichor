# Architecture

How Noe is built. What it does is in [the plan](plan.md). How it gets onto the servers is in [deploy.md](deploy.md).

## Programs

| Program | Runs on | Does | Never does |
|---|---|---|---|
| `noe-brain` | beta, in a container | pages, sign-in, placement, live updates, routines, missions | run models, commands or file edits |
| `noe-agent` as a bot server | beta, in another container | bot turns, bot repositories | worker turns |
| `noe-agent` as a worker | delta, gamma, Agent 37 | worker turns, project clones, worktrees, terminals | bot turns |

The brain has no code that starts a provider CLI. The brain decides what a server runs: it knows each server by its token.

## Packages

```text
workspace.blood
├── wire/      messages between brain and agent
├── store/     TerraScale client, journal and @derive(store.Doc)
├── kit/       parts of pages, Markdown, patches, HTML frames, @derive(kit.Form) and @derive(kit.Args)
├── brain/     data, engine, features, pages
├── agent/     connection, provider adapters, folders, Git, terminals
├── journey/   the end-to-end test
└── web/       styles, Datastar and a little JavaScript
```

`brain` does not depend on `agent`, and `agent` does not depend on `brain`.

## The brain

Everything the brain knows is in memory, in one `World` behind one lock (`brain/world.blood`). There is one brain, so there is one writer and no conflict to solve.

A function that changes something leaves three things in the `World`:

1. **Changed documents.** Each one is first written to a journal on the disk of beta and then sent to TerraScale in batches. When TerraScale does not answer, Noe goes on, says so in the side list, and catches up later. When the brain stops in between, it sends the rest of the journal at the next start.
2. **Parts of pages to draw again**, by name, such as `head:<thread>` or `turn:<turn>`.
3. **Orders for agents.** They are repeated until the agent confirms them.

No function of the `World` waits for a network, a process or a model.

A feature is one or more files that join in four places: pages and changes in `features.blood`, the engine in `hooks.blood`, tools for models in `tools.blood`, and the side list in `shell.blood`. `fleet.blood` is a small complete example.

## Live pages

A page opens one event stream and names what it shows, for example `thread:<id>`. Every 25 ms the brain draws each changed part once as HTML and sends it to all pages with that topic. The element in the page has the same `id` and is replaced. After a reconnect the page gets its current state, not the missed steps.

A click is a normal request that usually returns nothing. Its result arrives through the stream, so two open windows always agree.

A page can only replace what it already shows. A new message therefore draws its turn, and a new turn draws the list of turns.

## What a model remembers

The memory of a model is always the conversation that the page shows. The items of a thread have numbers. Going back to an earlier message begins a new strand of items after it (`brain/memory.blood`), and nothing is deleted: the page follows the strands from the newest item to the first, shows a mark where another version parts, and can return to it. Files never go back, and the model is told so.

Each turn keeps the conversation of the provider in which it ran and its last entry there. The next turn gets its memory in the first way that works:

| When | How |
|---|---|
| Nothing happened in between | The provider goes on with its conversation |
| A fork, an edited message or a return, on the same server and with the same provider | The provider copies its conversation up to that turn |
| Another provider or server, the middle of a turn, or the provider lost the conversation | The message carries the conversation as text |

| Provider | Copy of a conversation |
|---|---|
| Claude Code | `--resume <file> --fork-session`, and `--resume-session-at` for an earlier turn |
| Codex | `thread/fork`, and `lastTurnId` for an earlier turn |
| Antigravity | `session/fork`, and the `messageId` of an earlier turn |
| OpenCode | `run --session --fork`, only whole and in the same folder. Otherwise as text |

The text is complete up to 100 kB (40 kB for OpenCode). After that tool calls are left out, then the middle, and a note says which messages are missing. The tool `read_conversation` shows them. A fresh memory gets at most 12 kB.

A fork gets a folder of its own on the same server: a new worktree at the same commit, with everything that is not committed, or a copy of the folder without a project. The first turn waits for it. Ignored files are left to the setup command.

A thread leaves its server when the server was removed, or when a person says so while it does not answer.

## Brain and agent

The agent opens all connections. It reads orders from `GET /agent/orders`, a stream, and reports with `POST /agent/events`.

- Every event that matters has a number. The agent keeps it in a local file until the brain confirms the number.
- The brain skips numbers it already has, and the agent skips orders it already has. Sending twice is safe.
- After a restart of the brain, turns keep running and agents report what was not confirmed.
- After a restart of an agent, the brain sees which turns are gone and marks them.
- Models reach Noe's tools through `noe-agent tools`, a small MCP server that passes calls on to `POST /agent/tool`. The token belongs to one turn and is worth nothing afterwards.

## Memory reviews

A tidy-up is a conversation of the bot on its own branch `tidy/<date>`, without Noe's tools. After its turn the brain asks for the changes since the branch began and keeps them as a review. Each file can be accepted, edited or rejected. When every file is decided, the branch is merged into the one of the bot. Undo is a revert commit. Rejecting puts the file back as it was when the branch began, so what the bot has written since then stays.

## Pages from models

A model can put an HTML page into a thread with the tool `show_page`. It runs in a frame without `allow-same-origin` and with its own strict policy, so it cannot read Noe's page, session or data.

## Who gets in

Every address needs a session, the token of a server or the token of a running turn. These answer without one:

| Address | Answers with |
|---|---|
| any page | the sign-in page, with status 401 |
| `/auth/login`, `/auth/callback` | the two steps of signing in |
| `/web/<name>` | styles, scripts and icons of the page, which are the same for everybody |
| `/_noe/livez`, `/_noe/readyz`, `/_noe/version` | `ok`, and the commit that runs, for the deployment |

- The body of a request is only read after its sender is known.
- A sign-in only finishes in the browser that started it. Each one works once and for ten minutes.
- `NOE_OWNER` names the owner by email address. When it is empty or changes, whoever was the owner before is not any more.
- A change needs the `Origin` of Noe, so another site cannot make one.
- Signing out, taking a person off the list or removing a server also ends their live updates.
- Text from models, files and Git is escaped. The screen of a terminal is HTML from a server, so `kit/screen.blood` lets only the tags of a screen through.

## Encryption

```text
browser ── HTTPS ── Caddy ── HTTP on this machine ── noe-brain ── HTTP on this machine ── Caddy ── HTTPS ── TerraScale
own server ── HTTP inside Tailscale's encryption ── noe-brain
sandbox ── HTTP on that machine ── Caddy ── HTTPS ── Caddy ── noe-brain
```

Blood programs never open a TLS connection themselves.

Secrets of the vault are encrypted with [`age`](https://github.com/FiloSottile/age) before they reach TerraScale. The key is only on beta, in the folder of the brain.

## Data

TerraScale holds everything that must survive. Bot files are in Git on beta. Project code is in Git on the workers.

A type with `@derive(store.Doc)` is a collection. Every field except the id has a default, so older documents can still be read.
