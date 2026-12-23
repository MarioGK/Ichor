# What T3 Code and Orca have that Noe still lacks

This comparison covers T3 Code [`97fe394`](https://github.com/pingdotgg/t3code/commit/97fe3948ddd0131c37abc6635d200630d41afdba), Orca [`1370853`](https://github.com/stablyai/orca/commit/1370853a45e615df07ebed15e7f3a86847ddf3bc) and Noe in Blood at `38ba52fb`.

Each remaining row is open. **Noe today** names the part you can use, or **none** if there is no reachable implementation. **Built** lists features with a working path from a page or model tool to a handler. The 2026-12-23 review traced the Blood code and [journey steps](../journey/) without running the products.

**Release** keeps the [plan](plan.md) labels. *Later* is unscheduled. *No* records a decision against the feature.

## Bots

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Name, purpose, soul | Who the bot is, editable by you and by the bot | Orca | owner edits all three, bot edits soul | R2 |
| First conversation | Asks for one real task, does a part, writes its own soul | Orca | writes soul and index, asks setup questions | R2 |
| Picture | Avatar, uploaded or generated | Orca | none | R2 |
| `@bot` in any thread | Brings a bot into a conversation | Orca | none | R5 |
| Group rooms | Several bots and you in one thread | Orca | none | R5 |
| Look around | A scheduled read-only run suggests next work | Orca | scheduled prompts without read-only mode | R5 |
| Templates | 24 ready-made bots | Orca | none | R5 |
| Bot proposes a new bot | You press Create | Orca | none | R5 |
| Folders for bots | Icons, order, count of open questions | Orca | flat list, questions on bot pages | Later |
| Share or export a bot | A package with secrets removed | Orca | none | Later |
| Import from other bot apps | OpenClaw, Hermes, OpenBot | Orca | none | Later |
| Remote group members | A bot on somebody else's server answers | Orca | none | Later |
| Permission modes and remembered approvals | Ask before risky actions | both | full permission only | No: bots always have full permission |

## Missions, tasks and items

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Waiting with a reason | CI, review, deployment, time, other task | Orca | time, quota, mission and task dependencies | R3 |
| Comments, files and links on a task | Threads, commits, pull requests with live state | Orca | worker and check threads, evidence links | R3 |
| Snooze, stale, search, bulk | Keeps the list short | Orca | timed waits on individual tasks | R3 |
| Several questions in one request | Answer all from one card | Orca | separate cards and answers per question | R3 |
| Workflows with branches and resume | Durable multi-step runs | T3 | parallel dependencies and resume, no conditional branches | R3 |
| "Tell me when" | A wait with a deadline that wakes the bot | Orca | timed rechecks or mission end, no event deadline | R3 |

## Threads

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Generated titles | A small model names the thread | both | first prompt excerpt or model calls `rename_thread` | R1 |
| Settle and auto-settle | Finished threads leave the list | T3 | manual, bulk and bot tool, no general auto-settle | R1 |
| Fork a thread | Continue from any message in a new thread | both | copies visible history only, from the end | R1 |
| Edit an earlier message and rewind | Resend from there, optionally undo files | both | none | R4 |
| Queue: edit, reorder, send all | Change follow-ups before they run | both | automatic queue, remove or send one now | R1 |
| Side chat | Ask without disturbing the main thread | T3 | none | R4 |
| Usage per thread | Tokens and cost | T3 | workspace token breakdowns only | R1 |
| Rename, archive and delete for everybody | Shared instead of personal | T3 | shared rename, settle and reopen | R1 |
| Search with filters | Text, project, branch, bot | T3 | title, project, bot and settled state | R4 |
| Tags and groups | Organize many threads | T3 | none | Later |
| Two threads side by side | Split view | T3 | none | Later |
| One prompt to several models | Compare answers | T3 | manual bot forks and model choice | R4, as a bot fork |
| Move a thread to another server | Conversation and code | T3 | none | R5 |

## Composer

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Large attachments, large pastes to files | 100 files | T3 | five images up to 10 MB each | R1 |
| Mentions of threads, projects, bots, pull requests | Context as chips | T3 | file paths only | R1 |
| Prompt history with ArrowUp | Recall prompts | T3 | none | R1 |
| Pasted key becomes a secret | Never sent to a model | T3 | manual vault and `ask_secret` only | R2 |
| Suggested next prompt | After a turn | T3 | none | R5 |
| Quote with a comment, stash with files | Exact feedback | both | local text drafts only | R4 |
| Choice of Enter: steer or queue | Preference | both | queue first, Send now for text | R1 |
| Prompt links | URL opens a filled composer | T3 | none | Later |

## Rendering

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Images and videos in replies | Inline, with zoom | T3 | Markdown images, no video or zoom | R1 |
| Links to files, threads and pull requests | Open inside Noe | T3 | internal thread and file URLs, external PRs | R1 |
| Every tool call, inspectable | Input, output, exit code, time | T3 | inputs and outputs, command success or failure only | R1 |
| How much activity to show | Preference | T3 | none | R1 |
| Files changed per turn | Summary with diff | Orca | individual edits and bot commit history | R4 |
| Math | LaTeX | T3 | none | R4 |
| Previews of files | Markdown, HTML, images, PDF, CSV | both | source and Markdown | R4 |
| Draw on an image | Point at a problem | T3 | none | R5 |
| Copy or export a thread, copy a table | Text out | T3 | copy code blocks only | R4 |
| Published pages | A link to a finished page | both | signed-in HTML frames only | R5 |
| Interactive MCP apps | UI from an MCP server | T3 | none | Later |

## Code, Git and review

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Undo a turn | Restores the files to before it | both | revert a commit only | R4 |
| Diff per turn, thread and branch | See exactly what changed | both | working tree and individual edit patches | R4 |
| Setup scripts and run buttons | Install, dev, test | both | one setup command before first turn, no run buttons | R4 |
| Settings file in the repository | Shared through Git | both | none | R4 |
| Create, review and merge pull requests | From Noe, with generated text | both | none | R4 |
| Watch a pull request | Wakes the agent for CI, reviews and conflicts | both | none | R4 |
| CI logs, rerun, "fix it" | From the failed job | both | none | R4 |
| Generated commit messages | One click | both | none | R4 |
| Amend, discard, conflict view | More Git actions | Orca | commit, push and revert only | R4 |
| Clean up worktrees | By rule and by hand | both | none | R4 |
| Issues: read, create, start work | GitHub first | both | none | R5 |
| Linear and Jira | Same page | both | none | Later |
| Other forges | GitLab, Forgejo, TanStack Source | both | none | Later |
| Review guides, stacks, line attribution | Large reviews | both | none | Later |

## Terminal, browser, files

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Browser that agents drive | Open, click, read, screenshot | both | none | R4 |
| See the running app | Finds dev servers on the worker and opens them | both | none | R4 |
| Pick an element, draw on the page | Sends it to the agent | both | none | R5 |
| Recording of a check | Video as evidence | T3 | none | R5 |
| Terminal text to the chat, saved commands | Context in one click | both | interactive shell only | R4 |
| Rename, move, delete, upload, download | File work | both | browse, search and edit text only | R4 |
| Autosave with conflict handling | Edit while an agent works | T3 | manual save, stale edit checks for bot files | R4 |
| Streamed phones | Test mobile apps | T3 | none | No |

## Routines, events, connections

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| MCP servers for agents, with sign-in | Tools from other services | both | built-in Noe tools only | R4 |
| Skills from Git, per project switches | Install and update | both | bot-local skill files only | R4 |
| Webhook per routine | Secret, filter, log, rotate | both | none | R5 |
| GitHub events | Issue, pull request, CI, review | Orca | none | R5 |
| Check before a run | Starts the model only if there is work | Orca | none | R4 |
| Quiet runs, choice of destination | No message when nothing changed | both | bot or project, same or new chat, no quiet mode | R4 |
| Telegram, Slack, Discord, Linear, Google | Ask from where you are | Orca | none | R5 and later |
| Noe as an MCP server, CLI for scripts | Other agents use Noe | T3 | internal MCP bridge for active turns only | R5 |
| Who can ask, asker recorded | Needed before outsiders reach a bot | Orca | workspace allowlist and message author only | R5, with connectors |

## Notifications, appearance, access

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Push with the page closed | Questions and results | T3 | Web Push, with a quiet time | done |
| Finished and failed alerts, per bot | Only what matters | both | on, off or only while Noe is not open, for each kind and bot | done |
| Activity feed | Finished, failed, blocked | Orca | a feed for each workspace, with filters | done |
| Actions in the command palette | Everything by keyboard | T3 | search and navigation only | R1 |
| Shortcuts that sync | All devices | T3 | none | R4 |
| Font, width, contrast | Reading comfort | both | none | R4 |
| Light theme, theme editor | Other looks | both | black theme only | No: OLED only, by choice |
| Languages | 11 in T3, 12 in Orca | both | English only | Later |
| Screen reader progress, full keyboard use | Accessibility | T3 | keyboard palette and status messages | R1 |
| Import chats from the CLIs | Continue old work | both | none | Later |
| Live guest links | Watch and send approved messages | T3 | none | Later |
| Backup and diagnostics pages | Trust | T3 | fleet health only | R5 |
| Dictation with clean-up, better voices | Voice | both | none | R5 |
| More CLIs: Cursor, Kiro, Grok and others | Choice | both | Claude, Codex, Antigravity and OpenCode | Later |
| Several installations linked | Threads of another Noe | T3 | none | Later |
| Plugins | Panels and commands by others | Orca | none | Later |

## Needs a native app

Tray and dock, floating windows, screen capture, control of desktop apps, phone simulators on your computer, keep-awake, cookie import, hardware keys and iMessage.

## Built

- **Bots** — Bots apart from projects · Real memory · Bot edits its own memory, instructions and files · Memory editor and history · Nightly tidy-up with undo · Several chats per bot · Pause a bot · Continue after a usage limit · Bot corrects a running worker · Worker asks the bot · Model per worker.
- **Missions, tasks and items** — Items with "done means" · Assign to you or to another bot · Goals · Decision gates and retries · Take over existing work.
- **Threads** — Fresh context in the same thread · Context meter · Agents search old threads · Thread without a project.
- **Rendering** — HTML rendered in the thread · Mermaid diagrams · Images that you sent.
- **Code, Git and review** — Comment on lines, send as a batch · Worktree per thread for every project.
- **Routines, events, connections** — All routines on one page · Late run after downtime.
