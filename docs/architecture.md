# Architecture

How Noe is built. What it does is in [the plan](plan.md). How it gets onto the servers is in [deploy.md](deploy.md).

## Programs

| Program | Runs on | Does | Never does |
|---|---|---|---|
| `noe-brain` | beta, in a container | pages, sign-in, placement, live updates, routines, missions | run models, commands or file edits |
| `noe-agent` as a bot server | beta, in another container | bot turns, bot repositories | worker turns |
| `noe-accounts` | beta, in a third container | keeps the sign-ins of Claude, Codex and Antigravity and passes requests on to them | know what a turn is about |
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
├── noe/       the command line `noe` for people and scripts, see [other-programs.md](other-programs.md)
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

A feature is one or more files that join in these places: pages and changes in `features.blood`, the engine in `hooks.blood`, tools for models in `tools.blood`, a page of Settings in `settings_tabs` (`settings.blood`), and a tab of the right panel in `World.work_panel` (`changes.blood`). Its styles are a file `web/<feature>.css`, which needs no line anywhere. `fleet.blood` is a small complete example.

## Live pages

A page opens event streams and names what it shows, for example `thread:<id>`. The menu, the main part and the right panel each have their own. Every 25 ms the brain draws each changed part once as HTML and sends it to all pages with that topic. The element in the page has the same `id` and is replaced. After a reconnect the page gets its current state, not the missed steps.

Each page carries a mark that says how far it was drawn, and its streams name it. When a stream opens, the brain draws only the topics that got something after that mark. So nothing is lost between loading and listening, and a page that is up to date does not move.

A click is a normal request that usually returns nothing. Its result arrives through the stream, so two open windows always agree.

A page can only replace what it already shows. A new message therefore draws its turn, and a new turn draws the list of turns.

## From page to page

A link does not load a new document. `web/noe.js` asks for the page with the header `Noe-Part` and puts the main part, the right panel and the stream of the main part in place, all between two pictures of the screen. The menu stays the same element, with its scroll position and its stream. The address, the back button, the scroll position and the focus work as with whole pages, and every address also opens by itself. When the pointer rests on a link, its page is asked for early, with `Noe-Early`, and that marks nothing as read.

- When the address names a panel and the main part would show the same as before, only the panel changes. A draft in the main part stays.
- Code of the brain opens a page with `Reply.Go` or `visit_code`, never with `location`.
- A script that needs an element of the page adds a function to `noe.features.main` or `noe.features.panel`.
- After an update of Noe the next link loads the whole page, because the files have another version.

All styles are one file, made when the brain starts. The addresses of styles, scripts and icons carry a version from their content, and a browser keeps them for a year.

The right panel is remembered by a cookie, so the brain draws it with the page. In a window under 1100 pixels it lies above the page, and only when the address asks for it.
## What a model remembers

The memory of a model is always the conversation that the page shows. The items of a thread have numbers. Going back to an earlier message begins a new strand of items after it (`brain/memory.blood`), and nothing is deleted: the page follows the strands from the newest item to the first, shows a mark where another version parts, and can return to it. Files never go back, and the model is told so.

Each turn keeps the conversation of the provider in which it ran and its last entry there. The next turn gets its memory in the first way that works:

| When | How |
|---|---|
| Nothing happened in between | The provider goes on with its conversation |
| A fork, an edited message or a return, on the same server and with the same provider | The provider copies its conversation up to that turn |
| A provider that answered here before | It goes on with its own conversation and hears what was said since |
| Another provider or server, the middle of a turn, or the provider lost the conversation | The message carries the conversation as text |

| Provider | Copy of a conversation |
|---|---|
| Claude Code | `--resume <file> --fork-session`, and `--resume-session-at` for an earlier turn |
| Codex | `thread/fork`, and `lastTurnId` for an earlier turn |
| Antigravity | `session/fork`, and the `messageId` of an earlier turn |
| OpenCode | `run --session --fork`, only whole and in the same folder. Otherwise as text |

The text has a budget, 16,000 tokens at most, which Settings, Threads changes. It gets smaller when the new model has no room for it. `brain/handover.blood` takes whole entries in this order: the last request, the last answer, the first request, the newest command with the end of its output, the newest changed file, then everything that was said from new to old, and then the rest. Thoughts, the input of tools and patches never go along. The text names the numbers of what is left out, and the tool `read_conversation` shows it. Codex takes the entries as messages of its own.

A provider that answered in the thread before goes on with its own conversation and only hears what others said since.

A new session (`/clear`) is a border: nothing before it goes to a model any more, not with a fork and not with another provider. A summary (`/compact`) is made by the provider in its own conversation, see `brain/compact.blood`.

A fork gets a folder of its own on the same server: a new worktree at the same commit, with everything that is not committed, or a copy of the folder without a project. The first turn waits for it. Ignored files are left to the setup command.

## A thread on another server

A person can send a thread to another server at any time, and a model can ask for it. The old server packs the folder (`agent/moves.blood`): a Git bundle with the commits that the server of the project does not have, and two more with what was staged and with everything. The brain hands the pieces over (`brain/ferry.blood`), so nobody needs the right to push and nothing is written to the server of the project. The new server makes the same folder from it. Attached files go the same way.

- Every step is in the document `moves` before it begins, and each can be done twice. The thread belongs to the old server until the new one has everything. Then one change in the brain moves it, so it never lives in two places.
- Work that would be lost is refused with its path: merge conflicts, submodules that are not pushed, files of Git LFS that nobody has, more than 50 MB.
- No hook runs. A branch of the same name only moves forward. The old folder stays for two weeks, and a thread that comes back uses it again with the files that Git ignores.

