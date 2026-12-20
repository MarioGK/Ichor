# Noe MCP

Noe exposes three tools on the agent runtime and on the authenticated HTTP endpoint `POST /api/threads/{threadId}/mcp`. Use the thread ID from your Noe workspace. The server resolves its project and workspace from the authenticated request.

The HTTP endpoint supports stateless MCP JSON-RPC requests with `Content-Type: application/json`, including `initialize`, `tools/list`, and `tools/call`. Requests carry an authorized Noe session and the configured CSRF header, which defaults to `X-Noe-Csrf`. Notifications receive HTTP 202. Request bodies are limited to 64 KiB. The transport uses JSON responses and does not offer an SSE stream.

- `search_tool` lists actions available in the thread. Use an optional query and cursor to narrow the list.
- `explain_tool` returns the argument schema for an action.
- `execute_tool` runs the selected action with its declared arguments.

The endpoint checks active owner or collaborator membership and thread control for each request, then checks again before action execution. Workspace identifiers in the request body cannot change the action scope. Run-specific actions such as subagent delegation are available from a running bot with a delegation context.
