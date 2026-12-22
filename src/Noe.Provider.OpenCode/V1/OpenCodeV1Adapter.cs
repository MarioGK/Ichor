using System.Collections.Concurrent;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.V1;

/// <summary>
/// Direct HTTP/SSE adapter for OpenCode 1.x servers (<c>E05b</c> + <c>K04a</c>, never ACP).
/// Enforces subscribe-before-dispatch, <c>Last-Event-ID</c> SSE reconnect with <c>session.messages</c> catch-up,
/// strict JSON validation, and v1 fork/summarize/tail prepared compaction.
/// </summary>
public sealed class OpenCodeV1Adapter : INoeProviderAdapter, IAsyncDisposable
{
    public static ProviderCapabilities DefaultCapabilities { get; } =
        ProviderCapabilities.Streaming |
        ProviderCapabilities.Steer |
        ProviderCapabilities.Interrupt |
        ProviderCapabilities.Compact |
        ProviderCapabilities.PreparedCompaction |
        ProviderCapabilities.Fork |
        ProviderCapabilities.ResumeBySessionId |
        ProviderCapabilities.ToolCalls |
        ProviderCapabilities.CacheTelemetry |
        ProviderCapabilities.StreamRecovery |
        ProviderCapabilities.ParallelToolCalls;

    private sealed record SessionRecord(
        ProviderThreadId ActiveSessionId,
        OwnerEpoch OwnerEpoch,
        string? WorkspacePath,
        string? ProviderId,
        string? ModelId);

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
    private readonly OpenCodeV1HttpClient _http;
    private readonly OpenCodeV1PreparedCompaction _preparedCompaction;
    private readonly ConcurrentDictionary<ThreadId, SessionRecord> _sessions = new();
    private int _disposed;

    public OpenCodeV1Adapter(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeSemanticVersion version,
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
        Generation = ProviderGeneration.OpenCodeV1(version.Raw);
        Capabilities = DefaultCapabilities;

        var baseUri = OpenCodeHttpHelpers.ParseAndValidateBaseUri(_baseUrl);
        _http = new OpenCodeV1HttpClient(_httpClient, baseUri, _serverPassword, options.RequestTimeout, _timeProvider);
        _preparedCompaction = new OpenCodeV1PreparedCompaction(
            this,
            _http,
            _sseReader,
            _options,
            _serverPassword,
            _timeProvider);
    }

    public ProviderInstanceId InstanceId { get; }
    public ProviderGeneration Generation { get; }
    public ProviderCapabilities Capabilities { get; }
    public IPreparedCompactionSupport? PreparedCompaction => _preparedCompaction;

    /// <summary>
    /// Returns the currently active native session ID for <paramref name="threadId"/> (updated after prepared compaction adoption).
    /// </summary>
    public ProviderThreadId? GetActiveSessionId(ThreadId threadId) =>
        _sessions.TryGetValue(threadId, out var record) ? record.ActiveSessionId : null;

    internal string? GetWorkspacePath(ThreadId threadId) =>
        _sessions.TryGetValue(threadId, out var record) ? record.WorkspacePath : null;

    internal bool HasLiveSession(ThreadId threadId, OwnerEpoch expectedEpoch, ProviderThreadId expectedSourceId) =>
        _sessions.TryGetValue(threadId, out var existing) &&
        existing.OwnerEpoch == expectedEpoch &&
        existing.ActiveSessionId == expectedSourceId;