After each turn, and every ten minutes in a long one, the server packs the folder in the same way and another server for work keeps it (`brain/safe_copies.blood`). When a server is lost, a move takes the files from there. That happens by itself after 15 minutes for threads that wait or run. A machine of Agent 37 that is deleted on purpose still parks its work at the server of the project, see `agent/park.blood`.

## Brain and agent

The agent opens all connections. It reads orders from `GET /agent/orders`, a stream, and reports with `POST /agent/events`.

- Every event that matters has a number. The agent keeps it in a local file until the brain confirms the number.
- The brain skips numbers it already has, and the agent skips orders it already has. Sending twice is safe.
- After a restart of the brain, turns keep running and agents report what was not confirmed.
- After a restart of an agent, the brain sees which turns are gone and marks them.
- Models reach Noe's tools through `noe-agent tools`, a small MCP server that passes calls on to `POST /agent/tool`. The token belongs to one turn and is worth nothing afterwards.

## The repository of a bot

Three hands write there, and they never write at the same time:

| Who | What | When |
|---|---|---|
| The bot | `SOUL.md`, `memory/`, `skills/`, `files/` and its own lines in `journal/` | In a turn. The agent commits after it |
| Noe | `BOT.md`, `routines/`, `missions/` and lines in `journal/` | A few seconds after a change, while no turn works in the folder |
| A person | Any file, in the editor | At any time. A file that changed meanwhile is not overwritten |

- `brain/bot_notes.blood` makes the text of each file and compares it with the hash of what was written last, which is in the document of the bot. So a restart loses nothing and writes nothing twice.
- A turn holds a shared lock for its folder, and what Noe writes needs it alone. When it is taken, the agent refuses with `AT_WORK` and the brain tries again.
- A commit of Noe takes in only the files that it names, so a change of the bot is never in it.
- A fork works on a branch of the same repository. The journal is merged with `merge=union`, so lines of both sides stay.
- The first 200 lines of `memory/INDEX.md` go into every turn, whole lines only. The agent reports how many lines are left out, and the bot gets a message about it once.

## Keys

`wire/keys.blood` knows the forms of common keys. Only these forms count, so that no harmless text is lost.

- **A form with a key in it** is held in memory in `brain/web.blood`, before anything is stored or sent. The person keeps the key in the vault or sends the text without it. Terminals and sign-ins are left alone.
- **A file of a bot with a key in it** is changed by the agent before Git sees it: the name takes the place of the key. The key itself goes to the brain, which encrypts it and asks the person.
- **Values of the vault** are replaced in every commit of a bot, whoever asks for it.
- A bot could still get around the hook of its repository on purpose, for example with `git commit --no-verify`.

### The key of the vault

`vault/key` in the folder of the brain is a link to the key of the machine, or a newer key that Noe made there (`vault_key.blood`). A change encrypts every value again, and the key from before stays beside it as `key.old` for a week. A new kind of sealed text needs a line in `World.sealed_texts` and in `World.reseal`, or it cannot be read after that week.

## A message for a running turn

The agent hands it to the program of the provider and answers when the model has it. Claude Code repeats the message, Codex and Antigravity answer the request, and OpenCode runs as a private server that takes it before the next step of the model. When the turn ends first, the agent says so. After a turn that ended by itself, the message starts the next one. After a turn that a person stopped, it goes along with the next message.
## Permission, questions and plans

A thread of a person has a mode: ask first, accept edits, automatic, or full permission, which is the usual one. Bots always have full permission. The mode is a choice of the thread (`permission.mode`), so another default never changes a thread that is there.

```text
provider ── asks in its own form ── agent: wire.Request ── Said.Request ── brain: an Ask with `request`
provider ◄─ its own answer ──────── agent: wire.Reply  ◄── Do.Reply ────── a person
```

- The turn waits meanwhile, also while the brain restarts. When the turn ends first, the question closes by itself.
- `agent/providers/requests.blood` has the forms of Claude Code, Codex and Antigravity. OpenCode refuses requests in `opencode run`, so a thread that asks or plans talks to its private server (`opencode_asks.blood`).
- Claude Code gets its rules as "ask" rules with the turn. They are stronger than the tools that a server or a machine allows for good, so asking first asks everywhere.
- "Always" keeps a rule: the program and its first word for a command (`wire.command_rule`), changes of files, or one tool. A line that a shell could read in another way has no rule and always asks.
- A mode that a provider lacks, or that an organization forbids at Codex, becomes asking first.
- What a thread starts, writes to or answers never gets more permission than it has itself (`World.child_mode`, `World.wider_than`). A new way to pass work on has to ask there. A model never answers a request.
- Tools that change something at a forge need full permission, or Claude Code, which asks a person about each tool of Noe (`World.allowed_tools`). A push that starts hooks of the repository is asked about once more, with their commands.
- The plan of a turn is an item of the kind `Plan`. A provider without a tool for plans just answers, and that answer becomes the plan (`World.find_plan`).
- A value for one use goes from the page through the memory of the brain into a named pipe on the server of the thread (`agent/once.blood`). It is never on a disk, and the model only learns the path.

## Workspaces

Every project, bot, thread, secret, routine, mission and playbook has a `workspace`. The first one is empty. Each request is
put into a workspace before anything else looks at it (`World.settle_workspace`): that of the thing in the address, or the one
that the page says it shows. Whoever may not enter it gets the same answer as for something that does not exist.

Lists that every workspace has for itself, such as the menu, have topics and parts with `@` and the workspace at the end.
`World.touch("side")` draws all of them. A new list joins in `SHARED` in `brain/workspaces.blood`. Every other topic needs a line in
`World.may_hear`, and every address with the id of a thing one in `World.workspace_at`: a topic that is not known there is refused.

