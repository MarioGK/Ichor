using System.Collections.Concurrent;
using System.Net;
using System.Runtime.CompilerServices;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Execution.Concurrency;
using Noe.Primitives;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;

namespace Noe.Providers.DirectApi;

/// <summary>
/// Direct HTTP/SSE adapter (<see cref="HarnessParity.DirectApi"/>, packet E03) supporting OpenAI Chat Completions
/// (e.g. DeepSeek-V4.1-Flash-1214), Stateless Responses (e.g. Google-hosted Meta Muse Ember 1.1), and Anthropic Messages.
/// Enforces no-redirect HTTP transport, dynamic secret resolution with zero credential leakage, Retry-After / AIMD
/// 429-529-5xx recovery, and an optional <see cref="ISpeculativeCompactionBackend"/> seam for K02a.
/// </summary>
public sealed class DirectApiProviderAdapter : INoeProviderAdapter, IDisposable
{
    private readonly DirectApiOptions _options;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly IApiKeyProvider _apiKeyProvider;
    private readonly DirectApiWireSerializer _wireSerializer;
    private readonly DirectApiSseParser _sseParser;
    private readonly AimdConcurrencyGovernor? _aimdGovernor;
    private readonly ISpeculativeCompactionBackend? _compactionBackend;
    private readonly DirectApiPreparedCompaction? _preparedCompaction;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<ProviderThreadId, DirectApiSessionState> _sessions = new();
    private ProviderCapabilities _capabilities;

    public DirectApiProviderAdapter(
        DirectApiOptions options,
        IApiKeyProvider apiKeyProvider,
        HttpClient? httpClient = null,
        EndpointWireCatalog? wireCatalog = null,
        VersionedPricingCatalog? pricing = null,
        EmberOutputGuard? emberGuard = null,
        AimdConcurrencyGovernor? aimdGovernor = null,
        ISpeculativeCompactionBackend? compactionBackend = null,
        TimeProvider? timeProvider = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _apiKeyProvider = apiKeyProvider ?? throw new ArgumentNullException(nameof(apiKeyProvider));
        _timeProvider = timeProvider ?? TimeProvider.System;
        _aimdGovernor = aimdGovernor;
        _compactionBackend = compactionBackend;

        if (httpClient is not null)
        {
            _httpClient = httpClient;
            _ownsHttpClient = false;
        }
        else
        {
            _httpClient = new HttpClient(DirectApiOptions.CreateNoRedirectHandler(), disposeHandler: true)
            {
                Timeout = _options.RequestTimeout,
            };
            _ownsHttpClient = true;
        }

        _wireSerializer = new DirectApiWireSerializer(wireCatalog, emberGuard);
        _sseParser = new DirectApiSseParser(pricing, _timeProvider, _options.MaxSseLineChars, _options.MaxSseFrameChars);
        _preparedCompaction = compactionBackend is null
            ? null
            : new DirectApiPreparedCompaction(compactionBackend, id => _sessions.GetValueOrDefault(id));
        _capabilities = BuildCapabilities(compactionBackend is not null);
    }

    public ProviderInstanceId InstanceId => _options.InstanceId;

    public ProviderGeneration Generation => ProviderGeneration.DirectApi(_options.ProfileVersion);

    public ProviderCapabilities Capabilities => _capabilities;

    /// <summary>Non-null only when an <see cref="ISpeculativeCompactionBackend"/> is configured (K02a).</summary>
    public IPreparedCompactionSupport? PreparedCompaction => _preparedCompaction;

    /// <summary>Most recent rate-limit telemetry observed from HTTP response headers.</summary>
    public DirectApiRateLimitInfo? LastRateLimitInfo { get; private set; }

    public DirectApiSessionState? GetSessionState(ProviderThreadId nativeSessionId) =>
        _sessions.GetValueOrDefault(nativeSessionId);

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        var probedAt = _timeProvider.GetUtcNow();
        var diagnostics = new List<string>();

