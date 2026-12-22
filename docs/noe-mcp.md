# Noe MCP

Noe exposes three tools on the agent runtime and on the authenticated HTTP endpoint `POST /api/threads/{threadId}/mcp`. Use the thread ID from your Noe workspace. The server resolves its project and workspace from the authenticated request.

The HTTP endpoint supports stateless MCP JSON-RPC requests with `Content-Type: application/json`, including `initialize`, `tools/list`, and `tools/call`. Requests carry an authorized Noe session and the configured CSRF header, which defaults to `X-Noe-Csrf`. Notifications receive HTTP 202. Request bodies are limited to 64 KiB. The transport uses JSON responses and does not offer an SSE stream.

- `search_tool` lists actions available in the thread. Use an optional query and cursor to narrow the list.
- `explain_tool` returns the argument schema for an action.
- `execute_tool` runs the selected action with its declared arguments.

The endpoint checks active owner or collaborator membership and thread control for each request, then checks again before action execution. Workspace identifiers in the request body cannot change the action scope. Run-specific actions such as subagent delegation are available from a running bot with a delegation context.

## Working with other projects

A project bot can bring in the bots of other projects in the same workspace.

- `projects.list` shows the other projects, their repositories and whether their bot is busy.
- `bots.send` sends text to another project's bot. Use kind `message` for a read-only question and `command` for work that may change that project.
- `bots.messages` shows this bot's five most recent exchanges with their state and answers.

A request waits until the other bot finishes its current turn. That bot's final answer then starts a new turn for the sender. Both turns run as the user who started the work, and access is checked again on delivery. Both conversations show the messages as "Bot to bot", and the audit log records them.

Limits:

- `bots.send` is available only in a project bot's build turn. Workers, plan turns and the HTTP endpoint cannot use it.
- Projects in other workspaces are never listed or reachable.
- One user message can lead to at most 12 bot messages, counting every bot involved.
- Stopping the sender's turn, or taking over or settling its thread, drops the answers it is waiting for. The other bot finishes the work it already started.
- A bot that a person has taken over accepts no new requests. Requests already waiting are delivered after handback.
- The answer is the bot's final reply for that turn. If it delegated to workers, the reply can arrive before they finish.
- If automatic deployment is configured for the receiving project, edits made by a `command` from an owner's conversation are published like any other build turn.