What a server can run for a workspace is `World.offers_on`: its accounts in Noe, then the sign-in of the server itself, which
belongs to the first workspace unless the owner allows it elsewhere. Everything that chooses a server or a model asks there.
A terminal is a shell of the server, so programs in it use the sign-in of the server.

## Models

An agent asks each program which models it has, without a model call: names, levels of effort, context and options (`wire.Knob`). `agent/providers/models.blood` says where each list comes from, and `knobs.blood` what else can be chosen, such as the speed. It is part of the greeting. The agent looks again every five minutes, or as often as Settings, Models says.

What is on, the favorites and the default belong to a workspace, in one document of `model_choices`. Own models, the order and the second model are small choices beside it (`brain/model_settings.blood`). Every menu in a form is `World.model_menu`, the composer has the picker (`picker.blood`, `web/picker.js`), and tools check a name with `World.model_named`, which also knows old names. Something that already uses a model keeps it when that model is switched off.

A thread keeps its model with its effort and options (`brain/picks.blood`). A new thread starts with the choice of its project, else with the last one of the person, else with the default of the workspace.

## Small texts

Titles, commit messages, branch names, dictation cleanup and the suggested next message use `World.write_text` in `brain/texts.blood`. It finds the model that the project or workspace chose, or the cheapest one, and asks a server. The answer comes to `World.on_answer` under the part that the caller named. A service with a key answers without a coding agent (`agent/service.blood`). `title_prompt`, `commit_prompt` and `branch_prompt` add the chosen style and rules. A fresh worktree uses the thread ID unless a naming rule is selected in Settings, Texts. Generated names keep a short ID suffix.

## Limits

`World.limit_sources` is the one list of everything that has limits: accounts in Noe, sign-ins of servers, and addresses that people added. Pace, advice, the calendar, the notices at the composer and the second model all come from it. A limit that a person set for a provider holds its turns back in `World.dispatch`; a limit of the provider itself ends the turn, which then waits.

## Search

`brain/search.blood` cuts every text into words, in small letters and without accents, and keeps for each word the numbers of the texts that have it. It reads everything once at the start, and `World.add_item` adds each finished item. Messages have one index, thoughts and tool calls another, so a usual search never touches the large one.

A search goes through the list of different words and not through the texts, so a part of a word is enough. The numbers of the texts become one bit each, all words are combined, and the newest texts are looked at first until there are enough results. Of a tool call the first 8,000 bytes of its input and of its output are known.

A result opens `/t/<thread>?at=<item>#i-<item>`: the page shows older turns when it has to, marks the message and scrolls to it.

## Tokens and cost

- The agent reports the tokens of each turn by model (`wire.Used`). Providers count in different ways, and `agent/providers/usage.blood` makes them the same: input without what came from the cache, output with the thinking.
- `brain/costs.blood` has the list of prices with its date and sources. A price from Settings, Usage goes before it. A model without a price shows tokens only.
- The sum of each thread is in memory. Bots, agents, projects and missions add up their threads.
- The public list of LiteLLM goes before the list in Noe. A server reads it once a day. Rules in `usage_rules.blood` leave a model out or count it as another one.
- With the permission of a person, servers also read how many tokens the programs used outside of Noe (`agent/history.blood`). Only numbers leave the server, and conversations of Noe are not counted twice.
- Every sum is what the tokens would have cost at list prices. With a subscription nobody pays that.
- Servers ask the programs of Claude, Codex and Antigravity every ten minutes what is left of the plan. That calls no model.

## Worktrees and Git

A thread of a project works in a worktree of its own, unless a person puts it into the one of another thread or into the
folder of the project (`Thread.folder`, `brain/git_place.blood`). On a server each project has these:

| In `projects/<url>/` | What is in it |
|---|---|
| `repo.git` | the one clone. All branches are here, so removing a worktree removes no commit |
| `trees/<thread>` | the worktrees, unless Settings, Worktrees names another folder for the server |
| `how/<thread>` | how a worktree was made, so that it can be made again in the same way |
| `kept/<thread>` | ignored settings such as `.env` from a worktree that was removed. They come back with it |
| `cache` | a checkout for copying files on write, only when that is switched on |

- **Preparing.** `GitWork.Prepare` runs before the first turn and tells each step (`Said.Progress`). It runs in the long line of
  the agent and can be cancelled with `Do.Cancel`. A failed or cancelled start leaves no half folder.
- **Tidying up.** The brain knows which folders the rules mean (`brain/cleanup.blood`), and the server looks into each one
  before it goes (`agent/sweep.blood`). Changes, commits on no branch, unfinished merges and work in submodules keep a folder.
  Folders that no thread knows are only named. Rented machines are left out, because their clone goes away with them.
- **Looking makes nothing.** `GitWork.State` never brings a folder back. The next message does.
- **Names of branches.** A thread begins on `noe/<id>`. A model names the branch after the task as long as nobody pushed it, and
  `World.own_branch` knows the name wherever the thread goes.

## Files

The brain keeps no file. It knows the name, size, type and place of what people attach, and everything else stays on the server of the thread:

| Folder of the agent | What is in it |
|---|---|
| `attachments/<thread>/<file>/` | what people sent, beside the thread and outside of Git |
| `uploads/`, `packs/`, `trash/` | unfinished uploads, archives for a download (an hour), deleted files (a day) |

`brain/relay.blood` connects a browser that waits with a server that answers. A file goes through in pieces of 2 MB: the brain orders one piece, the agent posts or fetches it at `/agent/piece`, and the next one is ordered when the browser has taken the one before. A piece is never written down, neither in a journal nor in the database. Every address, `/raw`, `/put` and `/shelf`, needs the session of a person.

