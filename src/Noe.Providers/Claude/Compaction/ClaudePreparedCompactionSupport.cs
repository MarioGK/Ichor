using System.Collections.Concurrent;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude.Compaction;

/// <summary>
/// Speculative compaction over the verified transcript bridge (plan §14.2, F05 Option A). Prepare forks the source
/// transcript through <see cref="IClaudeTranscriptCompactionSeam"/>, runs <c>/compact</c> on the copy in a helper CLI
/// process and confirms that process exited. Adopt (idle turn only) claims the prepared copy, closes the source writer,
/// stages the splice, commits the native pointer through <see cref="IClaudeTranscriptCompactionSeam.CommitAsync"/> and
/// only then retires the live session and reports <see cref="CompactionOutcomeKind.Compacted"/>; the caller reopens the
/// thread with the copy's session ID. A bridge failure before staging falls back to native blocking <c>/compact</c>; an
/// uncertain stage or commit retires the session and fails, leaving the decision to the bridge's recovery.
/// </summary>
internal sealed class ClaudePreparedCompactionSupport(ClaudeCodeProviderAdapter adapter) : IPreparedCompactionSupport
{
    private readonly ConcurrentDictionary<ProviderThreadId, PreparedCopy> _prepared = new();

    private sealed record PreparedCopy(PreparedCompactionHandle Handle, ClaudeTranscriptFork Fork, long? TokensBefore, long? TokensAfter);

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session, CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        if (!adapter.TryGetFencedLiveSession(session, out var live, out var fenceError))
            return NoeResult<PreparedCompactionHandle>.Failure(fenceError);

