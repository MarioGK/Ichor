# T3 Code → Noe feature parity matrix

| | |
|---|---|
| Upstream reference | [`pingdotgg/t3code@bb4e926`](https://github.com/pingdotgg/t3code/commit/bb4e926baeec643cd90bbe7b3d3f382385f77127) |
| Noe revision | branch `feat/blazor-signalr-bot-platform`, release changes as of 2026-12-20 |
| Method | Static code inspection of both trees. No Noe feature was exercised at runtime for this document. "Present" means a route, component or service exists and is wired in DI; it does not mean "verified working". |

## Scope

A feature stays in scope if it can work in a regular browser, an installed PWA, or through Noe’s server. Comparable workflows count even when the platform uses different controls. Electron windows, native mobile clients, OS tray integration, WSL bootstrap, browser profile import from the local machine, and desktop updater internals require native clients and are outside scope. Server-side provider CLIs, remote SSH, and browser APIs remain in scope. Browser capabilities should be detected at runtime so unsupported devices can use an available fallback.

## Exploring Noe

Open **Demo** in the project list or go to `/p/demo/showcase` after signing in. **Bot** shows a sample conversation. **Project tools** includes the mission checklist, files, diffs, threads, terminal output, bot guidance and routines. **Settings** shows sample content for all 16 sections. Demo is read-only. Its example usage, costs and task results do not reflect the current workspace. For real measurements, open the workspace settings from the bottom of the sidebar and choose **Models** or **Analytics**.

## Legend

| Mark | Meaning |
|---|---|
| ✅ | Present in Noe with comparable scope |
| 🟡 | Partial: exists but narrower, demo-only, not yet mounted/registered, or missing UI or handler |
| ❌ | Missing |
| ➖ | Requires a native client or an operating-system integration with no web or server equivalent in the listed scope |
| ⭐ | Noe-only capability with no T3 equivalent |

## Coverage summary

T3 coverage is grouped by feature family. Row counts describe the inventory below and are separate from individual methods, settings fields, or test results.
Status counts use the first mark in each row's status cell (`✅ ⭐` counts as ✅).

| Area | T3 source of truth | Rows | ✅ | 🟡 | ❌ | ➖ | ⭐ (Noe-only) |
|---|---|---|---|---|---|---|---|
| 1 Transports & auth | `apps/server/src/{ws,http,auth,relay,peer,guest}` | 12 | 3 | 7 | 0 | 2 | 0 |
| 2 Thread & turn lifecycle | `packages/contracts/src/orchestrationV2.ts` (~90 command/event types) | 28 | 8 | 12 | 6 | 0 | 2 |
| 3 Composer & chat UI | `apps/web/src/components/{ChatView,Composer*,chat}` | 22 | 12 | 7 | 3 | 0 | 0 |
| 4 Keyboard & command palette | `packages/contracts/src/keybindings.ts` (~100 command ids) | 10 | 5 | 5 | 0 | 0 | 0 |
| 5 Git / VCS / worktrees / PRs | `rpc.ts` `vcs.*`, `git.*`, `pullRequests.*` (~45 methods), `review.*` | 16 | 1 | 9 | 5 | 0 | 1 |
| 6 Providers & models | `apps/server/src/provider/builtInDrivers.ts`, `packages/provider-*` | 16 | 1 | 10 | 4 | 0 | 1 |
| 7 Tools / MCP / agent orchestration | `apps/server/src/mcp/**` | 12 | 2 | 5 | 3 | 1 | 1 |
| 8 Automation | `scheduledTasks.*`, `workflows.*`, `issues.*` | 10 | 1 | 4 | 3 | 1 | 1 |
| 9 Terminal, preview, devices | `terminal.*`, `preview.*`, `device.*` | 9 | 1 | 2 | 3 | 2 | 1 |
| 10 Settings panels | `apps/web/src/routes/_chat.settings.*.tsx` | 29 | 1 | 17 | 8 | 2 | 1 |
| 11 Usage, observability, storage | `server.getUsageSummary`, `observability`, `storageCleanup` | 8 | 0 | 3 | 3 | 0 | 2 |
| 14 Web and PWA platform preferences | `apps/{desktop,mobile,mobile-nitro}` and platform contracts | 9 | 0 | 5 | 3 | 1 | 0 |
| **Total** | | **181** | **35** | **86** | **41** | **9** | **10** |

**Across 162 in-scope T3 rows** there are ✅ 35, 🟡 86 and ❌ 41. The inventory also records 9 native-only or platform-specific rows and 10 Noe-only rows.

Noe uses one project bot across multiple repositories. The sidebar and project header use locally discovered favicons and fall back to a folder or initials. Custom overrides and TSX declarations remain open. The native runtime handles production chat,
worker threads, tool calls and compaction. Its file tools can inspect and edit code. The runtime still
needs configured upstream MCP server access.

---

## 1. Transports, auth, connectivity

| # | T3 feature | T3 source | Noe status | Noe evidence / exact gap |
|---|---|---|---|---|
| 1.1 | Typed WebSocket RPC (Effect RPC, ~280 methods, streaming subscriptions) | `apps/server/src/ws.ts`, `packages/contracts/src/rpc.ts` | 🟡 | Blazor Interactive Server circuit (`/_blazor`) + SignalR hub `/hubs/noe` (`Noe.Web/Realtime/NoeRealtimeHub.cs`). No typed public RPC contract: commands are form POSTs to `/cmd/*` (`Endpoints/NoeAppEndpoints.cs`, `Projections/Live/LiveCommands.cs`), and Blazor components call services directly. Gap: a versioned client contract for third-party or mobile clients. |
| 1.2 | HTTP API + SSE event stream | `apps/server/src/http.ts`, `eventStreamResponse.ts` | 🟡 | REST: `/api/search`, `/api/events`, `/api/doctor`, `/api/teams/*`, `/api/projects/{slug}/threads/{tree,spawn}`, workboard routes. `Noe.Web/Sse/` holds only `NoeConnectionIds.cs`; no SSE thread stream. |
| 1.3 | Socket heartbeat / reconnect / resume | `socketHeartbeat.ts`, `apps/web/src/connection/` | ✅ | Blazor reconnect modal + `/_noe/version` auto-refresh (`wwwroot/js/noe-ui.js`, `Endpoints/NoeVersionEndpoints.cs`). |
| 1.4 | Pairing / device approval (`pair.tsx`, `connect-agent.tsx`, `approve-agent.tsx`) | `auth/PairingGrantStore.ts`, `routes/pair.tsx` | 🟡 | Bootstrap-code exchange and invites. Missing: QR/device pairing UI and an approved-devices list. |
| 1.5 | Session auth, DPoP-bound tokens, replay markers | `auth/dpop.ts`, `SessionStore.ts`, `replayMarkers.ts` | 🟡 | Sessions + revoke, step-up for sensitive commands. Missing: proof-of-possession token binding. |
| 1.6 | Role-based RPC authorization | `auth/RpcAuthorization.ts` | 🟡 | The dispatcher rechecks workspace membership and thread ownership for stop, steer and compact. It audits admitted controls. Several in-process mutations still have separate authorization paths. |
| 1.7 | Cloud relay (reach a home server from anywhere) | `apps/server/src/relay/`, `cloud.*` RPCs | ✅ (different design) | NetBird mesh with three deployment modes + private/public listeners (`src/Noe.Mesh`, `src/Noe.Vpn`). |
| 1.8 | Peer links: multiple machines, cross-machine thread view, handoff, remote delegation | `apps/server/src/peer/**`, `peerLinks.*`, `threadHandoff.*` | 🟡 | Symmetric `noe` binary roles + mesh replication. Missing: linked-environment list, cross-machine thread browsing, handoff UI. `mesh/peers/enroll` and `revoke` are in `IsUnconfiguredCommand` (`NoeAppEndpoints.cs:509`). |
| 1.9 | Guest share (read-only live thread + guest messages) | `guest/GuestShareService.ts`, `thread.guest-share.*` | 🟡 | Frozen snapshot shares `/s/{token}` (`Pages/Host/SharedSnapshotPage.razor`). Missing: **live** guest view, guest message submit/dismiss, `share/{id}/public-route` handler (unhandled). |
| 1.10 | Web Push / in-app notifications | `ThreadNotificationCoordinator.tsx`, `inAppNotificationsEnabled` | ✅ | VAPID Web Push (`Noe.Web/Push/*`, `wwwroot/sw.js`). `push/subscribe` is still listed in `IsUnconfiguredCommand` although `Push/PushEndpoints.cs` handles it (stale entry, §12 S3). |
| 1.11 | Desktop app (Electron), auto-update, quit-hold | `apps/desktop`, `desktopUpdate` | ➖ | README: no native desktop shell; PWA instead. |
| 1.12 | Native mobile apps | `apps/mobile`, `apps/mobile-nitro` | ➖ | Mobile PWA (`wwwroot/manifest.webmanifest`, `css/t3-mobile-shell.css`). |

## 2. Thread and turn lifecycle (orchestration commands)

Production chat now runs on the **native agent engine** (`src/Noe.Host/Agents/*`, registered by `AddNoeNativeAgents` in
`NoeServerRunner.cs`).

| # | T3 command / feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 2.1 | Create thread / new chat (`thread.create`, `chat.new`) | `orchestrationV2.ts` | ✅ | `/cmd/projects`, `/cmd/projects/{slug}/threads`, `NewProjectModal.razor`. Threads are project-scoped; no project-less chat. |
| 2.2 | Send message / start run (`message.dispatch`, `run.created`) | | ✅ | `NoeAppState.SendMessageAsync` → durable admission (`LiveDispatch.cs`) → `NoeAgentSessionDispatcher` → `NoeAgentLoop`. Transcripts persist as JSONL under `<data>/agents/` (`NoeAgentSessionStore.cs`). |
| 2.3 | Queue while running; edit / reorder / cancel queued | | 🟡 | Ctrl/Cmd+Enter submits the next turn to the durable queue. Queue draft is separate and waits for manual delivery. Editing and reordering submitted turns remain open. |
| 2.4 | Steer (`queued-message.promote-to-steer`) | | ✅ | `/cmd/threads/{id}/steer`, composer steer; native dispatcher maps it to `ThreadCommandKind.Steer`. |
| 2.5 | Interrupt / stop (`run.interrupt`, `thread.stop`, `thread.interrupt.unresponsive`) | | 🟡 | Native `NoeAgentEngine.InterruptAsync` via the dispatcher. Missing: force-stop for an unresponsive provider. |
| 2.6 | Compaction (`compaction`, idle/background settings) | | ✅ | The native engine prepares summaries in the background and verifies the original message prefix before adoption. It preserves newer turns, tool pairs, the durable journal and pinned project memory. Manual compaction works after restart. |
| 2.7 | Settle / unsettle / auto-settle | | 🟡 | `/cmd/threads/{id}/settle` only. Missing: unsettle, auto-settle on merge / after N days. |
| 2.8 | Archive / unarchive / delete (`thread.archive`, `thread.delete`) | | 🟡 | Personal archive per viewer (`NoeThreadPreference.ArchivedAt`, sidebar "Hidden" toggle, `NoeThreadArrangement.cs`). It does not change the thread for others. Missing: shared archive, delete. |
| 2.9 | Pin / unpin / reorder pins | | 🟡 | Personal pin (`PinnedAt`, pinned rows sort first). Missing: manual pin reorder. |
| 2.10 | Snooze / unsnooze + presets | | 🟡 | Personal snooze with fixed presets 1 h / tomorrow / next week (`NoeThreadSnooze`). Missing: configurable presets. |
| 2.11 | Mark read/unread, visits (`thread.mark-unread`, `thread.visit`) | | ✅ | `MarkedUnread` + `SeenAt` per viewer (`Persistence/NoeThreadPreferenceStore.cs`), unread state in `InboxProject.razor`. |
| 2.12 | Tags, groups, group icons | `ThreadGroupDialog.tsx` | ❌ | — |
| 2.13 | Rename / regenerate title | `threadTitle.ts` | 🟡 | Personal alias only (`NoeThreadPreference.Alias`, ≤120 chars). Missing: shared rename, generated titles. |
| 2.14 | Fork thread (`thread.fork`) | | ❌ | — |
| 2.15 | Per-turn checkpoints + rollback / undo | `apps/server/src/checkpointing` | 🟡 | `/cmd/checkpoints/{id}/rollback` + `Noe.Agents/Checkpoints/CheckpointRollbackService.cs`. Missing: "undo this turn" in `BotStream.razor`, checkpoint diff preview. |
| 2.16 | Model selection per thread | `ChatView.modelPick` | ✅ | The composer filters the enabled catalog locally. SQLite stores provider, model and reasoning effort by workspace and project bot. Switching back to the team default clears the pin. |
| 2.17 | Reasoning effort (`composer.effort`, `increase/decreaseEffort`) | `keybindings.ts` | ✅ | Composer effort control → `LiveTurnOptions.ReasoningEffort` → `NoeAgentLoop` (`low`…`xhigh`). Missing: effort keybindings. |
| 2.18 | Runtime mode / interaction mode (plan vs build, approval policy) | | 🟡 | Composer Plan/Build toggle; native dispatcher runs plan turns with `AllowWrites: false` and `LiveDispatch` adds a plan instruction. Missing: approval-policy modes. |
| 2.19 | Provider switch mid-thread with context handoff | | 🟡 | Provider changes keep the journal, summary and recent turns. The picker confirms the next model and the audit log records the change. Cross-machine handoff remains separate (1.8). |
| 2.20 | Runtime requests: approvals & user input (`runtime-request.respond`) | | ✅ | Bots ask with `user.ask` (`UserOperations.cs`), with options and in plan turns too. The question shows in the open chat and in the Inbox (`/cmd/needs-you/{id}/*`, ⭐ claim/release). The answer is a message, so a running turn reads it and otherwise it starts the next one in the same mode. Agents run commands without approval by design. |
| 2.21 | Plan updates rendering (`plan.updated`) | | 🟡 | Chat turns have durable mission keys. Bots publish steps and progress with `mission.plan` and `mission.step.update`. Checklist rows show each task’s status. Repository controls live in Settings. Provider-native plan events remain separate. |
| 2.22 | Subagents tree + stop subagent | | 🟡 | Worker thread tree, spawn, `/p/{Slug}/t/{WorkerThreadId}`, swarm cancel; workers run on `NoeAgentBranchRunner`. Missing: `swarm/pause` (unhandled). |
| 2.23 | Background work + settle | | ❌ | — |
| 2.24 | Run output submission (`run.output.submit`) | | ❌ | — |
| 2.25 | Link PR / issue to thread, PR watch | | ❌ | — |
| 2.26 | Move thread workspace / adopt folder | | ❌ | — |
| 2.27 | Takeover / handback (human drives) | — | ⭐ | `/cmd/threads/{id}/takeover|handback`. |
| 2.28 | Typing presence | — | ⭐ | `/cmd/threads/{id}/typing`. |

## 3. Composer and chat rendering

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 3.1 | Markdown with code fences, syntax highlight | `ChatMarkdown.tsx`, `markdown/` | ✅ | `NoeMarkdownBlock.razor`, `NoeMarkdownCodeView.razor`, `NoeMarkdownSegments.cs`. |
| 3.2 | Math rendering (`mathRenderingEnabled`) | `settings.ts` | ❌ | — |
| 3.3 | Tool-call / command blocks | `CommandBlock.tsx` | 🟡 | `NoeMessageRow.razor`; no collapsible command block with exit code and duration. |
| 3.4 | Citations / cite selection (`chat.citeSelection`) | `assistantCitations.ts` | 🟡 | Quote selected transcript text into the composer (`chat-actions.js` `quoteMarkdown`, `BotStream.razor`). Missing: assistant source citations. |
| 3.5 | Find in chat (`chat.find`, `FindBar.tsx`) | | ✅ | Mod+F find bar, Enter/Shift+Enter/F3, CSS Custom Highlight API (`wwwroot/js/chat-actions.js`). |
| 3.6 | Turn navigation (`thread.nextTurn/previousTurn`) | | ✅ | Alt+Shift+Up/Down between user turns (`chat-actions.js` `jumpTurn`). |
| 3.7 | Open thread at last user message | | 🟡 | Sticky stream scroll only (`noe-ui.js`). |
| 3.8 | Attachments (images/files), paste, drag-drop | `chatAttachment.ts`, `attachments.*` | ✅ | `/upload/attachments`, `AttachmentCasStore.cs`; native wire sends images and audio (`NativeProviderWire.cs`). |
| 3.9 | Rich composer (Tiptap): inline chips, mentions, context strip | `ComposerPromptEditorTiptap.tsx` | 🟡 | `ComposerContext.razor` menus over the plain `<textarea>` (`VoiceComposer.razor`). Missing: inline chips. |
| 3.10 | File picker / `@file` mention | `projects.searchEntries` | ✅ | `@query` over the project's approved file list (`ComposerContextModel.cs`). |
| 3.11 | Slash menu with skills | | ✅ | `/query` at prompt start lists built-in commands + learned project skills. |
| 3.12 | Draft persistence | `composerDraftStore` | ✅ | `noe-ui.js` `noe-draft:` + server-side UI-state store (`Persistence/NoeUiStateStore.cs`, secret-filtered by `NoeUiSecretFilter`). |
| 3.13 | Send variants: send & new thread, send background, send & next | `composer.send*` | 🟡 | Modes `send`, `queue`, `aside`, `steer`. Missing: send+new, background send. |
| 3.14 | Stash composer (`composer.stash`) | | ✅ | Mod+S stash, per-project restore list (`NoePromptStashEntry`). |
| 3.15 | Dictation / voice | `apps/web/src/speech` | ✅ ⭐ | 3-tier cascade: model audio → browser STT → HomeLab `stt-proxy`. Missing vs T3: custom words, filler removal, translate, on-device model. |
| 3.16 | Read-aloud (TTS) | `readAloud.ts` | 🟡 | Browser `speechSynthesis` only (`chat-actions.js`). Missing: provider voices. |
| 3.17 | Diff panel (per turn / per thread) | `DiffPanel.tsx` | ✅ | `NoeMonacoDiffEditor.razor`, `SidePaneTab.Diffs`. Preferences control diff layout, wrapping, trim whitespace, and unchanged regions. Viewed-file tracking remains open. |
| 3.18 | Code / file viewer & editor | `components/files` | ✅ | `NoeMonacoEditor.razor`, `SidePaneTab.Code`. |
| 3.19 | Open in external editor | | ❌ | Browser-supported editor links and hosted editors are in scope. Launching arbitrary local executables is outside scope. |
| 3.20 | Open thread in another window or tab | `ThreadPopoutHost.tsx` | ✅ | The Views menu in `ProjectViewMenu.razor` opens the current scoped thread route in a new browser tab. |
| 3.21 | Prompt suggestions | | ❌ | — |
| 3.22 | Right panel tabs (diff / terminal / preview / files) | `RightPanelTabs.tsx` | 🟡 | `SidePane.razor`: Checklist, Code, Diffs, Git, Routines, Soul, Terminal (with Preview), Workers. Alt+M expands the panel. A dedicated PR tab remains open. |

## 4. Keyboard, command palette, navigation

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 4.1 | Command palette | `CommandPalette*.tsx` | 🟡 | `CommandPalette.razor` + `CommandPaletteCatalog.cs`: projects, threads (Mod+E), settings search (Mod+,), recents, server search. Missing: per-thread actions, themes, port forwards. |
| 4.2 | Palette shortcut Ctrl/Cmd+K | `commandPalette.toggle` | ✅ | `wwwroot/js/noe-ui.js`. |
| 4.3 | Chord shortcuts | — | ✅ | `g h/n/s/p` + `g <letter>` per settings section, `g 1–9` to switch workspace, `g c` for a new workspace, 1.2 s chord window (`wwwroot/js/noe-shortcuts.js`, bindings from `CommandPaletteCatalog.KeyBindings`). |
| 4.4 | User-configurable keybindings + settings page | `keybindings.ts`, `_chat.settings.keybindings.tsx` | 🟡 | Preferences includes searchable shortcut overrides with reset. Stored for the current viewer in this browser. The command palette opener retains its fixed shortcut. Cross-device sync and T3’s conditional keybindings remain open. |
| 4.5 | Thread jump 1–9, next/prev, recent | `thread.jump.*`, `thread.recent.*` | ✅ | Alt+Shift+1–9 jumps to a visible worker in sidebar order. Alt+J/K cycles through those workers. Alt+1–9 and Alt+Up/Down navigate projects. Alt+Backquote returns to the last visited thread or project. |
| 4.6 | Sidebar toggle, right-panel toggle/maximize | `sidebar.toggle`, `rightPanel.*` | ✅ | Mod+B toggles the sidebar. Alt+B toggles the project panel. Alt+M expands or restores an open panel. Ctrl/Cmd+Shift+M opens the bot model picker while drafting. |
| 4.7 | Back/forward history, swipe navigation | `navigation.back/forward` | 🟡 | Mod+[ / Mod+]. Missing: swipe. |
| 4.8 | Reopen closed view | | 🟡 | The Views menu reopens the last closed worker thread. General closed-view history is missing. |
| 4.9 | Saved views | `SavedViewsMenu.tsx` | 🟡 | The Views menu saves or removes project and worker routes in browser storage. Custom view layouts and cross-device sync remain open. |
| 4.10 | Project search (`projects.searchContents`) | | ✅ | `ProjectContentSearch.razor` and `ProjectWork.Files.cs` search the attached repositories on the project's server with bounded text matching and provide file and line results. |

## 5. Git, VCS, worktrees, pull requests, review

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 5.1 | Branch status subscription | `apps/server/src/vcs` | 🟡 | Git side-pane tab (`ProjectGitPanel.razor`, `ProjectWork.Git.cs` on the project's server) shows branch, ahead/behind, changes on load and manual refresh. Missing: live push stream. |
| 5.2 | Branch picker / switch / create ref | `BranchPicker.tsx` | ✅ | `ListBranchesAsync`, `Checkout`, `CreateBranch` (`NoeGitModels.cs`). |
| 5.3 | Pull, auto-fetch interval, auto-pull | `automaticGitFetchInterval`, `defaultAutoPull` | 🟡 | Manual `Fetch` / `Pull`. Missing: auto-fetch, auto-pull. |
| 5.4 | Git actions: commit / push / open PR (stacked) | `GitActionsControl.tsx` | 🟡 | Stage/unstage (all), commit, push, default-branch confirmation. Missing: open PR from the panel; `StackedPrService` still has no UI. |
| 5.5 | Worktree create/remove, base branch picker | `vcs.createWorktree/removeWorktree` | 🟡 | `CreateWorktree` (with base branch) + `ListWorktreesAsync`, in the project's folder on its server. Missing: remove. |
| 5.6 | Worktree cleanup policy | `worktreeCleanup`, `worktreeOnMerge` | ❌ | — |
| 5.7 | Worktree setup scripts + approval | `WorktreeLayoutApprovalDialogHost.tsx` | ❌ | — |
| 5.8 | Project scripts (run buttons) | `ProjectScriptsControl.tsx` | ❌ | — |
| 5.9 | PR list page with filters + stats | `routes/_chat.pull-requests.tsx` | 🟡 | Settings → Reviews lists pull requests and issues with state filters, using a project credential in the workspace vault. No cross-project statistics. |
| 5.10 | PR detail: checks, activity, artifacts, diff | `pullRequests.detail/checks/...` | 🟡 | Same component: PR detail with check runs / commit statuses. Missing: activity, artifacts, in-app diff. |
| 5.11 | PR review: threads, reply, resolve, submit, reactions | `pullRequests.submitReview/...` | ❌ | Review panel is read-only by design; every link opens GitHub. |
| 5.12 | PR actions: merge, update branch, revert, labels, reviewers | `pullRequests.runAction/...` | 🟡 | Server-side merge executor + `VerificationRound`. UI routes `prs/{n}/merge|update-branch|revert` remain unhandled (`IsUnconfiguredCommand`). |
| 5.13 | AI review guide for PRs | `pullRequestReviewGuide.ts` | ❌ | — |
| 5.14 | Source-control providers (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo) | `packages/source-control-*` | 🟡 | GitHub (App + Enterprise API base for reviews) only. |
| 5.15 | Clone / publish repository | | 🟡 | Attach a repository by its Git address; a server clones it. Missing: clone progress and publishing a new repository. |
| 5.16 | ⭐ Auto-merge with evidence + trusted policy | — | ⭐ | `VerificationRound`, `evidence_records`, policy from trusted base. |

## 6. Providers, models, accounts

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 6.1 | Codex (app-server + ChatGPT auth) | `provider/Codex*` | 🟡 | Workspace-scoped CLI login, account catalog discovery through app-server, and `codex exec` turns. Native provider session resumption remains open. |
| 6.2 | Claude Code | `provider/Claude*` | 🟡 | Workspace-scoped CLI inference and guided browser sign-in with a one-time code. T3’s persistent Agent SDK session lifecycle remains open. |
| 6.3 | Direct API: OpenAI / Anthropic / Google / Mistral / xAI | — | ✅ ⭐ | Native HTTP clients for OpenAI Chat/Responses, Anthropic, Gemini, Mistral, xAI and compatible endpoints. |
| 6.4 | OpenCode | `packages/provider-opencode` | 🟡 | Official OpenCode CLI chat, model discovery and account import. No native session resume. |
| 6.5 | Pi | `packages/provider-pi` | 🟡 | Same as 6.4 (`src/Noe.Provider.Pi`). |
| 6.6 | Antigravity (ACP) | `provider/Antigravity*` | 🟡 | Workspace owner login in Settings, headless `agy` streaming turns, and Noe tool translation. Noe uses the official CLI exclusively. Persistent provider sessions and account discovery remain open. |
| 6.7 | Cursor | `packages/provider-cursor` | ❌ | — |
| 6.8 | Kiro, Fx, Muse | `packages/provider-{kiro,fx,muse}` | ❌ | — |
| 6.9 | ACP registry | `packages/provider-acp-registry` | ❌ | — |
| 6.10 | Multiple instances per provider + load balancing | `providerInstance.ts` | 🟡 | Per-team subscriptions give multiple accounts. No weighted load balancing. |
| 6.11 | Provider install / update / auth flows in UI | `ProviderUpdatesAction.tsx` | 🟡 | Guided workspace sign-in and key checks in `/settings/team`. The container bundles Codex and supports on-demand CLI installation where configured. No provider update screen. |
| 6.12 | Model catalog: favorites, hidden, order, custom models | `setModelFavorites`, `hiddenModels` | 🟡 | The composer has a provider rail, favorites saved in the browser and cross-provider search. Manual ordering, hiding and full custom model editing remain open. |
| 6.13 | Fallback model selection | `fallbackModelSelection` | 🟡 | Provider fallback only in the legacy adapter path (`LiveDispatch.cs`). No setting. |
| 6.14 | Usage limits per provider, snooze when limited | `providerUsageLimits.ts` | 🟡 | Models and Analytics share `SharedLimits.razor`. Codex reads `account/rateLimits/read` from the workspace app server. Claude reports available windows through `rate_limit_event`. Automatic snooze is missing. |
| 6.15 | ⭐ Per-team Vault-isolated credentials | — | ⭐ | Native engine resolves decrypted workspace providers per workspace (`NoeAgentEngine`), `Noe.Secrets` (AES-256-GCM). |
| 6.16 | Text generators for titles / branch names / commit messages | `textGeneration/` | ❌ | — |

## 7. Tools, MCP, agent-facing orchestration

The file tools in `NoeAgentTools.cs` read, list, search, write and edit within the workspace. Eligible project bot turns also have the three worker tools in row 7.3. The `NoeToolCatalog` has three actions and an MCP request handler. In a project that publishes itself, owners' turns also run shell commands on the connected servers (R1). Interactive `request_user_input` remains open.

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 7.1 | MCP servers for agents: add / import / OAuth / per-project disable | `mcp/AgentMcpServers.ts` | 🟡 | `/cmd/mcp/*`, `/settings/mcp`. **Configured servers are not exposed to native agents.** Missing: per-project disable, tool approval memory. |
| 7.2 | MCP gateway | `McpGateway.ts` | 🟡 | `NoeMcpHandler` implements initialization, discovery, and calls over the Noe action catalog. External MCP interoperability and existing configured-server execution require end-to-end verification. |
| 7.3 | Orchestrator MCP for agents (`delegate_task`, `task_status`, …) | `mcp/OrchestratorMcpService.ts` | 🟡 | Native project bots can use `delegate_task`, `task_status` and `task_cancel` on authorized build turns. A turn can start any number of workers. `mission.plan` starts all steps without prerequisites at once and starts dependent steps when their prerequisites finish. Workers run on the paired servers, never in the coordination server. Workers receive recent parent context. `task_wait` blocks on commit events, so a waiting bot makes no model calls. Results it has read start no further turn. When all workers of a request settle and the parent is idle, one read-only turn summarizes them, including failures. Newer user turns take priority. Cancelled and manual workers leave reports for the next turn. The full T3 MCP surface remains open. |
| 7.4 | `send_to_user`, `request_secret` tools | `toolkits/message` | ✅ | `user.secret` opens a private form in the chat. The value goes to the vault, and `run_command` puts it into the environment of a command by name and hides it in the output (`ProjectSecrets.cs`). `secrets.list` gives the names. Settings → Vault manages them and shares workspace secrets with bots. Text that a bot writes during a turn already shows in the chat, so `send_to_user` has no use. |
| 7.5 | HTML preview / render tool | `htmlRender/` | ❌ | — |
| 7.6 | Browser preview automation for agents | `PreviewAutomationBroker.ts` | ❌ | — |
| 7.7 | Device/simulator tools | `toolkits/device` | ➖ | — |
| 7.8 | Skills (enable/disable, slash menu) | `disabledSkills`, `showSkillsInSlashMenu` | ✅ ⭐ | `/api/teams/skills`, auto-learned `SKILL.md`, composer slash menu (3.11). |
| 7.9 | Tool search / per-thread tool overrides | `toolkits/toolSearch` | 🟡 | `NoeToolCatalog` implements search, explain, and execute with scoped checks. Per-thread overrides remain open. |
| 7.10 | Agent feedback channel | `toolkits/feedback` | ❌ | — |
| 7.11 | Secret providers (1Password etc.) | `packages/secret-provider-*` | 🟡 | Built-in Vault only. |
| 7.12 | ⭐ Bot Soul (standing rules captured from chat) | — | ⭐ | Separate Soul and Instructions tabs in `SoulEditor.razor`. Bot files under `@bot/` persist outside the checkout and are scoped to the workspace and project. |

## 8. Automation: scheduled tasks, workflows, issues

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 8.1 | Scheduled tasks: cron / interval / once (`scheduledTasks.upsert/runNow/setEnabled`) | `scheduledTasks/Schedule.ts` | ✅ | Routines run on cron with a time zone, every few minutes, once, after a reply, when an agent finishes or when idle, in the bot's chat or a new agent (`LiveRoutineStore.cs`, `LiveRoutineRuns.cs`, `BotRoutineRunnerService.cs`). Bots create them with `routines.save`. The Routines tab shows each run and its result. |
| 8.2 | Webhook-triggered tasks: signed URL, filter, template, dedupe, delivery log, rotate token | `scheduledTasks/webhook*.ts` | 🟡 | Events ingress with streaming HMAC + JSON-Pointer filters (`src/Noe.Events`, `docs/events-cookbook.md`). Handlers `enable/disable/approve` are live (`LiveCommands.cs:45`). **`/cmd/webhooks/reconcile` returns 503 in live mode**: it routes through `AcknowledgeAsync` → `LiveActionAsync` `default: Unavailable` (`NoeAppEndpoints.cs:486`, `LiveAdministration.cs:125`). |
| 8.3 | Workflows (multi-agent scripts, forge, run history, resume) | `apps/server/src/workflows/*`, `/workflows` route | 🟡 | `FanOutDispatcher.cs` + `NoeAgentBranchRunner.cs` run fan-outs. Missing: user-authored workflow definitions, a run list, and resume. |
| 8.4 | Issues page + GitHub / Linear / Jira trackers (`issues.*`, `issueTrackers.*`) | `routes/_chat.issues.tsx`, `packages/issue-tracker-*` | ❌ | The workboard (`WorkboardEndpoints.cs`) is internal work items, not external trackers. |
| 8.5 | Brain-dump triage into work items | — | ⭐ | `POST …/work-items/triage` (`WorkboardEndpoints.cs`). |
| 8.6 | Home widgets (`homeWidgets.*`) | `homeWidgets.ts` | ❌ | `Home.razor` is fixed. |
| 8.7 | Milestones | `milestones/` | ❌ | — |
| 8.8 | Triage (`server.prepareTriage`) | `apps/server/src/triage` | 🟡 | `/cmd/findings/{id}/triage` (`NoeAppEndpoints.cs:471`). |
| 8.9 | Events dry-run / replay / emit | — | 🟡 | Live via `LiveEventAsync`. Demo mode echoes "queued" without doing anything (`AcknowledgeAsync`, `NoeAppEndpoints.cs:1717-1733`). |
| 8.10 | OS battery, lock and low-power controls for local background jobs | `BackgroundActivitySettings` | ➖ | Browser visibility and reconnect behavior are tracked separately. |

## 9. Terminal, preview, devices

| # | T3 feature | T3 source | Noe | Evidence / exact gap |
|---|---|---|---|---|
| 9.1 | Terminal: open / attach / resize / write / clear / close | `terminal/Manager.ts` | ✅ | `TerminalPane.razor` + `wwwroot/js/noe-terminal.js` + PTY tickets (`Noe.Web/Pty/*`). Runs on the project's server (`WorkerTerminals.cs`). Owners type, other members watch. |
| 9.2 | Multiple terminals, split h/v, next/prev, persistent per thread | `terminal.split*`, `PersistentThreadTerminals.tsx` | 🟡 | `TerminalWorkspace.razor` + `NoeTerminalLayout`: up to 8 tabs, ≤4 right/down splits per tab, ←/→ tab cycling; each pane has its own PTY ticket and inactive tabs stay mounted. Terminals belong to their thread and stay open on the server during a reload, a restart of Noe and an update of the worker (`noe-terminal.py`). Missing: global keybindings. |
| 9.3 | Terminal metadata (cwd, running command) | `subscribeTerminalMetadata` | ❌ | — |
| 9.4 | Ghostty terminal renderer | `packages/terminal-ghostty` | ➖ | — |
| 9.5 | In-app browser preview with URL bar, zoom, find, profiles | `preview.*` | 🟡 | `ProjectPreviewPane.razor` (Terminal tab): published sandbox previews or a typed URL in a sandboxed iframe after an explicit click, gated by `NoePreviewUrlPolicy` (https only, no credentials, no Noe origin, no loopback/private literals). Missing: zoom, find, profiles; live projections publish no previews yet. |
| 9.6 | Preview tunnel / port forwards / discovered servers | `enablePreviewTunnel` | ❌ | Sandbox ports are not surfaced. |
| 9.7 | Recording (key/mouse overlays) | `browserRecording*` | ❌ | — |
| 9.8 | Device simulators | `device/*` | ➖ | — |
| 9.9 | ⭐ Sandbox fleet: Agent 37 pool, sleep/wake, snapshots, cost | — | ⭐ | `/sandboxes`, `/cmd/sandboxes/{id}/*`, `src/Noe.Sandboxes`. `sandboxes/create` is unhandled. |

## 10. Settings (one row per named T3 settings panel)

The 16 Settings sections cover Team & Models, Voice, Repositories, Reviews, Vault, Policy, Skills,
MCP, Members & Shares, Fleet & Spend, Sandboxes, Events, Analytics, Audit, Recoverability and Onboarding.

| # | T3 route (`apps/web/src/routes/_chat.settings.*.tsx`) | Noe | Exact gap |
|---|---|---|---|
| 10.1 | `general` | 🟡 | Workspace name. Missing machine environment identity, background activity profiles, and notification preferences. |
| 10.2 | `appearance` (theme, fonts, smoothing, chat width, row layout) | 🟡 | Preferences controls transcript spacing and timestamps, project status badges, and editor/diff font size. Dark presentation by product choice. Interface motion can follow the device or reduce animations in this browser. Chat width and theme editing remain open. |
| 10.3 | `chat` (send shortcut, follow-up, streaming, rich text) | 🟡 | Enter steers an active text turn. Ctrl/Cmd+Enter queues, and Shift+Enter inserts a newline. Streaming presentation options remain open. |
| 10.4 | `providers` | 🟡 | `/settings/team` subscriptions + model defaults. Codex account catalog discovery is in this worktree. Missing ACP registry, usage limits, custom generator and account load-balancing setup. |
| 10.5 | `keybindings` | 🟡 | Preferences supports personal keyboard overrides in the browser. See 4.4 for the scope and limits. |
| 10.6 | `voice` | ✅ | `/settings/voice`. |
| 10.7 | `secrets` | 🟡 | `/settings/vault` supports owner-managed workspace secrets and replacement. Missing external secret providers and T3-style secret references. |
| 10.8 | `access` (pairing, device approval) | 🟡 | `/settings/members` (invites, roles, sessions). |
| 10.9 | `connections` (peer links) | ❌ | Fleet stores Tailscale, NetBird and SSH connections. Paired monitors report CPU, memory, disk and uptime. Job routing and handoff remain open. |
| 10.10 | `devices` | ➖ | — |
| 10.11 | `projects` (per-project overrides) | 🟡 | `/settings/repositories`. Missing inheritance, repo-specific actions and provider, worktree, or text-generation overrides. |
| 10.12 | `source-control` | 🟡 | GitHub App onboarding and workspace-scoped GitHub CLI sign-in for reviews in `WorkspaceGitHubCli`. Missing multi-host, writing preferences, merge attribution and review guide settings. |
| 10.13 | `integrations` (issue trackers) | ❌ | — |
| 10.14 | `tools` (MCP, agent tools) | 🟡 | `/settings/mcp` and `/settings/skills`. Missing per-thread overrides and complete gateway integration. |
| 10.15 | `scheduled-tasks` | 🟡 | Routines are in the project side pane. No list across projects. |
| 10.16 | `threads` (confirmations, auto-settle) | ❌ | — |
| 10.17 | `worktrees` | ❌ | — |
| 10.18 | `diffs` | 🟡 | Settings → Preferences controls inline and split view, whitespace, wrapping and unchanged regions. Preferences apply in this browser. |
| 10.19 | `browser` | ❌ | — |
| 10.20 | `storage` | 🟡 | Recoverability page + `BackupService`/`RestoreDrillRunner`. `/cmd/backup/create` and `/cmd/backup/drill` return 503 in live mode. |
| 10.21 | `diagnostics` | 🟡 | `/api/doctor` (owner only), `noe doctor` CLI. |
| 10.22 | `maintenance` | ❌ | — |
| 10.23 | `archived` | 🟡 | Preferences lists and restores personally archived threads in the selected workspace. Project archiving remains open. |
| 10.24 | `labs` | ❌ | Experiments and staged feature switches. |
| 10.25 | `snap-shot` | ❌ | — |
| 10.26 | `about` | 🟡 | `/_noe/version` and CLI build metadata. No About screen. |
| 10.27 | `open-source-licenses` | 🟡 | `THIRD_PARTY_NOTICES.md`, `docs/licenses-inventory.json`. No Settings viewer. |
| 10.28 | `beta` | ➖ | Desktop update channels. |
| 10.29 | ⭐ `policy` (freeze, auto-merge, rules) | ⭐ | `/settings/policy`. |

## 11. Usage, observability, storage

| # | T3 feature | Noe | Evidence / exact gap |
|---|---|---|---|
| 11.1 | Usage page: tokens / cost / limits by day / week / month / quarter (`/usage`, `usage.*` keybindings) | 🟡 | `/analytics` + CSV/JSONL export (`NoeAppEndpoints.cs` `AnalyticsCsvExportPattern`), `NoeCostChip.razor`, `/fleet` spend. Analytics shows searchable model usage, token counts and estimated cost for 24 hours, 7, 30 or 90 days. Live shared limit windows stay independent of this period. Shared account limits (`SharedLimits.razor`, `QuotaPacing.cs`, `QuotaAdvice.cs`, `QuotaSchedule.cs`) show 5h and 7d meters with target-pace markers, a pace status (use more, use less, on pace, just reset, limit hit) with the safe hourly or daily budget and projected run-out, Use next picks per provider, shift suggestions from over-paced to under-paced pools, per-pool details, and a 14-day or 3-day UTC reset schedule with a phone agenda. They auto-refresh every 5 minutes. Claude limits come from Anthropic's OAuth usage endpoint with the workspace's own Claude sign-in (`ClaudeUsageProbe.cs`: all 5h and 7d pools, extra usage in dollars, and the plan), merged with newer CLI stream reports. An expired sign-in is not refreshed by the probe; limits return after the next CLI run. Claude weekly reset grants show as a note. Codex reads plan, credit balance and reset credits from its app-server and the renewal date from the local ID token (`CodexWorkspaceRateLimits.cs`). Antigravity runs `agy --print /usage` in the workspace home, so each model group is a pool with 5h and 7d windows (`AntigravityWorkspaceRateLimits.cs`). GLM reads the z.ai plan monitor with the key of a workspace endpoint on `api.z.ai` or `open.bigmodel.cn`, giving 5h, 7d, MCP tools and the renewal date (`GlmWorkspaceRateLimits.cs`). xAI has no plan quota for API keys. Per-model aliases and price overrides remain open. |
| 11.2 | Per-thread usage in details panel (`threadDetailsUsageEnabled`) | 🟡 | — |
| 11.3 | OTLP export (traces, metrics, logs) | ❌ | — |
| 11.4 | Resource telemetry (CPU / RAM history per process) | 🟡 | `/fleet` utilization (`FleetDashboard.razor`). |
| 11.5 | Storage cleanup (artifacts / logs / worktrees after N days) | ❌ | — |
| 11.6 | Database vacuum / reclaim | ❌ | — |
| 11.7 | Audit log | ⭐ | `/audit` + export. |
| 11.8 | Recoverability / ledger reconcile | ⭐ | `/recoverability`, `/cmd/ledger/*`, `/cmd/recoverability/*`. |

---

## 12. Noe code review: runtime and simplification findings

Ranked by impact. Each can be acted on independently of the parity rows.

### R1 (runtime): MCP tools for native agents
- Agents of every project have file tools and a full shell on the server that has the project's files (`WorkerShell`,
  `WorkerCheckouts`). Project bots can also delegate work and read task status.
- Bots can ask the user and request secrets. Configured MCP servers and remote orchestration remain open (7.1, 7.3).
- Fix: MCP tool exposure, then a Needs-You-backed `request_user_input`. Effort: M.

### R2. Provider setup

The native provider selector routes direct API requests to the HTTP clients and CLI subscriptions to
workspace-specific account directories. CLI inference requires an installed executable and a workspace
login or credential. `ProviderConnect.razor` drives native login and API model discovery.
Sign-in checks for an installed command, successful exit and a workspace login file.
Codex can refresh account limits without a model turn. Claude reports limits during turns when the CLI provides them. Other providers and continuous account health checks remain open.

### S1: three provider stacks, one serves chat
- Native engine (chat, workers, compaction hook) ← production.
- `Noe.Providers`, `Noe.Provider.{OpenCode,Pi}` ← compaction adapters and doctor probes.
- Proposal: finish R2, move compaction and doctor probes to `INoeModelClient`,
  the vendored closure and the unused Noe adapters with their replay tests. Effort: L. Largest LOC and maintenance payoff.

### S2: Demo/seeded code paths inside production handlers
- `Projections/SeededNoeProjectionReader.cs`, `SeededDemoModels.cs`, `Streaming/NoeDemoState.cs`, `IsDemo` branches in
  `Endpoints/NoeAppEndpoints.cs`, `ISeededDemoMutator` fallbacks in `NoeAppState`.
- Demo mode reports success for actions that do nothing live (`AcknowledgeAsync`, `NoeAppEndpoints.cs:1717`; `FallbackAsync`, `:526`),
  hiding the live 503s in §8.2 and §10.20.
- Proposal: move the seeded reader to a test-only assembly; delete `IsDemo` from handlers. Effort: M.

### S3: Command routing spread over several places, with aliases
- `/cmd/*` is registered in `NoeAppEndpoints.cs`, `LiveCommands.cs`, `Pty/PtyEndpoints.cs`, `Push/PushEndpoints.cs`, plus the
  `FallbackAsync` catch-all with a hand-maintained `IsUnconfiguredCommand` list (`NoeAppEndpoints.cs:509`) that is already stale
  (`push/subscribe`, `pty/tickets`).
- Duplicate aliases: `/cmd/secrets` + `/cmd/secrets/set`; `/cmd/share/*` + `/cmd/shares/*`; `members/*` + `workspace/members/*`;
  `sessions/{id}/revoke` + `settings/sessions/{id}/revoke`.
- Proposal: one static command table (route, role, step-up, handler) with one canonical path each. Effort: M.

### S4: Blazor bypasses the command layer
- `NoeAppState` (1,775 LOC, plus `NoeAppState.Persistence.cs`) calls dispatcher, workboard, Needs You and mutator services
  directly; HTTP `/cmd/*` adds role checks, step-up, audit and publish. The new git panel adds another direct path
  (`INoeProjectGitService.RunAsync`), which takes a `ViewerContext` but bypasses `/cmd` audit.
- Proposal: route Blazor actions through the same in-process command handlers. Effort: M–L.

### S5: Web-layer SQLite writers bypass the single-writer actor
- `Projections/Live/SqliteLiveWorkspaceStore.cs` writes `noe.db` with its own connection and `synchronous=NORMAL`, while README
  foundation 2 promises `synchronous=FULL` single-writer group commit (`Noe.Data/Writers/SqliteWriterActor.cs`).
- The new UI-state store adds a separate `ui-state.db` (`Persistence/NoeUiStateStore.cs`) with coalesced writes; that is fine for
  preferences but should be documented as a non-authoritative durability class.
- Proposal: route `app_*` writes through `ISqliteWriteExecutor`. Effort: M.

### S6: Polling where the design promises push
- `/_noe/version` polls every 60 s (`noe-ui.js` `VERSION_POLL_MS`); push `build.changed` over the connected SignalR hub.
- Git panel status is load/refresh only (5.1); push branch/dirty changes when an agent writes. Effort: S each.
- (Both chat adapters still poll the settled receipt on interruption.)

### S7: Large files that slow change
| File | LOC | Suggested split |
|---|---|---|
| `Noe.Web/Endpoints/NoeAppEndpoints.cs` | 2,530 | Falls out of S3. |
| `Noe.Web/Blazor/State/NoeAppState.cs` | 1,775 | Read model vs actions (S4). |
| `Noe.Web/Blazor/Components/VoiceComposer.razor` | 1,334 | Voice capture vs composer vs model/effort controls. |
| `Noe.Web/Blazor/Components/SidePane.razor` | 987 | One component per `SidePaneTab`. |
| `Noe.Host/Agents/Providers/NativeProviderWire.cs` | 933 | One writer/decoder per wire API. |

### S8: Dead or unwired UI affordances
- Buttons whose commands are unhandled (`IsUnconfiguredCommand`): sandbox create, mesh enroll/revoke, share public-route,
  swarm pause, PR merge/update-branch/revert.
- Live-mode 503s: `/cmd/backup/create`, `/cmd/backup/drill`, `/cmd/webhooks/reconcile`.

---

## 13. Remaining gaps, prioritized

1. **MCP tools for native agents** (7.1).
2. **Provider setup**: ongoing account health checks and provider updates (R2, 6.1–6.3).
3. **Review detail**: activity, artifacts and in-app diffs (5.9–5.10, 10.12).
4. **PR actions**: open PR from the git panel; merge / update-branch / revert handlers (5.4, 5.12).
5. **Shared authorization and audit for in-process actions** (S4, 1.6).
6. **Queued message edit + reorder** (2.3); unsettle / auto-settle (2.7); per-turn undo (2.15).
7. **Advanced keybindings** for conditional bindings and cross-device sync, plus palette thread actions (4.1, 4.4).
8. Terminal metadata and keybindings (9.2, 9.3); preview publishing from live sandboxes (9.5, 9.6).
9. **Orchestrator MCP** for agents (7.3); issue trackers (8.4); scheduled-task interval/one-shot/history (8.1).
10. Wire **backup create/drill** and **webhooks reconcile** live handlers (10.20, 8.2).
11. Lower priority: fork, tags/groups, math, citations, advanced saved views, worktree cleanup/setup/scripts, OTLP,
    storage cleanup, more source-control hosts and providers (2.12, 2.14, 3.2, 4.9, 5.6–5.8, 11.3–11.6, 5.14, 6.7–6.9).

## 14. Platform surfaces beyond browser Settings

| # | T3 surface | Source | Noe | Evidence and gap |
|---|---|---|---|---|
| 14.1 | Native desktop windows, tray, IPC, local backend bootstrap, updater | `apps/desktop/src/{app,backend,ipc,updates,window}` | ➖ | Web notifications are tracked in 1.10. |
| 14.2 | Server-assisted SSH environment onboarding | `apps/desktop/src/{ssh,wsl}` | 🟡 | Fleet registers SSH endpoints. Guided remote setup is in scope. Local WSL setup is outside scope. |
| 14.3 | Mobile PWA environment switching and reconnect | `apps/mobile`, `apps/mobile-nitro` | 🟡 | Responsive Noe PWA and SignalR reconnection. Linked-environment management in the PWA remains open. |
| 14.4 | Browser capture, picture-in-picture and embedded preview selection | `apps/desktop/src/{preview,snapShot}` and `packages/contracts/src/previewCapture.ts` | ❌ | Preview infrastructure exists. User-mediated browser capture, capture-to-chat, and browser-supported picture-in-picture remain open. |
| 14.5 | Account-aware web preview | `packages/contracts/src/{browserImport,browserProfile,desktopBrowser}.ts` | ❌ | Authenticated web previews are in scope. Reading or importing profiles from the local OS is outside scope. |
| 14.6 | Environment, machine, organization, and project preferences | `SettingsScopeContext.tsx`, `SettingInheritance.tsx`, `settings.ts` | 🟡 | Noe scopes credentials to workspace and supports per-bot model pins. Settings lacks explicit scope selectors and inherited values across environments and projects. |
| 14.7 | Managed policy and client RPC permissions | `packages/contracts/src/{managedPolicy,clientRpcPermissions}.ts` | 🟡 | Noe gates work by workspace roles and policy. Managed client settings and RPC permission management differ. |
| 14.8 | Dashboard widgets and milestones | `packages/contracts/src/{homeWidget,milestones}.ts` | 🟡 | Noe Inbox, proof summaries and mission checklist exist. Configurable widgets and explicit milestones remain open. |
| 14.9 | Localized web and PWA interface | `apps/desktop/src/i18n` | ❌ | Web interface translation and locale preferences remain open. |


## PWA capabilities

| Capability | Status | Evidence |
|---|---|---|
| Install on supported devices | Present | `wwwroot/manifest.webmanifest` includes standalone display and regular and maskable icons. |
| Mobile navigation and connection recovery | Present | `css/t3-mobile-shell.css` and `js/noe-ui.js` provide responsive layout and SignalR reconnect handling. |
| Offline recovery screen | Present | `wwwroot/sw.js` provides the connection-required screen. Workspace content still requires a connection. |
| Web Push, Inbox links and app badges | Partial | `Push/PushEndpoints.cs` and `wwwroot/sw.js` handle subscriptions, notification click routing and badges where supported. Device permission UX and installed-device verification are separate. |
| Share a project or thread and open app shortcuts | Present in code | `ProjectViewMenu.razor`, `js/noe-share-link.js` and the manifest implement sharing with copy-link fallback and app shortcuts. Installed-device verification remains open. |
| Screen capture and picture-in-picture | Open | Keep both in scope where the browser supports them. |
| Locale controls and translations | Open | Applies to the same interface in the browser and installed PWA. |

## 15. Upstream contract index

Each table lists the declared identifiers at the pinned T3 revision. Combine the namespace and name with a period to recover the identifier. Read this index with the feature assessment above, which groups related methods and distinguishes source coverage from live verification.

### WebSocket RPC methods (258)

| Namespace | Names |
|---|---|
| `Standalone` | `subscribeProjectClones`, `subscribeVcsStatus`, `subscribeVcsBranch`, `subscribeWorktreeSetup`, `subscribeTerminalMetadata`, `subscribePreviewEvents`, `subscribeHtmlPreviewTheme`, `subscribeDiscoveredLocalServers`, `subscribeDeviceState`, `subscribeServerConfig`, `subscribeServerLifecycle`, `subscribeAuthAccess`, `subscribeResourceTelemetry` |
| `agentFeedback` | `answerRequest` |
| `agentSessions` | `scan`, `import` |
| `assets` | `createUrl`, `persistChatAttachments` |
| `attachments` | `createUploadUrl`, `delete` |
| `cloud` | `getRelayClientStatus`, `installRelayClient` |
| `device` | `configure`, `list`, `testHost`, `easAccount`, `simlockIdentity`, `open`, `close`, `shutdown`, `detail`, `action` |
| `filesystem` | `browse`, `getMetadata` |
| `git` | `runStackedAction`, `resolvePullRequest`, `preparePullRequestThread` |
| `guestShare` | `create` |
| `homeWidgets` | `subscribe`, `delete`, `applyEdits` |
| `issueTrackers` | `list`, `connect`, `bindProject` |
| `issues` | `list`, `detail`, `summaries`, `comments`, `templates`, `candidates`, `create`, `comment`, `update`, `setState`, `react`, `linkedThreads` |
| `mcpApps` | `callTool`, `toolInfo`, `readResource`, `updateModelContext` |
| `mcpGateway` | `servers`, `serverIcons`, `signIn.start`, `signIn.complete`, `signOut` |
| `peerLinks` | `list`, `names`, `link`, `unlink`, `answerRequest`, `subscribeThread`, `threadHistoryPage`, `threadItem`, `pairClient`, `pairLink` |
| `preview` | `open`, `resize`, `adjust`, `close`, `list`, `clearProfile`, `reportProfiles`, `reportStatus`, `stopLocalServer` |
| `projectClone` | `start`, `cancel`, `retry` |
| `projects` | `listEntries`, `listIgnoredFiles`, `readFile`, `searchContents`, `searchEntries`, `writeFile`, `mutate`, `ensureScratch`, `createNew`, `createFromThread` |
| `provider` | `uploadFeedback`, `mcpSignIn.start`, `mcpSignIn.complete`, `auth.start`, `consumeResetCredit`, `auth.complete`, `chatgpt.reconnect-profile`, `chatgpt.import-profile`, `chatgpt.handoff.subscribe`, `auth.respond`, `auth.cancel`, `auth.removeMethod`, `auth.logout`, `auth.subscribe`, `install.start`, `install.cancel`, `install.subscribe`, `install.remove` |
| `pullRequests` | `list`, `listStats`, `filterOptions`, `summary`, `routing`, `routingIdentity`, `stack`, `linkedThreads`, `detail`, `preview`, `checks`, `activity`, `artifacts`, `reviewGuide`, `generateReviewGuide`, `threadComments`, `diffFileContents`, `filesViewed`, `changeBreakdown`, `setFilesViewed`, `runAction`, `update`, `comment`, `updateComment`, `submitReview`, `replyToThread`, `setThreadResolution`, `setReaction`, `invalidate`, `reportState`, `subscribeRefreshes`, `subscribeLinkedThreadRefreshes`, `reviewerCandidates`, `requestReviewers`, `labelCandidates`, `setLabels` |
| `review` | `getBranchCommits`, `getDiffPreview`, `getDiffFileContents` |
| `scheduledTasks` | `subscribe`, `upsert`, `setEnabled`, `delete`, `runNow`, `rotateWebhookToken`, `listWebhookDeliveries`, `getWebhookDelivery` |
| `secrets` | `answerRequest`, `storePasted` |
| `server` | `probe`, `getConfig`, `getNpmRelease`, `refreshProviders`, `getProviderRuntimeModeLimits`, `updateProvider`, `updateServer`, `updateServerWithProgress`, `commitDesktopUpdate`, `upsertKeybinding`, `removeKeybinding`, `runStorageCleanup`, `getStorageCleanupReport`, `getDatabaseStorage`, `reclaimDatabaseSpace`, `getSettings`, `updateSettings`, `discoverSourceControl`, `checkSecretSource`, `searchAcpRegistry`, `prepareAcpRegistryAgent`, `uninstallAcpRegistryManagedBinary`, `acceptAcpRegistryUrlAuth`, `listAcpRegistrySessions`, `importAcpRegistrySession`, `deleteAcpRegistrySession`, `listAcpRegistryProviders`, `setAcpRegistryProvider`, `disableAcpRegistryProvider`, `logoutAcpRegistry`, `getTraceDiagnostics`, `getProcessDiagnostics`, `getHostResources`, `getProcessResourceHistory`, `getResourceTelemetryHistory`, `retryResourceTelemetry`, `checkOtlpEndpoint`, `listTextGeneratorModels`, `prepareTriage`, `signalProcess`, `reportClientActivity`, `getUsageSummary`, `refreshUsageRates` |
| `shell` | `openInEditor` |
| `sourceControl` | `lookupRepository`, `cloneRepository`, `publishRepository`, `publishHost`, `signInStart`, `signInWait`, `signInCancel`, `appAccess`, `starred`, `star` |
| `terminal` | `open`, `attach`, `observe`, `write`, `resize`, `clear`, `close` |
| `threadHandoff` | `options`, `start`, `cancel`, `adopt` |
| `threads` | `moveWorkspace` |
| `tools` | `list`, `agentMcpServers` |
| `vcs` | `pull`, `refreshStatus`, `listRefs`, `createWorktree`, `removeWorktree`, `createRef`, `switchRef`, `init`, `refreshBranch` |
| `workflows` | `subscribe`, `counts`, `get`, `about`, `answer`, `resume`, `cancel`, `getDefinition`, `saveDefinition`, `deleteDefinition` |
| `workspace` | `listFolders`, `scanFolders`, `taskFolder`, `addTaskFolderRepository`, `layoutCommands`, `approveLayoutCommands` |
| `worktreeSetup` | `cancel` |

### Orchestration command literals (65)

| Namespace | Names |
|---|---|
| `Standalone` | `defer_start`, `steer_active`, `restart_active`, `queue_after_active`, `start_immediately` |
| `checkpoint` | `rollback` |
| `delegated_task` | `request`, `wake-policy`, `completion-delivery.acknowledge`, `completion-delivery.dispose` |
| `message` | `dispatch` |
| `notification` | `delivery.accept` |
| `prepared-run` | `release`, `progress`, `fail`, `retry` |
| `provider` | `switch` |
| `provider-session` | `detach` |
| `queue` | `resume` |
| `queued-message` | `promote-to-steer` |
| `queued-run` | `start`, `reorder`, `cancel`, `edit` |
| `run` | `interrupt` |
| `runtime-request` | `respond` |
| `subagent` | `stop` |
| `thread` | `stop`, `create`, `archive`, `guest-share.close`, `guest-message.dismiss`, `unarchive`, `delete`, `settle`, `auto-settle`, `unsettle`, `snooze`, `unsnooze`, `auto-settle.set`, `pin`, `unpin`, `tag.set`, `group.set`, `tool-overrides.set`, `pin.reorder`, `active.reorder`, `visit`, `mark-unread`, `metadata.update`, `pull-request.link`, `pull-request.unlink`, `pull-request-link.sync`, `issue.link`, `issue.unlink`, `pull-request.watch`, `pull-request.sync`, `title.regeneration.complete`, `runtime-mode.set`, `interaction-mode.set`, `model-selection.set`, `user-input.dismiss`, `fork`, `merge_back`, `created.record` |

### Static keybinding commands (62)

| Namespace | Names |
|---|---|
| `appearance` | `cycle` |
| `chat` | `new`, `newLocal`, `newWithoutProject`, `find`, `citeSelection` |
| `commandPalette` | `toggle` |
| `composer` | `stash`, `sendAlternate`, `sendBackground`, `sendAndNewThread`, `sendAndNextThread`, `dictation`, `host`, `cycleHost`, `effort`, `increaseEffort`, `decreaseEffort`, `mode`, `workspace`, `previousWorktree`, `branch` |
| `diff` | `toggle` |
| `editor` | `openFavorite` |
| `filePicker` | `toggle` |
| `navigation` | `back`, `forward` |
| `preview` | `toggle`, `refresh`, `focusUrl`, `zoomIn`, `zoomOut`, `resetZoom`, `find` |
| `projectSearch` | `toggle` |
| `pullRequest` | `copyNumber` |
| `rightPanel` | `toggle`, `new`, `toggleMaximized`, `close` |
| `sidebar` | `toggle` |
| `terminal` | `toggle`, `split`, `splitVertical`, `new`, `close`, `previous`, `next` |
| `theme` | `select` |
| `themeEditor` | `toggle` |
| `threadPanel` | `toggle` |
| `usage` | `open`, `cost`, `tokens`, `limits`, `period.day`, `period.week`, `period.month`, `period.quarter` |
| `view` | `reopenClosed` |
| `workspace` | `focusNext`, `focusPrevious` |

T3 also accepts dynamic project script commands matching its `script.<id>.run` pattern in `keybindings.ts`.