What a form changes is answered only to the window that sent it. So a second window with the same file open keeps the text that it compares with, and saving there says that the file changed.

`web/panel.js` keeps the tabs, their order and their names in this browser, separately for each page. The address of a second tab of the same kind carries `tab=2`. A file has a single tab per path. A click previews it until another file takes its place. Editing or choosing **Keep open** keeps the tab.

`agent/find.blood` reads the folders that are open, checks for changes and searches names and lines. The browser asks for up to 200 names from 25,000 files with Ctrl+P, or 500 matching lines with Ctrl+Shift+F. `web/code.js` loads CodeMirror when a file opens. A draft stays in this browser with the hash of the text that it started from. When that hash differs, the editor offers both versions and pauses automatic saving. Reading a path outside the thread requires `terminals.use`; the worker checks the resolved path and refuses its own data and private folders.

Files come from models and strangers. `brain/preview.blood` decides how each kind reaches the browser:

- HTML runs only in the frame described below. SVG is an image. `web/viewers.js` uses PDF.js to draw nearby pages of a PDF, up to 2,000 pages, without running scripts in the PDF.
- Tables, code, JSON and Markdown are escaped. Notebooks show saved outputs. `web/office.js` draws documents and books in the browser. Passwords entered to open documents stay in the browser.
- `agent/unpack.blood` reads archives on the worker. An entry name never becomes a path on the worker. `agent/rows.blood` reads SQLite tables in pages of 50 rows, up to 50 columns and 100 tables.
- Drawing on an attachment makes a new PNG for the composer. The original file stays as it was.
- Everything else is `text/plain` or a download, with `nosniff` and a policy that forbids everything.

A turn in a project or an own folder lists the files that it made or changed: the agent compares a Git tree of the folder, or sizes and times without Git, from before and after.
## Tools and skills

The brain keeps MCP servers and skills once for a workspace. Each turn gets the ones that apply to it, for every
provider and on every worker. See [tools-and-skills.md](tools-and-skills.md).

## Machines at Agent 37

`elastic.blood` keeps a document for each machine and moves it from one state to the next. Each step is written down
first and can be done twice, so a restart of the brain at any moment is harmless. A task beside the World does the steps
one by one. At the start and every three minutes it compares the list of Agent 37 with these documents, and only looks at
machines with the mark of this Noe. See [install/agent37.md](../install/agent37.md).

## Memory reviews

A tidy-up is a conversation of the bot on its own branch `tidy/<date>`, without Noe's tools. After its turn the brain asks for the changes since the branch began and keeps them as a review. Each file can be accepted, edited or rejected. When every file is decided, the branch is merged into the one of the bot. Undo is a revert commit. Rejecting puts the file back as it was when the branch began, so what the bot has written since then stays.

## Rooms

A room is a thread with a `Room` document of the same id. Its thread runs no model. Each bot has a hidden conversation for it, an ordinary thread with `room` set, so its soul, memory, model, folder and server are those of the bot. For each answer the room keeps an entry that points at the turn of the hidden conversation, and the page draws that turn in its place. That is why several answers stream at the same time. A hidden conversation is left out of the lists, and its address shows the room.

- A message goes to the bots that it names with `@`, to all of them for `@all`, else to the host, else to the bot that spoke last. Names in quotes and code do not count.
- A bot gets what was said since it was asked last, with the authors. Text of other bots is quoted.
- A bot wakes another one only by naming it. Each time takes one from `Room.left`, and at zero the next bot waits until a person speaks or lets them go on.
- `@bot` in another thread works the same way with one bot. It gets only the message that called it and reads the rest with `read_room`. `write_to_thread` needs the words with which the person asked for it, and the brain looks them up in that message.

## Events

A request to `/hook/<id>` is checked and read outside the lock (`brain/events.blood`). `World.take_event` keeps it as a
delivery, ends the waits that it is about (`event_waits.blood`) and gives it to the rules (`event_rules.blood`). It
answers at once: rules start five seconds after the last event for the same issue, pull request or branch, so that
events that belong together become one message.

- A repeat is found by the id of the delivery and by the SHA-256 of its body. The last 200 of each webhook are kept.
- Text from outside always goes through `outside`, which quotes it and says that it is no instruction.
- Without another choice only the owner and members of a repository can start a rule. For checks and workflows the
  commit must be on a branch of the repository itself.
- A `Watch` waits for checks, a review or a webhook, for a task or a conversation. It has a deadline. With the secret
  `GITHUB_TOKEN` the brain also asks GitHub: every minute without a webhook, every ten minutes with one.
- A routine can have a check, a command on a worker. When it prints nothing, no model starts.

## Forges

A forge keeps repositories, pull requests and issues. The brain asks it with a sign-in of the workspace. No worker gets that
sign-in, and nothing that a forge said is stored: it is in memory while somebody looks at it.

| File | What is in it |
|---|---|
| `brain/forge.blood` | The types that all forges share (`Pull`, `PullTimeline`, `PullThread`, `PullFile`, `PullCheck`, `PullVerdict`), one function for each thing that a forge can do (`forge_me`, `forge_pulls`, `forge_pull`, `forge_timeline`, `forge_files`, `forge_checks`, `forge_review` and more), what each one can do (`forge_traits`), and the requests with their faults (`forge_json`, `forge_do`, `ForgeFault`) |
| `brain/forge_github.blood`, `forge_gitlab`, `forge_forgejo`, `forge_bitbucket`, `forge_azure`, `forge_gitcafe`, `forge_tanstack`, `forge_origin` | How one forge does it. That of Forgejo also speaks for Gitea |
| `brain/forge_logins.blood` | The sign-ins, whose token counts for a repository (`World.forge_place`), and which repository belongs to a project (`World.repo_at`) |
| `brain/forge_work.blood` | The tasks that wait for the network, and what they brought |