        var decision = adapter.DecideCompaction(session);
        if (!decision.UsesBridge || adapter.Seam is not { } seam || adapter.CliVersion is not { } cliVersion)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.CapabilityNotSupported,
                $"fallback-native-compact: {decision.Reason}");
        if (!Guid.TryParseExact(live.NativeSessionId, "D", out var sourceId))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed,
                "fallback-native-compact: the native session ID is not a UUID.");

        var copyId = adapter.NewGuid();
        var fork = seam.Prepare(cliVersion, session.ThreadId, session.OwnerEpoch, sourceId, copyId);
        if (!fork.IsSuccess)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed,
                $"fallback-native-compact: {fork.FailureReason}");

        var compacted = await CompactCopyAsync(live.OpenRequest, fork.Value!.CopySessionId, ct).ConfigureAwait(false);
        if (compacted.Error is not null)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed,
                $"fallback-native-compact: {compacted.Error}");

        var copySessionId = new ProviderThreadId(fork.Value.CopySessionId.ToString("D"));
        var handle = new PreparedCompactionHandle(adapter.InstanceId, session.ThreadId, session.OwnerEpoch, session.NativeSessionId,
            copySessionId, fork.Value.SourceDigest, fork.Value.ForkDigest, live.Cursor, 0, PreparedCompactionState.Ready,
            adapter.TimeProvider.GetUtcNow());
        _prepared[copySessionId] = new PreparedCopy(handle, fork.Value, compacted.TokensBefore, compacted.TokensAfter);
        return NoeResult<PreparedCompactionHandle>.Success(handle);
    }

    public Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle, long currentCursor,
        OwnerEpoch currentEpoch, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        ct.ThrowIfCancellationRequested();
        var validity = handle.CheckValidity(currentCursor, currentEpoch);
        if (validity != PreparedCompactionValidity.Valid)
            return Task.FromResult(validity);
        if (!_prepared.TryGetValue(handle.CopySessionId, out var prepared) || prepared.Handle != handle)
            return Task.FromResult(PreparedCompactionValidity.NotReady);
        if (adapter.Seam is not { } seam || !seam.Preview(prepared.Fork.CopySessionId).IsSuccess)
            return Task.FromResult(PreparedCompactionValidity.SourceChanged);
        return Task.FromResult(PreparedCompactionValidity.Valid);
    }

    public async Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(handle);
        ArgumentNullException.ThrowIfNull(intent);
        ct.ThrowIfCancellationRequested();
        var live = adapter.RequireFencedLiveSession(session);

        if (intent.State != CompactionAdoptionState.Adopting || intent.CopyId != handle.CopySessionId ||
            intent.ProviderThreadId != session.NativeSessionId || intent.ThreadId != session.ThreadId ||
            intent.OwnerEpoch != session.OwnerEpoch || intent.SourceDigest != handle.SourceDigest ||
            intent.CopyDigest != handle.CopyDigest)
            return Failed("adoption intent does not match the handle and session");
        if (handle.OwnerEpoch != session.OwnerEpoch || handle.ThreadId != session.ThreadId ||
            handle.SourceSessionId != session.NativeSessionId)
            return Failed("prepared handle belongs to another owner or session");
        if (!_prepared.TryGetValue(handle.CopySessionId, out var prepared) || prepared.Handle != handle)
            return Failed("prepared handle is unknown or already consumed");

        if (live.IsTurnActive || !live.TurnGate.Wait(0))
            return ClaudeCodeProviderAdapter.TurnActiveOutcome();
        try
        {
            // Re-checked under the gate: a close, a retirement or a newer owner since the fence above wins.
            if (!adapter.IsCurrent(live))
                return Failed("the session was closed or retired before adoption started");
            // Claimed atomically: a concurrent DiscardAsync or a second adoption either already won or finds nothing.
            if (!_prepared.TryRemove(KeyValuePair.Create(handle.CopySessionId, prepared)))
                return Failed("prepared handle is unknown or already consumed");

            var decision = adapter.DecideCompaction(session);
            if (!decision.UsesBridge || adapter.Seam is not { } seam)
                return await Fallback(live, decision.Reason, ct).ConfigureAwait(false);
            if (live.LastTranscriptUuid is not { } settledText || !Guid.TryParseExact(settledText, "D", out var settled))
                return await Fallback(live, "no settled transcript cursor observed", ct).ConfigureAwait(false);

            var fork = prepared.Fork;
            IClaudeStreamTransport? sourceTransport = null;
            ClaudeSeamResult<ClaudeTranscriptStaged> staged;
            try
            {
                staged = await seam.StageAsync(fork.CopySessionId, settled, async (id, token) =>
                {
                    if (id == fork.CopySessionId)
                        return true; // The helper process was closed and its exit confirmed during prepare.
                    if (id != fork.SourceSessionId)
                        return false;
                    var (connection, lastTransport, shutdown, completion) = live.TakeConnectionForShutdown();
                    if (connection is null)
                    {
                        sourceTransport = lastTransport;
                        if (!shutdown.IsCompleted)
                        {
                            try
                            {
                                await shutdown.WaitAsync(token).ConfigureAwait(false);
                            }
                            catch (OperationCanceledException) when (token.IsCancellationRequested)
                            {
                                return false;
                            }
                        }
                        if (lastTransport is null)
                            return true;
                        try
                        {
                            return await lastTransport.WaitForExitAsync(TimeSpan.FromSeconds(1), token).ConfigureAwait(false);
                        }
                        catch (OperationCanceledException) when (token.IsCancellationRequested)
                        {
                            return false;
                        }
                    }

                    sourceTransport = connection.Transport;
                    try
                    {
                        await using (connection.ConfigureAwait(false))
                        {
                            // The bridge's token bounds the whole shutdown: once it fires, the grace period is cut short and
                            // the process tree is killed, so no source writer outlives the bridge's exit deadline.
                            await connection.CloseAsync(token).ConfigureAwait(false);
                            return await connection.Transport.WaitForExitAsync(TimeSpan.FromSeconds(1), token).ConfigureAwait(false);
                        }
                    }
                    finally
                    {
                        completion!.TrySetResult();
                    }
                }, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // The seam must report failures as results; a throw (or cancellation) may have left a staged splice.
                return await RetireUncertainAsync(live,
                    $"transcript-bridge: staging is uncertain ({Describe(ex)}); do not resume {session.NativeSessionId} " +
                    $"before the bridge's recovery for intent {fork.CopySessionId:D} decides.").ConfigureAwait(false);
            }

            if (!staged.IsSuccess)
            {
                // A source writer whose exit was never confirmed must not get a second writer through `--resume <source>`.
                if (sourceTransport is { ExitCode: null })
                    return await RetireUncertainAsync(live,
                        $"transcript-bridge: {staged.FailureReason}; the source CLI's exit was not confirmed, so the session " +
                        "was retired instead of falling back to native /compact.",
                        waitForShutdown: false).ConfigureAwait(false);
                return await Fallback(live, $"bridge: {staged.FailureReason}", ct).ConfigureAwait(false);
            }

            // Staged: from here on the source must never be resumed until the commit (or the bridge's recovery) decides.
            var stagedSplice = staged.Value!;
            if (!adapter.IsCurrent(live))
                return await RetireUncertainAsync(live,
                    $"transcript-bridge: stale session; '{session.NativeSessionId}' is no longer current before commit of " +
                    $"staged intent {stagedSplice.IntentId:D}; neither resume {session.NativeSessionId} nor assume a rollback: " +
                    $"run the bridge's recovery for intent {stagedSplice.IntentId:D} first.").ConfigureAwait(false);
            string? commitFailure;
            try
            {
                var committed = await seam.CommitAsync(stagedSplice, ct).ConfigureAwait(false);
                commitFailure = !committed.IsSuccess ? committed.FailureReason
                    : committed.Value!.IntentId != stagedSplice.IntentId ? "the commit reported another intent"
                    : null;
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                commitFailure = Describe(ex);
            }

            if (commitFailure is not null)
                return await RetireUncertainAsync(live,
                    $"transcript-bridge: commit of staged intent {stagedSplice.IntentId:D} is uncertain ({commitFailure}); " +
                    $"neither resume {session.NativeSessionId} nor assume a rollback: run the bridge's recovery for intent " +
                    $"{stagedSplice.IntentId:D} first.").ConfigureAwait(false);

            // The pointer swap is durable: the source session is finished; the caller reopens the thread on the copy.
            long ordinal = live.CompactionEpoch + 1;
            adapter.RetireSession(live);
            live.Cache.Invalidate();
            await live.DisposeAsync().ConfigureAwait(false);
            return new CompactionOutcome(CompactionOutcomeKind.Compacted, prepared.TokensBefore ?? 0, prepared.TokensAfter ?? 0,
                ordinal, session.NativeSessionId,
                $"transcript-bridge: committed intent {stagedSplice.IntentId:D} at cursor {settled:D}; " +
                $"reopen with ResumeToken={fork.CopySessionId:D}.");
        }
        finally
        {
            live.TurnGate.Release();
        }
    }

    /// <summary>
    /// Forgets a prepared copy. Files on disk are left for the bridge's scavenger, which proves them unused first. Only
    /// the copy this handle names is removed, and an adoption that already claimed it is unaffected.
    /// </summary>
    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        if (_prepared.TryGetValue(handle.CopySessionId, out var prepared) && prepared.Handle == handle)
            _prepared.TryRemove(KeyValuePair.Create(handle.CopySessionId, prepared));
        return Task.CompletedTask;
    }

    private Task<CompactionOutcome> Fallback(ClaudeLiveSession live, string reason, CancellationToken ct) =>
        adapter.RunNativeCompactCoreAsync(live, CompactionOutcomeKind.FellBackToNative, $"native /compact fallback ({reason})", ct);

    /// <summary>Fails closed: the session takes no more turns and no CLI is relaunched on its transcript.</summary>
    private async Task<CompactionOutcome> RetireUncertainAsync(ClaudeLiveSession live, string reason, bool waitForShutdown = true)
    {
        adapter.RetireSession(live);
        live.Cache.Invalidate();
        if (waitForShutdown || live.Connection is not null)
            await live.DisposeAsync().ConfigureAwait(false);
        else
            live.MarkClosed();
        return Failed(reason);
    }

    private static string Describe(Exception ex) => ex is OperationCanceledException
        ? "cancelled"
        : $"{ex.GetType().Name}: {ClaudeSecretRedactor.Scrub(ex.Message, 200)}";

    private static CompactionOutcome Failed(string reason) =>
        new(CompactionOutcomeKind.Failed, 0, 0, null, null, reason);

    private sealed record CopyCompaction(string? Error, long? TokensBefore, long? TokensAfter);

    /// <summary>Runs <c>/compact</c> on the copy in its own CLI process, then closes it and confirms the exit.</summary>
    private async Task<CopyCompaction> CompactCopyAsync(OpenSessionRequest request, Guid copyId, CancellationToken ct)
    {
        var spec = adapter.BuildLaunchSpec(request, copyId.ToString("D"), resume: true, ClaudeStreamProcessRole.CompactionHelper);
        IClaudeStreamTransport transport;
        try
        {
            transport = await adapter.TransportFactory.StartAsync(spec, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return new CopyCompaction($"helper did not start: {ex.GetType().Name}", null, null);
        }

        var connection = adapter.CreateConnection(transport);
        await using (connection.ConfigureAwait(false))
        {
            ClaudeCompactBoundary? boundary = null;
            string? error = null;
            try
            {
                await connection.SendAsync(ClaudeStreamMessages.UserText("/compact", copyId.ToString("D")), ct).ConfigureAwait(false);
                await foreach (var frame in connection.Frames.ReadAllAsync(ct).ConfigureAwait(false))
                {
                    if (frame.Kind != ClaudeFrameKind.Json)
                        continue;
                    if (frame.Type == "system" && frame.Subtype == "compact_boundary")
                    {
                        ClaudeJson.TryGetObject(frame.Root, "compact_metadata", out var metadata);
                        boundary = new ClaudeCompactBoundary(ClaudeJson.GetString(metadata, "trigger"),
                            ClaudeJson.GetInt64(metadata, "pre_tokens"), ClaudeJson.GetInt64(metadata, "post_tokens"), 0);
                    }
                    else if (frame.Type == "result")
                    {
                        if (frame.Subtype != "success" || ClaudeJson.GetBool(frame.Root, "is_error") == true)
                            error = $"/compact on the copy failed ({frame.Subtype ?? "unknown"})";
                        break;
                    }
                }
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
            {
                error = $"helper stream failed: {ex.GetType().Name}";
            }

            await connection.CloseAsync().ConfigureAwait(false);
            bool exited = await transport.WaitForExitAsync(TimeSpan.FromSeconds(10), CancellationToken.None).ConfigureAwait(false);
            if (error is null && boundary is null)
                error = "/compact on the copy produced no compact_boundary";
            if (error is null && !exited)
                error = "the compaction helper did not exit";
            return new CopyCompaction(error, boundary?.PreTokens, boundary?.PostTokens);
        }
    }
}
