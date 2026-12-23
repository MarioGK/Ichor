# What T3 Code and Orca have that Noe does not

Compared on 2026-12-23 by reading code, not by running the products: T3 Code [`97fe394`](https://github.com/pingdotgg/t3code/commit/97fe3948ddd0131c37abc6635d200630d41afdba), Orca [`1370853`](https://github.com/stablyai/orca/commit/1370853a45e615df07ebed15e7f3a86847ddf3bc) and Noe `edade227`, the last C# version.

**Noe today** says *none* when no user-reachable feature was found, and otherwise names what exists. **Release** refers to [the plan](plan.md). *Later* has no release yet. *No* means that we decided against it.

Because the rewrite starts empty, every feature needs new code, also those that the C# version has. The plan lists the features that carry over.

## Features that looked finished in the C# version but did nothing

- **MCP servers never reached the bots.** The settings page saved them, but the Claude and Codex clients only passed Noe's own tools.
- **Event handlers could not act.** GitHub webhooks arrived, and then every action failed because no dispatcher was registered.
- **Push notifications were never sent.** No browser subscribed, and no server code sent any.
- **Rollback, stacked pull requests, task folders and side threads** had server code and no button.

The new journey test clicks every control and checks its effect, so this cannot happen unnoticed again.

## Bots

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Bots apart from projects | A bot has its own home and can work on any project | Orca | one bot per project | R2 |
| Name, purpose, soul | Who the bot is, editable by you and by the bot | Orca | soul exists, persona text is refused | R2 |
| Real memory | A short index plus topic files, loaded into each chat | Orca | loose files that no prompt loads | R2 |
| Bot edits its own memory, instructions and files | The bot improves itself as it works | Orca | rules captured from chat only | R2 |
| Memory editor and history | See, change, forget and restore | Orca | none | R2 |
| Nightly tidy-up with undo | Merges and shortens memory while you sleep | Orca | none | R4 |
| Several chats per bot | A chat per topic, all with the same memory | Orca | one chat | R2 |
| First conversation | Asks for one real task, does a part, writes its own soul | Orca | default text | R2 |
| Picture | Avatar, uploaded or generated | Orca | project icon | R2 |
| Pause a bot | Stops messages and routines at once | Orca | none | R2 |
| Continue after a usage limit | Resumes when the quota returns | both | account failover only | R2 |
| Bot corrects a running worker | Sends a message in the middle of a task | Orca | people only | R2 |
| Worker asks the bot | The worker waits for the answer | Orca | none | R2 |
| Model per worker | Cheap model for simple work | T3 | none | R2 |
| `@bot` in any thread | Brings a bot into a conversation | Orca | none | R5 |
| Group rooms | Several bots and you in one thread | Orca | bots message each other 1:1 | R5 |
| Look around | A scheduled read-only run suggests next work | Orca | none | R5 |
| Templates | 24 ready-made bots | Orca | none | R5 |
| Bot proposes a new bot | You press Create | Orca | none | R5 |
| Folders for bots | Icons, order, count of open questions | Orca | pin and filter | Later |
| Share or export a bot | A package with secrets removed | Orca | none | Later |
| Import from other bot apps | OpenClaw, Hermes, OpenBot | Orca | none | Later |
| Remote group members | A bot on somebody else's server answers | Orca | none | Later |
| Permission modes and remembered approvals | Ask before risky actions | both | Plan and Build | No: bots always have full permission |

## Missions, tasks and items

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Items with "done means" | A task states how to check that it is done | Orca | proof on steps only | R3 |
| Waiting with a reason | CI, review, deployment, time, other task | Orca | none | R3 |
| Comments, files and links on a task | Threads, commits, pull requests with live state | Orca | evidence only | R3 |
| Assign to you or to another bot | Wakes that bot with the hand-off | Orca | workers only | R3 |
| Snooze, stale, search, bulk | Keeps the list short | Orca | threads only | R3 |
| Several questions in one request | Answer all from one card | Orca | one question, 6 options | R3 |
| Goals | The agent works until the goal is met | T3 | none | R3 |
| Workflows with branches and resume | Durable multi-step runs | T3 | one level of steps | R3 |
| Decision gates and retries | Safer large jobs | Orca | step dependencies | R3 |
| "Tell me when" | A wait with a deadline that wakes the bot | Orca | one-time routine | R3 |
| Take over existing work | Give a thread and a goal to a bot | Orca | none | R3 |

## Threads

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Generated titles | A small model names the thread | both | none | R1 |
| Settle and auto-settle | Finished threads leave the list | T3 | endpoint, no button | R1 |
| Fork a thread | Continue from any message in a new thread | both | none | R1 |
| Edit an earlier message and rewind | Resend from there, optionally undo files | both | retry after a failure | R4 |
| Queue: edit, reorder, send all | Change follow-ups before they run | both | text drafts, sent by hand | R1 |
| Side chat | Ask without disturbing the main thread | T3 | aside messages | R4 |
| Fresh context in the same thread | Like `/clear` | T3 | compact only | R1 |
| Context meter | How full the context is | Orca | none | R1 |
| Usage per thread | Tokens and cost | T3 | none | R1 |
| Rename, archive and delete for everybody | Shared instead of personal | T3 | personal | R1 |
| Search with filters | Text, project, branch, bot | T3 | substring | R4 |
| Agents search old threads | A bot finds earlier decisions | T3 | recent messages | R2 |
| Tags and groups | Organize many threads | T3 | none | Later |
| Two threads side by side | Split view | T3 | none | Later |
| Thread without a project | Decide later | T3 | none | R2, as a bot chat |
| One prompt to several models | Compare answers | T3 | none | R4, as a bot fork |
| Move a thread to another server | Conversation and code | T3 | automatic only | R5 |

## Composer

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Large attachments, large pastes to files | 100 files | T3 | 16, small | R1 |
| Mentions of threads, projects, bots, pull requests | Context as chips | T3 | files and commands | R1 |
| Prompt history with ArrowUp | Recall prompts | T3 | none | R1 |
| Pasted key becomes a secret | Never sent to a model | T3 | refuses the message | R2 |
| Suggested next prompt | After a turn | T3 | empty chats only | R5 |
| Quote with a comment, stash with files | Exact feedback | both | text only | R4 |
| Choice of Enter: steer or queue | Preference | both | fixed | R1 |
| Prompt links | URL opens a filled composer | T3 | none | Later |

## Rendering

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| HTML rendered in the thread | Charts, plans, mockups | T3 | none | R1 |
| Mermaid diagrams | Drawn on the server as SVG | both | none | R1 |
| Images and videos in replies | Inline, with zoom | T3 | none | R1 |
| Images that you sent | Shown in the thread | T3 | file name only | R1 |
| Links to files, threads and pull requests | Open inside Noe | T3 | none | R1 |
| Every tool call, inspectable | Input, output, exit code, time | T3 | hidden in bot chats | R1 |
| How much activity to show | Preference | T3 | none | R1 |
| Files changed per turn | Summary with diff | Orca | none | R4 |
| Math | LaTeX | T3 | none | R4 |
| Previews of files | Markdown, HTML, images, PDF, CSV | both | text only | R4 |
| Draw on an image | Point at a problem | T3 | none | R5 |
| Copy or export a thread, copy a table | Text out | T3 | per message | R4 |
| Published pages | A link to a finished page | both | frozen threads | R5 |
| Interactive MCP apps | UI from an MCP server | T3 | none | Later |

## Code, Git and review

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Undo a turn | Restores the files to before it | both | server code, no button | R4 |
| Diff per turn, thread and branch | See exactly what changed | both | working tree only | R4 |
| Comment on lines, send as a batch | Review what the agent wrote | both | none | R4 |
| Worktree per thread for every project | Threads never collide | both | self-publishing projects | R1 |
| Setup scripts and run buttons | Install, dev, test | both | none | R4 |
| Settings file in the repository | Shared through Git | both | none | R4 |
| Create, review and merge pull requests | From Noe, with generated text | both | read-only list | R4 |
| Watch a pull request | Wakes the agent for CI, reviews and conflicts | both | none | R4 |
| CI logs, rerun, "fix it" | From the failed job | both | status | R4 |
| Generated commit messages | One click | both | none | R4 |
| Amend, discard, conflict view | More Git actions | Orca | basic actions | R4 |
| Clean up worktrees | By rule and by hand | both | automatic, partly | R4 |
| Issues: read, create, start work | GitHub first | both | read-only list | R5 |
| Linear and Jira | Same page | both | none | Later |
| Other forges | GitLab, Forgejo, TanStack Source | both | none | Later |
| Review guides, stacks, line attribution | Large reviews | both | server code for stacks | Later |

## Terminal, browser, files

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Browser that agents drive | Open, click, read, screenshot | both | none | R4 |
| See the running app | Finds dev servers on the worker and opens them | both | https pages in a frame | R4 |
| Pick an element, draw on the page | Sends it to the agent | both | none | R5 |
| Recording of a check | Video as evidence | T3 | none | R5 |
| Terminal text to the chat, saved commands | Context in one click | both | none | R4 |
| Rename, move, delete, upload, download | File work | both | new file only | R4 |
| Autosave with conflict handling | Edit while an agent works | T3 | manual | R4 |
| Streamed phones | Test mobile apps | T3 | none | No |

## Routines, events, connections

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| MCP servers for agents, with sign-in | Tools from other services | both | saved, without effect | R4 |
| Skills from Git, per project switches | Install and update | both | project skills | R4 |
| Webhook per routine | Secret, filter, log, rotate | both | separate system | R5 |
| GitHub events | Issue, pull request, CI, review | Orca | cannot act | R5 |
| All routines on one page | Across bots | both | per project | R4 |
| Check before a run | Starts the model only if there is work | Orca | none | R4 |
| Late run after downtime | Catches up | Orca | skipped | R4 |
| Quiet runs, choice of destination | No message when nothing changed | both | bot chat | R4 |
| Telegram, Slack, Discord, Linear, Google | Ask from where you are | Orca | none | R5 and later |
| Noe as an MCP server, CLI for scripts | Other agents use Noe | T3 | browser session only | R5 |
| Who can ask, asker recorded | Needed before outsiders reach a bot | Orca | workspace roles | R5, with connectors |

## Notifications, appearance, access

| Feature | What it does | From | Noe today | Release |
|---|---|---|---|---|
| Push with the page closed | Questions and results | T3 | none | R4 |
| Finished and failed alerts, per bot | Only what matters | both | one switch | R4 |
| Activity feed | Finished, failed, blocked | Orca | inbox | R3 |
| Actions in the command palette | Everything by keyboard | T3 | navigation | R1 |
| Shortcuts that sync | All devices | T3 | per browser | R4 |
| Font, width, contrast | Reading comfort | both | spacing | R4 |
| Light theme, theme editor | Other looks | both | dark only | No: OLED only, by choice |
| Languages | 11 in T3, 12 in Orca | both | English | Later |
| Screen reader progress, full keyboard use | Accessibility | T3 | partly | R1 |
| Import chats from the CLIs | Continue old work | both | none | Later |
| Live guest links | Watch and send approved messages | T3 | frozen pages | Later |
| Backup and diagnostics pages | Trust | T3 | buttons without effect | R5 |
| Dictation with clean-up, better voices | Voice | both | three speech tiers | R5 |
| More CLIs: Cursor, Kiro, Grok and others | Choice | both | six providers | Later |
| Several installations linked | Threads of another Noe | T3 | none | Later |
| Plugins | Panels and commands by others | Orca | none | Later |

## Needs a native app

Tray and dock, floating windows, screen capture, control of desktop apps, phone simulators on your computer, keep-awake, cookie import, hardware keys and iMessage. Noe stays a web app that you can install from the browser.
