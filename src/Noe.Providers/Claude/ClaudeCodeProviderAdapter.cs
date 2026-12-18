using System.Collections.Concurrent;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Claude.Compaction;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude;

/// <summary>A control request the CLI rejected or never answered.</summary>
public sealed class ClaudeControlException(string subtype, string? error)
    : Exception($"Claude CLI control request '{subtype}' failed: {error ?? "no response"}.")
{
    public string Subtype { get; } = subtype;
}

/// <summary>
/// An open was refused by the owner fence: a stale (equal or lower) owner epoch (<see cref="NoeErrorCode.StaleEpoch"/>)
/// or a native session that belongs to another thread (<see cref="NoeErrorCode.Conflict"/>).
/// </summary>
public sealed class ClaudeSessionFenceException(NoeError error) : InvalidOperationException(error.Message)
{
    public NoeError Error { get; } = error;
}

/// <summary>
/// Claude Code <c>stream-json</c> adapter (<see cref="HarnessParity.ClaudeCode"/>, packet E06b). One long-lived
/// <c>claude --print --output-format stream-json --input-format stream-json --verbose</c> process per session, started
/// with an isolated environment; each turn writes one user frame and normalizes frames until the CLI's <c>result</c>.
/// Capabilities are probed from <c>claude --version</c>, never assumed. Compaction runs the verified transcript bridge
/// only for allowlisted CLI versions with a registered <see cref="IClaudeTranscriptCompactionSeam"/>; everything else
/// takes native blocking <c>/compact</c>, and only on an idle turn.
/// </summary>
public sealed class ClaudeCodeProviderAdapter : INoeProviderAdapter, IAsyncDisposable
{
    private static readonly ProviderGeneration Unprobed = ProviderGeneration.ClaudeCode("0.0.0-unprobed");

    private readonly ClaudeCodeProviderOptions _options;
    private readonly IClaudeStreamTransportFactory _transportFactory;
    private readonly ClaudeVersionProbe _versionProbe;
    private readonly TimeProvider _timeProvider;
    private readonly IClaudeTranscriptCompactionSeam? _seam;
    private readonly IClaudeToolPermissionHandler? _permissionHandler;
    private readonly IReadOnlyDictionary<string, string>? _hostEnvironment;
    private readonly Func<Guid> _newGuid;
    private readonly ConcurrentDictionary<ProviderThreadId, ClaudeLiveSession> _sessions = new();
    private readonly ClaudePreparedCompactionSupport _preparedCompaction;
    private readonly ClaudeConfigDirectory _configDirectory;
    private ProbeState _state = new(Unprobed, ProviderCapabilities.None, null);

    private sealed record ProbeState(ProviderGeneration Generation, ProviderCapabilities Capabilities, string? CliVersion);

    public ClaudeCodeProviderAdapter(
        ClaudeCodeProviderOptions options,
        IClaudeStreamTransportFactory? transportFactory = null,
        IClaudeCliVersionRunner? versionRunner = null,
        TimeProvider? timeProvider = null,
        IClaudeTranscriptCompactionSeam? compactionSeam = null,
        IClaudeToolPermissionHandler? permissionHandler = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null,
        Func<Guid>? guidFactory = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _options.Validate();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _transportFactory = transportFactory ?? new ProcessClaudeStreamTransportFactory(_timeProvider);
        _versionProbe = new ClaudeVersionProbe(versionRunner ?? new ProcessClaudeCliVersionRunner());
        _seam = compactionSeam;
        _permissionHandler = permissionHandler;
        _hostEnvironment = hostEnvironment;
        _newGuid = guidFactory ?? Guid.NewGuid;
        _preparedCompaction = new ClaudePreparedCompactionSupport(this);
        _configDirectory = new ClaudeConfigDirectory(_options.ConfigDirectory);
    }

    public ProviderInstanceId InstanceId => _options.InstanceId;

    public ProviderGeneration Generation => Volatile.Read(ref _state).Generation;

    public ProviderCapabilities Capabilities => Volatile.Read(ref _state).Capabilities;

    /// <summary>The probed CLI version, or null before a successful probe.</summary>
    public string? CliVersion => Volatile.Read(ref _state).CliVersion;

    /// <summary>
    /// The resolved isolated <c>CLAUDE_CONFIG_DIR</c> used by this adapter instance. Created and verified on first
    /// access; an explicit <see cref="ClaudeCodeProviderOptions.ConfigDirectory"/> is returned as its normalized path.
    /// </summary>
    public string EffectiveConfigDirectory => _configDirectory.Resolve();

