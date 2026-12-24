# Servers are one pool

Decided by the owner on 2026-12-24. This is binding, and it replaces "One server for each workspace" in [deploy.md](deploy.md) as soon as it is built.

> A project cannot be tied to a server, and a server cannot be tied to a project. A project can use any server as needed.

## What a person sees

- **One list of servers.** Whoever adds a server gives it a name and nothing else. There is no "server for Gods" or "server for work" and no server of a project.
- **Work is spread by itself.** The parts of one quest run on several servers at the same time. The card says where, nobody has to choose.
- **When all are full, Ichor rents.** It makes a sandbox at Agent 37, uses it, lets it sleep and removes it, inside the limits of money that the owner has set.
- **A project may choose, but need not.** In its settings: "Any server" (the start), "Only these", or "Any but these". Rented sandboxes stand in the same list as one line.
- **A server may go away at any time.** What ran there goes on somewhere else.

## Closed-off areas stay

Projects share servers, never what is on them. On every server each workspace has its own **box**, made when the first work arrives:

| | In the box | Outside |
|---|---|---|
| Files | home, checkouts, attachments, logs, `/tmp` of this workspace | nothing of another box, nothing of the agent |
| Programs | only its own can be seen or stopped | the agent, the boxes of others |
| Network | the internet; its own ports, `127.0.0.1` is its own | ports of other boxes, the agent, the machine |
| Secrets | only those of this workspace, only while a turn needs them | the token of the agent, `env` of the machine |
| Sign-ins | the accounts of this workspace, or one that the owner shared with it | what the machine itself is signed in to, unless the owner allows it |
| Limits | processors, memory and disk, so that one project cannot starve another | |

The agent is one program for each machine and stands outside of all boxes. A box is made from one image with the tools, without root rights on the machine
(rootless container where there is one, else Bubblewrap with namespaces and a slice of systemd). A machine that can do neither works for one workspace at a
time and says so. A box without work for a week is removed after its unsaved work was kept.

## Placing the work

1. **Every task is placed by itself**, not the quest and not the workspace. Of the servers that the project allows, are connected, have the tools and an account that
   can be used, the one with the most free room wins: processors, memory, disk and running turns, measured, not promised. Tasks of one quest prefer different servers.
2. **Code travels, places do not.** What a task needs comes from the repository and the commits of the tasks before it, sent through Ichor. No task relies on a folder that
   only one server has. A folder is only a fast copy.
3. **Going on in the same place is a wish, not a rule.** A chat prefers the server that has its folder. When that one is gone, full or not allowed any more, the work is saved
   and goes on elsewhere, with everything that was not committed.
4. **A God lives nowhere.** Its files, memory and chat are at Ichor, and a server only has a copy. Each answer may come from another server.
5. **Full** means: no allowed server has room for the next task within a minute. Then a sandbox is rented, as many as there are waiting tasks and as the limits allow. If the
   limit of money is reached or none is allowed, the task waits, and the card says for what.
6. **The machine with the brain takes no work of a project**, never. This is not a setting.

## Order of building

Each step is landed and live before the next one, and nothing gets lost in between: a server that works for one workspace today keeps doing so until its boxes exist.

1. **Boxes** on every server, with the journey part `walls` on ONE shared server: two workspaces, neither sees anything of the other.
2. **No kinds of servers and no owner of a server.** Every server takes everything; the limits of today become "Any", "Only these", "Any but these" on the side of the project.
3. **Tasks spread** over all servers, code sent through Ichor, going on elsewhere when a server goes away in the middle.
4. **Renting** when full, with the reasons and the cost on the card.
5. **Gods without a home.**
6. **The live system:** one agent on each of gamma and delta (and alpha when the owner wants it) instead of a container for each workspace.
