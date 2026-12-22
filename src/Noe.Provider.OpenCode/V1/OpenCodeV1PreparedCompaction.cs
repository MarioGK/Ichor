using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;

namespace Noe.Provider.OpenCode.V1;

/// <summary>
/// OpenCode v1 speculative prepared compaction support (<c>K04a</c>):
/// subscribes to SSE, computes <c>cutIndex</c> and a SHA-256 prefix snapshot, forks at the cut boundary,
/// verifies the forked prefix digest, invokes <c>session.summarize</c>, validates the resulting
/// <c>cutIndex + 3</c> tail (prefix + compaction request + summary), and gates adoption by epoch, cursor,
/// and live source prefix digest.
/// </summary>
public sealed class OpenCodeV1PreparedCompaction : IPreparedCompactionSupport
{
    private const int CopyStateReady = 0;
    private const int CopyStateAdopting = 1;
    private const int CopyStateAdopted = 2;
    private const int CopyStateDiscarded = 3;

    private sealed class PreparedCopyState
    {
        public required PreparedCompactionHandle Handle { get; init; }
        public required string? WorkspacePath { get; init; }
        public required long TokensBefore { get; init; }
        public required long TokensAfter { get; init; }
        public required string SummaryText { get; init; }
        public required IReadOnlyList<string> TailMessageIds { get; init; }
        public int LifecycleState = CopyStateReady;
    }

    private readonly OpenCodeV1Adapter _adapter;
    private readonly OpenCodeV1HttpClient _http;
    private readonly OpenCodeSseReader _sseReader;
    private readonly OpenCodeProviderOptions _options;
    private readonly string? _serverPassword;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<string, PreparedCopyState> _ownedCopies = new(StringComparer.Ordinal);

    internal OpenCodeV1PreparedCompaction(
        OpenCodeV1Adapter adapter,
        OpenCodeV1HttpClient http,
        OpenCodeSseReader sseReader,
        OpenCodeProviderOptions options,
        string? serverPassword,
        TimeProvider timeProvider)
    {
        _adapter = adapter;
        _http = http;
        _sseReader = sseReader;
        _options = options;
        _serverPassword = serverPassword;
        _timeProvider = timeProvider;
    }

    /// <summary>
    /// Returns the captured summary text for a prepared copy if still tracked by this adapter.
    /// </summary>
    public string? GetPreparedSummaryText(ProviderThreadId copySessionId) =>
        _ownedCopies.TryGetValue(copySessionId.Value, out var state) ? state.SummaryText : null;

