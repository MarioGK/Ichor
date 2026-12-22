# Noe MCP

Noe exposes three tools on the agent runtime and on the authenticated HTTP endpoint `POST /api/threads/{threadId}/mcp`. Use the thread ID from your Noe workspace. The server resolves its project and workspace from the authenticated request.

The HTTP endpoint supports stateless MCP JSON-RPC requests with `Content-Type: application/json`, including `initialize`, `tools/list`, and `tools/call`. Requests carry an authorized Noe session and the configured CSRF header, which defaults to `X-Noe-Csrf`. Notifications receive HTTP 202. Request bodies are limited to 64 KiB. The transport uses JSON responses and does not offer an SSE stream.

- `search_tool` lists actions available in the thread. Use an optional query and cursor to narrow the list.
- `explain_tool` returns the argument schema for an action.
- `execute_tool` runs the selected action with its declared arguments.

The endpoint checks active owner or collaborator membership and thread control for each request, then checks again before action execution. Workspace identifiers in the request body cannot change the action scope. Run-specific actions such as subagent delegation are available from a running bot with a delegation context.

## Waiting for workers

A project bot starts up to 10 workers with `delegate_task` in a build turn. It never needs to poll them.

- `task_wait` pauses the turn until every worker has settled, or until the first one with `any`. The model is not called while it waits. Without `taskIds` it covers the workers this turn started.
- A steer or a new user message ends the wait early. The workers keep running. A single wait lasts at most 30 minutes.
- If the turn ends first, one read-only turn reports the results after all workers of that request have settled. A failed worker counts. A cancelled worker does not start a turn on its own.
- `task_status` reads one task once. Use it to answer a question, not to wait.

A turn that makes progress has no practical step limit. It ends when the bot stops calling tools or someone stops it. A runaway stops after 200 steps in a row without a new change, or after 2,000 steps. The message names the limit and the usage, and the next message continues the work. Long turns summarize their own older steps when the model's context window fills.

## Asking the user

`user.ask` and `user.secret` are for the bot of a project. Clients that connect through MCP talk to their user themselves, so they do not get them. `secrets.list` gives names only.

## Skills

A skill is a saved procedure of one project. Every bot turn lists the names and descriptions of the enabled skills.

- `skills.list` lists all skills. `skills.read` returns the text of one by its `slug`. A long skill comes in parts: pass `nextOffset` as `offset`.
- `skills.save` creates a skill or replaces the one with the same `slug`. To improve a skill, read it first and send the complete new text, up to 32,000 characters. Only a workspace owner's build turn can save.

## Routines

`routines.save` creates work that the bot does later or again: `cron` with a `timeZone`, `everyMinutes`, `at` or `inMinutes` for one run, or `on` (`reply`, `agent`, `idle`). The user's browser gives the default time zone. Each run gets only the saved instruction, so it must be complete. `routines.list` also returns the current time, and `routines.runs` the results of the latest runs. `routines.run` works only in turns that a person started.

## Working with other projects

A project bot can bring in the bots of other projects in the same workspace.

- `projects.list` shows the other projects, their repositories and whether their bot is busy.
- `bots.send` sends text to another project's bot. Use kind `message` for a read-only question and `command` for work that may change that project.
- `bots.messages` shows this bot's five most recent exchanges with their state and answers. In a build turn it waits up to two minutes for an answer that is still open, so the bot can use it in the same turn.

A request waits until the other bot finishes its current turn. That bot's final answer then starts a new turn for the sender, unless the sender's turn already took it with `bots.messages`. Both turns run as the user who started the work, and access is checked again on delivery. Both conversations show the messages as "Bot to bot", and the audit log records them.

Limits:

- `bots.send` is available only in a project bot's build turn. Workers, plan turns and the HTTP endpoint cannot use it.
- Projects in other workspaces are never listed or reachable.
- One user message can lead to at most 50 bot messages, counting every bot involved.
- Stopping the sender's turn, or taking over or settling its thread, drops the answers it is waiting for. The other bot finishes the work it already started.
- A bot that a person has taken over accepts no new requests. Requests already waiting are delivered after handback.
- The answer is the bot's final reply for that turn. If it delegated to workers and did not use `task_wait`, the reply can arrive before they finish.
- If the receiving project publishes itself from [a connected server](deploy-alpha.md#publishing-changes-from-the-noe-project), edits made by a `command` from an owner's conversation are published like any other build turn.
