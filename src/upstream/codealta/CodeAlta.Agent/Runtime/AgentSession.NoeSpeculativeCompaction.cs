// NOE: speculative background compaction (packet C08a). Not part of upstream CodeAlta; see NOE-CHANGES.md.
// Upstream AgentSession.cs routes every mutation of _conversation through NoeConversationAdd/NoeConversationReplace
// and calls NoeTryAdoptFromHooksAsync/NoeNotifyAfterCompactAsync where it compacts; everything else lives here.
using System.Text.Json;
using CodeAlta.Agent.Runtime.Compaction;
using XenoAtom.Logging;

namespace CodeAlta.Agent.Runtime;

public sealed partial class AgentSession : IAgentSpeculativeCompactionProvider
{
    private const string NoeSpeculativeTrigger = "speculative";

    // Guards _conversation against a snapshot taken off the session's own flow. Taken before _historyGate, never after.
    private readonly Lock _noeConversationGate = new();
    private long _noeCompactionGeneration;
    private IAgentCompactionHook[] _noeCompactionHooks = [];

    /// <inheritdoc />
    public bool SupportsSpeculativeCompaction => _turnExecutor is not IAgentProviderCompaction && _earlierConversation is null;

    /// <inheritdoc />
    public long CompactionGeneration => Interlocked.Read(ref _noeCompactionGeneration);

    /// <inheritdoc />
    public IDisposable AddCompactionHook(IAgentCompactionHook hook)
    {
        ArgumentNullException.ThrowIfNull(hook);
        NoeUpdateHooks(hooks => [.. hooks, hook]);
        return new NoeHookRegistration(this, hook);
    }

    /// <inheritdoc />
    public AgentSpeculativeCompactionSnapshot CaptureCompactionSnapshot()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (!SupportsSpeculativeCompaction)
        {
            throw new NotSupportedException("The session does not compact its conversation locally.");
        }

        AgentConversationMessage[] prefix;
        AgentEvent[] history;
        AgentSessionState state;
        int? activeRunStart;
        long generation;
        lock (_noeConversationGate)
        {
            prefix = [.. _conversation];
            state = _state;
            activeRunStart = _activeRunConversationStartIndex;
            generation = Interlocked.Read(ref _noeCompactionGeneration);
            lock (_historyGate) history = [.. _history];
        }

