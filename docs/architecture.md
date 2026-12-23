# Architecture

How Noe is built. What it does and when is in [the plan](plan.md).

This is the design of the rewrite. Until release R0 the live Noe is still the C# version in `src/`.

## Programs

| Program | Runs on | Does | Never does |
|---|---|---|---|
| `noe-brain` | alpha, in a container | pages, sign-in, placement, live updates, routines | run models, commands or file edits |
| `noe-agent --role bots` | beta | bot turns, bot repositories | worker turns |
| `noe-agent --role workers` | delta, gamma, Agent 37 | worker turns, project clones, worktrees, terminals | bot turns |

The brain refuses to start a turn itself. It has no code that starts a provider CLI.

## Packages

```text
workspace.blood
├── brain/     server, sessions, placement, pages
├── agent/     connection, provider adapters, Git, terminals
├── wire/      messages between brain and agent
├── store/     TerraScale client and @derive(store.Doc)
├── ui/        theme, parts, Markdown, HTML frames
└── journey/   the end-to-end test
```

`brain` does not depend on `agent`, and `agent` does not depend on `brain`.

## Live updates

A page opens one event stream and names what it shows, for example `thread:<id>`. A change is drawn once as HTML and sent to every page with that topic. After a reconnect the page receives its current state, not the missed steps.

A click is a normal request that returns nothing. Its result arrives through the stream, so two open windows always agree.

## Brain and agent

The agent opens two connections to the brain: a stream with commands, and requests with events.

- Every event has the turn, a number and the data. The agent writes it to a local file, sends it, and removes it after the brain confirms the number.
- The brain ignores numbers it already has. Sending twice is safe.
- A turn has one owner. Claiming it is a conditional write, and an agent that lost the turn stops.
- After a restart of the brain, agents reconnect and send what was not confirmed. The CLI keeps running meanwhile.

## Encryption

```text
browser ── HTTPS ── Caddy ── HTTP on this machine ── noe-brain ── HTTP on this machine ── Caddy ── HTTPS ── TerraScale
agent ── HTTP inside Tailscale's encryption ── noe-brain
```

Blood programs never open a TLS connection. They only listen on the machine itself or on the Tailscale address.

## Data

TerraScale holds everything that must survive. Bot files are in Git on beta. Project code is in Git on the workers. The brain has no database file.

A type with `@derive(store.Doc)` is a collection. The derive writes the fields, indexes and a typed client.
