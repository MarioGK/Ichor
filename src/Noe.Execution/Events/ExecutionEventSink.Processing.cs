using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

public sealed partial class ExecutionEventSink
{
    private static readonly BlockChannel[] BlockChannels = [BlockChannel.Reasoning, BlockChannel.Text];

    private async ValueTask<NoeError?> ProcessAsync(ThreadState state, RunState run, ProviderSession session, ProviderEvent e, CancellationToken ct)
    {
        var now = _time.GetUtcNow();
        var threadId = session.ThreadId;
        var epoch = session.OwnerEpoch;
        List<JournalFrameDraft>? frames = null;
        StreamAppend? singleAppend = null;
        List<StreamAppend>? extraAppends = null;
        (RunStatus Status, FaultKind? Fault, ProviderFailureKind? Failure)? terminal = null;

        await EnsureAttemptAsync(run, session, now, ct).ConfigureAwait(false);

        bool isDelta = false;
        switch (e)
        {
            case ProviderEvent.TextDelta text:
                isDelta = true;
                OnDelta(state, run, session, e, BlockChannel.Text, text.Text, ref frames, ref singleAppend, ref extraAppends, now);
                break;

            case ProviderEvent.ReasoningDelta reasoning:
                isDelta = true;
                OnDelta(state, run, session, e, BlockChannel.Reasoning, reasoning.Text, ref frames, ref singleAppend, ref extraAppends, now);
                break;

            case ProviderEvent.ToolCallStarted started:
                CloseBlocks(state, run, threadId, epoch, ref frames, ref singleAppend, ref extraAppends, now);
                run.ToolCalls++;
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.ToolCallStarted, now, started, static (w, s) =>
                {
                    w.WriteString("toolCallId", s.ToolCallId);
                    w.WriteString("toolName", s.ToolName);
                    WriteOptional(w, "parentToolCallId", s.ParentToolCallId);
                    WriteOptional(w, "argumentsJson", s.ArgumentsJson);
                }));
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.ToolStarted, now, (run.RunId, started), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("toolCallId", s.started.ToolCallId);
                    w.WriteString("toolName", s.started.ToolName);
                    WriteOptional(w, "parentToolCallId", s.started.ParentToolCallId);
                }));
                break;

            case ProviderEvent.ToolCallCompleted completed:
                CloseBlocks(state, run, threadId, epoch, ref frames, ref singleAppend, ref extraAppends, now);
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.ToolCallCompleted, now, completed, static (w, s) =>
                {
                    w.WriteString("toolCallId", s.ToolCallId);
                    w.WriteString("outcome", s.Outcome.ToString());
                    WriteOptional(w, "resultSummary", s.ResultSummary);
                }));
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.ToolCompleted, now, (run.RunId, completed), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("toolCallId", s.completed.ToolCallId);
                    w.WriteString("outcome", s.completed.Outcome.ToString());
                }));
                break;

            case ProviderEvent.UsageUpdated usage:
                run.Usage = usage.Usage;
                await UpdateAttemptAsync(run, ct).ConfigureAwait(false);
                break;

            case ProviderEvent.CompactionTriggered compaction:
                FlushPartial(run, threadId, epoch, ref frames, now);
                run.Compactions++;
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.CompactionTriggered, now, compaction, static (w, s) => WriteCompaction(w, s)));
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.CompactionTriggered, now, (run.RunId, compaction), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    WriteCompaction(w, s.compaction);
                }));
                break;

            case ProviderEvent.SubagentSpawned spawned:
                FlushPartial(run, threadId, epoch, ref frames, now);
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.SubagentSpawned, now, spawned, static (w, s) => WriteSubagent(w, s)));
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.SubagentSpawned, now, (run.RunId, spawned), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    WriteSubagent(w, s.spawned);
                }));
                break;

            case ProviderEvent.TurnCompleted completed:
            {
                CloseBlocks(state, run, threadId, epoch, ref frames, ref singleAppend, ref extraAppends, now);
                run.Usage = completed.Usage;
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.TurnCompleted, now, completed, static (w, s) =>
                {
                    w.WriteString("stopReason", s.StopReason.ToString());
                    WriteUsage(w, s.Usage);
                }));
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.TurnCompleted, now, (run.RunId, completed), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("stopReason", s.completed.StopReason.ToString());
                    WriteUsage(w, s.completed.Usage);
                }));
                terminal = (RunAttemptLifecycle.StatusOf(completed), null, null);
                break;
            }

            case ProviderEvent.TurnFailed failed:
            {
                CloseBlocks(state, run, threadId, epoch, ref frames, ref singleAppend, ref extraAppends, now);
                AddFrame(ref frames, Frame(run, threadId, epoch, JournalFrameKind.TurnFailed, now, failed, static (w, s) =>
                {
                    w.WriteString("failure", s.Failure.ToString());
                    w.WriteBoolean("retryable", s.Retryable);
                    w.WriteString("message", s.Message);
                }));
                string message = Truncate(failed.Message, _options.MaxStreamFailureMessageChars);
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.TurnFailed, now, (run.RunId, failed, message), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("failure", s.failed.Failure.ToString());
                    w.WriteBoolean("retryable", s.failed.Retryable);
                    w.WriteString("message", s.message);
                }));
                var status = failed.Failure == ProviderFailureKind.Cancelled ? RunStatus.Cancelled : RunStatus.Failed;
                terminal = (status, RunAttemptLifecycle.FaultOf(failed.Failure), failed.Failure);
                break;
            }

            default:
                // Heartbeat and RawDiagnostic: liveness only, never journaled, rendered or used for decisions.
                break;
        }

        FlushAged(run, threadId, epoch, ref frames, now);

        // Fast path: plain TextDelta / ReasoningDelta with no terminal state, no unwritten journal frames,
        // and no planned outbox effects. Never commit per streamed token to SQLite (§5.9).
        IReadOnlyList<OutboxEffectRequest>? precomputedEffects = null;
        bool effectsPrecomputed = false;
        if (isDelta && terminal is null && run.Unwritten.Count == 0 && (frames is null || frames.Count == 0))
        {
            if (_planner is not null)
            {
                precomputedEffects = PreparePlannedEffects(
                    _planner.Plan(session, e),
                    run.Attempt?.Attempt.AttemptId,
                    run.RunId,
                    run.OwnerEpoch,
                    e.Sequence);
                effectsPrecomputed = true;
            }

            if (precomputedEffects is null || precomputedEffects.Count == 0)
            {
                run.LastSequence = e.Sequence;
                run.LastIngestSeq = Interlocked.Increment(ref _ingestSeq);
                await PublishCollectedAsync(singleAppend, extraAppends, ct).ConfigureAwait(false);
                return null;
            }
        }

        if (frames is { Count: > 0 })
            run.Unwritten.AddRange(frames);

        ExecutionPendingTerminalState? terminalState = terminal is { } end
            ? new ExecutionPendingTerminalState(end.Status, end.Fault, end.Failure, run.Usage, run.ToolCalls, run.Compactions, session.Generation)
            : null;

        List<StreamAppend> pendingAppends = extraAppends ?? (singleAppend is not null ? [singleAppend] : []);
        ProcessingStages initialStages = ProcessingStages.Built;
        if (terminalState is null)
            initialStages |= ProcessingStages.AttemptFinished | ProcessingStages.FactRecorded;
        if (effectsPrecomputed || _planner is null)
            initialStages |= ProcessingStages.EffectsPrepared;

        // Establish and persist retryable pending state BEFORE running fallible attempt finish,
        // fact recording, effect planning, journal append, or effect enqueue. Terminal is only
        // marked true after the pending terminal event is fully persisted and drained.
        var pending = new PendingEvent(
            run.Attempt?.Attempt.AttemptId,
            e.Sequence,
            Interlocked.Increment(ref _ingestSeq),
            now,
            terminalState,
            pendingAppends,
            precomputedEffects ?? [])
        {
            Completed = initialStages,
            Session = session,
            Event = e,
        };
        run.Pending = pending;
        await PersistRunStateAsync(run, ct).ConfigureAwait(false);

        return await CompletePendingAsync(run, pending, session, e, ct).ConfigureAwait(false);
    }

    private async ValueTask<NoeError?> CompletePendingAsync(
        RunState run,
        PendingEvent pending,
        ProviderSession? session,
        ProviderEvent? providerEvent,
        CancellationToken ct)
    {
        if (_planner is not null
            && !pending.Completed.HasFlag(ProcessingStages.EffectsPrepared)
            && (session is null || providerEvent is null))
        {
            return new NoeError(
                NoeErrorCode.Conflict,
                $"Pending event sequence {pending.Sequence} for run {run.RunId} requires redelivery before effects can be planned.");
        }

        bool checkpointDirty = false;

        if (!pending.Completed.HasFlag(ProcessingStages.AttemptFinished))
        {
            if (pending.Terminal is { } term)
            {
                run.Usage = term.Usage;
                run.ToolCalls = Math.Max(run.ToolCalls, term.ToolCallCount);
                run.Compactions = Math.Max(run.Compactions, term.CompactionCount);
                await FinishAttemptAsync(run, term.Status, term.Fault, term.FailureKind, pending.OccurredAt, ct).ConfigureAwait(false);
                checkpointDirty = true;
            }
            pending.Completed |= ProcessingStages.AttemptFinished;
        }

        if (!pending.Completed.HasFlag(ProcessingStages.FactRecorded))
        {
            if (pending.Terminal is { } term)
            {
                await RecordRunFactAsync(run, run.ThreadId, term.Generation, pending.OccurredAt, ct).ConfigureAwait(false);
                checkpointDirty = true;
            }
            pending.Completed |= ProcessingStages.FactRecorded;
        }

        if (!pending.Completed.HasFlag(ProcessingStages.EffectsPrepared))
        {
            if (_planner is not null && session is not null && providerEvent is not null)
            {
                var planned = PreparePlannedEffects(
                    _planner.Plan(session, providerEvent),
                    pending.AttemptId ?? run.Attempt?.Attempt.AttemptId,
                    run.RunId,
                    run.OwnerEpoch,
                    pending.Sequence);
                if (planned.Count > 0)
                    pending.PlannedEffects = planned;
            }
            pending.Completed |= ProcessingStages.EffectsPrepared;
            checkpointDirty = true;
        }

        bool hasJournalWork = !pending.Completed.HasFlag(ProcessingStages.Journaled)
            && _journal is not null && run.Unwritten.Count > 0;
        bool hasStreamWork = !pending.Completed.HasFlag(ProcessingStages.Published)
            && _stream is not null && pending.NextAppendIndex < pending.PendingAppends.Count;
        bool hasEffectWork = !pending.Completed.HasFlag(ProcessingStages.EffectsPlanned)
            && pending.NextEffectIndex < pending.PlannedEffects.Count;

        // Coalesce checkpoints: only persist before entering external stages if an earlier stage
        // transitioned durable state (including EffectsPrepared) AND more work remains.
        if (checkpointDirty && (hasJournalWork || hasStreamWork || hasEffectWork))
        {
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.Journaled))
        {
            if (hasJournalWork)
            {
                await WriteFramesAsync(run, null, ct).ConfigureAwait(false);
                pending.Completed |= ProcessingStages.Journaled;
                if (hasStreamWork || hasEffectWork)
                    await PersistRunStateAsync(run, ct).ConfigureAwait(false);
            }
            else
            {
                pending.Completed |= ProcessingStages.Journaled;
            }
        }

        if (!pending.Completed.HasFlag(ProcessingStages.Published))
        {
            if (hasStreamWork)
            {
                await PublishPendingAsync(pending, ct).ConfigureAwait(false);
                pending.Completed |= ProcessingStages.Published;
                if (hasEffectWork)
                    await PersistRunStateAsync(run, ct).ConfigureAwait(false);
            }
            else
            {
                pending.NextAppendIndex = pending.PendingAppends.Count;
                pending.Completed |= ProcessingStages.Published;
            }
        }

        if (!pending.Completed.HasFlag(ProcessingStages.EffectsPlanned))
        {
            if (hasEffectWork)
            {
                var enqueueError = await EnqueuePendingEffectsAsync(run, pending, ct).ConfigureAwait(false);
                if (enqueueError is not null)
                    return enqueueError;
            }
            pending.Completed |= ProcessingStages.EffectsPlanned;
        }

        run.LastSequence = pending.Sequence;
        run.LastIngestSeq = pending.IngestSeq;
        if (pending.Terminal is not null)
            run.Terminal = true;
        run.Pending = null;
        await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        return null;
    }

    private void OnDelta(
        ThreadState state,
        RunState run,
        ProviderSession session,
        ProviderEvent e,
        BlockChannel channel,
        string text,
        ref List<JournalFrameDraft>? frames,
        ref StreamAppend? singleAppend,
        ref List<StreamAppend>? extraAppends,
        DateTimeOffset now)
    {
        var block = run.Channel(channel);
        block.OpenIndex ??= state.NextBlockIndex++;
        long deltaBlock = block.OpenIndex.Value;

        var completed = run.Scratch;
        completed.Clear();
        block.Splitter.Append(text, completed);
        if (channel == BlockChannel.Text)
            run.TextChars += text.Length;
        else
            run.ReasoningChars += text.Length;

        if (_focus.HasFocusedViewer(session.ThreadId))
        {
            Interlocked.Increment(ref _deltasPublished);
            AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.TokenDelta, now, (run.RunId, e.Sequence, channel, deltaBlock, text), static (w, s) =>
            {
                w.WriteString("runId", s.RunId.Value);
                w.WriteNumber("seq", s.Sequence);
                w.WriteString("channel", ChannelName(s.channel));
                w.WriteNumber("block", s.deltaBlock);
                w.WriteString("text", s.text);
            }));
        }
        else
        {
            Interlocked.Increment(ref _deltasSuppressed);
            ExecutionEventsTelemetry.TokenDeltasSuppressed.Add(1);
            if (state.LastStatusAt is not { } last || now - last >= _options.EffectiveStatusInterval)
            {
                state.LastStatusAt = now;
                Interlocked.Increment(ref _statusPublished);
                AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.Status, now, run, static (w, r) =>
                {
                    w.WriteString("runId", r.RunId.Value);
                    w.WriteString("state", "streaming");
                    w.WriteNumber("textChars", r.TextChars);
                    w.WriteNumber("reasoningChars", r.ReasoningChars);
                    w.WriteNumber("toolCalls", r.ToolCalls);
                    w.WriteNumber("tokens", r.Usage.Total);
                }));
            }
        }

        for (int i = 0; i < completed.Count; i++)
            EmitFinalBlock(state, run, session.ThreadId, session.OwnerEpoch, channel, completed[i], ref frames, ref singleAppend, ref extraAppends, now);

        if (completed.Count > 0)
            block.BufferedSince = block.Splitter.UnjournaledLength > 0 ? now : null;
        else if (block.BufferedSince is null && block.Splitter.UnjournaledLength > 0)
            block.BufferedSince = now;
        if (block.Splitter.HasPending)
            block.OpenIndex ??= state.NextBlockIndex++;
    }

    private void EmitFinalBlock(
        ThreadState state,
        RunState run,
        ThreadId threadId,
        OwnerEpoch epoch,
        BlockChannel channel,
        CompletedBlock done,
        ref List<JournalFrameDraft>? frames,
        ref StreamAppend? singleAppend,
        ref List<StreamAppend>? extraAppends,
        DateTimeOffset now)
    {
        var block = run.Channel(channel);
        long index = block.OpenIndex ?? state.NextBlockIndex++;
        block.OpenIndex = null;
        Interlocked.Increment(ref _blocksFinalized);
        AddFrame(ref frames, BlockFrame(run, threadId, epoch, channel, index, done.UnjournaledText, final: true, done.IsContinuation, now));
        AddAppend(ref singleAppend, ref extraAppends, Append(state, ExecutionStreamKinds.BlockFinal, now, (run.RunId, channel, index, done.Text), static (w, s) =>
        {
            w.WriteString("runId", s.RunId.Value);
            w.WriteString("channel", ChannelName(s.channel));
            w.WriteNumber("block", s.index);
            w.WriteString("text", s.Text);
        }));
    }

    private void CloseBlocks(
        ThreadState state,
        RunState run,
        ThreadId threadId,
        OwnerEpoch epoch,
        ref List<JournalFrameDraft>? frames,
        ref StreamAppend? singleAppend,
        ref List<StreamAppend>? extraAppends,
        DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            if (block.Splitter.Close() is { } done)
                EmitFinalBlock(state, run, threadId, epoch, channel, done, ref frames, ref singleAppend, ref extraAppends, now);
            block.OpenIndex = null;
            block.BufferedSince = null;
        }
    }

    /// <summary>Journals open blocks as partial frames (keeps journal order ahead of a structural frame).</summary>
    private static void FlushPartial(RunState run, ThreadId threadId, OwnerEpoch epoch, ref List<JournalFrameDraft>? frames, DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            string text = block.Splitter.TakeUnjournaled();
            block.BufferedSince = null;
            if (text.Length > 0)
                AddFrame(ref frames, BlockFrame(run, threadId, epoch, channel, block.OpenIndex ?? -1, text, final: false, continuation: true, now));
        }
    }

    private void FlushAged(RunState run, ThreadId threadId, OwnerEpoch epoch, ref List<JournalFrameDraft>? frames, DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            if (block.BufferedSince is not { } since || now - since < _options.JournalMaxBlockAge)
                continue;
            string text = block.Splitter.TakeUnjournaled();
            block.BufferedSince = null;
            if (text.Length > 0)
                AddFrame(ref frames, BlockFrame(run, threadId, epoch, channel, block.OpenIndex ?? -1, text, final: false, continuation: true, now));
        }
    }

    private static void AddFrame(ref List<JournalFrameDraft>? frames, JournalFrameDraft frame) =>
        (frames ??= []).Add(frame);

    private static void AddAppend(ref StreamAppend? single, ref List<StreamAppend>? list, StreamAppend append)
    {
        if (list is not null)
        {
            list.Add(append);
        }
        else if (single is null)
        {
            single = append;
        }
        else
        {
            list = [single, append];
            single = null;
        }
    }

    private StreamAppend Append<TState>(ThreadState state, string kind, DateTimeOffset now, TState payloadState, Action<Utf8JsonWriter, TState> write)
    {
        var scope = _scopes?.Resolve(state.ThreadId);
        return new StreamAppend(state.Topic, scope?.WorkspaceId ?? _options.EffectiveFallbackWorkspace, kind,
            JsonBuffer.Build(payloadState, write), now, scope?.ProjectId, state.ThreadId);
    }

    private static JournalFrameDraft Frame<TState>(RunState run, ThreadId threadId, OwnerEpoch epoch, JournalFrameKind kind, DateTimeOffset now,
        TState state, Action<Utf8JsonWriter, TState> write) =>
        new(threadId, epoch, run.RunId, run.Attempt?.Attempt.AttemptId, kind, JsonBuffer.Build(state, write), now);

    private static JournalFrameDraft BlockFrame(RunState run, ThreadId threadId, OwnerEpoch epoch, BlockChannel channel, long index, string text,
        bool final, bool continuation, DateTimeOffset now) =>
        Frame(run, threadId, epoch, channel == BlockChannel.Text ? JournalFrameKind.TextBlock : JournalFrameKind.ReasoningBlock, now,
            (channel, index, text, final, continuation), static (w, s) =>
            {
                w.WriteString("channel", ChannelName(s.channel));
                w.WriteNumber("block", s.index);
                w.WriteBoolean("final", s.final);
                w.WriteBoolean("continuation", s.continuation);
                w.WriteString("text", s.text);
            });

    private static void WriteOptional(Utf8JsonWriter writer, string name, string? value)
    {
        if (value is not null)
            writer.WriteString(name, value);
    }

    private static void WriteUsage(Utf8JsonWriter writer, TokenUsage usage)
    {
        writer.WriteStartObject("usage");
        writer.WriteNumber("input", usage.Input);
        writer.WriteNumber("output", usage.Output);
        writer.WriteNumber("cacheRead", usage.CacheRead);
        writer.WriteNumber("cacheWrite", usage.CacheWrite);
        writer.WriteNumber("reasoning", usage.Reasoning);
        writer.WriteNumber("costUsd", usage.CostUsd);
        writer.WriteEndObject();
    }

    private static void WriteCompaction(Utf8JsonWriter writer, ProviderEvent.CompactionTriggered compaction)
    {
        writer.WriteString("mode", compaction.Mode.ToString());
        writer.WriteString("trigger", compaction.Trigger.ToString());
        if (compaction.TokensBefore is { } tokens)
            writer.WriteNumber("tokensBefore", tokens);
    }

    private static void WriteSubagent(Utf8JsonWriter writer, ProviderEvent.SubagentSpawned spawned)
    {
        writer.WriteString("childSessionId", spawned.ChildSessionId.Value);
        if (spawned.ChildThreadId is { } child)
            writer.WriteString("childThreadId", child.Value);
        WriteOptional(writer, "name", spawned.Name);
    }

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..Math.Max(0, max)];

    private static string ChannelName(BlockChannel channel) => channel == BlockChannel.Text ? "text" : "reasoning";
}
