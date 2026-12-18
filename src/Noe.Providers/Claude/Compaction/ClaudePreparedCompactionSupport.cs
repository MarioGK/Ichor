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
/// process and confirms that process exited. Adopt (idle turn only) closes the source writer, stages the splice and
/// retires the live session; the caller commits the native pointer through the bridge's recovery and reopens the
/// thread with the copy's session ID. Any bridge failure falls back to native blocking <c>/compact</c>.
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
            _prepared.TryRemove(handle.CopySessionId, out _);
            var decision = adapter.DecideCompaction(session);
            if (!decision.UsesBridge || adapter.Seam is not { } seam)
                return await Fallback(live, decision.Reason, ct).ConfigureAwait(false);
            if (live.LastTranscriptUuid is not { } settledText || !Guid.TryParseExact(settledText, "D", out var settled))
                return await Fallback(live, "no settled transcript cursor observed", ct).ConfigureAwait(false);

            var fork = prepared.Fork;
            var staged = await seam.StageAsync(fork.CopySessionId, settled, async (id, token) =>
            {
                if (id == fork.CopySessionId)
                    return true; // The helper process was closed and its exit confirmed during prepare.
                if (id != fork.SourceSessionId)
                    return false;
                if (live.TakeConnection() is not { } connection)
                    return true;
                await using (connection.ConfigureAwait(false))
                {
                    await connection.CloseAsync().ConfigureAwait(false);
                    return await connection.Transport.WaitForExitAsync(TimeSpan.FromSeconds(1), token).ConfigureAwait(false);
                }
            }, ct).ConfigureAwait(false);

            if (!staged.IsSuccess)
                return await Fallback(live, $"bridge: {staged.FailureReason}", ct).ConfigureAwait(false);

            // The live CLI process is gone and the splice is staged: the session cannot take turns until the caller
            // commits the pointer and reopens the thread on the copy.
            adapter.RetireSession(live);
            await live.DisposeAsync().ConfigureAwait(false);
            return new CompactionOutcome(CompactionOutcomeKind.Compacted, prepared.TokensBefore ?? 0, prepared.TokensAfter ?? 0,
                live.CompactionEpoch + 1, session.NativeSessionId,
                $"transcript-bridge: staged intent {staged.Value!.IntentId:D} at cursor {settled:D}; " +
                $"commit the pointer, then reopen with ResumeToken={fork.CopySessionId:D}.");
        }
        finally
        {
            live.TurnGate.Release();
        }
    }

    /// <summary>Forgets a prepared copy. Files on disk are left for the bridge's scavenger, which proves them unused first.</summary>
    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        _prepared.TryRemove(handle.CopySessionId, out _);
        return Task.CompletedTask;
    }

    private Task<CompactionOutcome> Fallback(ClaudeLiveSession live, string reason, CancellationToken ct) =>
        adapter.RunNativeCompactCoreAsync(live, CompactionOutcomeKind.FellBackToNative, $"native /compact fallback ({reason})", ct);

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