    /// <summary>
    /// Returns the source message IDs that existed strictly after <c>cutIndex</c> at preparation time.
    /// </summary>
    public IReadOnlyList<string> GetPreparedTailMessageIds(ProviderThreadId copySessionId) =>
        _ownedCopies.TryGetValue(copySessionId.Value, out var state) ? state.TailMessageIds : [];

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);

        if (session.InstanceId != _adapter.InstanceId ||
            session.Generation.Parity != HarnessParity.OpenCodeV1 ||
            !_adapter.HasLiveSession(session.ThreadId, session.OwnerEpoch, session.NativeSessionId))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                "Session does not belong to an active OpenCode v1 session on this adapter.");
        }

        var sourceSessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = _adapter.GetWorkspacePath(session.ThreadId);

        // 1. Subscribe to SSE before dispatching summarize (subscribe-before-dispatch, Astra H15).
        var sseUri = _http.BuildEventStreamUri(workspacePath);
        await using var subscription = await _sseReader.SubscribeAsync(
            sseUri,
            new OpenCodeSseOptions
            {
                StallTimeout = _options.SseStallTimeout,
                ConnectTimeout = _options.SseConnectTimeout,
                MaxReconnectAttempts = 0,
                ServerPassword = _serverPassword,
            },
            ct).ConfigureAwait(false);

        await using var sseEnumerator = subscription.ReadFramesAsync(ct).GetAsyncEnumerator(ct);
        var pendingFrames = new Queue<OpenCodeSseFrame>();

        // Consume initial server.connected frame if sent immediately upon subscribe.
        if (await sseEnumerator.MoveNextAsync().ConfigureAwait(false))
        {
            if (!IsServerConnectedFrame(sseEnumerator.Current))
            {
                pendingFrames.Enqueue(sseEnumerator.Current);
            }
        }

        // 2. Fetch source session messages and compute cutIndex + SHA-256 prefix snapshot.
        var sourceMessages = await _http.ListMessagesAsync(sourceSessionId, workspacePath, ct).ConfigureAwait(false);
        var cutIndex = FindCutIndex(sourceMessages);
        if (cutIndex < 0 || cutIndex >= int.MaxValue - 3)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                "OpenCode v1 session has no valid completed assistant cut point for compaction.");
        }

        var prefixCount = cutIndex + 1;
        var sourcePrefixDigest = OpenCodeV1HttpClient.ComputeCanonicalMessagesDigest(sourceMessages, prefixCount);
        var forkAtMessageId = prefixCount < sourceMessages.Count ? sourceMessages[prefixCount].Info.Id : null;
        var tailMessageIds = sourceMessages.Skip(prefixCount).Select(m => m.Info.Id).ToArray();

        var cutAssistant = sourceMessages[cutIndex].Info;
        var providerId = !string.IsNullOrWhiteSpace(cutAssistant.ProviderId)
            ? cutAssistant.ProviderId
            : _options.DefaultProviderId ?? "opencode";
        var modelId = !string.IsNullOrWhiteSpace(cutAssistant.ModelId)
            ? cutAssistant.ModelId
            : _options.DefaultModelId ?? "default";
        var contextTokens = OpenCodeHttpHelpers.ComputeContextTokens(cutAssistant.Tokens);
        var tokensBefore = contextTokens > 0 ? contextTokens : cutAssistant.Tokens.Total;

        // 3. Fork source session at the cut boundary.
        var forked = await _http.ForkAsync(sourceSessionId, forkAtMessageId, workspacePath, ct).ConfigureAwait(false);
        var forkedSessionId = forked.Id;

        try
        {
            // 4. Verify forked messages match the exact source prefix count and SHA-256 digest.
            var forkedMessages = await _http.ListMessagesAsync(forkedSessionId, workspacePath, ct).ConfigureAwait(false);
            if (forkedMessages.Count != prefixCount ||
                OpenCodeV1HttpClient.ComputeCanonicalMessagesDigest(forkedMessages, prefixCount) != sourcePrefixDigest)
            {
                await TryDeleteForkAsync(forkedSessionId, workspacePath).ConfigureAwait(false);
                return NoeResult<PreparedCompactionHandle>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "OpenCode v1 forked session prefix did not match the source SHA-256 snapshot.");
            }

            // 5. Trigger summarize on the forked session.
            var summarizeAccepted = await _http.SummarizeAsync(forkedSessionId, providerId, modelId, workspacePath, ct)
                .ConfigureAwait(false);
            if (!summarizeAccepted)
            {
                await TryDeleteForkAsync(forkedSessionId, workspacePath).ConfigureAwait(false);
                return NoeResult<PreparedCompactionHandle>.Failure(
                    NoeErrorCode.Conflict,
                    "OpenCode v1 session.summarize returned false.");
            }

            // 6. Observe SSE compaction events for the forked session until summary completion (or stream end).
            var observedSummaryTokens = await WaitForSummaryEventsAsync(forkedSessionId, pendingFrames, sseEnumerator, ct)
                .ConfigureAwait(false);

            // 7. Validate the resulting tail on the forked session: must be cutIndex + 3 messages
            //    ([0..cutIndex] prefix + compaction request at cutIndex+1 + assistant summary at cutIndex+2).
            var validatedMessages = await _http.ListMessagesAsync(forkedSessionId, workspacePath, ct).ConfigureAwait(false);
            if (!ValidateCompactedTail(
                    validatedMessages,
                    cutIndex,
                    sourcePrefixDigest,
                    observedSummaryTokens,
                    out var summaryText,
                    out var tokensAfter,
                    out var validationError))
            {
                await TryDeleteForkAsync(forkedSessionId, workspacePath).ConfigureAwait(false);
                return NoeResult<PreparedCompactionHandle>.Failure(
                    NoeErrorCode.ValidationFailed,
                    validationError);
            }

            var copyDigest = OpenCodeV1HttpClient.ComputeCanonicalMessagesDigest(validatedMessages, validatedMessages.Count);
            var handle = new PreparedCompactionHandle(
                InstanceId: _adapter.InstanceId,
                ThreadId: session.ThreadId,
                OwnerEpoch: session.OwnerEpoch,
                SourceSessionId: session.NativeSessionId,
                CopySessionId: new ProviderThreadId(forkedSessionId),
                SourceDigest: sourcePrefixDigest,
                CopyDigest: copyDigest,
                SourceCursor: sourceMessages.Count,
                CutIndex: cutIndex,
                State: PreparedCompactionState.Ready,
                PreparedAt: _timeProvider.GetUtcNow());

            _ownedCopies[forkedSessionId] = new PreparedCopyState
            {
                Handle = handle,
                WorkspacePath = workspacePath,
                TokensBefore = tokensBefore,
                TokensAfter = tokensAfter,
                SummaryText = summaryText,
                TailMessageIds = tailMessageIds,
            };

            return NoeResult<PreparedCompactionHandle>.Success(handle);
        }
        catch
        {
            await TryDeleteForkAsync(forkedSessionId, workspacePath).ConfigureAwait(false);
            throw;
        }
    }

    public async Task<PreparedCompactionValidity> CheckValidityAsync(
        PreparedCompactionHandle handle,
        long currentCursor,
        OwnerEpoch currentEpoch,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);

        var pureCheck = handle.CheckValidity(currentCursor, currentEpoch);
        if (pureCheck != PreparedCompactionValidity.Valid)
        {
            return pureCheck;
        }

        if (handle.InstanceId != _adapter.InstanceId ||
            handle.CutIndex < 0 ||
            handle.CutIndex >= int.MaxValue)
        {
            return PreparedCompactionValidity.NotReady;
        }

        if (!_ownedCopies.TryGetValue(handle.CopySessionId.Value, out var state) ||
            state.Handle != handle ||
            Volatile.Read(ref state.LifecycleState) != CopyStateReady)
        {
            return PreparedCompactionValidity.NotReady;
        }

        var sourceMessages = await _http.ListMessagesAsync(handle.SourceSessionId.Value, state.WorkspacePath, ct)
            .ConfigureAwait(false);

        return ValidateSourceSnapshot(handle, sourceMessages, currentEpoch);
    }

    public async Task<CompactionOutcome> AdoptAsync(
        ProviderSession session,
        PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(handle);
        ArgumentNullException.ThrowIfNull(intent);

        if (intent.State != CompactionAdoptionState.Adopting)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Adoption intent must already be persisted in the 'adopting' state.");
        }

        if (session.InstanceId != _adapter.InstanceId ||
            handle.InstanceId != _adapter.InstanceId ||
            session.Generation.Parity != HarnessParity.OpenCodeV1 ||
            session.NativeSessionId != handle.SourceSessionId)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Session or handle identity mismatch prevented OpenCode v1 compaction adoption.");
        }

        if (handle.CutIndex < 0 || handle.CutIndex >= int.MaxValue)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Prepared OpenCode v1 compaction has an invalid cut index.");
        }

        if (session.OwnerEpoch != handle.OwnerEpoch || intent.OwnerEpoch != session.OwnerEpoch)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "OwnerEpoch mismatch prevented OpenCode v1 compaction adoption.");
        }

        if (session.ThreadId != handle.ThreadId ||
            intent.ThreadId != session.ThreadId ||
            intent.ProviderThreadId != handle.SourceSessionId ||
            intent.CopyId != handle.CopySessionId ||
            intent.SourceDigest != handle.SourceDigest ||
            intent.CopyDigest != handle.CopyDigest)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Adoption intent identity or digest mismatch prevented OpenCode v1 compaction adoption.");
        }

        if (!_adapter.HasLiveSession(session.ThreadId, session.OwnerEpoch, handle.SourceSessionId))
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "No matching live OpenCode v1 session record exists for adoption.");
        }

        if (!_ownedCopies.TryGetValue(handle.CopySessionId.Value, out var state) || state.Handle != handle)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Prepared OpenCode v1 copy is not available or does not match the handle.");
        }

        // Transition Ready -> Adopting atomically BEFORE HTTP validation so DiscardAsync cannot race AdoptAsync.
        var previousState = Interlocked.CompareExchange(ref state.LifecycleState, CopyStateAdopting, CopyStateReady);
        if (previousState == CopyStateAdopted)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                state.TokensBefore,
                state.TokensAfter,
                handle.CutIndex,
                handle.SourceSessionId,
                "Prepared OpenCode v1 compaction was already adopted.");
        }

        if (previousState == CopyStateAdopting)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                state.TokensBefore,
                state.TokensBefore,
                null,
                null,
                "Prepared OpenCode v1 compaction adoption is already in progress.");
        }

        if (previousState != CopyStateReady)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                null,
                null,
                "Prepared OpenCode v1 copy is not available or was already discarded.");
        }

        try
        {
            // Fetch ListMessagesAsync exactly once for adoption validation.
            var sourceMessages = await _http.ListMessagesAsync(handle.SourceSessionId.Value, state.WorkspacePath, ct)
                .ConfigureAwait(false);
            var validity = ValidateSourceSnapshot(handle, sourceMessages, session.OwnerEpoch);
            if (validity != PreparedCompactionValidity.Valid)
            {
                Interlocked.CompareExchange(ref state.LifecycleState, CopyStateReady, CopyStateAdopting);
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    state.TokensBefore,
                    state.TokensBefore,
                    null,
                    null,
                    $"Prepared OpenCode v1 compaction is no longer valid: {validity}.");
            }

            if (!_adapter.TryRecordAdoptedSession(
                    session.ThreadId,
                    session.OwnerEpoch,
                    handle.SourceSessionId,
                    handle.CopySessionId))
            {
                Interlocked.CompareExchange(ref state.LifecycleState, CopyStateReady, CopyStateAdopting);
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    state.TokensBefore,
                    state.TokensBefore,
                    null,
                    null,
                    "Active OpenCode v1 session record changed before adoption could commit.");
            }

            Interlocked.Exchange(ref state.LifecycleState, CopyStateAdopted);

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                TokensBefore: state.TokensBefore,
                TokensAfter: state.TokensAfter,
                ContextBoundaryOrdinal: handle.CutIndex,
                RetiredProviderThreadId: handle.SourceSessionId,
                Reason: "v1_fork_summarize_tail_adopted");
        }
        catch
        {
            Interlocked.CompareExchange(ref state.LifecycleState, CopyStateReady, CopyStateAdopting);
            throw;
        }
    }

    public async Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);

        // Only delete provably unused, Noe-created copies (§14.2).
        if (!_ownedCopies.TryGetValue(handle.CopySessionId.Value, out var state) || state.Handle != handle)
        {
            return;
        }

        while (true)
        {
            var current = Volatile.Read(ref state.LifecycleState);
            if (current is CopyStateAdopted or CopyStateAdopting)
            {
                return;
            }

            if (current == CopyStateDiscarded)
            {
                // Keep non-adoptable and allow retry to complete DELETE.
                break;
            }

            if (Interlocked.CompareExchange(ref state.LifecycleState, CopyStateDiscarded, CopyStateReady) == CopyStateReady)
            {
                break;
            }
        }

        var deletionCompleted = false;
        try
        {
            await _http.DeleteSessionAsync(handle.CopySessionId.Value, state.WorkspacePath, ct).ConfigureAwait(false);
            deletionCompleted = true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Keep state Discarded (non-adoptable) and retain entry so a subsequent retry can finish DELETE.
            throw;
        }
        catch (OpenCodeProtocolException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            deletionCompleted = true;
        }
        catch
        {
            // Keep entry in Discarded state so a later retry can scavenge the unused fork.
        }

        if (deletionCompleted)
        {
            _ownedCopies.TryRemove(handle.CopySessionId.Value, out _);
        }
    }

    private static PreparedCompactionValidity ValidateSourceSnapshot(
        PreparedCompactionHandle handle,
        IReadOnlyList<OpenCodeV1Message> sourceMessages,
        OwnerEpoch currentEpoch)
    {
        var pureCheck = handle.CheckValidity(sourceMessages.Count, currentEpoch);
        if (pureCheck != PreparedCompactionValidity.Valid)
        {
            return pureCheck;
        }

        if (handle.CutIndex < 0 || handle.CutIndex >= int.MaxValue)
        {
            return PreparedCompactionValidity.NotReady;
        }

        var prefixCount = (int)handle.CutIndex + 1;
        if (sourceMessages.Count < prefixCount)
        {
            return PreparedCompactionValidity.SourceChanged;
        }

        var currentPrefixDigest = OpenCodeV1HttpClient.ComputeCanonicalMessagesDigest(sourceMessages, prefixCount);
        return currentPrefixDigest == handle.SourceDigest
            ? PreparedCompactionValidity.Valid
            : PreparedCompactionValidity.SourceChanged;
    }

    private static int FindCutIndex(IReadOnlyList<OpenCodeV1Message> messages)
    {
        if (messages.Count < 2)
        {
            return -1;
        }

        // Find the latest completed assistant message that has at least one preceding message.
        for (var i = messages.Count - 1; i >= 1; i--)
        {
            var info = messages[i].Info;
            if (string.Equals(info.Role, "assistant", StringComparison.OrdinalIgnoreCase) &&
                (!string.IsNullOrWhiteSpace(info.Finish) || info.CompletedMs is > 0))
            {
                return i;
            }
        }

        return -1;
    }

    private static bool ValidateCompactedTail(
        IReadOnlyList<OpenCodeV1Message> messages,
        int cutIndex,
        Sha256Digest expectedPrefixDigest,
        TokenUsage observedSummaryTokens,
        out string summaryText,
        out long tokensAfter,
        out string error)
    {
        summaryText = string.Empty;
        tokensAfter = 0;
        error = string.Empty;

        var expectedCount = cutIndex + 3;
        if (messages.Count != expectedCount)
        {
            error = $"OpenCode v1 validated tail expected {expectedCount} messages (cutIndex + 3) but observed {messages.Count}.";
            return false;
        }

        var prefixCount = cutIndex + 1;
        var actualPrefixDigest = OpenCodeV1HttpClient.ComputeCanonicalMessagesDigest(messages, prefixCount);
        if (actualPrefixDigest != expectedPrefixDigest)
        {
            error = "OpenCode v1 compacted fork prefix diverged from the source SHA-256 snapshot.";
            return false;
        }

        var compactionRequestMessage = messages[cutIndex + 1];
        var hasCompactionPart = compactionRequestMessage.Parts.Any(p =>
            string.Equals(p.Type, "compaction", StringComparison.OrdinalIgnoreCase));
        if (!hasCompactionPart)
        {
            error = "OpenCode v1 compacted fork is missing the compaction request part at cutIndex + 1.";
            return false;
        }

        var summaryMessage = messages[cutIndex + 2];
        if (!string.Equals(summaryMessage.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase) ||
            !summaryMessage.Info.Summary)
        {
            error = "OpenCode v1 compacted fork is missing the assistant summary message at cutIndex + 2.";
            return false;
        }

        var summaryParts = summaryMessage.Parts
            .Where(p => string.Equals(p.Type, "text", StringComparison.OrdinalIgnoreCase) &&
                        !p.Ignored &&
                        !string.IsNullOrWhiteSpace(p.Text))
            .Select(p => p.Text!)
            .ToArray();

        if (summaryParts.Length == 0)
        {
            error = "OpenCode v1 compacted fork summary message contained no non-ignored text.";
            return false;
        }

        summaryText = string.Join("\n", summaryParts);
        tokensAfter = summaryMessage.Info.Tokens.Output > 0
            ? summaryMessage.Info.Tokens.Output
            : observedSummaryTokens.Output > 0
                ? observedSummaryTokens.Output
                : Math.Max(1, summaryText.Length / 4);
        return true;
    }

    private static async Task<TokenUsage> WaitForSummaryEventsAsync(
        string forkedSessionId,
        Queue<OpenCodeSseFrame> pendingFrames,
        IAsyncEnumerator<OpenCodeSseFrame> enumerator,
        CancellationToken ct)
    {
        var sawSummaryCompleted = false;
        var sawSummaryText = false;
        string? summaryMessageId = null;
        var observedSummaryTokens = TokenUsage.Zero;

        while (true)
        {
            ct.ThrowIfCancellationRequested();

            OpenCodeSseFrame frame;
            if (pendingFrames.Count > 0)
            {
                frame = pendingFrames.Dequeue();
            }
            else if (await enumerator.MoveNextAsync().ConfigureAwait(false))
            {
                frame = enumerator.Current;
            }
            else
            {
                break;
            }

            if (string.IsNullOrWhiteSpace(frame.Data))
            {
                continue;
            }

            JsonDocument? doc = null;
            try
            {
                doc = JsonDocument.Parse(frame.Data);
            }
            catch (JsonException)
            {
                continue;
            }

            using (doc)
            {
                var root = doc.RootElement;
                var eventType = OpenCodeHttpHelpers.ReadString(root, "type"u8);
                if (string.IsNullOrWhiteSpace(eventType) ||
                    !root.TryGetProperty("properties"u8, out var props) ||
                    props.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var eventSessionId = OpenCodeHttpHelpers.ReadString(props, "sessionID"u8);
                if (string.IsNullOrWhiteSpace(eventSessionId) &&
                    props.TryGetProperty("part"u8, out var pEl) && pEl.ValueKind == JsonValueKind.Object)
                {
                    eventSessionId = OpenCodeHttpHelpers.ReadString(pEl, "sessionID"u8);
                }

                if (string.IsNullOrWhiteSpace(eventSessionId) &&
                    props.TryGetProperty("info"u8, out var iEl) && iEl.ValueKind == JsonValueKind.Object)
                {
                    eventSessionId = OpenCodeHttpHelpers.ReadString(iEl, "sessionID"u8);
                }

                if (!string.Equals(eventSessionId, forkedSessionId, StringComparison.Ordinal))
                {
                    continue;
                }

                if (string.Equals(eventType, "message.updated", StringComparison.Ordinal) &&
                    props.TryGetProperty("info"u8, out var infoEl) &&
                    OpenCodeV1HttpClient.TryParseMessageInfo(infoEl, out var info) &&
                    info.Summary)
                {
                    if (info.Tokens.Total > 0 || info.CostUsd > 0)
                    {
                        observedSummaryTokens = info.Tokens;
                    }

                    if (!string.IsNullOrWhiteSpace(info.Finish) || info.CompletedMs is > 0)
                    {
                        sawSummaryCompleted = true;
                        summaryMessageId = info.Id;
                    }
                }
                else if (string.Equals(eventType, "message.part.updated", StringComparison.Ordinal) &&
                         props.TryGetProperty("part"u8, out var partEl) &&
                         OpenCodeV1HttpClient.TryParsePart(partEl, out var part) &&
                         string.Equals(part.Type, "text", StringComparison.OrdinalIgnoreCase) &&
                         !part.Ignored &&
                         !string.IsNullOrWhiteSpace(part.Text) &&
                         (summaryMessageId is null || string.Equals(part.MessageId, summaryMessageId, StringComparison.Ordinal)))
                {
                    sawSummaryText = true;
                }
                else if (string.Equals(eventType, "session.idle", StringComparison.Ordinal))
                {
                    break;
                }

                if (sawSummaryCompleted && sawSummaryText)
                {
                    break;
                }
            }
        }

        return observedSummaryTokens;
    }

    private static bool IsServerConnectedFrame(OpenCodeSseFrame frame)
    {
        if (string.IsNullOrWhiteSpace(frame.Data))
        {
            return false;
        }

        try
        {
            using var doc = JsonDocument.Parse(frame.Data);
            return string.Equals(
                OpenCodeHttpHelpers.ReadString(doc.RootElement, "type"u8),
                "server.connected",
                StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private async Task TryDeleteForkAsync(string forkedSessionId, string? workspacePath)
    {
        try
        {
            await _http.DeleteSessionAsync(forkedSessionId, workspacePath, CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // Best-effort cleanup of failed fork.
        }
    }
}