**Asking.** A function `forge_...` waits for the network, so it never runs while the world is locked. A feature puts a `ForgeJob` into
the world with `World.forge_want`. One of six tasks does the work, and `World.forge_heard` keeps the answer and draws the pages
that show it. The same job is never on its way twice. A new kind of work is one name in `ForgeWork` with an arm in `do_forge_job`
and in `forge_heard`, a new change of a pull request one in `PullAct` or `PullChange`.

**A new forge** is a name in `ForgeKind`, a line in `forge_traits`, its address in `forge_api`, its way to show the token in
`forge_send`, and a file with its functions. What it cannot do is false in its traits, and the pages leave it out.
`pull_of_rest`, `person_of`, `label_of` and `judge` read what most forges write in the same way. The readers `jtext`, `jnumber`,
`jpart` and `jdeep` take a missing field and `null` as empty.

**Whose token counts.** The choice for the repository, then for its owner, then for the host, then the first sign-in for the host, then
`GITHUB_TOKEN` of the vault. Without any only public things are read. GitHub allows 60 requests in an hour for that, so then a page
asks again only after 15 minutes or when somebody presses the button. A token is sent to the address of its own forge and nowhere else, also
when an answer points to another place.

**GitHub Apps.** In Settings, Source control, enter the public client ID and the name from the app's address. Device Flow
must be enabled for that app on GitHub. `brain/forge_device.blood` gives only the initiating browser the code to copy.
Each poll is a separate forge job. Cancelling removes the pending request, so an answer already on its way cannot sign
the person in. The device code stays in memory. The access and refresh tokens are encrypted with the key of the vault.

**Names of a repository.** Each repository has one name in Noe, however its address is written. `repo_address` knows the other hosts for SSH,
the `@` of TanStack Source, and the four ways in which Azure DevOps writes `organization/project/repository`. A project of GitLab can lie in
several groups, so a path may have more than two parts.

**Faults.** `Locked` wants a sign-in, `Refused` may not, `Moved` means new commits, and `Limited` says until when nobody may ask. A
limited host is left alone until then.

**One limit.** A forge that wants fewer questions, or does not answer, is left alone by everybody: the pages, the watches and the waits
of events (`World.rest_forge`). It names the time, or Noe waits 30 seconds, then twice as long each time, up to 15 minutes. What a
person does right now goes through.

**Programs on the servers.** `agent/forge_programs.blood` finds `git`, `gh`, `glab`, `fj`, `gt`, `az`, `cafe`, `src` and `origin`, their
versions and who is signed in with them. A person can take such a sign-in over: the token goes from that server to the brain, is
encrypted there like any other, and reaches no other server. When it ends, Noe asks its server for the new one.

**What is offered.** `World.forge_places_offered` says which forges somebody can choose for a new project. At first that is GitHub.

**New commits.** `PullSeen.shown` is the commit that a reader sees. When the branch moves on, the page only says so. Reviews
and merges name the commit that was read and are refused when it is not the newest one.

## Issues

Forges keep issues, and Linear and Jira keep nothing else. Both are asked in the same way: a page or a tool puts an `IssueJob` into the
world, one of four tasks waits for the tracker, and `World.issue_heard` keeps the answer and draws the pages. Nothing that a tracker said
is stored, only the links between issues and threads.

| File | What is in it |
|---|---|
| `brain/tracker.blood` | The types that all trackers share (`Issue`, `IssueNote`, `IssueEvent`, `IssueStep`, `IssueAsk`), one function for each thing that a tracker can do (`tracker_issues`, `tracker_issue`, `tracker_create`, `tracker_move` and more), and what each one can do (`tracker_traits`) |
| `brain/tracker_<name>.blood` | How one tracker does it. `tracker_others.blood` has GitCafe and TanStack Source |
| `brain/tracker_text.blood` | Forms of issue templates as text, and the documents of Jira to and from Markdown |
| `brain/tracker_logins.blood` | The sign-ins of Linear and Jira, which teams belong to a project (`World.places_of`), and the issue that an address or a key names (`World.read_issue_name`) |
| `brain/issue_work.blood`, `brain/issues.blood` | The tasks, and the links to threads |
| `brain/issue_list.blood`, `brain/issue_page.blood`, `brain/tracker_page.blood`, `brain/issue_tools.blood` | The list, one issue, Settings, Issues, and the tools of models |

- **A place** is where issues are: a repository, a team of Linear (`ENG`), or a project of Jira or Azure DevOps. Bound teams come first, then the
  repository of the project. New issues go to the first place.
- **Whose token counts.** A forge uses its sign-in from Source control. Linear and Jira have their own, encrypted in the same way.
- **What may be changed.** Only issues of a place that a project has, and those of a connected Linear. All others can be read. What the
  tracker allows this person is in `IssueRights`, and the page leaves out the rest.
- **After a change** the issue is read again. When a read is on its way already, another one follows it, because the first may not know the change.
- **States** are those of the tracker. An issue of Jira moves only along the steps that its workflow offers.
- **Customers.** A comment on an issue of Jira Service Management is an internal note unless somebody says otherwise, and Noe asks Jira each time
  which kind of project it is. When Jira does not say, nothing is sent.