        if (_options.BaseAddress is null || !_options.BaseAddress.IsAbsoluteUri)
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add("Direct API BaseAddress must be an absolute URI.");
            return new ProbeResult(InstanceId, ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        if (_options.BaseAddress.Scheme is not ("https" or "http"))
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add("Direct API BaseAddress must use http or https.");
            return new ProbeResult(InstanceId, ProbeStatus.NotThisProvider, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        var endpointKey = _options.EndpointKey ?? "direct-api";
        string? apiKey;
        try
        {
            apiKey = await _apiKeyProvider.GetApiKeyAsync(InstanceId, endpointKey, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add($"API key lookup failed: {ex.GetType().Name}.");
            return new ProbeResult(InstanceId, ProbeStatus.Unauthenticated, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        if (string.IsNullOrWhiteSpace(apiKey))
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add($"No API key available for instance '{InstanceId}' endpoint '{endpointKey}'.");
            return new ProbeResult(InstanceId, ProbeStatus.Unauthenticated, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        _capabilities = BuildCapabilities(_compactionBackend is not null);
        diagnostics.Add($"Direct API ready for endpoint '{endpointKey}' (redirects disabled).");
        return new ProbeResult(InstanceId, ProbeStatus.Ready, Generation, _capabilities, probedAt, diagnostics);
    }

    public Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        var nativeId = !string.IsNullOrWhiteSpace(request.ResumeToken)
            && ProviderThreadId.TryParse(request.ResumeToken, out var resumed)
            ? resumed
            : ProviderThreadId.New();

        var session = new ProviderSession(
            InstanceId,
            Generation,
            request.ThreadId,
            request.OwnerEpoch,
            nativeId,
            ResumeToken: nativeId.Value,
            OpenedAt: _timeProvider.GetUtcNow());

        var state = _sessions.GetOrAdd(nativeId, _ => new DirectApiSessionState(session));
        if (!state.TryUpgradeOwnerSession(session, out var current))
        {
            throw new InvalidOperationException(
                current.ThreadId != session.ThreadId
                    ? $"Direct API session '{nativeId}' belongs to thread '{current.ThreadId}', not '{session.ThreadId}'."
                    : $"Cannot resume Direct API session '{nativeId}' with stale owner epoch {session.OwnerEpoch} (current: {current.OwnerEpoch}).");
        }

        return Task.FromResult(current);
    }

    public async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);

        var state = _sessions.GetOrAdd(session.NativeSessionId, _ => new DirectApiSessionState(session));
        var seq = 0L;
        long NextSeq() => ++seq;

        if (state.Session.ThreadId != session.ThreadId || state.Session.OwnerEpoch != session.OwnerEpoch)
        {
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Protocol,
                "Owner epoch mismatch for Direct API session.",
                Retryable: false)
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

        var (linkedCts, clearTurn) = state.BeginTurn(ct);
        using var _ = linkedCts;
        PermitLease? permit = null;
        try
        {
            var effectiveDate = _options.EffectiveDate ?? DateOnly.FromDateTime(_timeProvider.GetUtcNow().UtcDateTime);
            var modelRef = ResolveModelRef(turn.Profile);
            var wireProfile = _wireSerializer.ResolveWireProfile(modelRef, _options.EndpointKey, effectiveDate);

            var apiKey = await _apiKeyProvider
                .GetApiKeyAsync(InstanceId, wireProfile.Endpoint, linkedCts.Token)
                .ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(apiKey))
            {
                yield return new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Authentication,
                    $"No API key configured for endpoint '{wireProfile.Endpoint}'.",
                    Retryable: false)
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

            if (_aimdGovernor is not null)
            {
                permit = await _aimdGovernor.AcquireAsync(InstanceId.Value, linkedCts.Token).ConfigureAwait(false);
            }

            var userMessage = new DirectApiMessage(DirectApiRole.User, turn.Prompt);

            var requestedMaxTokens = turn.Budget.MaxOutputTokens is { } budgetMax
                ? (int)Math.Clamp(budgetMax, 1, int.MaxValue)
                : _options.DefaultMaxOutputTokens;
            var existingMessages = state.SnapshotMessages();
            var messagesSnapshot = new List<DirectApiMessage>(existingMessages.Count + 1);
            messagesSnapshot.AddRange(existingMessages);
            messagesSnapshot.Add(userMessage);
            var toolsSnapshot = state.SnapshotTools();

            HttpResponseMessage? response = null;
            DirectApiRateLimitInfo? responseRateInfo = null;
            ProviderEvent.TurnFailed? terminalFailure = null;
            var maxAttempts = Math.Max(1, _options.MaxRetries + 1);
            var launchedAt = _timeProvider.GetUtcNow();

            for (var attempt = 1; attempt <= maxAttempts; attempt++)
            {
                launchedAt = _timeProvider.GetUtcNow();
                using var httpRequest = _wireSerializer.BuildRequest(
                    _options,
                    wireProfile,
                    messagesSnapshot,
                    toolsSnapshot,
                    apiKey,
                    _options.DefaultReasoningEffort,
                    requestedMaxTokens,
                    attempt);

                HttpResponseMessage candidate;
                try
                {
                    candidate = await _httpClient
                        .SendAsync(httpRequest, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                        .ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (state.WasActiveTurnInterrupted() && !ct.IsCancellationRequested)
                {
                    terminalFailure = MakeFailure(
                        ProviderFailureKind.Cancelled,
                        "Turn interrupted.",
                        retryable: false,
                        session,
                        turn.RunId,
                        NextSeq());
                    break;
                }
                catch (Exception ex) when (IsSendTransportOrTimeoutException(ex, linkedCts.Token))
                {
                    var failureReason = $"Direct API transport failure: {FormatTransportExceptionName(ex)}.";
                    _aimdGovernor?.RecordSignal(InstanceId.Value, AimdSignal.ServerOverloaded(reason: failureReason));

                    if (attempt >= maxAttempts)
                    {
                        terminalFailure = MakeFailure(
                            ProviderFailureKind.Transport,
                            failureReason,
                            retryable: true,
                            session,
                            turn.RunId,
                            NextSeq());
                        break;
                    }

                    var transportDelay = ComputeRetryDelayWithAimd(attempt, retryAfter: null);
                    if (!await TryDelayAsync(transportDelay, linkedCts.Token).ConfigureAwait(false))
                    {
                        if (state.WasActiveTurnInterrupted() && !ct.IsCancellationRequested)
                        {
                            terminalFailure = MakeFailure(ProviderFailureKind.Cancelled, "Turn interrupted.", retryable: false, session, turn.RunId, NextSeq());
                            break;
                        }
                        ct.ThrowIfCancellationRequested();
                    }
                    continue;
                }

                var rateInfo = DirectApiSseParser.ParseRateLimitHeaders(candidate.Headers, _timeProvider);
                LastRateLimitInfo = rateInfo;

                var status = (int)candidate.StatusCode;
                if (status is >= 300 and < 400)
                {
                    candidate.Dispose();
                    terminalFailure = MakeFailure(
                        ProviderFailureKind.Protocol,
                        $"Direct API refused HTTP {status} redirect to protect credentials.",
                        retryable: false,
                        session,
                        turn.RunId,
                        NextSeq());
                    break;
                }

                if (candidate.IsSuccessStatusCode)
                {
                    response = candidate;
                    responseRateInfo = rateInfo;
                    break;
                }

                var errorBody = await ReadBodyBoundedAsync(candidate, linkedCts.Token).ConfigureAwait(false);
                var (errorMessage, errorCode) = DirectApiSseParser.ParseErrorBody(errorBody, status);
                // Guard against accidental reflection of the bearer key from an echo/error endpoint.
                errorMessage = RedactKey(errorMessage, apiKey);
                candidate.Dispose();

                if (IsRetryableStatus(status))
                {
                    var signal = AimdSignal.TryFromStatusCode(status, rateInfo.RetryAfter, rateInfo.ResetAt, errorMessage)
                        ?? AimdSignal.ServerOverloaded(rateInfo.RetryAfter, rateInfo.ResetAt, errorMessage);
                    _aimdGovernor?.RecordSignal(InstanceId.Value, signal);

                    if (attempt < maxAttempts)
                    {
                        var delay = ComputeRetryDelayWithAimd(attempt, rateInfo.RetryAfter);
                        if (!await TryDelayAsync(delay, linkedCts.Token).ConfigureAwait(false))
                        {
                            if (state.WasActiveTurnInterrupted() && !ct.IsCancellationRequested)
                            {
                                terminalFailure = MakeFailure(ProviderFailureKind.Cancelled, "Turn interrupted.", retryable: false, session, turn.RunId, NextSeq());
                                break;
                            }
                            ct.ThrowIfCancellationRequested();
                        }
                        continue;
                    }

                    var failKind = status == 429
                        ? ProviderFailureKind.RateLimited
                        : status == 529
                            ? ProviderFailureKind.Overloaded
                            : ProviderFailureKind.Transport;
                    terminalFailure = MakeFailure(failKind, errorMessage, retryable: true, session, turn.RunId, NextSeq());
                    break;
                }

                var kind = status is 401 or 403
                    ? ProviderFailureKind.Authentication
                    : DirectApiSseParser.ClassifyFailure(errorCode, errorMessage);
                terminalFailure = MakeFailure(kind, errorMessage, retryable: false, session, turn.RunId, NextSeq());
                break;
            }

            if (terminalFailure is not null)
            {
                yield return terminalFailure;
                yield break;
            }

            if (response is null)
            {
                yield return MakeFailure(ProviderFailureKind.Unknown, "Direct API did not return a response.", retryable: true, session, turn.RunId, NextSeq());
                yield break;
            }

            using (response)
            {
                var transcript = new DirectApiTurnTranscript();
                Stream? stream = null;
                var streamInterrupted = false;
                Exception? streamTransportError = null;
                try
                {
                    stream = await response.Content.ReadAsStreamAsync(linkedCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (state.WasActiveTurnInterrupted() && !ct.IsCancellationRequested)
                {
                    streamInterrupted = true;
                }
                catch (Exception ex) when (IsStreamTransportOrTimeoutException(ex, linkedCts.Token))
                {
                    streamTransportError = ex;
                }

                if (streamInterrupted)
                {
                    yield return MakeFailure(ProviderFailureKind.Cancelled, "Turn interrupted.", retryable: false, session, turn.RunId, NextSeq());
                    yield break;
                }

                if (streamTransportError is not null)
                {
                    var streamFailureReason = $"Direct API stream failure: {FormatTransportExceptionName(streamTransportError)}.";
                    _aimdGovernor?.RecordSignal(
                        InstanceId.Value,
                        AimdSignal.ServerOverloaded(responseRateInfo?.RetryAfter, responseRateInfo?.ResetAt, streamFailureReason));
                    yield return MakeFailure(ProviderFailureKind.Transport, streamFailureReason, retryable: true, session, turn.RunId, NextSeq());
                    yield break;
                }

                await using var ownedStream = stream!;

                var streamSeq = seq;
                var enumerator = _sseParser.ParseStreamAsync(
                    ownedStream,
                    wireProfile,
                    InstanceId,
                    session.ThreadId,
                    session.OwnerEpoch,
                    turn.RunId,
                    transcript,
                    contextWindowTokens: null,
                    linkedCts.Token).GetAsyncEnumerator(linkedCts.Token);
                var userPromptCommitted = false;
                var sawTurnCompleted = false;
                var sawTurnFailed = false;
                var aimdSignalRecorded = false;
                try
                {
                    while (true)
                    {
                        bool hasNext;
                        try
                        {
                            hasNext = await enumerator.MoveNextAsync().ConfigureAwait(false);
                        }
                        catch (OperationCanceledException) when (state.WasActiveTurnInterrupted() && !ct.IsCancellationRequested)
                        {
                            streamInterrupted = true;
                            break;
                        }
                        catch (Exception ex) when (IsStreamTransportOrTimeoutException(ex, linkedCts.Token))
                        {
                            streamTransportError = ex;
                            break;
                        }

                        if (!hasNext)
                        {
                            break;
                        }

                        var rawEvent = enumerator.Current;
                        if (rawEvent is ProviderEvent.TurnFailed failedEvent)
                        {
                            sawTurnFailed = true;
                            var redacted = RedactKey(failedEvent.Message, apiKey);
                            if (!ReferenceEquals(redacted, failedEvent.Message))
                            {
                                failedEvent = failedEvent with { Message = redacted };
                                rawEvent = failedEvent;
                            }

                            if (!aimdSignalRecorded
                                && TryMapTurnFailedToAimdSignal(failedEvent, responseRateInfo) is { } failureSignal)
                            {
                                aimdSignalRecorded = true;
                                _aimdGovernor?.RecordSignal(InstanceId.Value, failureSignal);
                            }
                        }
                        else
                        {
                            if (rawEvent is ProviderEvent.TurnCompleted)
                            {
                                sawTurnCompleted = true;
                            }

                            if (!userPromptCommitted)
                            {
                                userPromptCommitted = true;
                                state.AddMessage(userMessage);
                            }
                        }

                        seq = Math.Max(seq + 1, streamSeq + rawEvent.Sequence);
                        yield return rawEvent with { Sequence = seq };
                    }
                }
                finally
                {
                    await enumerator.DisposeAsync().ConfigureAwait(false);
                }

                if (streamInterrupted)
                {
                    yield return MakeFailure(ProviderFailureKind.Cancelled, "Turn interrupted.", retryable: false, session, turn.RunId, NextSeq());
                    yield break;
                }

                if (streamTransportError is not null)
                {
                    var streamFailureReason = $"Direct API stream failure: {FormatTransportExceptionName(streamTransportError)}.";
                    if (!aimdSignalRecorded)
                    {
                        aimdSignalRecorded = true;
                        _aimdGovernor?.RecordSignal(
                            InstanceId.Value,
                            AimdSignal.ServerOverloaded(responseRateInfo?.RetryAfter, responseRateInfo?.ResetAt, streamFailureReason));
                    }

                    yield return MakeFailure(ProviderFailureKind.Transport, streamFailureReason, retryable: true, session, turn.RunId, NextSeq());
                    yield break;
                }

                if (sawTurnCompleted && !sawTurnFailed && !aimdSignalRecorded)
                {
                    aimdSignalRecorded = true;
                    _aimdGovernor?.RecordSignal(InstanceId.Value, AimdSignal.Success(launchedAt));
                }

                if (transcript.ToolCalls.Count > 0 || transcript.AssistantText.Length > 0 || transcript.ReasoningText.Length > 0)
                {
                    if (!userPromptCommitted)
                    {
                        userPromptCommitted = true;
                        state.AddMessage(userMessage);
                    }

                    state.AddMessage(new DirectApiMessage(
                        DirectApiRole.Assistant,
                        transcript.AssistantText.Length > 0 ? transcript.AssistantText.ToString() : null,
                        transcript.ReasoningText.Length > 0 ? transcript.ReasoningText.ToString() : null,
                        ToolCalls: transcript.ToolCalls.Count > 0 ? transcript.ToolCalls : null));
                }

                if (transcript.Usage != ContractsTokenUsage.Zero || transcript.ResponseId is not null)
                {
                    state.RecordUsage(
                        transcript.Usage.Input + transcript.Usage.CacheRead + transcript.Usage.CacheWrite,
                        transcript.ResponseId);
                }
            }
        }
        finally
        {
            clearTurn();
            if (permit is not null)
            {
                permit.Dispose();
            }
        }
    }

    public Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ct.ThrowIfCancellationRequested();

        if (!_sessions.TryGetValue(session.NativeSessionId, out var state))
        {
            throw new InvalidOperationException($"Direct API session '{session.NativeSessionId}' does not exist.");
        }

        EnsureSessionOwner(state, session);
        state.AddMessage(new DirectApiMessage(DirectApiRole.User, steer.Message));
        return Task.CompletedTask;
    }

    public Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ct.ThrowIfCancellationRequested();

        if (_sessions.TryGetValue(session.NativeSessionId, out var state))
        {
            var current = state.Session;
            if (current.ThreadId == session.ThreadId && current.OwnerEpoch == session.OwnerEpoch)
            {
                state.InterruptActiveTurn();
            }
        }

        return Task.CompletedTask;
    }

    public Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (!_sessions.TryGetValue(session.NativeSessionId, out var state))
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Direct API session '{session.NativeSessionId}' was not found."));
        }

        var current = state.Session;
        if (current.ThreadId != session.ThreadId || current.OwnerEpoch != session.OwnerEpoch)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: state.LastInputTokens,
                TokensAfter: state.LastInputTokens,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Direct API session '{session.NativeSessionId}' owner epoch or thread mismatch."));
        }

        if (_compactionBackend is null)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: state.LastInputTokens,
                TokensAfter: state.LastInputTokens,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "No speculative compaction backend is configured for this Direct API adapter."));
        }

        return _compactionBackend.CompactAsync(session, request, state, ct);
    }

    public Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (!_sessions.TryGetValue(session.NativeSessionId, out var source))
        {
            throw new InvalidOperationException($"Direct API session '{session.NativeSessionId}' does not exist.");
        }

        EnsureSessionOwner(source, session);

        var forkedId = ProviderThreadId.New();
        var forkedSession = new ProviderSession(
            InstanceId,
            Generation,
            request.TargetThreadId,
            session.OwnerEpoch,
            forkedId,
            ResumeToken: forkedId.Value,
            OpenedAt: _timeProvider.GetUtcNow());

        var clone = source.CloneForFork(forkedSession, request.AtCursor);
        _sessions[forkedId] = clone;

        return Task.FromResult(new ForkOutcome(forkedId, request.TargetThreadId, clone.Cursor, forkedId.Value));
    }

    /// <summary>
    /// Applies a zero-LLM handoff checkpoint to a session (e.g. when switching from a frontier Direct API
    /// provider to a flash Direct API provider) and resets prior provider telemetry.
    /// </summary>
    public void ApplyHandoffCheckpoint(ProviderSession session, DirectApiHandoffCheckpoint checkpoint)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(checkpoint);

        var state = _sessions.GetOrAdd(session.NativeSessionId, _ => new DirectApiSessionState(session));
        state.ApplyHandoffCheckpoint(checkpoint);
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }

    public override string ToString() =>
        $"DirectApiProviderAdapter(InstanceId={InstanceId}, Parity={Generation.Parity}, Version={Generation.Version}, ApiKey=<redacted>)";

    private ModelRef ResolveModelRef(ModelProfileRef profileRef)
    {
        if (_options.ProfileModelMap is not null
            && _options.ProfileModelMap.TryGetValue(profileRef.ProfileId, out var mapped)
            && !string.IsNullOrWhiteSpace(mapped))
        {
            return new ModelRef(mapped);
        }

        if (!string.IsNullOrWhiteSpace(_options.DefaultModel))
        {
            return new ModelRef(_options.DefaultModel);
        }

        return new ModelRef(profileRef.ProfileId);
    }

    private TimeSpan ComputeRetryDelayWithAimd(int attempt, TimeSpan? retryAfter)
    {
        var delay = ComputeBackoffDelay(attempt, retryAfter);
        if (_aimdGovernor is null)
        {
            return delay;
        }

        var blockedUntil = _aimdGovernor.GetState(InstanceId.Value).BlockedUntil;
        if (blockedUntil is null)
        {
            return delay;
        }

        var aimdRemaining = blockedUntil.Value - _timeProvider.GetUtcNow();
        if (aimdRemaining <= delay)
        {
            return delay;
        }

        var maxDelay = _options.MaxRetryDelay > TimeSpan.Zero ? _options.MaxRetryDelay : TimeSpan.Zero;
        return aimdRemaining > maxDelay ? maxDelay : aimdRemaining;
    }

    private static bool IsSendTransportOrTimeoutException(Exception ex, CancellationToken linkedToken) =>
        ex is HttpRequestException or TimeoutException
        || (ex is TaskCanceledException && !linkedToken.IsCancellationRequested);

    private static bool IsStreamTransportOrTimeoutException(Exception ex, CancellationToken linkedToken) =>
        ex is HttpRequestException or TimeoutException or IOException
        || (ex is TaskCanceledException && !linkedToken.IsCancellationRequested);

    private static string FormatTransportExceptionName(Exception ex) =>
        ex is TaskCanceledException ? nameof(TimeoutException) : ex.GetType().Name;

    private static AimdSignal? TryMapTurnFailedToAimdSignal(
        ProviderEvent.TurnFailed failedEvent,
        DirectApiRateLimitInfo? rateInfo)
    {
        var retryAfter = rateInfo?.RetryAfter;
        var resetAt = rateInfo?.ResetAt;

        switch (failedEvent.Failure)
        {
            case ProviderFailureKind.RateLimited:
                return AimdSignal.RateLimited(retryAfter, resetAt, failedEvent.Message);

            case ProviderFailureKind.Overloaded:
                return AimdSignal.Overloaded(retryAfter, resetAt, failedEvent.Message);

            case ProviderFailureKind.Transport:
            case ProviderFailureKind.StreamStalled:
                return AimdSignal.ServerOverloaded(retryAfter, resetAt, failedEvent.Message);

            case ProviderFailureKind.Authentication:
            case ProviderFailureKind.ContextOverflow:
            case ProviderFailureKind.Protocol:
            case ProviderFailureKind.Cancelled:
                return null;

            default:
                break;
        }

        if (AimdSignal.TryFromProviderError(errorCode: null, failedEvent.Message, retryAfter, resetAt) is { } parsed)
        {
            return parsed;
        }

        if (!string.IsNullOrWhiteSpace(failedEvent.Message))
        {
            if (failedEvent.Message.Contains("usage limit", StringComparison.OrdinalIgnoreCase)
                || failedEvent.Message.Contains("usage_limit", StringComparison.OrdinalIgnoreCase))
            {
                return AimdSignal.UsageLimit(resetAt, retryAfter, failedEvent.Message);
            }

            if (failedEvent.Message.Contains("timeout", StringComparison.OrdinalIgnoreCase)
                || failedEvent.Message.Contains("timed out", StringComparison.OrdinalIgnoreCase)
                || failedEvent.Message.Contains("transient", StringComparison.OrdinalIgnoreCase)
                || failedEvent.Message.Contains("temporarily unavailable", StringComparison.OrdinalIgnoreCase)
                || failedEvent.Message.Contains("service unavailable", StringComparison.OrdinalIgnoreCase))
            {
                return AimdSignal.ServerOverloaded(retryAfter, resetAt, failedEvent.Message);
            }
        }

        return null;
    }

    private TimeSpan ComputeBackoffDelay(int attempt, TimeSpan? retryAfter)
    {
        var maxDelay = _options.MaxRetryDelay > TimeSpan.Zero ? _options.MaxRetryDelay : TimeSpan.Zero;
        if (retryAfter is { } ra && ra > TimeSpan.Zero)
        {
            return ra > maxDelay ? maxDelay : ra;
        }

        var baseMs = _options.BaseRetryDelay.TotalMilliseconds;
        var maxMs = maxDelay.TotalMilliseconds;
        if (!double.IsFinite(baseMs) || baseMs <= 0 || maxMs <= 0)
        {
            return TimeSpan.Zero;
        }

        var exponent = Math.Clamp(attempt - 1, 0, 62);
        var factor = Math.Pow(2, exponent);
        var delayMs = baseMs * factor;
        if (!double.IsFinite(delayMs) || delayMs >= maxMs)
        {
            return maxDelay;
        }

        return TimeSpan.FromMilliseconds(delayMs);
    }

    private static void EnsureSessionOwner(DirectApiSessionState state, ProviderSession session)
    {
        var current = state.Session;
        if (current.ThreadId != session.ThreadId || current.OwnerEpoch != session.OwnerEpoch)
        {
            throw new InvalidOperationException(
                $"Direct API session '{session.NativeSessionId}' owner epoch or thread mismatch.");
        }
    }

    private ProviderEvent.TurnFailed MakeFailure(
        ProviderFailureKind kind,
        string message,
        bool retryable,
        ProviderSession session,
        RunId runId,
        long sequence) => new(kind, message, retryable)
    {
        InstanceId = InstanceId,
        ThreadId = session.ThreadId,
        OwnerEpoch = session.OwnerEpoch,
        RunId = runId,
        Sequence = sequence,
        OccurredAt = _timeProvider.GetUtcNow(),
    };

    private async Task<bool> TryDelayAsync(TimeSpan delay, CancellationToken ct)
    {
        try
        {
            await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
    }

    private static bool IsRetryableStatus(int statusCode) =>
        statusCode is 429 or 529 or 500 or 502 or 503 or 504;

    private static async Task<string?> ReadBodyBoundedAsync(HttpResponseMessage response, CancellationToken ct)
    {
        const int MaxErrorBytes = 16 * 1024;
        await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        var buffer = new byte[MaxErrorBytes];
        var total = 0;
        while (total < MaxErrorBytes)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(total, MaxErrorBytes - total), ct).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }
            total += read;
        }

        return total == 0 ? null : System.Text.Encoding.UTF8.GetString(buffer, 0, total);
    }

    private static string RedactKey(string message, string apiKey)
    {
        if (string.IsNullOrEmpty(apiKey) || string.IsNullOrEmpty(message))
        {
            return message;
        }

        var result = message;
        if (result.Contains(apiKey, StringComparison.Ordinal))
        {
            result = result.Replace(apiKey, "<redacted>", StringComparison.Ordinal);
        }

        var encoded = Uri.EscapeDataString(apiKey);
        if (!string.Equals(encoded, apiKey, StringComparison.Ordinal)
            && result.Contains(encoded, StringComparison.OrdinalIgnoreCase))
        {
            result = result.Replace(encoded, "<redacted>", StringComparison.OrdinalIgnoreCase);
        }

        return result;
    }

    private static ProviderCapabilities BuildCapabilities(bool hasCompactionBackend)
    {
        var caps = ProviderCapabilities.Streaming
            | ProviderCapabilities.Interrupt
            | ProviderCapabilities.Fork
            | ProviderCapabilities.ReasoningEffort
            | ProviderCapabilities.ResumeBySessionId
            | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.CacheTelemetry
            | ProviderCapabilities.ParallelToolCalls;

        if (hasCompactionBackend)
        {
            caps |= ProviderCapabilities.Compact | ProviderCapabilities.PreparedCompaction;
        }

        return caps;
    }
}