    /// <summary>Non-null only when the probe proved the verified transcript-bridge path.</summary>
    public IPreparedCompactionSupport? PreparedCompaction =>
        Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction) ? _preparedCompaction : null;

    internal ClaudeCodeProviderOptions Options => _options;
    internal TimeProvider TimeProvider => _timeProvider;
    internal IClaudeTranscriptCompactionSeam? Seam => _seam;
    internal IClaudeStreamTransportFactory TransportFactory => _transportFactory;
    internal Guid NewGuid() => _newGuid();

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var probedAt = _timeProvider.GetUtcNow();
        var environment = ClaudeEnvironmentBuilder.Build(_options, hostEnvironment: _hostEnvironment,
            configDirectory: _configDirectory.Resolve());
        var result = await _versionProbe.ProbeAsync(_options.BinaryPath, ResolveWorkingDirectory(null), environment,
            _options.VersionProbeTimeout, ct).ConfigureAwait(false);
        var diagnostics = result.Diagnostics.ToList();

        if (result.Status != ProbeStatus.Ready || result.Version is not { } version)
        {
            Volatile.Write(ref _state, new ProbeState(result.Generation ?? Unprobed, ProviderCapabilities.None, null));
            return new ProbeResult(InstanceId, result.Status, result.Generation, ProviderCapabilities.None, probedAt, diagnostics);
        }

        string cliVersion = version.ToString();
        var capabilities = ProviderCapabilities.Streaming | ProviderCapabilities.Interrupt | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.ParallelToolCalls | ProviderCapabilities.Compact | ProviderCapabilities.IdleCompaction
            | ProviderCapabilities.ResumeBySessionId | ProviderCapabilities.CacheTelemetry;
        if (_options.McpConfigPath is not null)
            capabilities |= ProviderCapabilities.Mcp;
        var decision = ClaudeCompactionPolicy.Decide(cliVersion, null, _options.VerifiedCompactionCliVersions, _seam);
        if (decision.UsesBridge)
            capabilities |= ProviderCapabilities.PreparedCompaction;
        diagnostics.Add($"Compaction path: {decision.Path} ({decision.Reason}).");

        var generation = ProviderGeneration.ClaudeCode(cliVersion);
        Volatile.Write(ref _state, new ProbeState(generation, capabilities, cliVersion));
        return new ProbeResult(InstanceId, ProbeStatus.Ready, generation, capabilities, probedAt, diagnostics);
    }

    /// <summary>
    /// Opens (or resumes) a session and starts its CLI. Resuming a native session that is already open here is an owner
    /// handover: a strictly higher owner epoch on the same thread retires the old session and tears its CLI down before
    /// the new one resumes the transcript; an equal or lower epoch is refused as stale, another thread as a conflict.
    /// </summary>
    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        bool resume = request.ResumeToken is not null;
        string nativeId = resume
            ? ClaudeArgumentGuard.RequireSessionId(request.ResumeToken, nameof(request.ResumeToken))
            : _newGuid().ToString("D");
        // Validate the workspace before anything is launched.
        ResolveWorkingDirectory(request.WorkspacePath);

        var session = new ProviderSession(InstanceId, Generation, request.ThreadId, request.OwnerEpoch,
            new ProviderThreadId(nativeId), nativeId, _timeProvider.GetUtcNow());
        var live = new ClaudeLiveSession(session, request, resume,
            new ClaudeCachePolicy(_timeProvider, _options.UseExtendedPromptCacheTtl), _options.ContextWindowTokens);
        var key = session.NativeSessionId;

        ClaudeLiveSession? superseded = null;
        while (!_sessions.TryAdd(key, live))
        {
            if (!_sessions.TryGetValue(key, out var existing))
                continue;
            if (!resume)
                throw new InvalidOperationException($"Claude session '{nativeId}' is already open on this adapter.");
            if (existing.Session.ThreadId != request.ThreadId)
                throw new ClaudeSessionFenceException(new NoeError(NoeErrorCode.Conflict,
                    $"Claude session '{nativeId}' belongs to thread '{existing.Session.ThreadId}', not '{request.ThreadId}'."));
            if (request.OwnerEpoch.CompareTo(existing.Session.OwnerEpoch) <= 0)
                throw new ClaudeSessionFenceException(new NoeError(NoeErrorCode.StaleEpoch,
                    $"StaleEpoch: cannot resume Claude session '{nativeId}' with owner epoch {request.OwnerEpoch} " +
                    $"(open with epoch {existing.Session.OwnerEpoch})."));
            if (_sessions.TryUpdate(key, live, existing))
            {
                superseded = existing;
                break;
            }
        }

        try
        {
            if (superseded is not null)
            {
                // The newer owner wins: the old CLI is gone before a second one resumes the same transcript.
                superseded.Retire();
                await superseded.DisposeAsync().ConfigureAwait(false);
            }
            await StartConnectionAsync(live, ct).ConfigureAwait(false);
            return session;
        }
        catch
        {
            _sessions.TryRemove(KeyValuePair.Create(key, live));
            await live.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    public async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);
        var stamp = new ClaudeEventStamp(InstanceId, session.ThreadId, session.OwnerEpoch, turn.RunId, _timeProvider);

        if (!TryGetFencedLiveSession(session, out var live, out var fenceError))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, fenceError.Message, retryable: false);
            yield break;
        }
        if (turn.Attachments.Count > 0)
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol,
                "The Claude stream-json adapter does not accept attachments (capability not advertised).", retryable: false);
            yield break;
        }
        if (string.IsNullOrWhiteSpace(turn.Prompt))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol, "A turn needs a non-empty prompt.", retryable: false);
            yield break;
        }
        if (!await AcquireTurnGateAsync(live, turn.Delivery, ct).ConfigureAwait(false))
        {
            yield return stamp.Failed(ProviderFailureKind.Protocol,
                "A turn or compaction is already active on this Claude session.", retryable: true);
            yield break;
        }

        live.BeginTurn();
        bool ended = false;
        ClaudeStreamConnection? connection = null;
        try
        {
            // Re-checked under the gate: a close, a retirement (transcript adoption) or a newer owner while this turn
            // waited wins, and no CLI is ever relaunched for a session that is no longer open.
            if (!IsCurrent(live))
            {
                ended = true;
                yield return stamp.Failed(ProviderFailureKind.Protocol,
                    $"Claude session '{session.NativeSessionId}' was closed or retired.", retryable: false);
                yield break;
            }

            string? startError = await PrepareConnectionAsync(live, ct).ConfigureAwait(false);
            connection = live.Connection;
            if (startError is not null || connection is null)
            {
                ended = true;
                bool open = IsCurrent(live);
                yield return stamp.Failed(open ? ProviderFailureKind.Transport : ProviderFailureKind.Protocol,
                    startError ?? "The Claude CLI is not running.", retryable: open);
                yield break;
            }

            var normalizer = new ClaudeTurnNormalizer(stamp, live, connection.WasDenied, _timeProvider,
                _options.MaxDiagnosticsPerTurn, CliVersion);
            normalizer.BeginRequest(_timeProvider.GetUtcNow());
            var send = await SendTurnFrameAsync(live, connection, normalizer,
                ClaudeStreamMessages.UserText(turn.Prompt, live.NativeSessionId), ct).ConfigureAwait(false);
            switch (send.Kind)
            {
                case SendKind.CancelledBeforeWrite:
                    // Nothing reached the CLI: the turn never started.
                    ended = true;
                    yield return stamp.Completed(TokenUsage.Zero, TurnStopReason.Interrupted);
                    yield break;
                case SendKind.Failed:
                    // The process was torn down: a partial frame can never be completed by the next turn's write.
                    ended = true;
                    yield return stamp.Failed(ProviderFailureKind.Transport, send.Error!, retryable: true);
                    yield break;
                case SendKind.CancelledDuringWrite:
                    // Interrupted and drained to its result, or the process was torn down: either way it is settled.
                    ended = true;
                    foreach (var providerEvent in send.Events!)
                        yield return providerEvent;
                    yield break;
            }

            var buffer = new List<ProviderEvent>();
            while (true)
            {
                var step = await ReadStepAsync(connection.Frames, ct).ConfigureAwait(false);
                buffer.Clear();
                switch (step.Kind)
                {
                    case StepKind.Frame:
                        normalizer.Process(step.Frame!, buffer);
                        break;
                    case StepKind.Eof:
                        bool exited = await connection.Transport.WaitForExitAsync(TimeSpan.FromSeconds(1), CancellationToken.None)
                            .ConfigureAwait(false);
                        buffer.Add(normalizer.TransportClosed(exited ? connection.Transport.ExitCode : null,
                            connection.Transport.StderrDiagnostics));
                        await live.CloseConnectionAsync().ConfigureAwait(false);
                        break;
                    default:
                        buffer.AddRange(await CancelActiveTurnAsync(live, connection, normalizer).ConfigureAwait(false));
                        break;
                }

                // Settled before anything is yielded: a consumer that stops at the terminal event (or anywhere after the
                // CLI's result) has not abandoned the turn, so the CLI is neither interrupted nor relaunched.
                if (normalizer.IsTerminal)
                    ended = true;
                foreach (var providerEvent in buffer)
                    yield return providerEvent;
                if (ended)
                    yield break;
            }
        }
        finally
        {
            if (!ended)
                await AbandonTurnAsync(live, connection).ConfigureAwait(false);
            live.EndTurn();
            live.TurnGate.Release();
        }
    }

    /// <summary>
    /// Claude stream-json has no verified mid-turn steering, so <see cref="ProviderCapabilities.Steer"/> is never
    /// advertised. Submit a new turn with <see cref="DeliveryMode.Interrupt"/> to replace the running one.
    /// </summary>
    public Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        throw new NotSupportedException(
            "Claude Code stream-json steering is not verified; submit a new turn with DeliveryMode.Interrupt instead.");
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ct.ThrowIfCancellationRequested();
        var live = RequireFencedLiveSession(session);
        if (!live.IsTurnActive || live.Connection is not { } connection)
            return;
        live.RequestInterrupt();
        var result = await connection.SendControlRequestAsync("interrupt", _options.ControlResponseTimeout, ct).ConfigureAwait(false);
        if (!result.Succeeded)
            throw new ClaudeControlException("interrupt", result.Error);
    }

    /// <summary>
    /// Native blocking <c>/compact</c>, sent only while no turn is active. A busy session is refused with
    /// <see cref="CompactionOutcomeKind.Skipped"/> and nothing is written to the CLI. When the caller asked for
    /// speculative compaction (or passed a prepared handle) the outcome is <see cref="CompactionOutcomeKind.FellBackToNative"/>.
    /// </summary>
    public async Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        var live = RequireFencedLiveSession(session);
        if (live.IsTurnActive || !live.TurnGate.Wait(0))
            return TurnActiveOutcome();
        try
        {
            bool fellBack = request.Mode == CompactionMode.SpeculativeBackground || request.Prepared is not null;
            string prefix = fellBack
                ? "native /compact fallback (" + DecideCompaction(session).Reason + ")"
                : "native /compact";
            return await RunNativeCompactCoreAsync(live,
                fellBack ? CompactionOutcomeKind.FellBackToNative : CompactionOutcomeKind.Compacted, prefix, ct).ConfigureAwait(false);
        }
        finally
        {
            live.TurnGate.Release();
        }
    }

    /// <summary>Forking needs a prompt before the CLI writes the fork, so it is not offered (capability not advertised).</summary>
    public Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        throw new NotSupportedException("Claude Code stream-json session forking is not supported by this adapter.");
    }

    /// <summary>Which compaction path a session would take right now, and why.</summary>
    public ClaudeCompactionDecision DecideCompaction(ProviderSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        string? observed = TryGetFencedLiveSession(session, out var live, out _) ? live.ObservedCliVersion : null;
        return ClaudeCompactionPolicy.Decide(CliVersion, observed, _options.VerifiedCompactionCliVersions, _seam);
    }

    /// <summary>Conservative prompt-cache warmth for K02c; null when the session is not open here.</summary>
    public ClaudeCacheWarmth? GetCacheWarmth(ProviderSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        return TryGetFencedLiveSession(session, out var live, out _) ? live.Cache.Snapshot() : null;
    }

    /// <summary>
    /// Closes one session and tears down its CLI process. Fenced: only the current owner (same thread and owner epoch)
    /// can close it, and only the exact session it opened is removed, so a stale owner never kills a newer owner's
    /// session. A stale or unknown session is a no-op.
    /// </summary>
    public async Task CloseSessionAsync(ProviderSession session, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (!TryGetFencedLiveSession(session, out var live, out _))
            return;
        if (_sessions.TryRemove(KeyValuePair.Create(session.NativeSessionId, live)))
            await live.DisposeAsync().ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            foreach (var key in _sessions.Keys.ToArray())
            {
                if (!_sessions.TryRemove(key, out var live))
                    continue;
                try
                {
                    await live.DisposeAsync().ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    // Best effort: continue tearing down remaining sessions before finally deletes the config directory.
                }
            }
        }
        finally
        {
            _configDirectory.Dispose();
        }
    }

    // ---- internals shared with ClaudePreparedCompactionSupport ----

    internal bool TryGetFencedLiveSession(ProviderSession session, [NotNullWhen(true)] out ClaudeLiveSession? live,
        [NotNullWhen(false)] out NoeError? error)
    {
        if (!_sessions.TryGetValue(session.NativeSessionId, out live) || live.IsRetired)
        {
            live = null;
            error = new NoeError(NoeErrorCode.NotFound, $"Claude session '{session.NativeSessionId}' is not open.");
            return false;
        }
        if (live.Session.ThreadId != session.ThreadId || live.Session.OwnerEpoch != session.OwnerEpoch)
        {
            live = null;
            error = new NoeError(NoeErrorCode.StaleEpoch,
                $"OwnerEpochMismatch: session '{session.NativeSessionId}' does not match ({session.ThreadId}, epoch {session.OwnerEpoch}).");
            return false;
        }
        error = null;
        return true;
    }

    internal ClaudeLiveSession RequireFencedLiveSession(ProviderSession session) =>
        TryGetFencedLiveSession(session, out var live, out var error) ? live : throw new InvalidOperationException(error.Message);

    /// <summary>Retires a session; a newer owner's session under the same native ID is never removed.</summary>
    internal void RetireSession(ClaudeLiveSession live)
    {
        live.Retire();
        _sessions.TryRemove(KeyValuePair.Create(live.Session.NativeSessionId, live));
    }

    /// <summary>True while <paramref name="live"/> is open, not retired, and still the adapter's entry for its native ID.</summary>
    internal bool IsCurrent(ClaudeLiveSession live) =>
        !live.IsRetired && !live.IsClosed &&
        _sessions.TryGetValue(live.Session.NativeSessionId, out var current) && ReferenceEquals(current, live);

    internal ClaudeStreamLaunchSpec BuildLaunchSpec(OpenSessionRequest request, string sessionId, bool resume, ClaudeStreamProcessRole role)
    {
        var args = new List<string>
        {
            "--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
            "--setting-sources", "user",
        };
        if (_options.IncludePartialMessages)
            args.Add("--include-partial-messages");
        args.Add(resume ? "--resume" : "--session-id");
        args.Add(ClaudeArgumentGuard.RequireSessionId(sessionId, nameof(sessionId)));
        if (_options.Model is { } model)
            args.AddRange(["--model", ClaudeArgumentGuard.RequireSafeToken(model, nameof(_options.Model))]);
        if (_options.AppendSystemPrompt is { } prompt)
            args.AddRange(["--append-system-prompt", ClaudeArgumentGuard.RequireSafeText(prompt, nameof(_options.AppendSystemPrompt))]);
        if (_options.PermissionMode is { } mode)
            args.AddRange(["--permission-mode", ClaudeCodeProviderOptions.ToWire(mode)]);
        if (_options.MaxTurns is { } maxTurns)
            args.AddRange(["--max-turns", maxTurns.ToString(CultureInfo.InvariantCulture)]);
        if (_options.McpConfigPath is { } mcp)
            args.AddRange(["--mcp-config", ClaudeArgumentGuard.RequireAbsolutePath(mcp, nameof(_options.McpConfigPath))]);
        // Always, not only with --mcp-config: ambient user or project MCP configuration must never load.
        if (_options.StrictMcpConfig)
            args.Add("--strict-mcp-config");
        if (_options.PermissionPromptViaStdio)
            args.AddRange(["--permission-prompt-tool", "stdio"]);

        return new ClaudeStreamLaunchSpec(
            role,
            ClaudeArgumentGuard.RequireSafeBinary(_options.BinaryPath, nameof(_options.BinaryPath)),
            args,
            ResolveWorkingDirectory(request.WorkspacePath),
            ClaudeEnvironmentBuilder.Build(_options, request.GrantRef, request.EnvironmentRef, _hostEnvironment,
                _configDirectory.Resolve()),
            _options.ShutdownGracePeriod,
            _options.MaxLineBytes,
            _options.MaxStderrChars);
    }

    internal ClaudeStreamConnection CreateConnection(IClaudeStreamTransport transport) =>
        new(transport, _options.MaxLineBytes, _permissionHandler, _timeProvider);

    /// <summary>
    /// Runs native <c>/compact</c>. The caller holds the session's turn gate. Honest under cancellation and process loss:
    /// a <c>compact_boundary</c> already observed is reported as the completed compaction; a <c>/compact</c> that may have
    /// reached the CLI but never produced a result is reported as an uncertain failure, with the prompt cache invalidated.
    /// </summary>
    internal async Task<CompactionOutcome> RunNativeCompactCoreAsync(ClaudeLiveSession live, CompactionOutcomeKind successKind,
        string reasonPrefix, CancellationToken ct)
    {
        live.BeginTurn();
        try
        {
            string? startError = await PrepareConnectionAsync(live, ct).ConfigureAwait(false);
            if (startError is not null || live.Connection is not { } connection)
                return new CompactionOutcome(CompactionOutcomeKind.Failed, 0, 0, null, null,
                    $"{reasonPrefix}: {startError ?? "the Claude CLI is not running"}");

            var stamp = new ClaudeEventStamp(InstanceId, live.Session.ThreadId, live.Session.OwnerEpoch,
                new RunId("claude-compact-" + Guid.NewGuid().ToString("N")), _timeProvider);
            var normalizer = new ClaudeTurnNormalizer(stamp, live, connection.WasDenied, _timeProvider,
                _options.MaxDiagnosticsPerTurn, CliVersion);
            var sink = new List<ProviderEvent>();
            normalizer.BeginRequest(_timeProvider.GetUtcNow());
            var send = await SendTurnFrameAsync(live, connection, normalizer,
                ClaudeStreamMessages.UserText("/compact", live.NativeSessionId), ct).ConfigureAwait(false);
            if (send.Kind == SendKind.CancelledBeforeWrite)
                ct.ThrowIfCancellationRequested(); // nothing reached the CLI: the cancellation is certain
            if (send.Kind == SendKind.Failed)
                return Uncertain(live, reasonPrefix, send.Error!);

            bool cancelled = send.Kind == SendKind.CancelledDuringWrite;
            string? lost = null;
            while (!normalizer.IsTerminal && !cancelled)
            {
                var step = await ReadStepAsync(connection.Frames, ct).ConfigureAwait(false);
                if (step.Kind == StepKind.Frame)
                {
                    normalizer.Process(step.Frame!, sink);
                    continue;
                }
                if (step.Kind == StepKind.Eof)
                {
                    normalizer.TransportClosed(connection.Transport.ExitCode, connection.Transport.StderrDiagnostics);
                    await live.CloseConnectionAsync().ConfigureAwait(false);
                    lost = "the Claude CLI exited before its result";
                    break;
                }
                await CancelActiveTurnAsync(live, connection, normalizer).ConfigureAwait(false);
                cancelled = true;
            }

            var boundary = normalizer.LastCompactBoundary;
            if (boundary is null)
            {
                if (!normalizer.HasResult)
                    return Uncertain(live, reasonPrefix, lost ?? "cancelled before the CLI's result");
                if (cancelled)
                    ct.ThrowIfCancellationRequested(); // settled by its result without a boundary: nothing was compacted
                if (normalizer.Terminal is ProviderEvent.TurnFailed failedWithoutBoundary)
                    return new CompactionOutcome(CompactionOutcomeKind.Failed, 0, 0, null, null,
                        $"{reasonPrefix}: {failedWithoutBoundary.Message}");
                return new CompactionOutcome(CompactionOutcomeKind.Skipped, 0, 0, null, null,
                    $"{reasonPrefix}: no compact_boundary ({ClaudeSecretRedactor.Scrub(normalizer.ResultText ?? "no result text", 200)})");
            }

            // The boundary is on the transcript: the compaction happened, whatever ended the request afterwards.
            if (normalizer.HasResult && !cancelled && normalizer.Terminal is ProviderEvent.TurnFailed failed)
                return new CompactionOutcome(CompactionOutcomeKind.Failed, boundary.PreTokens ?? 0, boundary.PostTokens ?? 0,
                    null, null, $"{reasonPrefix}: {failed.Message}");
            string tokens = boundary.PostTokens is null ? "; post-compaction tokens not reported" : string.Empty;
            string ending = !normalizer.HasResult ? $"; the request then ended without a result ({lost ?? "cancelled"})"
                : cancelled ? "; the request was then interrupted"
                : string.Empty;
            return new CompactionOutcome(successKind, boundary.PreTokens ?? 0, boundary.PostTokens ?? 0, boundary.Ordinal, null,
                $"{reasonPrefix}: compact_boundary trigger={boundary.Trigger ?? "unknown"}{tokens}{ending}");
        }
        finally
        {
            live.EndTurn();
        }
    }

    /// <summary>
    /// <c>/compact</c> may have reached the CLI but no result proves what happened: the transcript may or may not be
    /// compacted, so the prompt cache is assumed cold and the outcome says so.
    /// </summary>
    private static CompactionOutcome Uncertain(ClaudeLiveSession live, string reasonPrefix, string why)
    {
        live.Cache.Invalidate();
        return new CompactionOutcome(CompactionOutcomeKind.Failed, 0, 0, null, null,
            $"{reasonPrefix}: uncertain: /compact was sent but no result arrived ({why}); the transcript may or may not be compacted.");
    }

    internal static CompactionOutcome TurnActiveOutcome() => new(CompactionOutcomeKind.Skipped, 0, 0, null, null,
        "turn-active: /compact is only sent on an idle turn.");

    /// <summary>
    /// Ensures a running CLI process with no stale frames. Returns an error message, or null. A session that is closed,
    /// retired or superseded is never relaunched.
    /// </summary>
    internal async Task<string?> PrepareConnectionAsync(ClaudeLiveSession live, CancellationToken ct)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            if (!IsCurrent(live))
                return $"Claude session '{live.NativeSessionId}' was closed or retired.";
            if (live.Connection is not { IsClosed: false } connection)
            {
                await live.CloseConnectionAsync().ConfigureAwait(false);
                live.UnsettledTurns = 0;
                try
                {
                    await StartConnectionAsync(live, ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    return $"Could not start the Claude CLI: {ex.GetType().Name}: {ClaudeSecretRedactor.Scrub(ex.Message, 200)}";
                }
                connection = live.Connection!;
            }

            if (live.UnsettledTurns > 0)
            {
                int pending = live.UnsettledTurns;
                live.UnsettledTurns = 0;
                if (!await DrainResultsAsync(connection, pending, _options.InterruptDrainTimeout).ConfigureAwait(false))
                {
                    // The abandoned turn never settled: replace the process rather than mix its output into this turn.
                    await live.CloseConnectionAsync().ConfigureAwait(false);
                    continue;
                }
            }

            while (connection.Frames.TryRead(out _))
            {
                // Discard frames that arrived between turns.
            }
            return null;
        }
        return "The Claude CLI did not settle an abandoned turn.";
    }

    private async Task StartConnectionAsync(ClaudeLiveSession live, CancellationToken ct)
    {
        var spec = BuildLaunchSpec(live.OpenRequest, live.NativeSessionId, live.HasTranscript, ClaudeStreamProcessRole.LiveSession);
        var transport = await _transportFactory.StartAsync(spec, ct).ConfigureAwait(false);
        var connection = CreateConnection(transport);
        if (!live.TrySetConnection(connection))
        {
            // Closed or retired while the CLI was starting: tear it down instead of leaving an orphan behind.
            await connection.DisposeAsync().ConfigureAwait(false);
            throw new InvalidOperationException($"Claude session '{live.NativeSessionId}' was closed while its CLI was starting.");
        }
    }

    private async Task<bool> AcquireTurnGateAsync(ClaudeLiveSession live, DeliveryMode delivery, CancellationToken ct)
    {
        if (live.TurnGate.Wait(0))
            return true;
        if (delivery != DeliveryMode.Interrupt)
            return false;
        if (live.IsTurnActive && live.Connection is { } connection)
        {
            live.RequestInterrupt();
            await connection.SendControlRequestAsync("interrupt", _options.ControlResponseTimeout, CancellationToken.None)
                .ConfigureAwait(false);
        }
        try
        {
            return await live.TurnGate.WaitAsync(_options.ControlResponseTimeout + _options.InterruptDrainTimeout, ct)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return false;
        }
    }

    /// <summary>
    /// Interrupts the running turn and drains it until the CLI's <c>result</c>. Frames are read while the interrupt's
    /// control response is pending, so a full frame buffer can never hold that response back. If the CLI rejects the
    /// interrupt, or does not settle within <see cref="ClaudeCodeProviderOptions.ControlResponseTimeout"/> plus
    /// <see cref="ClaudeCodeProviderOptions.InterruptDrainTimeout"/>, its process tree is torn down so nothing leaks.
    /// </summary>
    internal async Task<List<ProviderEvent>> CancelActiveTurnAsync(ClaudeLiveSession live, ClaudeStreamConnection connection,
        ClaudeTurnNormalizer normalizer)
    {
        var events = new List<ProviderEvent>();
        live.RequestInterrupt();
        var interrupt = connection.SendControlRequestAsync("interrupt", _options.ControlResponseTimeout, CancellationToken.None);
        using var drain = new CancellationTokenSource(_options.ControlResponseTimeout + _options.InterruptDrainTimeout);
        Task<ReadStep>? read = null;
        bool acknowledged = false;
        while (!normalizer.IsTerminal)
        {
            read ??= ReadStepAsync(connection.Frames, drain.Token).AsTask();
            if (!acknowledged && !read.IsCompleted)
            {
                await Task.WhenAny(read, interrupt).ConfigureAwait(false);
                if (!read.IsCompleted)
                {
                    if (!(await interrupt.ConfigureAwait(false)).Succeeded)
                        break;
                    acknowledged = true;
                    continue;
                }
            }
            var step = await read.ConfigureAwait(false);
            read = null;
            if (step.Kind != StepKind.Frame)
                break;
            normalizer.Process(step.Frame!, events);
        }
        if (read is not null)
        {
            await drain.CancelAsync().ConfigureAwait(false);
            await read.ConfigureAwait(false);
        }

        if (!normalizer.IsTerminal)
        {
            await live.CloseConnectionAsync().ConfigureAwait(false);
            live.UnsettledTurns = 0;
            events.Add(normalizer.InterruptedWithoutResult());
        }
        else
        {
            // Consume the acknowledgement (bounded by its own timeout) so it never surfaces in the next turn.
            await interrupt.ConfigureAwait(false);
        }
        return events;
    }

    /// <summary>
    /// The consumer stopped enumerating before the turn's result: interrupt it, and let the next turn drain it before
    /// writing anything. The interrupt is only written here; its answer is drained with the result.
    /// </summary>
    private async Task AbandonTurnAsync(ClaudeLiveSession live, ClaudeStreamConnection? connection)
    {
        if (connection is null || connection.IsClosed || !ReferenceEquals(connection, live.Connection))
            return;
        live.UnsettledTurns++;
        live.RequestInterrupt();
        await connection.SendControlRequestAsync("interrupt", _options.ControlResponseTimeout, CancellationToken.None,
            awaitResponse: false).ConfigureAwait(false);
    }

    private static async Task<bool> DrainResultsAsync(ClaudeStreamConnection connection, int results, TimeSpan timeout)
    {
        using var cts = new CancellationTokenSource(timeout);
        int seen = 0;
        while (seen < results)
        {
            var step = await ReadStepAsync(connection.Frames, cts.Token).ConfigureAwait(false);
            if (step.Kind != StepKind.Frame)
                return false;
            if (step.Frame!.Kind == ClaudeFrameKind.Json && step.Frame.Type == "result")
                seen++;
        }
        return true;
    }

    private enum SendKind
    {
        /// <summary>The frame was written whole.</summary>
        Sent,

        /// <summary>The caller cancelled before the write began: nothing reached the CLI.</summary>
        CancelledBeforeWrite,

        /// <summary>The caller cancelled while the write was in flight; the turn was interrupted and settled.</summary>
        CancelledDuringWrite,

        /// <summary>The write failed; the process was torn down because a partial frame may be on its stdin.</summary>
        Failed,
    }

    private sealed record SendOutcome(SendKind Kind, string? Error = null, List<ProviderEvent>? Events = null);

    /// <summary>
    /// Writes a turn's user frame. The caller's token never reaches the pipe, so the frame is written whole or not at
    /// all. A cancellation that arrives while the write is in flight is supervised like a cancelled turn (interrupt and
    /// drain, or teardown), so a prompt that reached the CLI can never answer into the next turn.
    /// </summary>
    private async Task<SendOutcome> SendTurnFrameAsync(ClaudeLiveSession live, ClaudeStreamConnection connection,
        ClaudeTurnNormalizer normalizer, string line, CancellationToken ct)
    {
        if (ct.IsCancellationRequested)
            return new SendOutcome(SendKind.CancelledBeforeWrite);
        Task send;
        try
        {
            send = connection.SendAsync(line, CancellationToken.None).AsTask();
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
            return await FailWriteAsync(live, ex).ConfigureAwait(false);
        }

        try
        {
            await send.WaitAsync(ct).ConfigureAwait(false);
            return new SendOutcome(SendKind.Sent);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested && !send.IsFaulted && !send.IsCanceled)
        {
            ObserveFault(send);
            var events = await CancelActiveTurnAsync(live, connection, normalizer).ConfigureAwait(false);
            return new SendOutcome(SendKind.CancelledDuringWrite, null, events);
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException or OperationCanceledException)
        {
            return await FailWriteAsync(live, send.Exception?.InnerException ?? ex).ConfigureAwait(false);
        }
    }

    private static async Task<SendOutcome> FailWriteAsync(ClaudeLiveSession live, Exception ex)
    {
        await live.CloseConnectionAsync().ConfigureAwait(false);
        live.UnsettledTurns = 0;
        return new SendOutcome(SendKind.Failed, $"Could not write to the Claude CLI: {ex.GetType().Name}.");
    }

    private static void ObserveFault(Task task) => _ = task.ContinueWith(static t => _ = t.Exception, CancellationToken.None,
        TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);

    private enum StepKind
    {
        Frame,
        Eof,
        Cancelled,
    }

    private readonly record struct ReadStep(StepKind Kind, ClaudeStreamFrame? Frame);

    private static async ValueTask<ReadStep> ReadStepAsync(ChannelReader<ClaudeStreamFrame> reader, CancellationToken ct)
    {
        try
        {
            while (await reader.WaitToReadAsync(ct).ConfigureAwait(false))
                if (reader.TryRead(out var frame))
                    return new ReadStep(StepKind.Frame, frame);
            return new ReadStep(StepKind.Eof, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return new ReadStep(StepKind.Cancelled, null);
        }
    }

    private string ResolveWorkingDirectory(string? candidate)
    {
        if (!string.IsNullOrWhiteSpace(candidate))
            return ClaudeArgumentGuard.RequireSafePath(candidate, nameof(candidate));
        return _options.DefaultWorkingDirectory is { } fallback
            ? ClaudeArgumentGuard.RequireSafePath(fallback, nameof(_options.DefaultWorkingDirectory))
            : Directory.GetCurrentDirectory();
    }
}
