# Native provider capability comparison

Source review of T3 Code at `bb4e926baeec`, CodeAlta at `9785398db713`, and the Noe working tree. This comparison traces code paths. On December 20, the existing workspace sessions returned a short test reply using Luna and Haiku through the installed CLIs. The test did not exercise a Noe tool call or a completed Google sign-in.

| Capability | Noe workspace provider | T3 Code | CodeAlta |
| --- | --- | --- | --- |
| Codex transport | Starts `codex exec` for model responses and uses a separate app-server connection for account-scoped model discovery | Persistent app-server integration with provider thread and turn lifecycle, streamed native tool events, and MCP presentation | Codex CLI plugin owns the app-server connection, session events, and permission callback lifecycle |
| Claude transport | Starts Claude Code in streaming JSON mode with native tools and MCP disabled | Claude Agent SDK query lifecycle, resume, interrupt, native tool callbacks, and MCP server options | Claude Code launcher and persistent session layer with transcript readers, remote control, and background task tracking |
| Antigravity transport | Workspace-scoped `agy login --no-browser` with browser approval and code entry, followed by headless stream-JSON turns. | Antigravity ACP adapter streams provider activity and supports cancellation. Its provider modules handle catalog and local session data | Google CLI support invokes `agy acp` and reads provider usage through the CLI |
| Codex models | New discovery code paginates `model/list` against the workspace account home. Model dispatch and discovery use separate processes | Provider model catalogs and selection options live in the server provider layer | The Codex CLI plugin communicates with app-server over the generated protocol |
| Tools with workspace CLI providers | Codex, Claude, OpenCode and Antigravity can return a structured request for one offered tool. Noe recognizes the three catalog tools and five workspace file tools. The Noe loop validates and executes calls with its existing file-root and write-authority checks. CLI-native tool items are refused | Adapters consume provider tool events and integrate tools through the corresponding provider mechanism | Native sessions support provider tools and control messages |
| Native conversation continuity | The Noe turn loop owns the message context. The Codex, Claude, OpenCode and Antigravity subprocess paths send assembled context each invocation. The start of that context stays identical between steps so that the provider reads it from its prompt cache: Codex resumes one session ID per conversation and keeps the short reminder of every step in the history, so each prompt only adds to the one before, and Claude gets one content block per step with a cache mark at the end of the history | Adapters track provider conversation state and can resume sessions | Provider sessions and transcript reconstruction preserve provider state |

## OpenCode

In Settings → Models, select OpenCode CLI to list models with `opencode --standalone models`. Free models are available subject to provider limits. For accounts, use the CLI's credential export and the workspace owner's masked import field. Noe passes that data to `opencode --standalone auth import` over standard input. Keep the export private. Noe starts standalone JSON turns with an explicit `provider/model` ID and maintains its own transcript.

## Source paths

- Noe. `src/Noe.Host/Agents/Providers/CodexCliModelClient.cs`, `ClaudeCodeCliModelClient.cs`, `NativeCliModelClient.cs`, `NativeCliAccountHomes.cs`, `WorkspaceCliLogin.cs`, `AntigravityCliModelClient.cs`, and `CodexModelDiscovery.cs` under the same provider directory. The host tool implementations live in `src/Noe.Host/Agents/NoeAgentTools.cs`.
- T3 Code. `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`, `ClaudeAdapter.ts`, and `AntigravityAdapter.ts` own adapter behavior. Model discovery and the Antigravity session-file projection are in `apps/server/src/provider/`.
- CodeAlta. `src/CodeAlta.Plugin.CodexCli/CodexCliSession.cs` and its connection and permission partials, `src/CodeAlta.Agent.Claude/ClaudeCodeSession.cs` and its transcript and background task helpers, plus `src/CodeAlta.Agent/AntigravityAccountUsage.cs`.

## Implementation path

1. Verify live workspace sign-in, model selection, and structured reads and edits for each CLI provider. Exercise provider responses against a temporary repository and check tool availability in both plan and build runs. The CLI metadata and returned text do not grant permission to run commands.
2. Track the native session identifier alongside the owning workspace, thread, provider account, repository and execution environment. Resume through supported provider APIs after a restart. If the provider session disappears or the workspace changes, start a new provider conversation from Noe's persisted thread history. Surface native tool progress and cancellation through the same transcript flow.
3. For provider-managed coding tools, run the provider in a project-specific sandbox with a scoped checkout. Route permission callbacks to Noe and provide the three catalog tools through a scoped MCP connection. Keep broader workspace storage and other account homes outside the sandbox. Exercise native model selection, file edits, tool calls, stream interruption, and restart recovery against each actual provider before marking parity complete.
