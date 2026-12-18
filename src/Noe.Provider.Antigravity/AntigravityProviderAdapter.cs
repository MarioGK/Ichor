using System.Collections.Concurrent;
using System.Diagnostics.CodeAnalysis;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Antigravity.Elicitation;
using Noe.Provider.Antigravity.Mcp;
using Noe.Provider.Antigravity.Network;
using Noe.Provider.Antigravity.Protocol;
using Noe.Provider.Antigravity.Session;
using Noe.Provider.Antigravity.Transport;

namespace Noe.Provider.Antigravity;

/// <summary>
/// First-party Antigravity adapter over ACP (<c>agy acp</c>, NDJSON JSON-RPC 2.0; parity entry
/// <see cref="HarnessParity.Antigravity"/>, packet E07). One isolated <c>agy</c> process per
/// <see cref="ProviderInstanceId"/> hosts all sessions. Capabilities come from the <c>initialize</c> handshake and the
/// probed semantic version: prompt steering only for agy &gt;= 1.5.0 (pre-1.5 queues a concurrent prompt, so steering
/// is refused rather than faked), eager MCP servers for &gt;= 1.5.26, child work and elicitation for &gt;= 1.5.0. Every
/// event carries <c>(ThreadId, OwnerEpoch, RunId)</c> with a strictly increasing sequence; stale owners are fenced.
/// </summary>
public sealed class AntigravityProviderAdapter : INoeProviderAdapter, IAsyncDisposable
{
    /// <summary>ACP protocol version requested in <c>initialize</c>.</summary>
    public const int RequestedProtocolVersion = 2;

    private static readonly Action<ILogger, string, string, Exception?> LogElicitationAnswered =
        LoggerMessage.Define<string, string>(LogLevel.Information, new Microsoft.Extensions.Logging.EventId(7001, "AntigravityElicitationAnswered"),
            "Antigravity elicitation on session {SessionId} answered: {Summary}");

    private static readonly Action<ILogger, string, string, Exception?> LogElicitationRefused =
        LoggerMessage.Define<string, string>(LogLevel.Warning, new Microsoft.Extensions.Logging.EventId(7002, "AntigravityElicitationRefused"),
            "Antigravity elicitation on session {SessionId} not accepted: {Reason}");

    private readonly AntigravityProviderOptions _options;
    private readonly IAntigravityAcpTransportFactory _transportFactory;
    private readonly IMcpReadinessClient? _mcpReadinessClient;
    private readonly IAntigravityElicitationHandler? _elicitationHandler;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger _logger;
    private readonly IReadOnlyDictionary<string, string>? _hostEnvironment;
    private readonly SemaphoreSlim _connectionGate = new(1, 1);
    private readonly ConcurrentDictionary<string, AntigravityLiveSession> _sessions = new(StringComparer.Ordinal);
    private readonly Lock _sessionGate = new();
    private readonly HashSet<string> _pendingOpens = new(StringComparer.Ordinal);
    private readonly ConditionalWeakTable<AntigravityActiveTurn, TurnFence> _turnFences = new();
    private readonly ConditionalWeakTable<AntigravityLiveSession, SessionDrainState> _sessionDrains = new();
    private readonly ClientHandler _clientHandler;
    private AntigravityAcpConnection? _connection;
    private InitializeInfo? _initialize;
    private ProbeResult? _lastProbe;
    private ProviderGeneration _generation = ProviderGeneration.Antigravity("0.0.0-unprobed");
    private long _capabilities;

    public AntigravityProviderAdapter(
        AntigravityProviderOptions options,
        IAntigravityAcpTransportFactory? transportFactory = null,
        IMcpReadinessClient? mcpReadinessClient = null,
        IAntigravityElicitationHandler? elicitationHandler = null,
        TimeProvider? timeProvider = null,
        ILogger<AntigravityProviderAdapter>? logger = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _timeProvider = timeProvider ?? TimeProvider.System;
        _transportFactory = transportFactory ?? new ProcessAntigravityAcpTransportFactory(_timeProvider);
        _mcpReadinessClient = mcpReadinessClient;
        _elicitationHandler = elicitationHandler;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _hostEnvironment = hostEnvironment;
        _clientHandler = new ClientHandler(this);
    }

    public ProviderInstanceId InstanceId => _options.InstanceId;

    public ProviderGeneration Generation => Volatile.Read(ref _generation);

    public ProviderCapabilities Capabilities => (ProviderCapabilities)Interlocked.Read(ref _capabilities);

    /// <summary>Always null: Antigravity has no native or prepared compaction (Noe uses boundary retirement + handoff, K05).</summary>
    public IPreparedCompactionSupport? PreparedCompaction => null;

