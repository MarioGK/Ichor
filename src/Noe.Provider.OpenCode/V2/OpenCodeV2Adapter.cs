using System.Collections.Concurrent;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.V2;

/// <summary>
/// Direct HTTP/SSE adapter for OpenCode 2.x servers (<c>E05c</c> + <c>K04b</c>, never ACP).
/// Supports subscribe-before-dispatch, silent-stall SSE reconnect with <c>message.list</c> durable recovery,
/// fail-closed unreadable event handling, version-gated (<c>&gt;= 2.3.1</c>) native background compaction consumption,
/// and strict per-session mutual exclusion between native and external compaction.
/// </summary>
public sealed class OpenCodeV2Adapter : INoeProviderAdapter, IAsyncDisposable
{
    public static ProviderCapabilities BaseCapabilities { get; } =
        ProviderCapabilities.Streaming |
        ProviderCapabilities.Steer |
        ProviderCapabilities.Interrupt |
        ProviderCapabilities.Compact |
        ProviderCapabilities.Fork |
        ProviderCapabilities.ResumeBySessionId |
        ProviderCapabilities.ToolCalls |
        ProviderCapabilities.CacheTelemetry |
        ProviderCapabilities.StreamRecovery |
        ProviderCapabilities.ParallelToolCalls |
        ProviderCapabilities.QueuedDelivery;

    public static ProviderCapabilities ComputeCapabilities(bool supportsV2NativeBackgroundCompaction) =>
        supportsV2NativeBackgroundCompaction
            ? BaseCapabilities | ProviderCapabilities.NativeAsyncCompaction
            : BaseCapabilities;

    private sealed record SessionRecord(
        ProviderThreadId ActiveSessionId,
        OwnerEpoch OwnerEpoch,
        string? WorkspacePath);

    private readonly OpenCodeProviderOptions _options;
    private readonly string _baseUrl;
    private readonly string? _serverPassword;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly OpenCodeVersionProbe _probe;
    private readonly bool _ownsProbe;
    private readonly OpenCodeSseReader _sseReader;
    private readonly bool _ownsSseReader;
    private readonly OpenCodeServerOwner? _ownedServerOwner;
    private readonly OpenCodeServerLease? _ownedServerLease;
    private readonly TimeProvider _timeProvider;
    private readonly OpenCodeV2HttpClient _http;
    private readonly OpenCodeV2CompactionCoordinator _compactionCoordinator;
    private readonly ConcurrentDictionary<ThreadId, SessionRecord> _sessions = new();
    private int _disposed;

    public OpenCodeV2Adapter(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeSemanticVersion version,
        bool supportsV2NativeBackgroundCompaction,
        HttpClient httpClient,
        bool ownsHttpClient,
        OpenCodeVersionProbe probe,
        bool ownsProbe,
        OpenCodeSseReader sseReader,
        bool ownsSseReader,
        OpenCodeServerOwner? ownedServerOwner = null,
        OpenCodeServerLease? ownedServerLease = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(httpClient);
        ArgumentNullException.ThrowIfNull(probe);
        ArgumentNullException.ThrowIfNull(sseReader);

        _options = options;
        _baseUrl = baseUrl.Trim().TrimEnd('/');
        _serverPassword = serverPassword;
        _httpClient = httpClient;
        _ownsHttpClient = ownsHttpClient;
        _probe = probe;
        _ownsProbe = ownsProbe;
        _sseReader = sseReader;
        _ownsSseReader = ownsSseReader;
        _ownedServerOwner = ownedServerOwner;
        _ownedServerLease = ownedServerLease;
        _timeProvider = timeProvider ?? TimeProvider.System;

        InstanceId = options.InstanceId;
        Generation = ProviderGeneration.OpenCodeV2(version.Raw);
        SupportsV2NativeBackgroundCompaction =
            version.SupportsV2NativeBackgroundCompaction &&
            supportsV2NativeBackgroundCompaction &&
            !options.DisableV2BackgroundCompaction;
        Capabilities = ComputeCapabilities(SupportsV2NativeBackgroundCompaction);

        var baseUri = OpenCodeHttpHelpers.ParseAndValidateBaseUri(_baseUrl);
        _http = new OpenCodeV2HttpClient(_httpClient, baseUri, _serverPassword, options.RequestTimeout, _timeProvider);
        _compactionCoordinator = new OpenCodeV2CompactionCoordinator(SupportsV2NativeBackgroundCompaction, _timeProvider);
    }

    public ProviderInstanceId InstanceId { get; }
    public ProviderGeneration Generation { get; }
    public ProviderCapabilities Capabilities { get; }

    /// <summary>
    /// Always <c>null</c> for OpenCode v2: v2 uses native compaction (<c>session.compact</c>) with per-session
    /// mutual exclusion rather than external fork/summarize prepared compaction.
    /// </summary>
    public IPreparedCompactionSupport? PreparedCompaction => null;

    /// <summary>
    /// True only when the probed server version is <c>&gt;= 2.3.1</c> and background compaction is not disabled.
    /// </summary>
    public bool SupportsV2NativeBackgroundCompaction { get; }

