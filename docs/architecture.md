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

## Brain and agent

The agent opens all connections. It reads orders from `GET /agent/orders`, a stream, and reports with `POST /agent/events`.

- Every event that matters has a number. The agent keeps it in a local file until the brain confirms the number.
- The brain skips numbers it already has, and the agent skips orders it already has. Sending twice is safe.
- After a restart of the brain, turns keep running and agents report what was not confirmed.
- After a restart of an agent, the brain sees which turns are gone and marks them.
- Models reach Noe's tools through `noe-agent tools`, a small MCP server that passes calls on to `POST /agent/tool`. The token belongs to one turn and is worth nothing afterwards.

## Files

The brain keeps no file. It knows the name, size, type and place of what people attach, and everything else stays on the server of the thread:

| Folder of the agent | What is in it |
|---|---|
| `attachments/<thread>/<file>/` | what people sent, beside the thread and outside of Git |
| `uploads/`, `packs/`, `trash/` | unfinished uploads, archives for a download (an hour), deleted files (a day) |

`brain/relay.blood` connects a browser that waits with a server that answers. A file goes through in pieces of 2 MB: the brain orders one piece, the agent posts or fetches it at `/agent/piece`, and the next one is ordered when the browser has taken the one before. A piece is never written down, neither in a journal nor in the database. Every address, `/raw`, `/put` and `/shelf`, needs the session of a person.

What a form changes is answered only to the window that sent it. So a second window with the same file open keeps the text that it compares with, and saving there says that the file changed.

Files come from models and strangers. `brain/preview.blood` decides how each kind reaches the browser:

- HTML runs only in the frame described below. SVG is an image. A PDF is drawn by the viewer of the browser.
- Tables, code, JSON and Markdown are text and escaped.
- Everything else is `text/plain` or a download, with `nosniff` and a policy that forbids everything.

A turn in a project or an own folder lists the files that it made or changed: the agent compares a Git tree of the folder, or sizes and times without Git, from before and after.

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