    /// <summary>
    /// Starts the isolated <c>agy acp</c> process, performs <c>initialize</c> (+ <c>authenticate</c> when the agent
    /// advertises auth methods) and derives capabilities from the probed version. A healthy, already-probed connection
    /// is reused (ACP forbids re-initializing it); a closed or faulted one is replaced.
    /// </summary>
    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        await _connectionGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_connection is { IsClosed: false, Fault: null } && _lastProbe is { } cached)
                return cached;

            await TearDownConnectionLockedAsync().ConfigureAwait(false);
            return await ProbeCoreLockedAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.IsNullOrWhiteSpace(request.WorkspacePath) || !Path.IsPathFullyQualified(request.WorkspacePath))
            throw new ArgumentException("ACP requires an absolute session working directory.", nameof(request));

        var probe = await ProbeAsync(ct).ConfigureAwait(false);
        var connection = _connection;
        var init = _initialize;
        if (!probe.IsUsable || connection is null || init is null)
        {
            throw new AntigravityAdapterException(new NoeError(
                NoeErrorCode.CapabilityNotSupported,
                $"Antigravity provider '{InstanceId}' is not usable ({probe.Status}): {string.Join(" ", probe.Diagnostics)}"));
        }

        var workspace = Path.GetFullPath(request.WorkspacePath);
        var resumeToken = string.IsNullOrWhiteSpace(request.ResumeToken) ? null : request.ResumeToken;
        bool reserved = false;
        try
        {
            if (resumeToken is not null)
            {
                if (!init.LoadSession)
                    throw new AntigravityCapabilityNotSupportedException(ProviderCapabilities.ResumeBySessionId, "This agy build does not advertise session/load.");

                // Fence before contacting the agent: session/load replays history as session/update notifications, which
                // must never reach a turn the current owner is running. A newer epoch of the same thread takes the open
                // session over; anything else fails closed. Otherwise the token is reserved until the load settles.
                if (await TryTakeOverAsync(resumeToken, request, workspace, connection, ct).ConfigureAwait(false) is { } takenOver)
                    return takenOver;
                reserved = true;
            }

            var parameters = new JsonObject { ["cwd"] = workspace, ["mcpServers"] = new JsonArray() };
            if (BuildSessionMeta(init) is { } meta)
                parameters["_meta"] = meta;

            string nativeId;
            if (resumeToken is not null)
            {
                parameters["sessionId"] = resumeToken;
                var loaded = await connection.RequestAsync("session/load", parameters, ct).ConfigureAwait(false);
                ThrowIfFailed("session/load", loaded);
                nativeId = resumeToken;
            }
            else
            {
                var created = await connection.RequestAsync("session/new", parameters, ct).ConfigureAwait(false);
                ThrowIfFailed("session/new", created);
                nativeId = created.Result is { ValueKind: JsonValueKind.Object } r && r.TryGetProperty("sessionId", out var sid) && sid.ValueKind == JsonValueKind.String
                    ? sid.GetString()!
                    : throw new AntigravityProtocolException("session/new result is missing sessionId.");
            }

            var session = new ProviderSession(
                InstanceId,
                Generation,
                request.ThreadId,
                request.OwnerEpoch,
                new ProviderThreadId(nativeId),
                ResumeToken: nativeId,
                OpenedAt: _timeProvider.GetUtcNow());

            var live = new AntigravityLiveSession(session, workspace, connection);
            reserved = false;
            RegisterSession(nativeId, live, releaseReservation: resumeToken is not null);

            if (_options.AwaitMcpReadinessOnOpen && _options.ProfileMcpServerNames.Count > 0)
            {
                try
                {
                    live.McpReadiness = await WaitForMcpReadinessAsync(session, ct).ConfigureAwait(false);
                }
                catch
                {
                    // The caller never receives this session: remove it only if this caller still owns it.
                    bool removed = false;
                    lock (_sessionGate)
                    {
                        if (live.IsOwnedBy(session, out _))
                            removed = _sessions.TryRemove(KeyValuePair.Create(nativeId, live));
                    }

                    if (removed)
                        CancelPendingElicitationsSafe(live);
                    throw;
                }
            }

            return session;
        }
        finally
        {
            if (reserved)
            {
                lock (_sessionGate)
                    _pendingOpens.Remove(resumeToken!);
            }
        }
    }

    /// <summary>
    /// Decides a resume of <paramref name="token"/> without contacting the agent. Returns the advanced handle when the
    /// session is already open for the same thread at a lower epoch (the superseded turn is fenced, ended and
    /// cancelled); returns null after reserving the token for a fresh <c>session/load</c>; throws for an equal or
    /// lower epoch (<see cref="NoeErrorCode.StaleEpoch"/>), another thread, another workspace or a concurrent open.
    /// </summary>
    private async Task<ProviderSession?> TryTakeOverAsync(
        string token, OpenSessionRequest request, string workspace, AntigravityAcpConnection connection, CancellationToken ct)
    {
        AntigravityLiveSession? existing;
        AntigravityLiveSession? stale = null;
        ProviderSession? advanced = null;
        AntigravityActiveTurn? superseded = null;
        lock (_sessionGate)
        {
            if (_pendingOpens.Contains(token))
                throw new AntigravityAdapterException(new NoeError(NoeErrorCode.Conflict, $"Antigravity session '{token}' is already being opened."));

            if (!_sessions.TryGetValue(token, out existing) || existing.Connection.IsClosed || !ReferenceEquals(existing.Connection, connection))
            {
                // An entry left on a replaced connection cannot be taken over: reload it on the live one.
                if (existing is not null && _sessions.TryRemove(KeyValuePair.Create(token, existing)))
                    stale = existing;
                _pendingOpens.Add(token);
                existing = null;
            }
            else
            {
                var current = existing.Session;
                if (current.ThreadId != request.ThreadId)
                {
                    throw new AntigravityAdapterException(new NoeError(
                        NoeErrorCode.Conflict,
                        $"OwnerEpochMismatch: Antigravity session '{token}' is owned by thread {current.ThreadId}, not {request.ThreadId}."));
                }

                if (request.OwnerEpoch <= current.OwnerEpoch)
                {
                    throw new AntigravityAdapterException(new NoeError(
                        NoeErrorCode.StaleEpoch,
                        $"OwnerEpochMismatch: Antigravity session '{token}' is already open at epoch {current.OwnerEpoch}; epoch {request.OwnerEpoch} cannot resume it."));
                }

                if (!string.Equals(existing.WorkspaceRoot, workspace, StringComparison.Ordinal))
                {
                    throw new AntigravityAdapterException(new NoeError(
                        NoeErrorCode.Conflict,
                        $"Antigravity session '{token}' is open for another workspace; resume it with the same working directory."));
                }

                advanced = existing.AdvanceOwnerEpoch(current, request.OwnerEpoch);
                superseded = existing.ActiveTurn;
                if (superseded is not null)
                {
                    CloseTurn(existing, superseded);
                    TrackDraining(existing, superseded);
                }
            }
        }

        if (stale is not null)
            CancelPendingElicitationsSafe(stale);
        if (existing is null)
            return null;

        CancelPendingElicitationsSafe(existing);
        if (superseded is not null)
        {
            try
            {
                await connection.NotifyAsync("session/cancel", new JsonObject { ["sessionId"] = token }, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is AntigravityProtocolException or IOException or ObjectDisposedException or OperationCanceledException)
            {
                // Best effort: the superseded turn is already fenced and ended on this side.
                if (connection.IsClosed)
                    DrainOf(existing).ClearAll();
            }
        }

        return advanced;
    }

    private void RegisterSession(string nativeId, AntigravityLiveSession live, bool releaseReservation)
    {
        lock (_sessionGate)
        {
            if (releaseReservation)
                _pendingOpens.Remove(nativeId);
            if (live.Connection.IsClosed)
                throw new IOException($"Antigravity ACP connection closed while opening session '{nativeId}'.");
            if ((!releaseReservation && _pendingOpens.Contains(nativeId)) || !_sessions.TryAdd(nativeId, live))
                throw new AntigravityAdapterException(new NoeError(NoeErrorCode.Conflict, $"Antigravity session '{nativeId}' is already open."));
        }
    }

    public async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);
        var stamp = new EventStamper(InstanceId, session.ThreadId, session.OwnerEpoch, turn.RunId, _timeProvider);

        if (!TryGetOwnedSession(session, out var live, out var fenceError))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, fenceError.Message, retryable: false);
            yield break;
        }

        if (turn.Attachments.Count > 0)
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, "The Antigravity adapter does not forward attachments; none were sent.", retryable: false);
            yield break;
        }

        var drainOutcome = await WaitForDrainAsync(live, ct).ConfigureAwait(false);
        if (drainOutcome == DrainWaitOutcome.Cancelled)
        {
            yield return stamp.Completed(TokenUsage.Zero, TurnStopReason.Interrupted);
            yield break;
        }

        if (drainOutcome == DrainWaitOutcome.TimedOut)
        {
            yield return stamp.Failed(
                ProviderFailureKind.Protocol,
                $"Conflict: superseded turn on Antigravity session '{live.NativeId}' did not finish draining within {_options.CancelDrainTimeout.TotalSeconds:F1}s.",
                retryable: true);
            yield break;
        }

        if (!TryGetOwnedSession(session, out live, out fenceError))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, fenceError.Message, retryable: false);
            yield break;
        }

        if (IsSessionDraining(live))
        {
            yield return stamp.Failed(
                ProviderFailureKind.Protocol,
                $"Conflict: superseded turn on Antigravity session '{live.NativeId}' is still draining.",
                retryable: true);
            yield break;
        }

        if (!live.TryBeginTurn(turn.RunId, session.OwnerEpoch, out var active))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, $"A turn ({active.RunId}) is already running on Antigravity session '{live.NativeId}'.", retryable: false);
            yield break;
        }

        try
        {
            ProviderEvent? sendFailure = null;
            if (!TryReservePrompt(active, live, session.OwnerEpoch))
            {
                CloseTurn(live, active);
                yield return stamp.Failed(ProviderFailureKind.Protocol, $"OwnerEpochMismatch: epoch {session.OwnerEpoch} was superseded by {live.CurrentOwnerEpoch}; events are fenced.", retryable: false);
                yield break;
            }

            try
            {
                active.InitialPromptId = await live.Connection
                    .StartRequestAsync("session/prompt", PromptParams(live.NativeId, turn.Prompt), (id, response) => OnPromptResponse(active, id, response), ct)
                    .ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                ReleasePromptReservation(active);
                sendFailure = stamp.Completed(TokenUsage.Zero, TurnStopReason.Interrupted);
            }
            catch (Exception ex) when (ex is AntigravityProtocolException or IOException or ObjectDisposedException)
            {
                ReleasePromptReservation(active);
                sendFailure = stamp.Failed(ex is AntigravityProtocolException ? ProviderFailureKind.Protocol : ProviderFailureKind.Transport, ex.Message, retryable: ex is not AntigravityProtocolException);
            }

            if (sendFailure is not null)
            {
                CloseTurn(live, active);
                yield return sendFailure;
                yield break;
            }

            var translator = new AntigravityTurnTranslator(stamp, live.ChildWork);
            AcpResponse? initialResponse = null;
            while (true)
            {
                TurnItem? item = null;
                bool cancelled = false;
                try
                {
                    item = await active.Reader.ReadAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    cancelled = true;
                }
                catch (System.Threading.Channels.ChannelClosedException)
                {
                    item = new TurnItem.ConnectionLost(null);
                }

                if (cancelled)
                {
                    MarkTurnClosed(active); // no steer may join a turn that is being cancelled
                    await CancelAndDrainAsync(live, active).ConfigureAwait(false);
                    CloseTurn(live, active);
                    yield return stamp.Completed(translator.LastUsage, TurnStopReason.Interrupted);
                    yield break;
                }

                if (live.CurrentOwnerEpoch != session.OwnerEpoch)
                {
                    CloseTurn(live, active);
                    yield return stamp.Failed(ProviderFailureKind.Protocol, $"OwnerEpochMismatch: epoch {session.OwnerEpoch} was superseded by {live.CurrentOwnerEpoch}; events are fenced.", retryable: false);
                    yield break;
                }

                switch (item)
                {
                    case TurnItem.Update update:
                        foreach (var ev in translator.Translate(update.Payload))
                            yield return ev;
                        break;

                    case TurnItem.PromptDone done:
                        active.MarkPromptAnswered();
                        if (done.RequestId == active.InitialPromptId)
                            initialResponse = done.Response;
                        break;

                    case TurnItem.ConnectionLost lost:
                        CloseTurn(live, active);
                        yield return lost.Fault is not null
                            ? stamp.Failed(ProviderFailureKind.Protocol, $"Antigravity ACP stream failed closed: {lost.Fault.Message}", retryable: false)
                            : stamp.Failed(ProviderFailureKind.Transport, "Antigravity ACP connection closed before the turn completed.", retryable: true);
                        yield break;
                }

                // Close atomically with the outstanding-prompt check so a concurrent steer either lands before the
                // terminal event (and keeps the turn open) or is refused; it never reaches a finished turn.
                if (initialResponse is not null && TryCloseTurn(live, active, requireIdle: true))
                {
                    yield return Terminal(stamp, initialResponse, translator.LastUsage);
                    yield break;
                }
            }
        }
        finally
        {
            CloseTurn(live, active);
        }
    }

    /// <summary>
    /// agy &gt;= 1.5.0: sends a concurrent <c>session/prompt</c> that steers the running turn; its output stays in the
    /// running turn's stream. Older or unparseable versions throw <see cref="AntigravityCapabilityNotSupportedException"/>
    /// (pre-1.5 would silently queue the prompt); callers fall back to <see cref="InterruptAsync"/> plus a new turn.
    /// </summary>
    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ct.ThrowIfCancellationRequested();

        if (!Capabilities.HasFlag(ProviderCapabilities.Steer))
        {
            throw new AntigravityCapabilityNotSupportedException(
                ProviderCapabilities.Steer,
                $"Antigravity '{Generation.Version}' cannot steer a running turn (requires agy >= {AntigravityFeatureGates.PromptSteering}); "
                + "pre-1.5 queues a concurrent prompt. Interrupt the turn and start a new one instead.");
        }

        if (steer.Delivery != DeliveryMode.Steer)
        {
            throw new AntigravityCapabilityNotSupportedException(
                steer.Delivery == DeliveryMode.Queue ? ProviderCapabilities.QueuedDelivery : ProviderCapabilities.Interrupt,
                $"Antigravity steering only supports DeliveryMode.Steer (got {steer.Delivery}).");
        }

        if (steer.Attachments.Count > 0)
            throw new AntigravityCapabilityNotSupportedException(ProviderCapabilities.Attachments, "The Antigravity adapter does not forward attachments.");

        var live = RequireOwnedSession(session);
        var active = live.ActiveTurn
            ?? throw new AntigravityAdapterException(new NoeError(NoeErrorCode.Conflict, $"No running turn to steer on Antigravity session '{live.NativeId}'."));
        if (active.OwnerEpoch != session.OwnerEpoch)
        {
            throw new AntigravityAdapterException(new NoeError(
                NoeErrorCode.StaleEpoch,
                $"OwnerEpochMismatch: the running turn ({active.RunId}) on Antigravity session '{live.NativeId}' belongs to epoch {active.OwnerEpoch}."));
        }

        if (!TryReservePrompt(active, live, session.OwnerEpoch))
        {
            if (live.CurrentOwnerEpoch != session.OwnerEpoch)
            {
                throw new AntigravityAdapterException(new NoeError(
                    NoeErrorCode.StaleEpoch,
                    $"OwnerEpochMismatch: Antigravity session '{live.NativeId}' moved to epoch {live.CurrentOwnerEpoch}; epoch {session.OwnerEpoch} is fenced."));
            }

            throw new AntigravityAdapterException(new NoeError(
                NoeErrorCode.Conflict,
                $"The turn ({active.RunId}) on Antigravity session '{live.NativeId}' has already completed; start a new turn instead."));
        }

        try
        {
            await live.Connection
                .StartRequestAsync("session/prompt", PromptParams(live.NativeId, steer.Message), (id, response) => OnPromptResponse(active, id, response), ct)
                .ConfigureAwait(false);
        }
        catch
        {
            ReleasePromptReservation(active);
            throw;
        }
    }

    /// <summary>Sends <c>session/cancel</c>; the running turn completes with <see cref="TurnStopReason.Interrupted"/>.</summary>
    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ct.ThrowIfCancellationRequested();
        var live = RequireOwnedSession(session);
        CancelPendingElicitationsSafe(live);
        await live.Connection.NotifyAsync("session/cancel", new JsonObject { ["sessionId"] = live.NativeId }, ct).ConfigureAwait(false);
    }

    public Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct) =>
        throw new AntigravityCapabilityNotSupportedException(
            ProviderCapabilities.Compact,
            "Antigravity has no native compaction; Noe retires the context boundary and hands off instead (K05).");

    public Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct) =>
        throw new AntigravityCapabilityNotSupportedException(
            ProviderCapabilities.Fork,
            "Antigravity session forking is not part of the probed ACP surface.");

    /// <summary>
    /// Moves a session to a newer owner epoch (thread migration). The old handle is fenced: its calls fail with
    /// <see cref="NoeErrorCode.StaleEpoch"/> and a turn it is running stops yielding events.
    /// </summary>
    public ProviderSession FenceOwnerEpoch(ProviderSession session, OwnerEpoch newEpoch)
    {
        ArgumentNullException.ThrowIfNull(session);
        lock (_sessionGate)
        {
            if (!_sessions.TryGetValue(session.NativeSessionId.Value, out var live))
                throw new AntigravityAdapterException(new NoeError(NoeErrorCode.NotFound, $"Antigravity session '{session.NativeSessionId}' is not open."));
            var advanced = live.AdvanceOwnerEpoch(session, newEpoch);
            if (live.ActiveTurn is { } active && active.OwnerEpoch != advanced.OwnerEpoch)
                MarkTurnClosed(active);
            return advanced;
        }
    }

    /// <summary>Child work (subagents, swarm workers) launched from <paramref name="session"/>, including work that outlives its turn.</summary>
    public IReadOnlyList<AntigravityChildWork> GetChildWork(ProviderSession session) =>
        RequireOwnedSession(session).ChildWork.Snapshot();

    /// <summary>Last MCP readiness observation for <paramref name="session"/>, if one was taken.</summary>
    public AntigravityMcpReadinessResult? GetMcpReadiness(ProviderSession session) =>
        RequireOwnedSession(session).McpReadiness;

    /// <summary>
    /// Waits (bounded) until every <see cref="AntigravityProviderOptions.ProfileMcpServerNames"/> entry is terminal, via
    /// the language server's Connect-RPC port found in the agy log or stderr. Returns null when nothing is configured
    /// or the port cannot be discovered.
    /// </summary>
    public async Task<AntigravityMcpReadinessResult?> WaitForMcpReadinessAsync(ProviderSession session, CancellationToken ct)
    {
        var live = RequireOwnedSession(session);
        if (_mcpReadinessClient is null || _options.ProfileMcpServerNames.Count == 0)
            return null;

        string? log = live.Connection.Transport.StderrDiagnostics;
        if (!AntigravityEndpointHelper.TryParseLanguageServerPort(log, out var port) && _options.LanguageServerLogPath is { } logPath)
        {
            log = await ReadLogTailAsync(logPath, ct).ConfigureAwait(false);
            AntigravityEndpointHelper.TryParseLanguageServerPort(log, out port);
        }

        if (port == 0)
            return null;

        var loopback = AntigravityEndpointHelper.ResolveLoopback(_options.PreferIPv6Loopback);
        var baseUri = AntigravityEndpointHelper.BuildHttpBaseUri(loopback, port);
        var result = await _mcpReadinessClient.WaitUntilSettledAsync(baseUri, _options.ProfileMcpServerNames, ct).ConfigureAwait(false);
        live.McpReadiness = result;
        return result;
    }

    /// <summary>Forgets a session (cancelling its pending elicitations). The shared agy process keeps running.</summary>
    public Task CloseSessionAsync(ProviderSession session, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (_sessions.TryGetValue(session.NativeSessionId.Value, out var live) && live.IsOwnedBy(session, out _)
            && _sessions.TryRemove(session.NativeSessionId.Value, out _))
            CancelPendingElicitationsSafe(live);
        return Task.CompletedTask;
    }

    public async ValueTask DisposeAsync()
    {
        await _connectionGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await TearDownConnectionLockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    private async Task<ProbeResult> ProbeCoreLockedAsync(CancellationToken ct)
    {
        var diagnostics = new List<string>();
        var probedAt = _timeProvider.GetUtcNow();

        AntigravityIsolatedEnvironment environment;
        List<string> args;
        try
        {
            environment = AntigravityEnvironmentBuilder.Build(_options.InstanceId, _options.StateRoot, _options.EnvironmentOverrides, _hostEnvironment);
            args = ["acp"];
            foreach (var extra in _options.AdditionalArguments)
                args.Add(AntigravityArgumentGuard.RequireSafeToken(extra, nameof(_options.AdditionalArguments)));
        }
        catch (ArgumentException ex)
        {
            diagnostics.Add(ex.Message);
            return Publish(ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        var spec = new AntigravityAcpLaunchSpec(
            _options.BinaryPath,
            args,
            _options.ProcessWorkingDirectory ?? environment.InstanceRoot,
            environment.Variables,
            environment.StateDirectories,
            _options.ShutdownGracePeriod);

        IAntigravityAcpTransport transport;
        try
        {
            transport = await _transportFactory.StartAsync(spec, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            diagnostics.Add($"Failed to launch '{_options.BinaryPath} acp': {ex.GetType().Name}.");
            return Publish(ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        var connection = new AntigravityAcpConnection(transport, _options.RpcResponseTimeout, _timeProvider, _clientHandler);
        HandshakeOutcome outcome;
        try
        {
            connection.Start();
            outcome = await HandshakeAsync(connection, diagnostics, ct).ConfigureAwait(false);
        }
        catch
        {
            // Cancellation or an unexpected failure mid-handshake: never leak the agy process.
            await connection.DisposeAsync().ConfigureAwait(false);
            throw;
        }

        if (outcome.Status is not (ProbeStatus.Ready or ProbeStatus.Degraded))
        {
            await connection.DisposeAsync().ConfigureAwait(false);
            return Publish(outcome.Status, outcome.Generation, ProviderCapabilities.None, probedAt, diagnostics);
        }

        _connection = connection;
        _initialize = outcome.Init;
        diagnostics.Add($"IPv6 loopback available: {(Socket.OSSupportsIPv6 ? "yes" : "no")}.");
        return Publish(outcome.Status, outcome.Generation, outcome.Capabilities, probedAt, diagnostics);
    }

    private async Task<HandshakeOutcome> HandshakeAsync(AntigravityAcpConnection connection, List<string> diagnostics, CancellationToken ct)
    {
        AcpResponse init;
        try
        {
            init = await connection.RequestAsync("initialize", BuildInitializeParams(), ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is TimeoutException or AntigravityProtocolException or IOException or ObjectDisposedException)
        {
            diagnostics.Add($"ACP initialize failed: {ex.Message}");
            return HandshakeOutcome.Failed(ProbeStatus.Unreachable);
        }

        if (!init.IsSuccess || init.Result is not { ValueKind: JsonValueKind.Object } result)
        {
            diagnostics.Add(init.ConnectionFault is { } fault
                ? $"ACP initialize failed closed: {fault.Message}"
                : $"ACP initialize rejected: {init.Error?.Message ?? "missing result"}.");
            return HandshakeOutcome.Failed(ProbeStatus.Unreachable);
        }

        int protocolVersion = result.TryGetProperty("protocolVersion", out var pv) && pv.ValueKind == JsonValueKind.Number && pv.TryGetInt32(out var parsedPv)
            ? parsedPv
            : -1;
        if (protocolVersion is < 1 or > RequestedProtocolVersion)
        {
            diagnostics.Add($"Unsupported ACP protocol version {protocolVersion}.");
            return HandshakeOutcome.Failed(ProbeStatus.UnsupportedVersion);
        }

        var agentInfo = result.TryGetProperty("agentInfo", out var ai) && ai.ValueKind == JsonValueKind.Object ? ai : default;
        var agentName = Str(agentInfo, "name");
        if (agentName is null || !agentName.StartsWith("antigravity", StringComparison.OrdinalIgnoreCase))
        {
            diagnostics.Add($"ACP agent '{agentName ?? "<unnamed>"}' is not Antigravity.");
            return HandshakeOutcome.Failed(ProbeStatus.NotThisProvider);
        }

        var rawVersion = Str(agentInfo, "version");
        var info = InitializeInfo.From(result, rawVersion);
        var generation = ProviderGeneration.Antigravity(string.IsNullOrWhiteSpace(rawVersion) ? "unknown" : rawVersion.Trim());

        var capabilities = ProviderCapabilities.Streaming | ProviderCapabilities.Interrupt | ProviderCapabilities.ToolCalls;
        if (info.LoadSession)
            capabilities |= ProviderCapabilities.ResumeBySessionId;

        var status = ProbeStatus.Ready;
        if (info.Version is not { } version)
        {
            status = ProbeStatus.Degraded;
            diagnostics.Add($"Unparseable agy version '{rawVersion ?? "<none>"}': version-gated features (steering, child work, elicitation, eager MCP) stay disabled.");
        }
        else if (version < AntigravityFeatureGates.MinimumSupported)
        {
            diagnostics.Add($"agy {version} is below the minimum supported {AntigravityFeatureGates.MinimumSupported}.");
            return HandshakeOutcome.Failed(ProbeStatus.UnsupportedVersion, generation);
        }
        else
        {
            if (version >= AntigravityFeatureGates.PromptSteering)
                capabilities |= ProviderCapabilities.Steer;
            if (version >= AntigravityFeatureGates.ChildWorkAndElicitation)
            {
                capabilities |= ProviderCapabilities.Subagents | ProviderCapabilities.CacheTelemetry;
                if (_elicitationHandler is not null)
                    capabilities |= ProviderCapabilities.Elicitation;
            }

            if (version >= AntigravityFeatureGates.EagerMcpServers && _options.EagerMcpServers.Count > 0)
                capabilities |= ProviderCapabilities.Mcp;

            diagnostics.Add(version >= AntigravityFeatureGates.PromptSteering
                ? $"agy {version}: prompt steering enabled (>= {AntigravityFeatureGates.PromptSteering})."
                : $"agy {version}: pre-{AntigravityFeatureGates.PromptSteering} queue semantics; steering disabled.");
        }

        if (info.AuthMethods.Count > 0)
        {
            var method = ChooseAuthMethod(info.AuthMethods);
            if (method is null)
            {
                diagnostics.Add($"Configured auth method '{_options.AuthMethod}' is not offered (agent offers: {string.Join(", ", info.AuthMethods)}).");
                return HandshakeOutcome.Failed(ProbeStatus.Unauthenticated, generation);
            }

            AcpResponse auth;
            try
            {
                auth = await connection.RequestAsync("authenticate", new JsonObject { ["methodId"] = method }, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is TimeoutException or AntigravityProtocolException or IOException or ObjectDisposedException)
            {
                diagnostics.Add($"ACP authenticate failed: {ex.Message}");
                return HandshakeOutcome.Failed(ProbeStatus.Unauthenticated, generation);
            }

            if (!auth.IsSuccess)
            {
                diagnostics.Add($"ACP authenticate '{method}' rejected: {auth.Error?.Message ?? auth.ConnectionFault?.Message}.");
                return HandshakeOutcome.Failed(ProbeStatus.Unauthenticated, generation);
            }

            diagnostics.Add($"Authenticated with '{method}'.");
        }

        return new HandshakeOutcome(status, generation, capabilities, info);
    }

    private string? ChooseAuthMethod(IReadOnlyList<string> offered)
    {
        if (offered.Contains(_options.AuthMethod, StringComparer.Ordinal))
            return _options.AuthMethod;
        // agy 1.5.29 dropped oauth-business; its Google sign-in now covers Workspace accounts too.
        if (_options.AuthMethod == AntigravityAuthMethods.OAuthBusiness && offered.Contains(AntigravityAuthMethods.OAuthPersonal, StringComparer.Ordinal))
            return AntigravityAuthMethods.OAuthPersonal;
        return null;
    }

    private ProbeResult Publish(ProbeStatus status, ProviderGeneration? generation, ProviderCapabilities capabilities, DateTimeOffset probedAt, List<string> diagnostics)
    {
        if (generation is not null)
            Volatile.Write(ref _generation, generation);
        Interlocked.Exchange(ref _capabilities, (long)capabilities);
        var result = new ProbeResult(InstanceId, status, generation, capabilities, probedAt, diagnostics);
        _lastProbe = result;
        return result;
    }

    private JsonObject BuildInitializeParams()
    {
        var parameters = new JsonObject
        {
            ["protocolVersion"] = RequestedProtocolVersion,
            ["clientInfo"] = new JsonObject { ["name"] = _options.ClientName, ["title"] = _options.ClientTitle, ["version"] = _options.ClientVersion },
        };
        if (_options.AdvertiseClientCapabilities)
        {
            parameters["clientCapabilities"] = new JsonObject
            {
                // Writes would swap the agent's diff edits for whole-file client edits; terminals are never offered.
                ["fs"] = new JsonObject { ["readTextFile"] = _options.ClientFileReads, ["writeTextFile"] = false },
                ["terminal"] = false,
            };
        }

        return parameters;
    }

    private JsonObject? BuildSessionMeta(InitializeInfo init)
    {
        var antigravity = new JsonObject();
        if (_options.SystemPromptAppend is { } append && init.AppendsSystemPrompt)
            antigravity["systemPrompt"] = new JsonObject { ["append"] = append };
        if (_options.EagerMcpServers.Count > 0 && init.Version is { } version && version >= AntigravityFeatureGates.EagerMcpServers)
        {
            var names = new JsonArray();
            foreach (var name in _options.EagerMcpServers)
                names.Add((JsonNode?)JsonValue.Create(name));
            antigravity["eagerMcpServers"] = names;
        }

        return antigravity.Count > 0 ? new JsonObject { ["antigravity"] = antigravity } : null;
    }

    private static JsonObject PromptParams(string sessionId, string text) => new()
    {
        ["sessionId"] = sessionId,
        ["prompt"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }),
    };

    private static ProviderEvent Terminal(EventStamper stamp, AcpResponse response, TokenUsage usage)
    {
        if (response.ConnectionFault is { } fault)
        {
            return fault is AntigravityProtocolException
                ? stamp.Failed(ProviderFailureKind.Protocol, $"Antigravity ACP stream failed closed: {fault.Message}", retryable: false)
                : stamp.Failed(ProviderFailureKind.Transport, "Antigravity ACP connection closed before the turn completed.", retryable: true);
        }

        if (response.Error is { } error)
        {
            var (kind, retryable) = ClassifyError(error);
            return stamp.Failed(kind, $"Antigravity session/prompt failed ({error.Code}): {error.Message}", retryable);
        }

        var stopReason = response.Result is { ValueKind: JsonValueKind.Object } r ? Str(r, "stopReason") : null;
        return stopReason switch
        {
            "end_turn" => stamp.Completed(usage, TurnStopReason.EndTurn),
            "max_tokens" => stamp.Completed(usage, TurnStopReason.MaxTokens),
            "max_turn_requests" => stamp.Completed(usage, TurnStopReason.ToolLimit),
            "cancelled" => stamp.Completed(usage, TurnStopReason.Interrupted),
            "refusal" => stamp.Failed(ProviderFailureKind.Unknown, "Antigravity refused to continue the turn.", retryable: false),
            _ => stamp.Failed(ProviderFailureKind.Protocol, $"Unknown ACP stopReason '{stopReason ?? "<none>"}'.", retryable: false),
        };
    }

    private static (ProviderFailureKind Kind, bool Retryable) ClassifyError(AcpRpcError error)
    {
        var message = error.Message;
        if (error.Code == AcpErrorCodes.AuthRequired || message.Contains("auth", StringComparison.OrdinalIgnoreCase))
            return (ProviderFailureKind.Authentication, false);
        if (message.Contains("rate", StringComparison.OrdinalIgnoreCase) || message.Contains("quota", StringComparison.OrdinalIgnoreCase) || message.Contains("429", StringComparison.Ordinal))
            return (ProviderFailureKind.RateLimited, true);
        if (message.Contains("overloaded", StringComparison.OrdinalIgnoreCase) || message.Contains("503", StringComparison.Ordinal))
            return (ProviderFailureKind.Overloaded, true);
        if (message.Contains("context", StringComparison.OrdinalIgnoreCase) && message.Contains("long", StringComparison.OrdinalIgnoreCase))
            return (ProviderFailureKind.ContextOverflow, false);
        return (ProviderFailureKind.Unknown, false);
    }

    private TurnFence FenceOf(AntigravityActiveTurn turn) => _turnFences.GetValue(turn, static _ => new TurnFence());

    private SessionDrainState DrainOf(AntigravityLiveSession live) => _sessionDrains.GetValue(live, static _ => new SessionDrainState());

    private bool IsSessionDraining(AntigravityLiveSession live) =>
        _sessionDrains.TryGetValue(live, out var drain) && drain.IsDraining;

    /// <summary>Reserves a prompt unless the turn has closed (terminal event decided) or the owner epoch moved.</summary>
    private bool TryReservePrompt(AntigravityActiveTurn turn, AntigravityLiveSession live, OwnerEpoch expectedEpoch)
    {
        var fence = FenceOf(turn);
        lock (fence.Gate)
        {
            if (fence.Closed || live.CurrentOwnerEpoch != expectedEpoch)
                return false;
            turn.ReservePrompt();
            fence.InFlightPrompts++;
            return true;
        }
    }

    private void ReleasePromptReservation(AntigravityActiveTurn turn)
    {
        var fence = FenceOf(turn);
        lock (fence.Gate)
        {
            if (fence.InFlightPrompts > 0)
                fence.InFlightPrompts--;
            if (fence.InFlightPrompts == 0 && fence.DrainingSession is { } drain)
            {
                fence.DrainingSession = null;
                drain.Remove(fence);
            }
        }

        turn.ReleaseReservation();
    }

    private void OnPromptResponse(AntigravityActiveTurn turn, long requestId, AcpResponse response)
    {
        var fence = FenceOf(turn);
        lock (fence.Gate)
        {
            if (fence.InFlightPrompts > 0)
                fence.InFlightPrompts--;
            if (fence.InFlightPrompts == 0 && fence.DrainingSession is { } drain)
            {
                fence.DrainingSession = null;
                drain.Remove(fence);
            }
        }

        turn.OnPromptResponse(requestId, response);
    }

    private void TrackDraining(AntigravityLiveSession live, AntigravityActiveTurn superseded)
    {
        var fence = FenceOf(superseded);
        var drain = DrainOf(live);
        lock (fence.Gate)
        {
            if (fence.InFlightPrompts <= 0 || live.Connection.IsClosed)
                return;
            fence.DrainingSession = drain;
            drain.Add(fence);
        }

        if (live.Connection.IsClosed)
            drain.ClearAll();
    }

    private async Task<DrainWaitOutcome> WaitForDrainAsync(AntigravityLiveSession live, CancellationToken ct)
    {
        if (!_sessionDrains.TryGetValue(live, out var drain))
            return DrainWaitOutcome.Drained;

        var waitTask = drain.DrainTask;
        if (waitTask.IsCompleted)
            return DrainWaitOutcome.Drained;

        if (live.Connection.IsClosed)
        {
            drain.ClearAll();
            return DrainWaitOutcome.Drained;
        }

        if (_options.CancelDrainTimeout <= TimeSpan.Zero && _options.CancelDrainTimeout != Timeout.InfiniteTimeSpan)
            return DrainWaitOutcome.TimedOut;

        try
        {
            if (_options.CancelDrainTimeout == Timeout.InfiniteTimeSpan)
                await waitTask.WaitAsync(ct).ConfigureAwait(false);
            else
                await waitTask.WaitAsync(_options.CancelDrainTimeout, _timeProvider, ct).ConfigureAwait(false);
            return DrainWaitOutcome.Drained;
        }
        catch (TimeoutException)
        {
            return DrainWaitOutcome.TimedOut;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return DrainWaitOutcome.Cancelled;
        }
    }

    private static void CancelPendingElicitationsSafe(AntigravityLiveSession live)
    {
        try
        {
            live.CancelPendingElicitations();
        }
        catch (Exception)
        {
        }
    }

    private void MarkTurnClosed(AntigravityActiveTurn turn)
    {
        var fence = FenceOf(turn);
        lock (fence.Gate)
            fence.Closed = true;
    }

    /// <summary>
    /// Closes <paramref name="turn"/> (no further steer is accepted) and releases it from <paramref name="live"/>, before
    /// the terminal event is yielded. With <paramref name="requireIdle"/>, refuses while a steer prompt is outstanding.
    /// </summary>
    private bool TryCloseTurn(AntigravityLiveSession live, AntigravityActiveTurn turn, bool requireIdle)
    {
        var fence = FenceOf(turn);
        lock (fence.Gate)
        {
            if (!fence.Closed)
            {
                if (requireIdle && turn.OutstandingPrompts > 0)
                    return false;
                fence.Closed = true;
            }
        }

        live.EndTurn(turn);
        return true;
    }

    private void CloseTurn(AntigravityLiveSession live, AntigravityActiveTurn turn) => TryCloseTurn(live, turn, requireIdle: false);

    private async Task CancelAndDrainAsync(AntigravityLiveSession live, AntigravityActiveTurn active)
    {
        CancelPendingElicitationsSafe(live);
        try
        {
            await live.Connection.NotifyAsync("session/cancel", new JsonObject { ["sessionId"] = live.NativeId }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is AntigravityProtocolException or IOException or ObjectDisposedException)
        {
            return;
        }

        using var drain = new CancellationTokenSource(_options.CancelDrainTimeout, _timeProvider);
        try
        {
            while (await active.Reader.WaitToReadAsync(drain.Token).ConfigureAwait(false))
            {
                while (active.Reader.TryRead(out var item))
                {
                    if (item is TurnItem.PromptDone done && done.RequestId == active.InitialPromptId)
                        return;
                    if (item is TurnItem.ConnectionLost)
                        return;
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
    }

    private async Task TearDownConnectionLockedAsync()
    {
        var connection = _connection;
        _connection = null;
        _initialize = null;
        _lastProbe = null;
        foreach (var live in _sessions.Values)
        {
            if (ReferenceEquals(live.Connection, connection))
                _sessions.TryRemove(live.NativeId, out _);
        }

        if (connection is not null)
            await connection.DisposeAsync().ConfigureAwait(false);
    }

    private bool TryGetOwnedSession(ProviderSession session, [NotNullWhen(true)] out AntigravityLiveSession? live, [NotNullWhen(false)] out NoeError? error)
    {
        if (session.InstanceId != InstanceId || !_sessions.TryGetValue(session.NativeSessionId.Value, out live))
        {
            live = null;
            error = new NoeError(NoeErrorCode.NotFound, $"Antigravity session '{session.NativeSessionId}' is not open on instance '{InstanceId}'.");
            return false;
        }

        if (!live.IsOwnedBy(session, out error))
        {
            live = null;
            return false;
        }

        error = null;
        return true;
    }

    private AntigravityLiveSession RequireOwnedSession(ProviderSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        return TryGetOwnedSession(session, out var live, out var error) ? live : throw new AntigravityAdapterException(error);
    }

    private static void ThrowIfFailed(string method, AcpResponse response)
    {
        if (response.ConnectionFault is { } fault)
            throw fault is AntigravityProtocolException ? fault : new IOException($"Antigravity ACP '{method}' lost its connection.", fault);
        if (response.Error is { } error)
            throw new AntigravityRpcException(method, error.Code, error.Message);
    }

    private static async Task<string?> ReadLogTailAsync(string path, CancellationToken ct)
    {
        const int maxBytes = 256 * 1024;
        try
        {
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > maxBytes)
                stream.Seek(-maxBytes, SeekOrigin.End);
            using var reader = new StreamReader(stream, Encoding.UTF8);
            return await reader.ReadToEndAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string? Str(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private async Task<JsonNode?> HandleElicitationAsync(JsonElement parameters, CancellationToken connectionToken)
    {
        var sessionId = Str(parameters, "sessionId");
        if (sessionId is null || !_sessions.TryGetValue(sessionId, out var live))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "elicitation/create names an unknown session.");

        var mode = Str(parameters, "mode") ?? "form";
        if (mode != "form")
        {
            LogElicitationRefused(_logger, live.NativeId, $"unsupported mode '{mode}'", null);
            return ActionResult(AntigravityElicitationAction.Decline);
        }

        if (!parameters.TryGetProperty("requestedSchema", out var schema))
            schema = default;
        if (!AntigravityElicitationSchema.TryParseFields(schema, out var fields, out var schemaError))
        {
            LogElicitationRefused(_logger, live.NativeId, $"unrenderable form schema ({schemaError})", null);
            return ActionResult(AntigravityElicitationAction.Cancel);
        }

        if (_elicitationHandler is null)
        {
            LogElicitationRefused(_logger, live.NativeId, "no elicitation handler registered; declined", null);
            return ActionResult(AntigravityElicitationAction.Decline);
        }

        var owner = live.Session;
        var request = new AntigravityElicitationRequest(
            InstanceId,
            owner.ThreadId,
            owner.OwnerEpoch,
            live.ActiveTurn?.RunId,
            owner.NativeSessionId,
            mode,
            Str(parameters, "message") ?? string.Empty,
            fields);

        AntigravityElicitationResponse response;
        using (var linked = CancellationTokenSource.CreateLinkedTokenSource(connectionToken, live.ElicitationToken))
        {
            try
            {
                response = await _elicitationHandler.HandleAsync(request, linked.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (linked.IsCancellationRequested)
            {
                LogElicitationRefused(_logger, live.NativeId, "cancelled before an answer", null);
                return ActionResult(AntigravityElicitationAction.Cancel);
            }
            catch (Exception ex)
            {
                LogElicitationRefused(_logger, live.NativeId, $"handler failed ({ex.GetType().Name})", null);
                return ActionResult(AntigravityElicitationAction.Cancel);
            }
        }

        if (response.Action != AntigravityElicitationAction.Accept)
        {
            LogElicitationAnswered(_logger, live.NativeId, AntigravityElicitationSchema.DescribeRedacted(request, response), null);
            return ActionResult(response.Action);
        }

        JsonObject? content = null;
        string? invalid = "no content";
        if (response.Content is null || !AntigravityElicitationSchema.TryBuildContent(request, response.Content, out content, out invalid))
        {
            LogElicitationRefused(_logger, live.NativeId, $"invalid answer ({invalid}); cancelled", null);
            return ActionResult(AntigravityElicitationAction.Cancel);
        }

        LogElicitationAnswered(_logger, live.NativeId, AntigravityElicitationSchema.DescribeRedacted(request, response), null);
        return new JsonObject { ["action"] = "accept", ["content"] = content };
    }

    private static JsonObject ActionResult(AntigravityElicitationAction action) => new()
    {
        ["action"] = action switch
        {
            AntigravityElicitationAction.Accept => "accept",
            AntigravityElicitationAction.Decline => "decline",
            _ => "cancel",
        },
    };

    private async Task<JsonNode?> ReadTextFileAsync(JsonElement parameters, CancellationToken ct)
    {
        if (!_options.ClientFileReads)
            throw new AcpMethodException(AcpErrorCodes.MethodNotFound, "fs/read_text_file is not offered.");
        var sessionId = Str(parameters, "sessionId");
        var path = Str(parameters, "path");
        if (sessionId is null || path is null || !_sessions.TryGetValue(sessionId, out var live))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file needs a known sessionId and a path.");
        if (!Path.IsPathFullyQualified(path))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file path must be absolute.");

        var full = Path.GetFullPath(path);
        if (!AntigravityEnvironmentBuilder.IsWithin(full, live.WorkspaceRoot))
            throw new AcpMethodException(AcpErrorCodes.InvalidParams, "fs/read_text_file is confined to the session workspace.");

        // One handle, opened component by component without following links, checked regular, read with a bound.
        var text = await AntigravityWorkspaceFileReader.ReadAsync(live.WorkspaceRoot, full, _options.MaxClientFileReadBytes, ct).ConfigureAwait(false);
        int? line = parameters.TryGetProperty("line", out var l) && l.ValueKind == JsonValueKind.Number && l.TryGetInt32(out var li) && li >= 1 ? li : null;
        int? limit = parameters.TryGetProperty("limit", out var lm) && lm.ValueKind == JsonValueKind.Number && lm.TryGetInt32(out var lmi) && lmi >= 0 ? lmi : null;
        if (line is not null || limit is not null)
        {
            var lines = text.Split('\n');
            var start = Math.Min((line ?? 1) - 1, lines.Length);
            var count = Math.Min(limit ?? int.MaxValue, lines.Length - start);
            text = string.Join('\n', lines, start, count);
        }

        return new JsonObject { ["content"] = text };
    }

    /// <summary>Per-turn closure flag and prompt counter; guards steer reservation and superseded-turn draining.</summary>
    private sealed class TurnFence
    {
        public readonly Lock Gate = new();
        public bool Closed;
        public int InFlightPrompts;
        public SessionDrainState? DrainingSession;
    }

    private enum DrainWaitOutcome { Drained, TimedOut, Cancelled }

    /// <summary>Tracks superseded turns whose <c>session/cancel</c> is still draining on a live session.</summary>
    private sealed class SessionDrainState
    {
        private readonly Lock _gate = new();
        private readonly HashSet<TurnFence> _draining = [];
        private TaskCompletionSource _drainedTcs = CreateCompleted();

        public bool IsDraining
        {
            get
            {
                lock (_gate)
                    return _draining.Count > 0;
            }
        }

        public Task DrainTask
        {
            get
            {
                lock (_gate)
                    return _drainedTcs.Task;
            }
        }

        public void Add(TurnFence fence)
        {
            lock (_gate)
            {
                if (_draining.Add(fence) && _draining.Count == 1)
                    _drainedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }
        }

        public void Remove(TurnFence fence)
        {
            TaskCompletionSource? completed = null;
            lock (_gate)
            {
                if (_draining.Remove(fence) && _draining.Count == 0)
                    completed = _drainedTcs;
            }

            completed?.TrySetResult();
        }

        public void ClearAll()
        {
            TaskCompletionSource? completed = null;
            lock (_gate)
            {
                if (_draining.Count > 0)
                {
                    _draining.Clear();
                    completed = _drainedTcs;
                }
            }

            completed?.TrySetResult();
        }

        private static TaskCompletionSource CreateCompleted()
        {
            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            tcs.TrySetResult();
            return tcs;
        }
    }

    private sealed record HandshakeOutcome(ProbeStatus Status, ProviderGeneration? Generation, ProviderCapabilities Capabilities, InitializeInfo? Init)
    {
        public static HandshakeOutcome Failed(ProbeStatus status, ProviderGeneration? generation = null) =>
            new(status, generation, ProviderCapabilities.None, null);
    }

    private sealed record InitializeInfo(AntigravityVersion? Version, bool LoadSession, bool AppendsSystemPrompt, IReadOnlyList<string> AuthMethods)
    {
        public static InitializeInfo From(JsonElement result, string? rawVersion)
        {
            AntigravityVersion.TryParse(rawVersion, out var version);
            var caps = result.TryGetProperty("agentCapabilities", out var c) && c.ValueKind == JsonValueKind.Object ? c : default;
            bool loadSession = caps.ValueKind == JsonValueKind.Object && caps.TryGetProperty("loadSession", out var ls) && ls.ValueKind == JsonValueKind.True;
            bool appends = caps.ValueKind == JsonValueKind.Object
                && caps.TryGetProperty("_meta", out var meta) && meta.ValueKind == JsonValueKind.Object
                && meta.TryGetProperty("antigravity", out var ag) && ag.ValueKind == JsonValueKind.Object
                && ag.TryGetProperty("systemPrompt", out var sp) && sp.ValueKind == JsonValueKind.Object
                && sp.TryGetProperty("append", out var ap) && ap.ValueKind == JsonValueKind.True;
            var methods = new List<string>();
            if (result.TryGetProperty("authMethods", out var am) && am.ValueKind == JsonValueKind.Array)
            {
                foreach (var m in am.EnumerateArray())
                {
                    if (Str(m, "id") is { Length: > 0 } id)
                        methods.Add(id);
                }
            }

            return new InitializeInfo(version, loadSession, appends, methods);
        }
    }

    /// <summary>Agent → client traffic for the instance connection.</summary>
    private sealed class ClientHandler(AntigravityProviderAdapter owner) : IAcpClientHandler
    {
        public void OnNotification(string method, JsonElement parameters)
        {
            if (method != "session/update"
                || Str(parameters, "sessionId") is not { } sessionId
                || !owner._sessions.TryGetValue(sessionId, out var live)
                || !parameters.TryGetProperty("update", out var update)
                || update.ValueKind != JsonValueKind.Object)
                return;
            if (owner.IsSessionDraining(live))
                return;
            live.Route(update);
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) => method switch
        {
            "elicitation/create" => owner.HandleElicitationAsync(parameters, ct),
            // Tool permissions are decided by Noe policy, not by this adapter: refuse rather than auto-approve.
            "session/request_permission" => Task.FromResult<JsonNode?>(RejectPermission(parameters)),
            "fs/read_text_file" => owner.ReadTextFileAsync(parameters, ct),
            _ => throw new AcpMethodException(AcpErrorCodes.MethodNotFound, $"Client does not implement '{method}'."),
        };

        /// <summary>Selects the agent's own reject option (reject_once, then reject_always); otherwise answers cancelled.</summary>
        private static JsonObject RejectPermission(JsonElement parameters)
        {
            if (parameters.TryGetProperty("options", out var options) && options.ValueKind == JsonValueKind.Array)
            {
                foreach (var kind in (ReadOnlySpan<string>)["reject_once", "reject_always"])
                {
                    foreach (var option in options.EnumerateArray())
                    {
                        if (Str(option, "kind") == kind && Str(option, "optionId") is { Length: > 0 } optionId)
                            return new JsonObject { ["outcome"] = new JsonObject { ["outcome"] = "selected", ["optionId"] = optionId } };
                    }
                }
            }

            return new JsonObject { ["outcome"] = new JsonObject { ["outcome"] = "cancelled" } };
        }

        public void OnClosed(Exception? fault)
        {
            foreach (var live in owner._sessions.Values)
            {
                if (owner._sessionDrains.TryGetValue(live, out var drain))
                    drain.ClearAll();
                try
                {
                    live.OnConnectionLost(fault);
                }
                catch (Exception)
                {
                }
            }
        }
    }
}