    internal bool TryRecordAdoptedSession(
        ThreadId threadId,
        OwnerEpoch expectedEpoch,
        ProviderThreadId expectedSourceId,
        ProviderThreadId newSessionId)
    {
        while (true)
        {
            if (!_sessions.TryGetValue(threadId, out var existing))
            {
                return false;
            }

            if (existing.OwnerEpoch != expectedEpoch || existing.ActiveSessionId != expectedSourceId)
            {
                return false;
            }

            var updated = existing with { ActiveSessionId = newSessionId };
            if (_sessions.TryUpdate(threadId, updated, existing))
            {
                return true;
            }
        }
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
            expectedGeneration: OpenCodeGeneration.V1,
            disableV2BackgroundCompaction: false,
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
                $"Cannot open or resume OpenCode v1 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existingBefore.OwnerEpoch}).");
        }

        var workspacePath = string.IsNullOrWhiteSpace(request.WorkspacePath)
            ? _options.WorkingDirectory
            : request.WorkspacePath;

        OpenCodeV1SessionInfo sessionInfo;
        if (!string.IsNullOrWhiteSpace(request.ResumeToken))
        {
            var safeResumeId = OpenCodeHttpHelpers.ValidatePathSegment(request.ResumeToken, nameof(request));
            sessionInfo = await _http.GetSessionAsync(safeResumeId, workspacePath, ct).ConfigureAwait(false);
        }
        else
        {
            sessionInfo = await _http.CreateSessionAsync($"thread-{request.ThreadId.Value}", workspacePath, ct)
                .ConfigureAwait(false);
        }

        var nativeId = new ProviderThreadId(sessionInfo.Id);
        var newRecord = new SessionRecord(
            ActiveSessionId: nativeId,
            OwnerEpoch: request.OwnerEpoch,
            WorkspacePath: workspacePath,
            ProviderId: _options.DefaultProviderId,
            ModelId: _options.DefaultModelId);

        while (true)
        {
            if (_sessions.TryGetValue(request.ThreadId, out var existing))
            {
                if (request.OwnerEpoch < existing.OwnerEpoch)
                {
                    throw new InvalidOperationException(
                        $"Cannot open or resume OpenCode v1 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existing.OwnerEpoch}).");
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
        var workspacePath = GetWorkspacePath(session.ThreadId);
        var userMessageId = OpenCodeHttpHelpers.ValidatePathSegment(turn.ClientCommandId.Value, nameof(turn));
        var stamp = new OpenCodeEventStamp(InstanceId, session.ThreadId, session.OwnerEpoch, turn.RunId, _timeProvider);
        var translator = new OpenCodeV1EventTranslator(stamp, sessionId, userMessageId, _serverPassword);

        return OpenCodeSseTurnDriver.RunTurnAsync(
            _sseReader,
            _http.BuildEventStreamUri(workspacePath),
            _options,
            _serverPassword,
            _timeProvider,
            stamp,
            dispatchPromptAsync: token => _http.PromptAsyncAsync(
                sessionId,
                userMessageId,
                turn.Prompt,
                providerId: null,
                modelId: null,
                workspacePath: workspacePath,
                token),
            processFrame: translator.ProcessSseFrame,
            isTerminated: () => translator.Terminated,
            catchUpAfterReconnectAsync: async (results, token) =>
            {
                var caughtUp = await _http.ListMessagesAsync(sessionId, workspacePath, token).ConfigureAwait(false);
                translator.ReconcileMessages(caughtUp, results);
            },
            initialClosedMessage: "OpenCode v1 SSE stream closed before dispatching prompt.",
            unexpectedEndMessage: "OpenCode v1 SSE stream ended unexpectedly before session.idle.",
            ct);
    }

    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);

        if (steer.Delivery == DeliveryMode.Interrupt)
        {
            await _http.AbortAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
        }

        await _http.PromptAsyncAsync(
            sessionId,
            steer.ClientCommandId.Value,
            steer.Message,
            providerId: null,
            modelId: null,
            workspacePath: workspacePath,
            ct).ConfigureAwait(false);
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);
        await _http.AbortAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
    }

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
        var workspacePath = GetWorkspacePath(session.ThreadId);

        var messages = await _http.ListMessagesAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
        var lastAssistant = messages.LastOrDefault(m =>
            string.Equals(m.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase));

        var providerId = lastAssistant?.Info.ProviderId ?? _options.DefaultProviderId ?? "opencode";
        var modelId = lastAssistant?.Info.ModelId ?? _options.DefaultModelId ?? "default";
        var tokensBefore = lastAssistant is not null
            ? (OpenCodeHttpHelpers.ComputeContextTokens(lastAssistant.Info.Tokens) is var ctx && ctx > 0
                ? ctx
                : lastAssistant.Info.Tokens.Total)
            : 0;

        var ok = await _http.SummarizeAsync(sessionId, providerId, modelId, workspacePath, ct).ConfigureAwait(false);
        if (!ok)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                tokensBefore,
                tokensBefore,
                null,
                null,
                "OpenCode v1 session.summarize returned false.");
        }

        return new CompactionOutcome(
            CompactionOutcomeKind.Compacted,
            TokensBefore: tokensBefore,
            TokensAfter: 0,
            ContextBoundaryOrdinal: messages.Count,
            RetiredProviderThreadId: null,
            Reason: "v1_summarize_completed");
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);

        var forked = await _http.ForkAsync(sessionId, request.AtMessageId, workspacePath, ct).ConfigureAwait(false);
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
            throw new InvalidOperationException("ProviderSession does not belong to this OpenCode v1 adapter instance.");
        }

        if (session.Generation.Parity != HarnessParity.OpenCodeV1)
        {
            throw new InvalidOperationException("ProviderSession generation does not match OpenCode v1.");
        }

        if (!_sessions.TryGetValue(session.ThreadId, out var record))
        {
            throw new InvalidOperationException("No active OpenCode v1 session record exists for this thread.");
        }

        if (record.OwnerEpoch != session.OwnerEpoch || record.ActiveSessionId != session.NativeSessionId)
        {
            throw new InvalidOperationException("ProviderSession is stale or does not match the active OpenCode v1 session record.");
        }
    }
}