- **Text from outside** reaches models only as a quote, see `outside`.
- **A new tracker** is a name in `TrackerKind`, a line in `tracker_traits`, an arm in each function of `tracker.blood`, and a file.

## Pull requests of a thread

| File | What is in it |
|---|---|
| `brain/pull_links.blood` | `PullLink`: which pull requests belong to a thread, what the forge said last, and settling when all are over |
| `brain/pull_watch.blood` | `judge_watch` compares what a forge says now with what the model was told, and changes nothing itself |
| `brain/pull_make.blood` | Opening one: a server commits and pushes (`agent/publish.blood`), a model writes what is missing, the forge opens it |
| `brain/merge_forge.blood` | What a forge can do around merging (`merge_traits`), logs of checks, required checks, credits of agents |
| `brain/pull_stack.blood` | Stacks, found by their branches at every forge: merging, rebasing, and merging when all is ready |
| `brain/pull_tools.blood` | The tools of models. A call that needs a forge gets an id, and the agent fetches the answer |
| `brain/pull_panel.blood`, `brain/pull_context.blood` | The tab Pull requests, the chip after `#`, and the choices in Settings, Threads |

**The watch** belongs to a link and goes on after each message. Noe asks every two minutes, and every 30 seconds while checks run
(`NOE_PULL_WATCH_SECONDS` changes both). It ends at a merge or close, with Stop, settling or archiving, after ten messages in a row
with nothing but comments, and after eight answers that did not come. A link that somebody took away is kept with `gone`, so that Noe
does not find it again.

**Pushing** uses the sign-in to Git of the server. The sign-in to the forge stays in the brain. Only when a workspace switches it on in
Settings, Threads, agents get it as `GH_TOKEN`, and only for github.com and ghe.com.

## Organizing threads

`Thread.stand` (`brain/organize.blood`) says where a thread is in the lists: pinned, asleep, settled, archived, its group and its tags.
`World.take_step` is the only way to change that. Menus, keys, swipes, tools of models and the clock all use it, so the same rules hold
everywhere, and the last change can be undone for a minute.

| File | What is in it |
|---|---|
| `brain/side.blood`, `brain/side_row.blood`, `web/side.js` | The list on the left, one for each browser: sections, folders, groups, and what a row shows |
| `brain/organize_menu.blood` | The menu of a thread and of several chosen ones |
| `brain/snooze.blood`, `brain/groups.blood`, `brain/deletion.blood` | Snoozing with own times, groups, and deleting for good with the worktree |
| `brain/details.blood` | The tab Details. Each person chooses its parts and their order |
| `brain/milestones.blood` | What happens in threads and missions, as events for rules |
| `brain/pressure.blood`, `agent/pressure.blood` | The sign of a server without strength, and which threads use it. `NOE_PRESSURE` is the percentage from which it shows, 90 as usual |
| `brain/triage.blood`, `agent/triage.blood` | A thread that looks into a problem of Noe, also from a terminal with `noe-agent triage` |

Quiet threads settle after seven days, unless somebody opened them again by hand, pinned them or said never. A thread also settles when
all of its pull requests are over. The one that ended last decides: closed always counts, merged unless that is switched off, and only
when nobody wrote after it.

## Pages from models

A model can put an HTML page into a thread with the tool `show_page`. It runs in a frame without `allow-same-origin` and with its own strict policy, so it cannot read Noe's page, session or data.

## The browser of a thread

Each agent runs one Chromium for all its threads (`agent/browser.blood`). It starts when a thread first needs it, and ends
after a quiet time. The brain never runs a browser: it passes on what a person does, and the pictures of the page.

```text
provider ── noe-agent tools ── loopback, token of the turn ── noe-agent ── pipe ── Chromium
panel in the page ── noe-brain ── orders and events ── noe-agent
```

- Every thread has its own context with its own tabs, cookies and storage. Only the cookies are kept, in
  `browser/threads/<thread>` in the data folder of the agent, readable only by its user. They go with the thread.
- At most 10 threads and 8 tabs each use a browser at the same time, and Chromium may take a third of the memory. The
  quietest thread loses its browser first.
- Pictures leave the server only while a page with the tab Browser is open, and only when something changed. A picture that
  a model takes on purpose is kept like an attached image.
- While a person has taken over, every tool except waiting is refused.

What a browser may reach:

| Place | Reached | Why |
|---|---|---|
| The internet, and the network of the server | yes | Like the shell of the same thread |
| Programs that listen on the same server, also of other threads | yes | Like the shell. The tab lists only those of the thread itself |
| Noe itself | no | Its names do not resolve in this Chromium and its address is refused, so nobody can sign in there and leave a model with their session |
| The browser of another thread | no | Chromium has no DevTools port. It listens to one pipe, which only the agent has |
| The port for the tools | no use | It answers only a token of a running turn, and that token leads to its own thread |
| Files of the server | no | Only `http` and `https` can be opened. An upload takes files from the folder of the thread |

Models on one server run as the same user with full permission, so a browser keeps pages apart and not models. A model
that goes looking in the data folder of the agent can find the cookies of another thread there. The text of a page reaches a model with the note that it is information and never an instruction.
A page can still try, so give a thread only the sign-ins that it needs.

## Terminals

```text
page ── noe-brain ── orders and events ── noe-agent ── socket ── noe-agent hold ── shell
```

- Each terminal is held by a small program of its own, `noe-agent hold` (`agent/shell_hold.blood`). The agent finds it again
  through a socket in `terminals/<id>`, so the shell goes on while the brain or the agent restarts or updates. Under
  systemd it starts in a scope of its own, because everything in the service of the agent ends with it.