    /// <summary>
    /// Per-session compaction mutual exclusion coordinator (<c>K04b</c>).
    /// </summary>
    public OpenCodeV2CompactionCoordinator CompactionCoordinator => _compactionCoordinator;

    /// <summary>
    /// Lists persisted messages for a v2 session via <c>GET /api/session/{id}/message?order=asc</c>,
    /// compatible with OpenCode v2.1+ where compaction messages omit the <c>recent</c> field.
    /// </summary>
    public Task<IReadOnlyList<OpenCodeV2Message>> ListMessagesAsync(
        ProviderSession session,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);
        return _http.ListMessagesAsync(session.NativeSessionId.Value, "asc", ct);
    }

    /// <summary>
    /// Subscribes to the OpenCode v2 SSE event stream for <paramref name="session"/> without dispatching a new prompt
    /// (for example to consume native compaction lifecycle events triggered by <see cref="CompactAsync"/> or background
    /// compaction on servers &gt;= 2.3.1) until a terminal execution event or stream completion.
    /// </summary>
    public IAsyncEnumerable<ProviderEvent> ObserveSessionEventsAsync(
        ProviderSession session,
        RunId runId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var stamp = new OpenCodeEventStamp(InstanceId, session.ThreadId, session.OwnerEpoch, runId, _timeProvider);
        var translator = new OpenCodeV2EventTranslator(
            stamp,
            session.OwnerEpoch,
            sessionId,
            _serverPassword,
            SupportsV2NativeBackgroundCompaction,
            _compactionCoordinator);

        return OpenCodeSseTurnDriver.ObserveStreamAsync(
            _sseReader,
            _http.BuildEventStreamUri(),
            _options,
            _serverPassword,
            stamp,
            translator.ProcessSseFrame,
            () => translator.Terminated,
            "OpenCode v2 SSE stream ended unexpectedly before terminal execution event.",
            ct);
    }

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        var raw = await _probe.ProbeServerAsync(
            _baseUrl,
            new OpenCodeProbeOptions
            {
                ServerPassword = _serverPassword,
                RequestTimeout = _options.ProbeTimeout,
            },
            ct).ConfigureAwait(false);

        return OpenCodeHttpHelpers.MapProbeResult(
            InstanceId,
            raw,
            expectedGeneration: OpenCodeGeneration.V2,
            disableV2BackgroundCompaction: _options.DisableV2BackgroundCompaction,
            probedAt: _timeProvider.GetUtcNow());
    }

    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        if (_sessions.TryGetValue(request.ThreadId, out var existingBefore) &&
            request.OwnerEpoch < existingBefore.OwnerEpoch)
        {
            throw new InvalidOperationException(
                $"Cannot open or resume OpenCode v2 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existingBefore.OwnerEpoch}).");
        }

        var workspacePath = string.IsNullOrWhiteSpace(request.WorkspacePath)
            ? _options.WorkingDirectory
            : request.WorkspacePath;

        OpenCodeV2SessionInfo sessionInfo;
        if (!string.IsNullOrWhiteSpace(request.ResumeToken))
        {
            var safeResumeId = OpenCodeHttpHelpers.ValidatePathSegment(request.ResumeToken, nameof(request));
            sessionInfo = await _http.GetSessionAsync(safeResumeId, ct).ConfigureAwait(false);
        }
        else
        {
            sessionInfo = await _http.CreateSessionAsync(workspacePath, ct).ConfigureAwait(false);
        }

        var nativeId = new ProviderThreadId(sessionInfo.Id);
        var newRecord = new SessionRecord(
            ActiveSessionId: nativeId,
            OwnerEpoch: request.OwnerEpoch,
            WorkspacePath: workspacePath);

        while (true)
        {
            if (_sessions.TryGetValue(request.ThreadId, out var existing))
            {
                if (request.OwnerEpoch < existing.OwnerEpoch)
                {
                    throw new InvalidOperationException(
                        $"Cannot open or resume OpenCode v2 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existing.OwnerEpoch}).");
                }

                if (_sessions.TryUpdate(request.ThreadId, newRecord, existing))
                {
                    break;
                }
            }
            else if (_sessions.TryAdd(request.ThreadId, newRecord))
            {
                break;
            }
        }

        return new ProviderSession(
            InstanceId: InstanceId,
            Generation: Generation,
            ThreadId: request.ThreadId,
            OwnerEpoch: request.OwnerEpoch,
            NativeSessionId: nativeId,
            ResumeToken: sessionInfo.Id,
            OpenedAt: _timeProvider.GetUtcNow());
    }

    public IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var stamp = new OpenCodeEventStamp(InstanceId, session.ThreadId, session.OwnerEpoch, turn.RunId, _timeProvider);
        var translator = new OpenCodeV2EventTranslator(
            stamp,
            session.OwnerEpoch,
            sessionId,
            _serverPassword,
            SupportsV2NativeBackgroundCompaction,
            _compactionCoordinator);

        return OpenCodeSseTurnDriver.RunTurnAsync(
            _sseReader,
            _http.BuildEventStreamUri(),
            _options,
            _serverPassword,
            _timeProvider,
            stamp,
            dispatchPromptAsync: async token =>
            {
                translator.PromptUserMessageId = await _http.PromptAsync(
                    sessionId,
                    turn.Prompt,
                    MapDelivery(turn.Delivery),
                    token).ConfigureAwait(false);
            },
            processFrame: translator.ProcessSseFrame,
            isTerminated: () => translator.Terminated,
            catchUpAfterReconnectAsync: async (results, token) =>
            {
                var recovered = await _http.ListMessagesAsync(sessionId, "asc", token).ConfigureAwait(false);
                translator.ReconcileRecoveredMessages(recovered, results);
            },
            initialClosedMessage: "OpenCode v2 SSE stream closed before dispatching prompt.",
            unexpectedEndMessage: "OpenCode v2 SSE stream ended unexpectedly before execution completed.",
            ct);
    }

    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        if (steer.Delivery == DeliveryMode.Interrupt)
        {
            await _http.AbortAsync(sessionId, ct).ConfigureAwait(false);
        }

        await _http.PromptAsync(sessionId, steer.Message, MapDelivery(steer.Delivery), ct).ConfigureAwait(false);
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        await _http.AbortAsync(sessionId, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Triggers OpenCode v2 native compaction via <c>POST /api/session/{id}/compact</c>, enforcing strict per-session
    /// mutual exclusion against in-flight native compaction and concurrent external compaction calls (<c>K04b</c>).
    /// </summary>
    public async Task<CompactionOutcome> CompactAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));

        // Strict per-session mutual exclusion: refuse external compaction if native or external compaction is already active.
        if (!_compactionCoordinator.TryBeginExternalCompaction(sessionId, session.OwnerEpoch))
        {
            var reason = _compactionCoordinator.IsNativeCompactionActive(sessionId)
                ? "compaction_already_in_progress_native"
                : "compaction_already_in_progress_external";
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: reason);
        }

        try
        {
            var response = await _http.CompactAsync(sessionId, ct).ConfigureAwait(false);
            if (response.Conflict409)
            {
                // Server reported simultaneous compaction (409 CompactionAlreadyRunningError): record native active & skip cleanly.
                _compactionCoordinator.MarkNativeCompactionStarted(sessionId, reason: "conflict_409", ownerEpoch: session.OwnerEpoch);
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: $"{response.ErrorTag ?? "CompactionAlreadyRunningError"}: {response.ErrorMessage}");
            }

            if (!response.Accepted)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: response.ErrorMessage ?? "OpenCode v2 compaction was not accepted.");
            }

            // Mark native compaction active immediately upon async enqueue so concurrent CompactAsync calls
            // do not collide before SSE session.compaction.started arrives.
            _compactionCoordinator.MarkNativeCompactionStarted(
                sessionId,
                reason: "enqueued",
                inputId: response.MessageId,
                ownerEpoch: session.OwnerEpoch);

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: string.IsNullOrWhiteSpace(response.MessageId)
                    ? "v2_native_compaction_enqueued"
                    : $"v2_native_compaction_enqueued:{response.MessageId}");
        }
        finally
        {
            _compactionCoordinator.EndExternalCompaction(sessionId, session.OwnerEpoch);
        }
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var forked = await _http.ForkAsync(sessionId, request.AtMessageId, ct).ConfigureAwait(false);
        return new ForkOutcome(
            ForkedSessionId: new ProviderThreadId(forked.Id),
            TargetThreadId: request.TargetThreadId,
            ForkedAtCursor: request.AtCursor,
            ResumeToken: forked.Id);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        if (_ownedServerLease is not null)
        {
            await _ownedServerLease.DisposeAsync().ConfigureAwait(false);
        }

        if (_ownedServerOwner is not null)
        {
            await _ownedServerOwner.DisposeAsync().ConfigureAwait(false);
        }

        if (_ownsSseReader)
        {
            _sseReader.Dispose();
        }

        if (_ownsProbe)
        {
            _probe.Dispose();
        }

        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }

    private void ValidateSessionOwnership(ProviderSession session)
    {
        if (session.InstanceId != InstanceId)
        {
            throw new InvalidOperationException("ProviderSession does not belong to this OpenCode v2 adapter instance.");
        }

        if (session.Generation.Parity != HarnessParity.OpenCodeV2)
        {
            throw new InvalidOperationException("ProviderSession generation does not match OpenCode v2.");
        }

        if (!_sessions.TryGetValue(session.ThreadId, out var record))
        {
            throw new InvalidOperationException("No active OpenCode v2 session record exists for this thread.");
        }

        if (record.OwnerEpoch != session.OwnerEpoch || record.ActiveSessionId != session.NativeSessionId)
        {
            throw new InvalidOperationException("ProviderSession is stale or does not match the active OpenCode v2 session record.");
        }
    }

    private static string MapDelivery(DeliveryMode delivery) => delivery switch
    {
        DeliveryMode.Queue => "queue",
        DeliveryMode.Steer or DeliveryMode.Interrupt => "steer",
        _ => "steer",
    };
}
