using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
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

    private sealed class SessionRecord
    {
        public required ProviderThreadId ActiveSessionId { get; set; }
        public required OwnerEpoch OwnerEpoch { get; set; }
        public required string? WorkspacePath { get; set; }
        public required string? ProviderId { get; set; }
        public required string? ModelId { get; set; }
    }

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

    internal void RecordAdoptedSession(ThreadId threadId, ProviderThreadId newSessionId)
    {
        _sessions.AddOrUpdate(
            threadId,
            _ => new SessionRecord
            {
                ActiveSessionId = newSessionId,
                OwnerEpoch = OwnerEpoch.New(),
                WorkspacePath = null,
                ProviderId = _options.DefaultProviderId,
                ModelId = _options.DefaultModelId,
            },
            (_, existing) =>
            {
                existing.ActiveSessionId = newSessionId;
                return existing;
            });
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
        _sessions[request.ThreadId] = new SessionRecord
        {
            ActiveSessionId = nativeId,
            OwnerEpoch = request.OwnerEpoch,
            WorkspacePath = workspacePath,
            ProviderId = _options.DefaultProviderId,
            ModelId = _options.DefaultModelId,
        };

        return new ProviderSession(
            InstanceId: InstanceId,
            Generation: Generation,
            ThreadId: request.ThreadId,
            OwnerEpoch: request.OwnerEpoch,
            NativeSessionId: nativeId,
            ResumeToken: sessionInfo.Id,
            OpenedAt: _timeProvider.GetUtcNow());
    }

    public async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);
        var userMessageId = OpenCodeHttpHelpers.ValidatePathSegment(turn.ClientCommandId.Value, nameof(turn));

        long sequence = 0;
        ProviderEvent Stamp(ProviderEvent evt) => evt;
        long NextSeq() => ++sequence;

        var sseUri = _http.BuildEventStreamUri(workspacePath);
        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = _options.SseStallTimeout,
            ConnectTimeout = _options.SseConnectTimeout,
            DefaultReconnectDelay = _options.SseReconnectDelay,
            MaxReconnectDelay = _options.SseMaxReconnectDelay,
            MaxReconnectAttempts = 0, // Adapter manages reconnect + session.messages catch-up explicitly.
            ReconnectOnStall = false,
            ServerPassword = _serverPassword,
        };

        // Track emitted state across SSE + reconnect catch-up to prevent duplicates.
        var startedTools = new HashSet<string>(StringComparer.Ordinal);
        var completedTools = new HashSet<string>(StringComparer.Ordinal);
        var emittedTextLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var emittedReasoningLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var emittedCompactionParts = new HashSet<string>(StringComparer.Ordinal);
        var latestUsage = TokenUsage.Zero;
        var sawFinishStop = false;
        var turnTerminated = false;

        string? lastEventId = null;
        var reconnectAttempts = 0;
        var pendingFrames = new Queue<OpenCodeSseFrame>();

        // 1. Subscribe to SSE BEFORE dispatching promptAsync (subscribe-before-dispatch, Astra H15).
        var subscription = await _sseReader.SubscribeAsync(sseUri, sseOptions, ct).ConfigureAwait(false);
        var enumerator = subscription.ReadFramesAsync(ct).GetAsyncEnumerator(ct);

        try
        {
            // Read initial server.connected before dispatching promptAsync.
            if (await enumerator.MoveNextAsync().ConfigureAwait(false))
            {
                var first = enumerator.Current;
                if (!string.IsNullOrEmpty(first.Id))
                {
                    lastEventId = first.Id;
                }

                if (!IsServerConnectedEvent(first))
                {
                    pendingFrames.Enqueue(first);
                }
            }

            // 2. Dispatch promptAsync AFTER SSE subscription is established.
            await _http.PromptAsyncAsync(
                sessionId,
                userMessageId,
                turn.Prompt,
                providerId: null,
                modelId: null,
                workspacePath: workspacePath,
                ct).ConfigureAwait(false);

            // 3. Stream events with reconnect + session.messages catch-up on drop or stall.
            while (!turnTerminated)
            {
                ct.ThrowIfCancellationRequested();

                OpenCodeSseFrame? frame = null;
                Exception? disconnectError = null;
                var wasStalled = false;

                if (pendingFrames.Count > 0)
                {
                    frame = pendingFrames.Dequeue();
                }
                else
                {
                    try
                    {
                        if (await enumerator.MoveNextAsync().ConfigureAwait(false))
                        {
                            frame = enumerator.Current;
                        }
                    }
                    catch (OpenCodeSseStallException ex)
                    {
                        wasStalled = true;
                        disconnectError = ex;
                    }
                    catch (IOException ex) when (!ct.IsCancellationRequested)
                    {
                        disconnectError = ex;
                    }
                    catch (HttpRequestException ex) when (!ct.IsCancellationRequested)
                    {
                        disconnectError = ex;
                    }
                }

                if (frame is not null)
                {
                    if (!string.IsNullOrEmpty(frame.Id))
                    {
                        lastEventId = frame.Id;
                    }

                    foreach (var evt in ProcessSseFrame(
                                 frame,
                                 session,
                                 turn,
                                 sessionId,
                                 startedTools,
                                 completedTools,
                                 emittedTextLengths,
                                 emittedReasoningLengths,
                                 emittedCompactionParts,
                                 ref latestUsage,
                                 ref sawFinishStop,
                                 ref turnTerminated,
                                 NextSeq))
                    {
                        yield return Stamp(evt);
                    }

                    continue;
                }

                if (turnTerminated)
                {
                    break;
                }

                // Stream closed or stalled before session.idle.
                if (reconnectAttempts >= _options.SseMaxReconnectAttempts)
                {
                    if (sawFinishStop)
                    {
                        yield return new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = NextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        yield break;
                    }

                    var failureKind = wasStalled ? ProviderFailureKind.StreamStalled : ProviderFailureKind.Transport;
                    var message = disconnectError?.Message ?? "OpenCode v1 SSE stream ended unexpectedly before session.idle.";
                    yield return new ProviderEvent.TurnFailed(failureKind, message, Retryable: true)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = NextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                    yield break;
                }

                // Dispose broken subscription, wait backoff, reconnect with Last-Event-ID, and run session.messages catch-up.
                await enumerator.DisposeAsync().ConfigureAwait(false);
                await subscription.DisposeAsync().ConfigureAwait(false);

                reconnectAttempts++;
                if (_options.SseReconnectDelay > TimeSpan.Zero)
                {
                    await Task.Delay(_options.SseReconnectDelay, _timeProvider, ct).ConfigureAwait(false);
                }

                var reconnectOptions = sseOptions with { InitialLastEventId = lastEventId };
                subscription = await _sseReader.SubscribeAsync(sseUri, reconnectOptions, ct).ConfigureAwait(false);
                enumerator = subscription.ReadFramesAsync(ct).GetAsyncEnumerator(ct);

                // Consume server.connected on the reconnected stream.
                if (await enumerator.MoveNextAsync().ConfigureAwait(false))
                {
                    var reconnectedFrame = enumerator.Current;
                    if (!string.IsNullOrEmpty(reconnectedFrame.Id))
                    {
                        lastEventId = reconnectedFrame.Id;
                    }

                    if (!IsServerConnectedEvent(reconnectedFrame))
                    {
                        pendingFrames.Enqueue(reconnectedFrame);
                    }
                }

                // Message history catch-up after reconnect (v1_sse_stream_and_recovery.jsonl).
                var messages = await _http.ListMessagesAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
                foreach (var evt in ReconcileMessages(
                             messages,
                             session,
                             turn,
                             userMessageId,
                             startedTools,
                             completedTools,
                             emittedTextLengths,
                             emittedReasoningLengths,
                             emittedCompactionParts,
                             ref latestUsage,
                             ref sawFinishStop,
                             NextSeq))
                {
                    yield return Stamp(evt);
                }
            }
        }
        finally
        {
            await enumerator.DisposeAsync().ConfigureAwait(false);
            await subscription.DisposeAsync().ConfigureAwait(false);
        }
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
            ? (lastAssistant.Info.Tokens.Input > 0 ? lastAssistant.Info.Tokens.Input : lastAssistant.Info.Tokens.Total)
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
    }

    private List<ProviderEvent> ProcessSseFrame(
        OpenCodeSseFrame frame,
        ProviderSession session,
        TurnRequest turn,
        string expectedSessionId,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
        ref TokenUsage latestUsage,
        ref bool sawFinishStop,
        ref bool turnTerminated,
        Func<long> nextSeq)
    {
        var results = new List<ProviderEvent>();
        if (string.IsNullOrWhiteSpace(frame.Data))
        {
            return results;
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(frame.Data);
        }
        catch (JsonException)
        {
            results.Add(new ProviderEvent.RawDiagnostic("opencode-v1.sse.unreadable", frame.Data)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            });
            results.Add(new ProviderEvent.TurnFailed(
                ProviderFailureKind.Protocol,
                "Received malformed JSON on OpenCode v1 SSE stream.",
                Retryable: false)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            });
            turnTerminated = true;
            return results;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return results;
            }

            var eventType = OpenCodeHttpHelpers.ReadString(root, "type");
            if (string.IsNullOrWhiteSpace(eventType) ||
                string.Equals(eventType, "server.connected", StringComparison.Ordinal))
            {
                return results;
            }

            if (string.Equals(eventType, "server.heartbeat", StringComparison.Ordinal))
            {
                results.Add(new ProviderEvent.Heartbeat
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                });
                return results;
            }

            if (!root.TryGetProperty("properties", out var props) || props.ValueKind != JsonValueKind.Object)
            {
                return results;
            }

            var eventSessionId = ExtractSessionId(props);
            if (!string.IsNullOrWhiteSpace(eventSessionId) &&
                !string.Equals(eventSessionId, expectedSessionId, StringComparison.Ordinal))
            {
                return results;
            }

            switch (eventType)
            {
                case "message.part.updated":
                    if (props.TryGetProperty("part", out var partEl) &&
                        OpenCodeV1HttpClient.TryParsePart(partEl, out var part))
                    {
                        var explicitDelta = OpenCodeHttpHelpers.ReadString(props, "delta");
                        EmitEventsForPart(
                            part,
                            explicitDelta,
                            session,
                            turn,
                            startedTools,
                            completedTools,
                            emittedTextLengths,
                            emittedReasoningLengths,
                            emittedCompactionParts,
                            latestUsage,
                            nextSeq,
                            results);
                    }

                    break;

                case "message.updated":
                    if (props.TryGetProperty("info", out var infoEl) &&
                        OpenCodeV1HttpClient.TryParseMessageInfo(infoEl, out var info))
                    {
                        if (string.Equals(info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
                        {
                            if (info.Tokens.Total > 0 || info.CostUsd > 0)
                            {
                                latestUsage = info.Tokens;
                                results.Add(new ProviderEvent.UsageUpdated(info.Tokens, info.Tokens.Input, null)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                });
                            }

                            if (!string.IsNullOrWhiteSpace(info.Finish))
                            {
                                sawFinishStop = true;
                            }

                            if (!string.IsNullOrWhiteSpace(info.ErrorMessage))
                            {
                                results.Add(new ProviderEvent.TurnFailed(
                                    ProviderFailureKind.Unknown,
                                    info.ErrorMessage,
                                    Retryable: false)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                });
                                turnTerminated = true;
                            }
                        }
                    }

                    break;

                case "session.error":
                    var errMessage = OpenCodeHttpHelpers.ReadString(props, "message")
                        ?? (props.TryGetProperty("error", out var errObj)
                            ? OpenCodeHttpHelpers.ReadString(errObj, "message") ?? errObj.GetRawText()
                            : "OpenCode v1 session error.");
                    results.Add(new ProviderEvent.TurnFailed(
                        ProviderFailureKind.Unknown,
                        errMessage,
                        Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    turnTerminated = true;
                    break;

                case "session.idle":
                    results.Add(new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    turnTerminated = true;
                    break;

                case "session.status":
                    if (props.TryGetProperty("status", out var statusEl) &&
                        string.Equals(OpenCodeHttpHelpers.ReadString(statusEl, "type"), "idle", StringComparison.OrdinalIgnoreCase))
                    {
                        results.Add(new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        });
                        turnTerminated = true;
                    }

                    break;

                default:
                    results.Add(new ProviderEvent.RawDiagnostic("opencode-v1.sse", frame.Data)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    break;
            }
        }

        return results;
    }

    private List<ProviderEvent> ReconcileMessages(
        IReadOnlyList<OpenCodeV1Message> messages,
        ProviderSession session,
        TurnRequest turn,
        string userMessageId,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
        ref TokenUsage latestUsage,
        ref bool sawFinishStop,
        Func<long> nextSeq)
    {
        var results = new List<ProviderEvent>();
        foreach (var message in messages)
        {
            if (!string.Equals(message.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (!string.IsNullOrWhiteSpace(message.Info.ParentId) &&
                !string.Equals(message.Info.ParentId, userMessageId, StringComparison.Ordinal))
            {
                continue;
            }

            if (message.Info.Tokens.Total > 0 || message.Info.CostUsd > 0)
            {
                latestUsage = message.Info.Tokens;
                results.Add(new ProviderEvent.UsageUpdated(message.Info.Tokens, message.Info.Tokens.Input, null)
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                });
            }

            foreach (var part in message.Parts)
            {
                EmitEventsForPart(
                    part,
                    explicitDelta: null,
                    session,
                    turn,
                    startedTools,
                    completedTools,
                    emittedTextLengths,
                    emittedReasoningLengths,
                    emittedCompactionParts,
                    latestUsage,
                    nextSeq,
                    results);
            }

            if (!string.IsNullOrWhiteSpace(message.Info.Finish))
            {
                sawFinishStop = true;
            }
        }

        return results;
    }

    private void EmitEventsForPart(
        OpenCodeV1Part part,
        string? explicitDelta,
        ProviderSession session,
        TurnRequest turn,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
        TokenUsage latestUsage,
        Func<long> nextSeq,
        List<ProviderEvent> results)
    {
        var now = _timeProvider.GetUtcNow();

        switch (part.Type)
        {
            case "tool":
                var callId = !string.IsNullOrWhiteSpace(part.CallId) ? part.CallId : part.Id;
                var toolName = !string.IsNullOrWhiteSpace(part.ToolName) ? part.ToolName : "tool";
                var status = part.ToolStatus ?? string.Empty;

                if (string.Equals(status, "running", StringComparison.OrdinalIgnoreCase))
                {
                    if (startedTools.Add(callId))
                    {
                        results.Add(new ProviderEvent.ToolCallStarted(callId, toolName, part.ToolInputJson, null)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }
                }
                else if (string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(status, "error", StringComparison.OrdinalIgnoreCase))
                {
                    if (startedTools.Add(callId))
                    {
                        results.Add(new ProviderEvent.ToolCallStarted(callId, toolName, part.ToolInputJson, null)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }

                    if (completedTools.Add(callId))
                    {
                        var outcome = string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase)
                            ? ToolCallOutcome.Succeeded
                            : ToolCallOutcome.Failed;
                        var summary = outcome == ToolCallOutcome.Succeeded ? part.ToolOutput : (part.ToolError ?? part.ToolOutput);
                        results.Add(new ProviderEvent.ToolCallCompleted(callId, outcome, summary)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }
                }

                break;

            case "text":
                if (part.Ignored)
                {
                    break;
                }

                var textKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaText = ComputeUnemittedDelta(textKey, explicitDelta, part.Text, emittedTextLengths);
                if (!string.IsNullOrEmpty(deltaText))
                {
                    results.Add(new ProviderEvent.TextDelta(deltaText, string.IsNullOrWhiteSpace(part.MessageId) ? null : part.MessageId)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;

            case "reasoning":
                var reasoningKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaReasoning = ComputeUnemittedDelta(reasoningKey, explicitDelta, part.Text, emittedReasoningLengths);
                if (!string.IsNullOrEmpty(deltaReasoning))
                {
                    results.Add(new ProviderEvent.ReasoningDelta(deltaReasoning)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;

            case "compaction":
                var compKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                if (emittedCompactionParts.Add(compKey))
                {
                    results.Add(new ProviderEvent.CompactionTriggered(
                        Mode: part.AutoCompaction ? CompactionMode.Native : CompactionMode.Manual,
                        Trigger: part.AutoCompaction ? CompactionTrigger.Threshold : CompactionTrigger.Manual,
                        TokensBefore: latestUsage.Input > 0 ? latestUsage.Input : null)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;
        }
    }

    private static string? ComputeUnemittedDelta(
        string key,
        string? explicitDelta,
        string? fullText,
        Dictionary<string, int> emittedLengths)
    {
        if (!string.IsNullOrEmpty(explicitDelta))
        {
            emittedLengths.TryGetValue(key, out var prior);
            emittedLengths[key] = prior + explicitDelta.Length;
            return explicitDelta;
        }

        if (string.IsNullOrEmpty(fullText))
        {
            return null;
        }

        emittedLengths.TryGetValue(key, out var alreadyEmitted);
        if (fullText.Length <= alreadyEmitted)
        {
            return null;
        }

        emittedLengths[key] = fullText.Length;
        return fullText[alreadyEmitted..];
    }

    private static string? ExtractSessionId(JsonElement props)
    {
        var sessionId = OpenCodeHttpHelpers.ReadString(props, "sessionID");
        if (!string.IsNullOrWhiteSpace(sessionId))
        {
            return sessionId;
        }

        if (props.TryGetProperty("part", out var partEl) && partEl.ValueKind == JsonValueKind.Object)
        {
            sessionId = OpenCodeHttpHelpers.ReadString(partEl, "sessionID");
            if (!string.IsNullOrWhiteSpace(sessionId))
            {
                return sessionId;
            }
        }

        if (props.TryGetProperty("info", out var infoEl) && infoEl.ValueKind == JsonValueKind.Object)
        {
            return OpenCodeHttpHelpers.ReadString(infoEl, "sessionID");
        }

        return null;
    }

    private static bool IsServerConnectedEvent(OpenCodeSseFrame frame)
    {
        if (string.IsNullOrWhiteSpace(frame.Data))
        {
            return false;
        }

        try
        {
            using var doc = JsonDocument.Parse(frame.Data);
            return string.Equals(
                OpenCodeHttpHelpers.ReadString(doc.RootElement, "type"),
                "server.connected",
                StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