        var bundle = AgentInstructionComposer.Compose(_options, state.LoadedSkills, SessionInstructions(SuggestsNextPrompt()));
        var modelId = _summary.ModelId ?? _options.Model;
        return new AgentSpeculativeCompactionSnapshot(
            new AgentCompactionCursor(this, SessionId, generation, prefix),
            bundle.SystemMessage,
            bundle.DeveloperInstructions,
            modelId,
            DateTimeOffset.UtcNow,
            history,
            state,
            activeRunStart,
            GetLastReportedInputTokens(modelId, _activeRunContextSize ?? _contextSize));
    }

    /// <inheritdoc />
    public async Task<AgentPreparedCompaction?> PrepareCompactionAsync(
        AgentSpeculativeCompactionSnapshot snapshot,
        AgentCompactionOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        NoeCheckOwner(snapshot.Cursor, nameof(snapshot));
        if (!SupportsSpeculativeCompaction)
        {
            throw new NotSupportedException("The session does not compact its conversation locally.");
        }

        using var operation = EnterOperation();
        var instructions = options?.Instructions is { } text && !string.IsNullOrWhiteSpace(text) ? text.Trim() : null;
        var conversation = snapshot.Cursor.Prefix;
        if (conversation.Length == 0)
        {
            return null;
        }

        var settings = Provider.Compaction ?? AgentCompactionSettings.Default;
        var modelInfo = await ResolveModelInfoAsync(cancellationToken).ConfigureAwait(false);
        var budget = AgentTokenBudgetResolver.ResolveForCompaction(modelInfo, settings, AgentCompactionTrigger.Threshold, snapshot.LastInputTokens);
        if (budget.InputContextLimit is not { } inputContextLimit || inputContextLimit <= 0)
        {
            throw new InvalidOperationException("The resolved input-context limit is not usable.");
        }

        var systemMessage = snapshot.SystemMessage;
        var developerInstructions = snapshot.DeveloperInstructions;
        var state = snapshot.State;
        var modelId = modelInfo?.Id ?? snapshot.ModelId;
        var activeRunStart = snapshot.ActiveRunConversationStartIndex;
        bool PreserveForActiveRun(AgentConversationMessage message) => NoeIsActiveRunMessage(conversation, activeRunStart, message);
        bool PreserveInCompacted(AgentConversationMessage message) => NoeIsPendingForProvider(conversation, activeRunStart, message);

        var now = DateTimeOffset.UtcNow;
        var providerMessages = AgentMediaCompaction.PruneInlineImages(conversation, PreserveForActiveRun).Messages;
        var currentPromptEstimate = AgentTokenEstimator.EstimatePromptTokens(systemMessage, developerInstructions, providerMessages, state.Usage);
        var currentPromptTokens = currentPromptEstimate.Tokens;
        var planningUsage = AgentUsageFactory.AttachWindowEstimate(
            state.Usage,
            modelInfo,
            currentPromptTokens,
            conversation.Length,
            now,
            currentPromptEstimate.IsEstimated ? "Estimated active context" : "Active context window");
        var postCompactionTargetRatio = ResolvePostCompactionTargetRatio(settings);
        var postCompactionTargetTokens = ResolvePostCompactionTargetTokens(settings, budget);
        var checkpointTargetTokens = ResolveCheckpointTargetTokens(settings, postCompactionTargetTokens);
        var summarizerMaxOutputTokens = GetCompactionSummarizerMaxOutputTokens(settings, budget, postCompactionTargetTokens);
        var fixedPromptTokens = AgentTokenEstimator.EstimatePromptTokens(systemMessage, developerInstructions, [], usage: null).Tokens;
        var latestUserRequest = GetLatestUserRequest(conversation);
        var anchorContentId = snapshot.History
            .OfType<AgentContentCompletedEvent>()
            .LastOrDefault(static @event => @event.Kind is AgentContentKind.User)
            ?.ContentId;

        // The summary requests are not the session's operations: their usage is kept on the checkpoint only.
        var summaryOperations = new List<AgentOperationUsageSnapshot>();
        var summarizer = new AgentCompactionSummarizer(
            new AgentTurnExecutorCompactionSummaryExecutor(new SessionRequestExecutor(this)),
            (usage, _) =>
            {
                lock (summaryOperations) summaryOperations.Add(usage);
                return ValueTask.CompletedTask;
            });

        AgentCompactionResult? result = null;
        AgentCompactionCheckpoint? checkpoint = null;
        long? checkpointTokenEstimate = null;
        var shrinkAttempted = false;
        var summaryCallCount = 0;
        long summaryPromptInputTokens = 0;
        for (var attempt = 0; attempt < 3; attempt++)
        {
            long? promptBudgetOverride = attempt == 2 ? budget.InputContextLimit ?? currentPromptTokens : postCompactionTargetTokens;
            AgentCompactionPreparation? preparation;
            try
            {
                preparation = AgentCompactionPlanner.Prepare(
                    AgentCompactionTrigger.Threshold,
                    systemMessage,
                    developerInstructions,
                    conversation,
                    planningUsage,
                    budget,
                    settings,
                    anchorContentId,
                    checkpointTokenEstimate,
                    promptBudgetOverride,
                    keepAnchorOnly: attempt == 2,
                    allowOversizedAnchorReduction: attempt == 2);
            }
            catch (InvalidOperationException) when (attempt < 2)
            {
                continue;
            }

            // No cut, or a cut that keeps something other than a suffix of the snapshot (the fence carries a suffix only).
            var unprunedRetained = new List<AgentConversationMessage>(preparation?.TurnPrefixMessages ?? []);
            unprunedRetained.AddRange(preparation?.MessagesToKeep ?? []);
            if (preparation is null || !NoeIsSuffix(conversation, unprunedRetained))
            {
                return null;
            }

            var summaryResult = await summarizer.SummarizeAsync(
                    ProviderId,
                    Provider,
                    SessionId,
                    modelId,
                    modelInfo,
                    budget,
                    _summary.ExecutionDirectory,
                    state,
                    preparation,
                    snapshot.History,
                    latestUserRequest,
                    summarizerMaxOutputTokens,
                    instructions,
                    cancellationToken)
                .ConfigureAwait(false);
            summaryResult = summaryResult with
            {
                SummaryCallCount = summaryCallCount + summaryResult.SummaryCallCount,
                SummaryPromptInputTokens = summaryPromptInputTokens + summaryResult.SummaryPromptInputTokens,
            };
            (summaryCallCount, summaryPromptInputTokens) = (summaryResult.SummaryCallCount, summaryResult.SummaryPromptInputTokens);

            var retained = AgentMediaCompaction.PruneInlineImages(unprunedRetained, PreserveInCompacted).Messages;
            var tokensAfter = NoeEstimateAfter(systemMessage, developerInstructions, summaryResult.Summary, retained);
            checkpointTokenEstimate = AgentTokenEstimator.EstimateCheckpointTokens(summaryResult.Summary);
            var targetMet = tokensAfter <= postCompactionTargetTokens;
            if (!targetMet && !shrinkAttempted && attempt < 2 &&
                ShouldShrinkCompactionSummary(postCompactionTargetTokens, checkpointTokenEstimate.Value, checkpointTargetTokens))
            {
                shrinkAttempted = true;
                summaryResult = await summarizer.ShrinkSummaryAsync(
                        ProviderId,
                        Provider,
                        SessionId,
                        modelId,
                        modelInfo,
                        _summary.ExecutionDirectory,
                        state,
                        summaryResult,
                        latestUserRequest,
                        checkpointTargetTokens,
                        summarizerMaxOutputTokens,
                        instructions,
                        cancellationToken)
                    .ConfigureAwait(false);
                (summaryCallCount, summaryPromptInputTokens) = (summaryResult.SummaryCallCount, summaryResult.SummaryPromptInputTokens);
                checkpointTokenEstimate = AgentTokenEstimator.EstimateCheckpointTokens(summaryResult.Summary);
                tokensAfter = NoeEstimateAfter(systemMessage, developerInstructions, summaryResult.Summary, retained);
                targetMet = tokensAfter <= postCompactionTargetTokens;
            }

            if (!FitsResolvedPromptBudget(tokensAfter, budget) || (!targetMet && attempt < 2))
            {
                continue;
            }

            var retainedMessageTokens = retained.Sum(AgentTokenEstimator.EstimateMessage);
            var compressionRatio = summaryResult.TokensBefore > 0 ? (double)tokensAfter / summaryResult.TokensBefore : (double?)null;
            var postCompactionInputRatio = (double)tokensAfter / inputContextLimit;
            var targetMissReason = DetermineTargetMissReason(
                preparation,
                summaryResult,
                targetMet,
                postCompactionTargetTokens,
                fixedPromptTokens,
                checkpointTokenEstimate.Value,
                retainedMessageTokens);
            result = summaryResult with
            {
                TokensAfter = tokensAfter,
                CompressionRatio = compressionRatio,
                TargetRatio = postCompactionTargetRatio,
                TargetTokens = postCompactionTargetTokens,
                TargetMet = targetMet,
                TargetMissReason = targetMissReason,
                PlanningAttemptCount = attempt + 1,
                PostCompactionInputRatio = postCompactionInputRatio,
                CheckpointTokens = checkpointTokenEstimate,
                FixedPromptTokens = fixedPromptTokens,
                RetainedMessageTokens = retainedMessageTokens,
            };
            var statistics = summaryResult.SerializerStatistics;
            checkpoint = new AgentCompactionCheckpoint
            {
                Version = 2,
                ContentId = $"compaction:{Guid.CreateVersion7()}",
                Trigger = NoeSpeculativeTrigger,
                Summary = summaryResult.Summary,
                AnchorContentId = preparation.AnchorContentId,
                IsSplitTurn = summaryResult.IsSplitTurn,
                TokensBefore = summaryResult.TokensBefore,
                TokensAfter = tokensAfter,
                CompressionRatio = compressionRatio,
                SummarizedMessageCount = summaryResult.MessagesSummarized,
                KeptMessageCount = retained.Count,
                SummaryPromptInputTokens = summaryResult.SummaryPromptInputTokens,
                SummaryPromptIncludedMessageCount = summaryResult.SummaryPromptIncludedMessages,
                SummaryPromptTotalMessageCount = summaryResult.SummaryPromptTotalMessages,
                SummaryCallCount = summaryResult.SummaryCallCount,
                SummaryMaxOutputTokens = summaryResult.SummaryMaxOutputTokens,
                TargetRatio = postCompactionTargetRatio,
                TargetTokens = postCompactionTargetTokens,
                TargetMet = targetMet,
                TargetMissReason = targetMissReason,
                PlanningAttemptCount = attempt + 1,
                PostCompactionInputRatio = postCompactionInputRatio,
                CheckpointTokens = checkpointTokenEstimate,
                FixedPromptTokens = fixedPromptTokens,
                RetainedMessageTokens = retainedMessageTokens,
                ModelVisibleReadFileCount = summaryResult.ModelVisibleReadFileCount,
                ModelVisibleModifiedFileCount = summaryResult.ModelVisibleModifiedFileCount,
                ReadFiles = summaryResult.ReadFiles,
                ModifiedFiles = summaryResult.ModifiedFiles,
                OmittedToolResultCount = statistics.OmittedToolResultCount,
                OmittedReasoningCount = statistics.OmittedReasoningCount,
                OmittedAttachmentCount = statistics.OmittedAttachmentCount,
                DroppedMessageCount = statistics.DroppedMessageCount,
                SerializedToolResultCharacters = statistics.SerializedToolResultCharacters,
                SerializedReasoningCharacters = statistics.SerializedReasoningCharacters,
                TotalToolCallCount = statistics.TotalToolCallCount,
                SerializedToolCallCount = statistics.SerializedToolCallCount,
                CollapsedToolCallCount = statistics.CollapsedToolCallCount,
                TotalToolResultCount = statistics.TotalToolResultCount,
                SerializedToolResultCount = statistics.SerializedToolResultCount,
                SerializedToolResultExcerptCount = statistics.SerializedToolResultExcerptCount,
                TotalReasoningCount = statistics.TotalReasoningCount,
                SerializedReasoningCount = statistics.SerializedReasoningCount,
                TotalAttachmentCount = statistics.TotalAttachmentCount,
                SerializedAttachmentCount = statistics.SerializedAttachmentCount,
                ChunkCount = summaryResult.ChunkCount,
                OversizedAnchorReduced = summaryResult.OversizedAnchorReduced,
                KeptMessages = retained,
            };
            break;
        }

        if (result is null || checkpoint is null)
        {
            throw new InvalidOperationException("Compaction summarization could not produce a prompt that fits the resolved limits after bounded replanning.");
        }

        List<AgentOperationUsageSnapshot> operations;
        lock (summaryOperations) operations = [.. summaryOperations];
        if (SumCompactionSummaryUsage(operations) is { } summaryUsage)
        {
            checkpoint = checkpoint with
            {
                SummaryInputTokens = summaryUsage.InputTokens,
                SummaryCachedInputTokens = summaryUsage.CachedInputTokens,
                SummaryCacheWriteTokens = summaryUsage.CacheWriteTokens,
                SummaryOutputTokens = summaryUsage.OutputTokens,
                SummaryCost = summaryUsage.Cost,
                SummaryCostUnit = summaryUsage.CostUnit,
            };
        }

        return new AgentPreparedCompaction(snapshot.Cursor, checkpoint, instructions, result);
    }

    /// <inheritdoc />
    public Task<AgentCompactionAdoptionResult> TryAdoptPreparedCompactionAsync(
        AgentPreparedCompaction prepared,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(prepared);
        NoeCheckOwner(prepared.Cursor, nameof(prepared));
        return NoeAdoptWhenIdleAsync(prepared.Checkpoint, prepared.Cursor, cancellationToken);
    }

    /// <inheritdoc />
    public Task<AgentCompactionAdoptionResult> TryApplyCompactionCheckpointAsync(
        AgentCompactionCheckpoint checkpoint,
        AgentCompactionCursor expectedCursor,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(checkpoint);
        ArgumentNullException.ThrowIfNull(expectedCursor);
        NoeCheckOwner(expectedCursor, nameof(expectedCursor));
        if (checkpoint.KeptMessages.Count > expectedCursor.MessageCount)
        {
            throw new ArgumentException("The checkpoint keeps more messages than the cursor pins.", nameof(checkpoint));
        }

        return NoeAdoptWhenIdleAsync(checkpoint, expectedCursor, cancellationToken);
    }

    // NOE: called by upstream AgentSession.cs for every append to _conversation.
    private void NoeConversationAdd(AgentConversationMessage message)
    {
        lock (_noeConversationGate) _conversation.Add(message);
    }

    // NOE: called by upstream AgentSession.cs where a local compaction rewrites _conversation.
    private void NoeConversationReplace(AgentConversationMessage checkpointMessage, IEnumerable<AgentConversationMessage> retained)
    {
        lock (_noeConversationGate)
        {
            _conversation.Clear();
            _conversation.Add(checkpointMessage);
            _conversation.AddRange(retained);
            Interlocked.Increment(ref _noeCompactionGeneration);
        }
    }

    // NOE: called by upstream AgentSession.cs where the session would compact. Returns the outcome when a hook's prepared
    // compaction was adopted; null when none was offered or the offered one did not hold or fit.
    private async Task<AgentCompactionOutcome?> NoeTryAdoptFromHooksAsync(
        AgentCompactionTrigger trigger,
        AgentRunId? runId,
        string? systemMessage,
        string? developerInstructions,
        AgentModelInfo? modelInfo,
        long? estimatedPromptTokens,
        long? thresholdTokens,
        long? inputContextLimit,
        bool thresholdReached,
        string? instructions,
        long? maxTokensAfter,
        CancellationToken cancellationToken)
    {
        var hooks = Volatile.Read(ref _noeCompactionHooks);
        if (hooks.Length == 0 || !SupportsSpeculativeCompaction)
        {
            return null;
        }

        int messageCount;
        lock (_noeConversationGate) messageCount = _conversation.Count;
        var context = new AgentCompactionHookContext(
            SessionId,
            NoeHookTrigger(trigger),
            runId,
            CompactionGeneration,
            messageCount,
            estimatedPromptTokens,
            thresholdTokens,
            inputContextLimit,
            thresholdReached,
            instructions);
        foreach (var hook in hooks)
        {
            AgentPreparedCompaction? prepared;
            try
            {
                prepared = await hook.BeforeCompactAsync(context, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                Logger.Warn($"A compaction hook failed before compaction session={SessionId}: {exception.Message}");
                continue;
            }

            if (prepared is null || !ReferenceEquals(prepared.Cursor.Owner, this))
            {
                continue;
            }

            var adoption = await NoeAdoptCoreAsync(
                    prepared.Checkpoint,
                    prepared.Cursor,
                    runId,
                    systemMessage,
                    developerInstructions,
                    modelInfo,
                    maxTokensAfter,
                    context.Trigger,
                    cancellationToken)
                .ConfigureAwait(false);
            return adoption.Outcome;
        }

        return null;
    }

    // NOE: called by upstream AgentSession.cs after it compacted.
    private async Task NoeNotifyAfterCompactAsync(
        AgentCompactionHookTrigger trigger,
        AgentRunId? runId,
        AgentCompactionOutcome outcome,
        bool adopted,
        AgentCompactionCheckpoint? checkpoint,
        CancellationToken cancellationToken)
    {
        var hooks = Volatile.Read(ref _noeCompactionHooks);
        if (hooks.Length == 0)
        {
            return;
        }

        var result = new AgentCompactionHookResult(SessionId, trigger, runId, CompactionGeneration, outcome, adopted, checkpoint);
        foreach (var hook in hooks)
        {
            try
            {
                await hook.AfterCompactAsync(result, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                Logger.Warn($"A compaction hook failed after compaction session={SessionId}: {exception.Message}");
            }
        }
    }

    // NOE: called by upstream AgentSession.cs after its provider compacted the context it keeps.
    private Task NoeProviderCompactedAsync(AgentCompactionOutcome outcome, CancellationToken cancellationToken)
    {
        if (!outcome.Success)
        {
            return Task.CompletedTask;
        }

        Interlocked.Increment(ref _noeCompactionGeneration);
        return NoeNotifyAfterCompactAsync(AgentCompactionHookTrigger.Provider, null, outcome, adopted: false, checkpoint: null, cancellationToken);
    }

    private static AgentCompactionHookTrigger NoeHookTrigger(AgentCompactionTrigger trigger)
        => trigger switch
        {
            AgentCompactionTrigger.Manual => AgentCompactionHookTrigger.Manual,
            AgentCompactionTrigger.Overflow => AgentCompactionHookTrigger.Overflow,
            _ => AgentCompactionHookTrigger.Threshold,
        };

    private async Task<AgentCompactionAdoptionResult> NoeAdoptWhenIdleAsync(
        AgentCompactionCheckpoint checkpoint,
        AgentCompactionCursor cursor,
        CancellationToken cancellationToken)
    {
        if (!SupportsSpeculativeCompaction)
        {
            return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.NotSupported, CompactionGeneration);
        }

        using var operation = EnterOperation();
        await _stateGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_activeRun is not null)
            {
                return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.Busy, CompactionGeneration);
            }

            lock (_noeConversationGate)
            {
                if (!NoeCursorHolds(cursor))
                {
                    return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.Stale, CompactionGeneration);
                }
            }

            var bundle = AgentInstructionComposer.Compose(_options, _state.LoadedSkills, SessionInstructions(SuggestsNextPrompt()));
            var modelInfo = await ResolveModelInfoAsync(cancellationToken).ConfigureAwait(false);
            return await NoeAdoptCoreAsync(
                    checkpoint,
                    cursor,
                    runId: null,
                    bundle.SystemMessage,
                    bundle.DeveloperInstructions,
                    modelInfo,
                    maxTokensAfter: null,
                    AgentCompactionHookTrigger.Speculative,
                    cancellationToken)
                .ConfigureAwait(false);
        }
        finally
        {
            _stateGate.Release();
        }
    }

    // Runs on the session's own flow: the active run, or under _stateGate with no run active.
    private async Task<AgentCompactionAdoptionResult> NoeAdoptCoreAsync(
        AgentCompactionCheckpoint checkpoint,
        AgentCompactionCursor cursor,
        AgentRunId? runId,
        string? systemMessage,
        string? developerInstructions,
        AgentModelInfo? modelInfo,
        long? maxTokensAfter,
        AgentCompactionHookTrigger trigger,
        CancellationToken cancellationToken)
    {
        var settings = Provider.Compaction ?? AgentCompactionSettings.Default;
        var budget = AgentTokenBudgetResolver.ResolveForCompaction(
            modelInfo,
            settings,
            AgentCompactionTrigger.Manual,
            GetLastReportedInputTokens(_summary.ModelId ?? _options.Model, _activeRunContextSize ?? _contextSize));
        var limit = maxTokensAfter ?? budget.InputContextLimit;
        var keptCount = checkpoint.KeptMessages.Count;
        var firstKeptSource = cursor.MessageCount - keptCount;
        AgentCompactionCheckpoint adopted;
        int tailCount;
        lock (_noeConversationGate)
        {
            if (!NoeCursorHolds(cursor))
            {
                return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.Stale, CompactionGeneration);
            }

            var tail = _conversation.GetRange(cursor.MessageCount, _conversation.Count - cursor.MessageCount);
            tailCount = tail.Count;
            var kept = new List<AgentConversationMessage>(keptCount + tailCount);
            kept.AddRange(checkpoint.KeptMessages);
            kept.AddRange(tail);
            var tokensAfter = NoeEstimateAfter(systemMessage, developerInstructions, checkpoint.Summary, kept);
            if (limit is { } maxTokens && tokensAfter > maxTokens)
            {
                return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.DoesNotFit, CompactionGeneration, tailCount);
            }

            var tokensBefore = AgentTokenEstimator.EstimatePromptTokens(systemMessage, developerInstructions, _conversation, _state.Usage).Tokens;
            var firstKeptLive = keptCount > 0 ? _conversation[firstKeptSource] : tailCount > 0 ? tail[0] : null;
            adopted = checkpoint with
            {
                Trigger = NoeSpeculativeTrigger,
                FirstKeptEventOffset = firstKeptLive is null ? null : TryResolveFirstKeptEventOffset([firstKeptLive]),
                TokensBefore = tokensBefore,
                TokensAfter = tokensAfter,
                CompressionRatio = tokensBefore > 0 ? (double)tokensAfter / tokensBefore : null,
                PostCompactionInputRatio = budget.InputContextLimit is > 0 ? (double)tokensAfter / budget.InputContextLimit.Value : null,
                RetainedMessageTokens = kept.Sum(AgentTokenEstimator.EstimateMessage),
                KeptMessageCount = kept.Count,
                KeptMessages = kept,
            };

            if (_activeRunConversationStartIndex is { } start)
            {
                // The checkpoint is message 0; a run that began in the summarized part begins at the first kept message.
                _activeRunConversationStartIndex = start >= cursor.MessageCount
                    ? 1 + keptCount + (start - cursor.MessageCount)
                    : 1 + Math.Max(0, start - firstKeptSource);
            }

            _conversation.Clear();
            _conversation.Add(adopted.CreateMessage());
            _conversation.AddRange(kept);
            Interlocked.Increment(ref _noeCompactionGeneration);
        }

        var completedAt = DateTimeOffset.UtcNow;
        var usage = new AgentSessionUsage(
            Window: new AgentWindowUsageSnapshot(
                CurrentTokens: adopted.TokensAfter,
                TokenLimit: budget.InputContextLimit,
                MessageCount: adopted.KeptMessageCount + 1,
                Label: "Post-compaction window",
                TotalContextEnvelope: budget.TotalContextEnvelope,
                MaxOutputTokens: budget.MaxOutputTokens),
            LastOperation: _state.Usage?.LastOperation,
            RateLimits: _state.Usage?.RateLimits,
            Scope: AgentUsageScope.Compaction,
            Source: AgentUsageSource.RecoveredHistory,
            UpdatedAt: completedAt,
            Details: _state.Usage?.Details,
            PromptCacheExpiresAt: _state.Usage?.PromptCacheExpiresAt,
            SignInExpiresAt: _state.Usage?.SignInExpiresAt);
        _lastUsagePrunedMediaCount = default;
        _state = _state with
        {
            CompactionEventOffset = CountDurableEvents() + 2,
            CompactionSummaryContentId = adopted.ContentId,
            CompactionCheckpointEventId = adopted.ContentId,
            LastCompactedAt = completedAt,
            LastCompactionTrigger = adopted.Trigger,
            LastCompactionTokensBefore = adopted.TokensBefore,
            LastCompactionTokensAfter = adopted.TokensAfter,
            Usage = usage,
            UpdatedAt = completedAt,
        };
        var message = $"Speculative local compaction adopted: summarized {adopted.SummarizedMessageCount} messages, kept {tailCount} added since.";
        var started = new AgentSessionUpdateEvent(
            ProviderId,
            SessionId,
            completedAt,
            runId,
            AgentSessionUpdateKind.CompactionStarted,
            "Speculative local compaction adoption started.");
        var rawCheckpoint = new AgentRawEvent(
            ProviderId,
            SessionId,
            completedAt,
            CompactionCheckpointEventType,
            JsonSerializer.SerializeToElement(adopted, AgentJsonSerializerContext.Default.AgentCompactionCheckpoint),
            runId);
        var completed = new AgentSessionUpdateEvent(
            ProviderId,
            SessionId,
            completedAt,
            runId,
            AgentSessionUpdateKind.CompactionCompleted,
            message,
            Details: CreateCompactionDetailsElement(adopted),
            Usage: usage);
        await AppendEventsAsync([started, rawCheckpoint, completed], cancellationToken).ConfigureAwait(false);
        await _store.UpsertStateAsync(_state, cancellationToken).ConfigureAwait(false);
        await UpdateSummaryAsync(summary => summary with { Usage = usage, UpdatedAt = completedAt }, cancellationToken).ConfigureAwait(false);

        long? tokensRemoved = adopted.TokensAfter is { } after ? Math.Max(0, adopted.TokensBefore - after) : null;
        var outcome = new AgentCompactionOutcome(
            Success: true,
            Message: message,
            MessagesRemoved: adopted.SummarizedMessageCount,
            TokensRemoved: tokensRemoved,
            PreCompactionTokens: adopted.TokensBefore,
            PostCompactionTokens: adopted.TokensAfter) { Summary = adopted.Summary };
        await NoeNotifyAfterCompactAsync(trigger, runId, outcome, adopted: true, adopted, cancellationToken).ConfigureAwait(false);
        return new AgentCompactionAdoptionResult(AgentCompactionAdoptionStatus.Adopted, CompactionGeneration, tailCount, outcome);
    }

    // Under _noeConversationGate: the generation is unchanged and every pinned message is still the same instance.
    private bool NoeCursorHolds(AgentCompactionCursor cursor)
    {
        if (cursor.Generation != Interlocked.Read(ref _noeCompactionGeneration) || _conversation.Count < cursor.MessageCount)
        {
            return false;
        }

        var prefix = cursor.Prefix;
        for (var index = 0; index < prefix.Length; index++)
        {
            if (!ReferenceEquals(prefix[index], _conversation[index]))
            {
                return false;
            }
        }

        return true;
    }

    private void NoeCheckOwner(AgentCompactionCursor cursor, string paramName)
    {
        if (!ReferenceEquals(cursor.Owner, this))
        {
            throw new ArgumentException("The cursor was captured from another session.", paramName);
        }
    }

    private void NoeUpdateHooks(Func<IAgentCompactionHook[], IAgentCompactionHook[]> update)
    {
        while (true)
        {
            var current = Volatile.Read(ref _noeCompactionHooks);
            if (ReferenceEquals(Interlocked.CompareExchange(ref _noeCompactionHooks, update(current), current), current))
            {
                return;
            }
        }
    }

    private static long NoeEstimateAfter(
        string? systemMessage,
        string? developerInstructions,
        string summary,
        IReadOnlyList<AgentConversationMessage> kept)
    {
        var candidate = new List<AgentConversationMessage>(kept.Count + 1)
        {
            new(AgentConversationRole.User, [new AgentMessagePart.Text(AgentCompactionCheckpoint.WrapSummary(summary))]),
        };
        candidate.AddRange(kept);
        return AgentTokenEstimator.EstimatePromptTokens(systemMessage, developerInstructions, candidate, usage: null).Tokens;
    }

    private static bool NoeIsSuffix(IReadOnlyList<AgentConversationMessage> conversation, IReadOnlyList<AgentConversationMessage> kept)
    {
        var offset = conversation.Count - kept.Count;
        if (offset < 0)
        {
            return false;
        }

        for (var index = 0; index < kept.Count; index++)
        {
            if (!ReferenceEquals(conversation[offset + index], kept[index]))
            {
                return false;
            }
        }

        return true;
    }

    // Snapshot counterpart of ShouldPreserveInlineMediaForActiveRun.
    private static bool NoeIsActiveRunMessage(IReadOnlyList<AgentConversationMessage> conversation, int? activeRunStart, AgentConversationMessage message)
    {
        if (activeRunStart is not { } start)
        {
            return false;
        }

        for (var index = Math.Max(start, 0); index < conversation.Count; index++)
        {
            if (ReferenceEquals(conversation[index], message))
            {
                return true;
            }
        }

        return false;
    }

    // Snapshot counterpart of ShouldPreserveInlineMediaInCompactedMessage: input the provider has not seen yet.
    private static bool NoeIsPendingForProvider(IReadOnlyList<AgentConversationMessage> conversation, int? activeRunStart, AgentConversationMessage message)
    {
        var start = activeRunStart ?? conversation.Count;
        for (var index = conversation.Count - 1; index >= start; index--)
        {
            if (conversation[index].Role is AgentConversationRole.Assistant)
            {
                break;
            }

            if (ReferenceEquals(message, conversation[index]))
            {
                return true;
            }
        }

        return false;
    }

    private sealed class NoeHookRegistration(AgentSession owner, IAgentCompactionHook hook) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                owner.NoeUpdateHooks(hooks => [.. hooks.Where(existing => !ReferenceEquals(existing, hook))]);
            }
        }
    }
}
