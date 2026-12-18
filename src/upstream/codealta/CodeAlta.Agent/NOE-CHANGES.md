# Noe changes to `CodeAlta.Agent`

Upstream pin: see `../UPSTREAM.json` (CodeAlta `089bd43`). Every edit to an upstream file is marked `// NOE:`.

## C08a: speculative background compaction hooks

Gives Noe's `K02a` Direct API speculative compactor a public surface. It can prepare a local compaction against a
pinned message cursor without changing live state. It can then adopt that compaction atomically if the cursor still
holds, carrying the messages appended since (tail drift). If anything else changed, the compaction is discarded as stale.

### New files (Noe-owned; no upstream counterpart)

| File | Contents |
|---|---|
| `Noe/AgentSpeculativeCompaction.cs` | Public API in namespace `CodeAlta.Agent`: `IAgentSpeculativeCompactionProvider`, `IAgentCompactionHook`, `AgentCompactionHookTrigger`, `AgentCompactionHookContext`, `AgentCompactionHookResult`, `AgentCompactionCursor` (opaque fence), `AgentSpeculativeCompactionSnapshot`, `AgentPreparedCompaction`, `AgentCompactionAdoptionStatus`, `AgentCompactionAdoptionResult`. |
| `Runtime/AgentSession.NoeSpeculativeCompaction.cs` | The `AgentSession` partial that implements `IAgentSpeculativeCompactionProvider`. It holds the conversation lock, the generation counter, the hook registry, snapshot capture, prepare, adopt and the fence check. |
| `NOE-CHANGES.md` | This file. |

### Edits to upstream `Runtime/AgentSession.cs`

| Site (method) | Change |
|---|---|
| class declaration | `sealed class` → `sealed partial class`. |
| `RunToolCallAsync` (tool result append) | `_conversation.Add(toolMessage)` → `NoeConversationAdd(toolMessage)`. |
| `AppendUserMessageAsync` | `_conversation.Add(message)` → `NoeConversationAdd(message)`. |
| `AppendAssistantMessageAsync` | `_conversation.Add(response.AssistantMessage)` → `NoeConversationAdd(...)`. |
| `CompactProviderContextAsync` (end) | Adds `await NoeProviderCompactedAsync(outcome, …)`, which advances the generation and notifies hooks after a successful provider compaction. |
| `MaybeCompactForThresholdAsync` | Before the threshold test, adds `NoeTryAdoptFromHooksAsync(Threshold, …, maxTokensAfter: thresholdTokens)`. If a prepared compaction is adopted, `estimate` is recomputed. A blocking compaction still runs if the result is still over the threshold. |
| `CompactCoreAsync` (after budget resolution) | For `Manual` and `Overflow` triggers, the hooks are asked first. An adopted outcome is returned in place of a blocking compaction. |
| `CompactCoreAsync` (apply) | `_conversation.Clear/Add/AddRange` → `NoeConversationReplace(...)`. This takes the lock and advances the generation. |
| `CompactCoreAsync` (return) | The outcome is stored in `compactionOutcome`, then `NoeNotifyAfterCompactAsync(...)` runs, then the outcome is returned. |

No other upstream file changed. No public or internal upstream signature changed, so dependents compile unchanged.

### Semantics (for rebases and for K02a)

- **Fence.** `AgentCompactionCursor` holds the session's `CompactionGeneration` and the pinned message instances.
  - Every local, adopted or provider compaction advances the generation.
  - A cursor holds while the generation is unchanged and every pinned message is still the same instance (`ReferenceEquals`).
  - Messages appended after the cursor are allowed: on adoption they are appended to the checkpoint's `KeptMessages`. Replay rebuilds `checkpoint + KeptMessages + post-checkpoint events`, so they survive a restart.
- **Thread safety.** All mutations of `_conversation` take `_noeConversationGate`. `CaptureCompactionSnapshot()` copies the conversation, `_state`, the active-run start index and `_history` under that lock (lock order: conversation, then history). Capture is safe from any thread.
- **Prepare.** `PrepareCompactionAsync` is a Noe-owned copy of the planning and summarizing loop of `CompactCoreAsync`, run over the snapshot. The copy has three differences from upstream:
  - The summarizer's usage callback only collects usage onto the checkpoint. Nothing is journaled.
  - There is no inline-media-only preparation path.
  - A cut whose kept messages are not a reference-equal suffix of the snapshot returns `null` (no cut).
  - **Rebase note:** after upstream changes to `CompactCoreAsync`'s loop, re-diff this copy.
- **Adopt.** Adoption has two paths:
  - In-run: only through `IAgentCompactionHook.BeforeCompactAsync`, on the run's own flow.
  - Idle: `TryAdoptPreparedCompactionAsync` / `TryApplyCompactionCheckpointAsync`, which take `_stateGate` and refuse with `Busy` while a run is active.
  - On adoption the session journals `CompactionStarted`, then `local.compactionCheckpoint` (trigger `speculative`), then `CompactionCompleted`, and updates state and summary the way upstream does. It then remaps `_activeRunConversationStartIndex` and calls `AfterCompactAsync`.
- **Not supported.** Sessions whose executor is `IAgentProviderCompaction` (the provider keeps the context), and sessions with an unread earlier conversation (`SupportsSpeculativeCompaction == false`).
- **Hooks are skipped when auto-compaction is disabled.** Threshold hooks run only when `AgentCompactionSettings.Enabled` is true, because upstream returns early otherwise.
- **Hook failures.** Exceptions thrown by hooks, other than cancellation, are logged and ignored.