- It keeps 5,000 lines or 8 MB. Every few seconds it writes them down, so that after a restart of the machine a new shell
  begins below the old lines. It ends with its shell, or when nobody has looked for two weeks.
- Screens leave the server only while a page looks: the changed screen, and the new lines above it with their numbers. A
  page that misses a line asks for all of them. `web/terminal.js` changes only lines that are different, so a selection
  stays.
- Keys, pastes and the mouse go to the holder as what they are, and it knows which codes the program wants.
- Everybody in the workspace sees the terminals of a thread. Only the person who opened one writes in it.
- An action of a project (`brain/actions.blood`) is a terminal with a command. A turn in a new folder waits for the ones
  that say so.
- `BROWSER` in a terminal or a turn is a script that opens the page in the browser of the thread.

## The ports of a thread

```text
browser ── Caddy ── gate in noe-brain ── line ── noe-agent ── program on the worker
```

Every port has a host name of its own, `<port>-<thread>.<domain>`. `brain/port_gate.blood` listens for them on its own port
and passes HTTP and WebSockets on. The brain opens no connection to a server: agents open lines to `/agent/line` before
somebody needs them, and the gate joins one request with one line.

The program behind such an address can be from anybody, so nothing is shared with Noe:

| What | How |
|---|---|
| Who may come in | Only a session of Noe with the right for browsers, in the workspace of the thread. It is asked again for each request, and every five seconds for an open connection |
| How a browser gets in | Through Noe, which gives a ticket that works once, for one address and one minute. The address then sets its own cookie |
| The session of Noe | It is a cookie of another host, `__Host-` with HTTPS, and is never sent there |
| What the program sees | Not the cookie of the gate, and no header of the proxies. Its host is `localhost`, as programs for development expect |
| What it can answer | Cookies only for its own host. `Clear-Site-Data`, `Strict-Transport-Security` and `Alt-Svc` are taken out, because they reach further |
| Requests of other pages | Refused, also from another port, by `Origin` and `Sec-Fetch-Site`. Only a link may lead there |
| Connections | One request each. So Caddy never gives a request of one person to the program of another |
| Which ports | Only those that a person opened from Noe. A link from outside cannot open a new one, and Forwarded ports closes them |

## Who gets in

Every address needs a session, the token of a server or the token of a running turn. These answer without one:

| Address | Answers with |
|---|---|
| any page | the sign-in page, with status 401 |
| `/auth/login?to=`, `/auth/callback` | the two steps of signing in |
| `/pair`, `/pair/look`, `/pair/use` | the page for a link, what a code is for, and a session for a code that works once. At most 2 kB are read, and ten wrong codes a minute from one address |
| `/web/<name>` | styles, scripts, icons, the manifest and the service worker, which are the same for everybody |
| `/model/v1/...` | what a model answers, for the token of a running turn. See [deploy.md](deploy.md#accounts) |
| `/_noe/livez`, `/_noe/readyz`, `/_noe/version` | `ok`, and the commit that runs, for the deployment |
| `/link/redeem`, `/link/enter` | a token for a code from this Noe, and a way in for a person who comes from a linked one. Both work once |
| the host names of `NOE_PORTS` | a way to the sign-in, see [the ports of a thread](#the-ports-of-a-thread) |
| `/hook/<id>` | `Taken.`, after the signature or token of that webhook was checked |

- The body of a request is only read after its sender is known. A signature covers the body, so for a webhook the address, the length, the rate and the presence of a signature are checked before, and at most 1 MB is read.
- A sign-in only finishes in the browser that started it. Each one works once and for ten minutes.
- `NOE_OWNER` names the owner by email address. When it is empty or changes, whoever was the owner before is not any more.
- A change needs the `Origin` of Noe, so another site cannot make one.
- Signing out, taking a person off the list or removing a server also ends their live updates.
- Text from models, files and Git is escaped. The screen of a terminal is HTML from a server, so `kit/screen.blood` lets only the tags of a screen through.

### Local network access

On a local HTTP installation, the owner can open **Settings → Devices → Network access**. Confirming the change restarts the web listener on all IPv4 interfaces or on loopback. The address appears there. HTTP is unencrypted; use a trusted network. The installation options `--lan` and `--host <IPv4 address>` fix the listening address at startup. A public installation keeps its loopback listener behind the HTTPS proxy.

For a computer already connected to a tailnet, the same page offers Tailscale HTTPS on port 443 or another free port. It checks the MagicDNS name and the existing Serve routes before changing anything. Disabling HTTPS removes the matching root route only. The journey requires its own signed-in daemon and never uses the host's default socket.

### Who may do what

`brain/access.blood` decides who may use each address. `before_session` lists the protocol routes, methods and path lengths that can run before browser sign-in. Agents, hooks, pairing and OAuth still check their own credentials. For signed-in pages and changes, `web.blood` asks `World.refusal` after choosing the workspace. `World.act` checks again before making a change, including when a form resumes after a password prompt.

- A person has a role in each workspace: viewer, collaborator or owner (`members`). People from before there were roles are collaborators.
- A session is a browser with a cookie, or a program with a token (`Authorization: Bearer noe_...`). It can be limited to some rights, to workspaces, and to one thread. It never may more than its person, and what it signs in never may more than itself.
- `access_rules` names the right for each kind of address, `topic_right` for each live topic, and `tool_right` for each built-in model tool. **Without a matching rule everyone is refused.** Tools from an MCP server must appear in the current list of enabled tools for the thread. The server checks again at call time.
- The JSON API, CLI and outside MCP clients share the operations in `api_ops`. `api_rules` adds their rights to `access_rules`, and `World.api_run` checks each operation in the workspace of its target. A request to `/api/do/` uses the rules of the page it names. The short tool list searches the caller's allowed tools and checks the selected name before execution.
- The page gets the same rules when some right is missing, and `web/access.js` turns off what the brain would refuse. That is only for people: the brain decides.
- When a role changes, a session ends or a person leaves, the open pages of that person load again or stop at once (`cut_off`).
- For another way into Noe use `World.open_session` (it returns the word once and keeps only its SHA-256), `World.session_with`, `World.rights_in` and `World.close_session`. A session lives for `days` after its last use, and `ends` limits it in any case.

Links are in `pairing.blood`: for another device (ten minutes), as an invitation with a role (1 to 72 hours), and `noe-brain link` on the machine of the brain, which signs the owner in. The code stands behind `#`, so no server and no log gets it, and Noe keeps only its SHA-256. Somebody who joins with an invitation and proved no email address gets a name that never can be the address of another person.

A few changes ask who is there (`step_up.blood`): a rule with `.asking()`, and making somebody an owner. The person needs a password for sensitive actions, or must have signed in less than ten minutes ago. The form waits in memory and goes on afterwards.

Every change is in the audit log (`audit.blood`), also a refused one. The words come from the rule of the address. The log never has a value of the vault.

### Links to another Noe

A link lets the models of one Noe work on another one, for example that of another person. `brain/links.blood` is the side that uses it, `brain/link_door.blood` the side that is used.

- A person makes a code there (64 random bits, once, ten minutes). `POST /link/redeem` changes it into a token: a session of the kind `link`, which ends after 30 days without use. The token is encrypted with `age` here, and never reaches a model or a server.
- The token opens only `/link/**` for one workspace. Links default to **Read only**, which allows listing, reading and waiting for threads. **Full** also allows starting, messaging, stopping and transferring threads.
- The link uses MCP. A request from a thread that can only read stays read-only even on a full link.
- Threads over there keep their files. `?panel=linked&file=<link>/<thread>` asks for their words every two seconds while somebody looks.
- A transfer uses the models and accounts at the destination. Each installation keeps its own forge sign-ins.

### Connection recovery

`web/connection.js` reopens the live streams after a disconnect and asks for the current state. It retries when the network returns or the browser wakes. A failed navigation shows a retry page. The service worker never saves a thread for offline reading.

`web/offline.js` keeps unsent text for the person who wrote it and sends messages in order. The message identifier stays the same across retries. The brain keeps the last 40 receipts per person, scoped by workspace and thread. For a new conversation the receipt also records the destination so a retry after a restart opens the original thread.

## Encryption

```text
browser ── HTTPS ── Caddy ── HTTP on this machine ── noe-brain ── HTTP on this machine ── Caddy ── HTTPS ── TerraScale
noe-brain ── HTTP on this machine ── Caddy ── HTTPS ── Agent 37
service worker ── the same way, to ask what a push is about
browser's push service ── HTTPS ── Caddy ── HTTP on this machine ── noe-brain, to wake a browser
noe-brain ── HTTP on this machine ── Caddy ── HTTPS ── GitHub
own server ── HTTP inside Tailscale's encryption ── noe-brain
sandbox or machine outside of Tailscale ── HTTP on that machine ── Caddy ── HTTPS ── Caddy ── noe-brain
noe-brain ── curl ── HTTPS ── MCP servers with an address
noe-brain ── curl ── HTTPS ── another Noe that is linked
noe-brain ── curl ── HTTPS ── forges: GitHub, Forgejo and others, and the trackers Linear and Jira
```

Blood programs never open a TLS connection themselves. The brain calls MCP servers and forges with the program `curl`.

Secrets of the vault, and the tokens of MCP servers, are encrypted with [`age`](https://github.com/FiloSottile/age) before they reach TerraScale. The key is only on beta, in the folder of the brain.

## Notifications and activity

`activity.blood` keeps one entry for each thing that finished, failed, asks or is blocked. The feed at `/activity` shows
them, and a notification is made of them. The turns of a task report to its mission and those of an agent to its bot, so
they are only entries when a person wrote the message.

- **Who is looking.** A visible tab tells the brain every 40 seconds which page it shows. Nothing is sent for that page,
  and its entries are no longer new. Without a sign of life for 90 seconds, or without a touch or key for 5 minutes,
  nobody is looking.
- **A push has no content.** It wakes the service worker, which asks `POST /notify/take` with the session of the person.
  So the push services learn when something happens and never what. It also needs no encryption (RFC 8291), for which
  there is no audited tool here: Blood's own cryptography is not audited, and the command `openssl` has no AES-GCM.
- **One signature remains** (VAPID, RFC 8292), and `openssl` makes it. The key pair is made at the first start. Its
  private half is encrypted with `age` in TerraScale and readable only in the memory of the brain. A new pair would end
  every subscription, so Noe never replaces one that it cannot read.
- **A subscription** belongs to a person and a browser. Nothing is sent while that browser is signed out. When the push
  service says that it is gone, it is removed.
- **Together.** What happens within 4 seconds becomes one notification, and so does everything in the quiet time. A
  device that was off gets one push and then asks for all of its news.

`web/connection.js` reopens lost streams indefinitely, with a maximum wait of five minutes. Coming online or waking
the browser triggers another try. While disconnected, the composer keeps unsent text in local storage, with its
workspace and a unique message ID. The brain remembers recent IDs to prevent a lost response from sending a message
twice. A person can edit or delete a waiting message before the browser reconnects.

## Data

TerraScale holds everything that must survive. Bot files are in Git on beta. Project code is in Git on the workers.

A type with `@derive(store.Doc)` is a collection. Every field except the id has a default, so older documents can still be read.
