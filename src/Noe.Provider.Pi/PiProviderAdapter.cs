using System.Collections.Concurrent;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Pi.Compaction;
using Noe.Provider.Pi.Mcp;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi;

/// <summary>
/// Direct LF-delimited JSON-RPC adapter for the Pi harness (<see cref="HarnessParity.Pi"/>, packet E08).
/// Probes CLI version and capabilities truthfully, isolates per-instance environments, bridges MCP
/// extensions without plaintext secrets, and coordinates helper-driven + live extension compaction.
/// </summary>
public sealed partial class PiProviderAdapter : INoeProviderAdapter, IAsyncDisposable
{
    public const string MinimumSupportedVersion = "1.0.0";
    public const string SteeringMinimumVersion = "1.2.0";
    public const string ForkAndPreparedCompactionMinimumVersion = "1.3.0";

    private readonly PiProviderOptions _options;
    private readonly IPiRpcTransportFactory _transportFactory;
    private readonly IPiCliVersionRunner _versionRunner;
    private readonly TimeProvider _timeProvider;
    private readonly IReadOnlyDictionary<string, string>? _hostEnvironment;
    private readonly PiPreparedCompactionSupport _preparedCompactionSupport;
    private readonly ConcurrentDictionary<ProviderThreadId, PiLiveSession> _sessions = new();
    private ProviderGeneration _generation = ProviderGeneration.Pi("0.0.0-unprobed");
    private ProviderCapabilities _capabilities = ProviderCapabilities.None;

    public PiProviderAdapter(
        PiProviderOptions options,
        IPiRpcTransportFactory? transportFactory = null,
        IPiCliVersionRunner? versionRunner = null,
        TimeProvider? timeProvider = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _transportFactory = transportFactory ?? new ProcessPiRpcTransportFactory(timeProvider);
        _versionRunner = versionRunner ?? new ProcessPiCliVersionRunner();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _hostEnvironment = hostEnvironment;
        _preparedCompactionSupport = new PiPreparedCompactionSupport(this);
    }

    public ProviderInstanceId InstanceId => _options.InstanceId;

    public ProviderGeneration Generation => _generation;

    public ProviderCapabilities Capabilities => _capabilities;

    /// <summary>
    /// Non-null only when <see cref="ProbeAsync"/> proved <see cref="ProviderCapabilities.PreparedCompaction"/>.
    /// </summary>
    public IPreparedCompactionSupport? PreparedCompaction =>
        _capabilities.HasFlag(ProviderCapabilities.PreparedCompaction) ? _preparedCompactionSupport : null;

    internal PiProviderOptions Options => _options;
    internal IPiRpcTransportFactory TransportFactory => _transportFactory;
    internal TimeProvider TimeProvider => _timeProvider;

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        var probedAt = _timeProvider.GetUtcNow();
        var diagnostics = new List<string>();
        var workingDir = ResolveWorkingDirectory(_options.DefaultWorkingDirectory);
        var isolatedEnv = PiEnvironmentBuilder.BuildIsolatedEnvironment(
            _options.InstanceId,
            _options.InstanceStateDirectory,
            explicitOverrides: _options.EnvironmentOverrides,
            hostEnvironment: _hostEnvironment);

        PiVersionCommandResult versionResult;
        try
        {
            versionResult = await _versionRunner
                .GetVersionAsync(_options.BinaryPath, workingDir, isolatedEnv, ct)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add($"Failed to invoke Pi CLI: {ex.GetType().Name}");
            return new ProbeResult(InstanceId, ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        if (!versionResult.Succeeded)
        {
            _capabilities = ProviderCapabilities.None;
            var stderr = versionResult.StandardError ?? string.Empty;
            if (stderr.Contains("unauthorized", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("authentication", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("api key", StringComparison.OrdinalIgnoreCase))
            {
                diagnostics.Add("Pi CLI reported an authentication error during probe.");
                return new ProbeResult(InstanceId, ProbeStatus.Unauthenticated, null, ProviderCapabilities.None, probedAt, diagnostics);
            }

            diagnostics.Add($"Pi CLI version check exited with code {versionResult.ExitCode}.");
            return new ProbeResult(InstanceId, ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        if (!TryExtractSemanticVersion(versionResult.StandardOutput, out var versionString))
        {
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add("Pi CLI --version output did not contain a valid semantic version.");
            return new ProbeResult(InstanceId, ProbeStatus.NotThisProvider, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        var generation = ProviderGeneration.Pi(versionString);
        if (!generation.IsAtLeast(MinimumSupportedVersion))
        {
            _generation = generation;
            _capabilities = ProviderCapabilities.None;
            diagnostics.Add($"Pi version '{versionString}' is below minimum supported RPC version '{MinimumSupportedVersion}'.");
            return new ProbeResult(InstanceId, ProbeStatus.UnsupportedVersion, generation, ProviderCapabilities.None, probedAt, diagnostics);
        }

        var capabilities =
            ProviderCapabilities.Streaming
            | ProviderCapabilities.Interrupt
            | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.Compact
            | ProviderCapabilities.ResumeBySessionId
            | ProviderCapabilities.CacheTelemetry;

        if (generation.IsAtLeast(SteeringMinimumVersion))
        {
            capabilities |= ProviderCapabilities.Steer | ProviderCapabilities.QueuedDelivery;
            if (_options.EnableMcpExtension)
            {
                capabilities |= ProviderCapabilities.Mcp;
            }
        }

        if (generation.IsAtLeast(ForkAndPreparedCompactionMinimumVersion))
        {
            capabilities |= ProviderCapabilities.Fork;
            if (_options.EnableLiveCompactionExtension)
            {
                capabilities |= ProviderCapabilities.PreparedCompaction;
            }
        }

        _generation = generation;
        _capabilities = capabilities;
        diagnostics.Add($"Probed Pi direct RPC {versionString}.");

        return new ProbeResult(InstanceId, ProbeStatus.Ready, generation, capabilities, probedAt, diagnostics);
    }

    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        var workingDir = ResolveWorkingDirectory(request.WorkspacePath);
        var mcpConfig = _options.EnableMcpExtension
            ? PiMcpExtensionConfig.FromOpenSessionRequest(request)
            : null;

        var envOverrides = new Dictionary<string, string>(StringComparer.Ordinal);
        if (_options.EnvironmentOverrides is not null)
        {
            foreach (var (key, value) in _options.EnvironmentOverrides)
            {
                envOverrides[key] = value;
            }
        }

        if (mcpConfig is not null)
        {
            foreach (var (key, value) in mcpConfig.ToEnvironmentVariables())
            {
                envOverrides[key] = value;
            }
        }

        var isolatedEnv = PiEnvironmentBuilder.BuildIsolatedEnvironment(
            _options.InstanceId,
            _options.InstanceStateDirectory,
            grantRef: request.GrantRef,
            environmentRef: request.EnvironmentRef,
            explicitOverrides: envOverrides,
            hostEnvironment: _hostEnvironment);

        var args = new List<string> { "--mode", "rpc" };
        if (!string.IsNullOrWhiteSpace(request.ResumeToken))
        {
            args.Add("--session");
            args.Add(PiArgumentGuard.RequireSafePath(request.ResumeToken, nameof(request.ResumeToken)));
        }

        if (mcpConfig is not null && !string.IsNullOrWhiteSpace(_options.ExtensionPath))
        {
            args.AddRange(mcpConfig.ToExtensionArguments(_options.ExtensionPath));
        }

        foreach (var extra in _options.AdditionalArguments)
        {
            args.Add(PiArgumentGuard.RequireSafeToken(extra, nameof(_options.AdditionalArguments)));
        }

        var launchSpec = new PiRpcLaunchSpec(
            Role: PiRpcProcessRole.LiveSession,
            BinaryPath: _options.BinaryPath,
            Arguments: args,
            WorkingDirectory: workingDir,
            Environment: isolatedEnv,
            ShutdownGracePeriod: _options.ShutdownGracePeriod,
            RequestIdPrefix: _options.RequestIdPrefix);

        var transport = await _transportFactory.StartAsync(launchSpec, ct).ConfigureAwait(false);
        PiLiveSession? liveSession = null;
        PiRpcConnection? connection = null;
        var earlyEvents = new List<(PiRpcFrame Frame, DateTimeOffset ObservedAt)>();
        var earlyLock = new Lock();

        try
        {
            PiSessionState? initialState = null;
            connection = new PiRpcConnection(
                transport,
                _options.RpcResponseTimeout,
                _timeProvider,
                frame =>
                {
                    var now = _timeProvider.GetUtcNow();
                    PiLiveSession? target;
                    lock (earlyLock)
                    {
                        target = liveSession;
                        if (target is null)
                        {
                            earlyEvents.Add((frame, now));
                            return;
                        }
                    }

                    target.HandleInboundEvent(frame, now);
                });

            if (_options.QueryStateOnOpen)
            {
                var reqId = connection.NextRequestId();
                var stateResp = await connection
                    .SendCommandAsync(reqId, PiRpcJson.SerializeGetState(reqId), ct)
                    .ConfigureAwait(false);

                if (stateResp.Success != true || !stateResp.Root.TryGetProperty("data", out var stateData))
                {
                    throw new PiRpcCommandException("get_state", stateResp.Error ?? "Failed to read initial Pi session state.");
                }

                initialState = PiRpcJson.ParseSessionState(stateData);
            }

            var nativeId = !string.IsNullOrWhiteSpace(initialState?.SessionId)
                ? new ProviderThreadId(initialState.SessionId)
                : ProviderThreadId.New();

            var sessionFile = initialState?.SessionFile ?? request.ResumeToken;
            var providerSession = new ProviderSession(
                InstanceId: InstanceId,
                Generation: _generation,
                ThreadId: request.ThreadId,
                OwnerEpoch: request.OwnerEpoch,
                NativeSessionId: nativeId,
                ResumeToken: sessionFile,
                OpenedAt: _timeProvider.GetUtcNow());

            var supportsSteering = _capabilities.HasFlag(ProviderCapabilities.Steer)
                || !string.IsNullOrWhiteSpace(initialState?.SteeringMode);

            var created = new PiLiveSession(
                providerSession,
                request,
                connection,
                initialState,
                sessionFile,
                supportsSteering);

            List<(PiRpcFrame Frame, DateTimeOffset ObservedAt)> replay;
            lock (earlyLock)
            {
                liveSession = created;
                replay = [.. earlyEvents];
                earlyEvents.Clear();
            }

            foreach (var (frame, observedAt) in replay)
            {
                created.HandleInboundEvent(frame, observedAt);
            }

            _sessions[nativeId] = created;
            return providerSession;
        }
        catch
        {
            if (connection is not null)
            {
                await connection.DisposeAsync().ConfigureAwait(false);
            }
            else
            {
                await transport.DisposeAsync().ConfigureAwait(false);
            }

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

        if (!TryGetFencedLiveSession(session, out var liveSession, out var fencingError))
        {
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Protocol,
                fencingError!.Message,
                Retryable: false)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = 1,
                OccurredAt = _timeProvider.GetUtcNow(),
            };
            yield break;
        }

        long sequence = 0;
        long NextSeq() => ++sequence;

        using var eventSub = liveSession.Connection.SubscribeEvents();

        if (turn.Delivery == DeliveryMode.Interrupt && liveSession.IsStreaming)
        {
            await InterruptAsync(session, ct).ConfigureAwait(false);
        }

        var streamingBehavior = MapStreamingBehavior(turn.Delivery);
        var promptReqId = liveSession.Connection.NextRequestId();

        PiRpcFrame? promptResponse = null;
        ProviderEvent? preLoopTerminalEvent = null;

        try
        {
            promptResponse = await liveSession.Connection
                .SendCommandAsync(
                    promptReqId,
                    PiRpcJson.SerializePrompt(promptReqId, turn.Prompt, streamingBehavior),
                    ct)
                .ConfigureAwait(false);
        }
        catch (PiProtocolException ex)
        {
            preLoopTerminalEvent = new ProviderEvent.TurnFailed(ProviderFailureKind.Protocol, ex.Message, Retryable: false)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = NextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            preLoopTerminalEvent = new ProviderEvent.TurnCompleted(TokenUsage.Zero, TurnStopReason.Interrupted)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = NextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }
        catch (Exception ex)
        {
            preLoopTerminalEvent = new ProviderEvent.TurnFailed(ProviderFailureKind.Transport, ex.Message, Retryable: true)
            {
                InstanceId = InstanceId,
                ThreadId = session.ThreadId,
                OwnerEpoch = session.OwnerEpoch,
                RunId = turn.RunId,
                Sequence = NextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }

        if (preLoopTerminalEvent is not null)
        {
            yield return preLoopTerminalEvent;
            yield break;
        }

        if (promptResponse!.Success != true)
        {
            var errText = promptResponse.Error ?? "Pi rejected prompt command.";
            var (kind, retryable) = ClassifyCommandError(errText);
            yield return new ProviderEvent.TurnFailed(kind, errText, retryable)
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

        liveSession.SetStreaming(true);
        var lastUsage = TokenUsage.Zero;
        string? lastStopReason = null;
        var turnCompleted = false;
        var abortSentOnCancel = false;
        var currentAssistantMessageId = (string?)null;

        try
        {
            while (true)
            {
                PiRpcFrame? frame = null;
                ProviderEvent? loopTerminalEvent = null;
                var readerFinished = false;

                try
                {
                    if (!await eventSub.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
                    {
                        readerFinished = true;
                    }
                    else if (!eventSub.Reader.TryRead(out frame))
                    {
                        continue;
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    if (!abortSentOnCancel)
                    {
                        abortSentOnCancel = true;
                        await TryAbortDuringCancellationAsync(liveSession).ConfigureAwait(false);
                    }

                    // Drain briefly for agent_settled so interruption completes cleanly.
                    using var drainCts = new CancellationTokenSource(TimeSpan.FromSeconds(2), _timeProvider);
                    _ = await DrainUntilSettledAsync(eventSub.Reader, drainCts.Token).ConfigureAwait(false);
                    loopTerminalEvent = new ProviderEvent.TurnCompleted(lastUsage, TurnStopReason.Interrupted)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = NextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                }
                catch (PiProtocolException ex)
                {
                    loopTerminalEvent = new ProviderEvent.TurnFailed(ProviderFailureKind.Protocol, ex.Message, Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = NextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                }

                if (loopTerminalEvent is not null)
                {
                    yield return loopTerminalEvent;
                    turnCompleted = true;
                    yield break;
                }

                if (readerFinished || frame is null)
                {
                    break;
                }

                switch (frame.Type)
                {
                    case "agent_start":
                        liveSession.SetStreaming(true);
                        break;

                    case "message_start":
                        if (frame.Root.TryGetProperty("message", out var startMsg) && startMsg.ValueKind == JsonValueKind.Object)
                        {
                            var role = PiRpcJson.TryGetString(startMsg, "role");
                            if (string.Equals(role, "assistant", StringComparison.Ordinal))
                            {
                                currentAssistantMessageId = PiRpcJson.TryGetString(startMsg, "id");
                            }
                        }

                        break;

                    case "message_update":
                        if (frame.Root.TryGetProperty("assistantMessageEvent", out var ame) && ame.ValueKind == JsonValueKind.Object)
                        {
                            var evType = PiRpcJson.TryGetString(ame, "type");
                            var delta = PiRpcJson.TryGetString(ame, "delta");
                            if (string.Equals(evType, "thinking_delta", StringComparison.Ordinal) && delta is not null)
                            {
                                yield return new ProviderEvent.ReasoningDelta(delta)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = NextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                            else if (string.Equals(evType, "text_delta", StringComparison.Ordinal) && delta is not null)
                            {
                                yield return new ProviderEvent.TextDelta(delta, currentAssistantMessageId)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = NextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                        }

                        break;

                    case "tool_execution_start":
                    {
                        var toolCallId = PiRpcJson.TryGetString(frame.Root, "toolCallId") ?? string.Empty;
                        var toolName = PiRpcJson.TryGetString(frame.Root, "toolName") ?? string.Empty;
                        string? argsJson = frame.Root.TryGetProperty("args", out var argsEl) && argsEl.ValueKind != JsonValueKind.Null
                            ? argsEl.GetRawText()
                            : null;
                        var parentId = PiRpcJson.TryGetString(frame.Root, "parentToolCallId");

                        yield return new ProviderEvent.ToolCallStarted(toolCallId, toolName, argsJson, parentId)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = NextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        break;
                    }

                    case "tool_execution_update":
                        // Partial tool output is observed; final completion arrives on tool_execution_end.
                        break;

                    case "tool_execution_end":
                    {
                        var toolCallId = PiRpcJson.TryGetString(frame.Root, "toolCallId") ?? string.Empty;
                        var isError = PiRpcJson.TryGetBool(frame.Root, "isError") ?? false;
                        string? resultSummary = frame.Root.TryGetProperty("result", out var resEl) && resEl.ValueKind != JsonValueKind.Null
                            ? PiRpcJson.ExtractContentTextSummary(resEl)
                            : null;

                        yield return new ProviderEvent.ToolCallCompleted(
                            toolCallId,
                            isError ? ToolCallOutcome.Failed : ToolCallOutcome.Succeeded,
                            resultSummary)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = NextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        break;
                    }

                    case "message_end":
                        liveSession.IncrementCursor();
                        if (frame.Root.TryGetProperty("message", out var endMsg)
                            && endMsg.ValueKind == JsonValueKind.Object
                            && string.Equals(PiRpcJson.TryGetString(endMsg, "role"), "assistant", StringComparison.Ordinal))
                        {
                            lastStopReason = PiRpcJson.TryGetString(endMsg, "stopReason");
                            if (endMsg.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
                            {
                                lastUsage = PiRpcJson.ParseUsage(usageEl);
                                var totalTokens = PiRpcJson.TryGetInt64(usageEl, "totalTokens") ?? lastUsage.Total;
                                yield return new ProviderEvent.UsageUpdated(
                                    lastUsage,
                                    UsedContextTokens: totalTokens,
                                    ContextWindowTokens: liveSession.ContextWindowTokens)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = NextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                        }

                        break;

                    case "compaction_start":
                    {
                        var reason = PiRpcJson.TryGetString(frame.Root, "reason");
                        var trigger = MapCompactionTrigger(reason);
                        yield return new ProviderEvent.CompactionTriggered(
                            CompactionMode.Native,
                            trigger,
                            liveSession.LatestCompactionPoint?.Tokens)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = NextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        break;
                    }

                    case "agent_end":
                        break;

                    case "agent_settled":
                    {
                        var aborted = PiRpcJson.TryGetBool(frame.Root, "aborted") ?? false;
                        var stopReason = aborted
                            ? TurnStopReason.Interrupted
                            : MapStopReason(lastStopReason);
                        yield return new ProviderEvent.TurnCompleted(lastUsage, stopReason)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = NextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        turnCompleted = true;
                        yield break;
                    }
                }
            }

            if (!turnCompleted)
            {
                if (liveSession.Connection.Fault is { } fault)
                {
                    yield return new ProviderEvent.TurnFailed(ProviderFailureKind.Protocol, fault.Message, Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = NextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                }
                else
                {
                    yield return new ProviderEvent.TurnFailed(
                        ProviderFailureKind.Transport,
                        "Pi RPC stream closed before emitting agent_settled.",
                        Retryable: true)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = NextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                }
            }
        }
        finally
        {
            liveSession.SetStreaming(false);
        }
    }

    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ct.ThrowIfCancellationRequested();

        if (!_capabilities.HasFlag(ProviderCapabilities.Steer))
        {
            throw new NotSupportedException(
                $"Pi generation '{_generation.Version}' does not support live steering (requires >= {SteeringMinimumVersion}).");
        }

        var liveSession = RequireFencedLiveSession(session);
        if (!liveSession.SupportsSteering)
        {
            throw new NotSupportedException("Active Pi session does not advertise steering support.");
        }

        var behavior = MapStreamingBehavior(steer.Delivery);
        var reqId = liveSession.Connection.NextRequestId();
        var response = await liveSession.Connection
            .SendCommandAsync(reqId, PiRpcJson.SerializePrompt(reqId, steer.Message, behavior), ct)
            .ConfigureAwait(false);

        if (response.Success != true)
        {
            var err = response.Error ?? "Pi rejected steer prompt.";
            throw new PiRpcCommandException("prompt", err, IsCompactionInProgressError(err));
        }
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ct.ThrowIfCancellationRequested();

        var liveSession = RequireFencedLiveSession(session);
        var reqId = liveSession.Connection.NextRequestId();
        var response = await liveSession.Connection
            .SendCommandAsync(reqId, PiRpcJson.SerializeAbort(reqId), ct)
            .ConfigureAwait(false);

        if (response.Success != true)
        {
            throw new PiRpcCommandException("abort", response.Error ?? "Pi abort command failed.");
        }
    }

    public async Task<CompactionOutcome> CompactAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        var liveSession = RequireFencedLiveSession(session);

        // Prevent overlapping live or prepared compactions.
        if (!liveSession.TryEnterCompaction())
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: liveSession.LatestCompactionPoint?.Tokens ?? 0,
                TokensAfter: liveSession.LatestCompactionPoint?.Tokens ?? 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Compaction already in progress on this Pi session.");
        }

        try
        {
            using var eventSub = liveSession.Connection.SubscribeEvents();
            var reqId = liveSession.Connection.NextRequestId();
            var response = await liveSession.Connection
                .SendCommandAsync(reqId, PiRpcJson.SerializeCompact(reqId), ct)
                .ConfigureAwait(false);

            if (response.Success != true)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: liveSession.LatestCompactionPoint?.Tokens ?? 0,
                    TokensAfter: liveSession.LatestCompactionPoint?.Tokens ?? 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: response.Error ?? "Pi compact command failed.");
            }

            PiCompactionEndEvent? endEvent = null;
            await foreach (var frame in eventSub.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                if (string.Equals(frame.Type, "compaction_end", StringComparison.Ordinal))
                {
                    endEvent = PiRpcJson.ParseCompactionEnd(frame.Root);
                    break;
                }
            }

            if (endEvent is null)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Pi RPC stream closed before emitting compaction_end.");
            }

            if (endEvent.Aborted)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: endEvent.TokensBefore,
                    TokensAfter: endEvent.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Pi compaction was aborted.");
            }

            liveSession.AdvanceCompactionEpoch();

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                TokensBefore: endEvent.TokensBefore,
                TokensAfter: endEvent.EstimatedTokensAfter,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: endEvent.Summary);
        }
        finally
        {
            liveSession.ExitCompaction();
        }
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (!_capabilities.HasFlag(ProviderCapabilities.Fork))
        {
            throw new NotSupportedException(
                $"Pi generation '{_generation.Version}' does not support session forking (requires >= {ForkAndPreparedCompactionMinimumVersion}).");
        }

        var liveSession = RequireFencedLiveSession(session);
        if (request.RequireSettled && (liveSession.IsStreaming || liveSession.IsCompacting))
        {
            throw new InvalidOperationException("Cannot fork Pi session while streaming or compacting when RequireSettled=true.");
        }

        var reqId = liveSession.Connection.NextRequestId();
        var response = await liveSession.Connection
            .SendCommandAsync(reqId, PiRpcJson.SerializeFork(reqId, request.AtMessageId), ct)
            .ConfigureAwait(false);

        if (response.Success != true)
        {
            var err = response.Error ?? "Pi fork command failed.";
            if (err.Contains("unknown command", StringComparison.OrdinalIgnoreCase)
                || err.Contains("not supported", StringComparison.OrdinalIgnoreCase))
            {
                throw new NotSupportedException($"Pi RPC server does not support fork: {err}");
            }

            throw new PiRpcCommandException("fork", err);
        }

        string? forkedSessionId = null;
        string? forkedSessionFile = null;
        if (response.Root.TryGetProperty("data", out var dataEl) && dataEl.ValueKind == JsonValueKind.Object)
        {
            forkedSessionId = PiRpcJson.TryGetString(dataEl, "sessionId");
            forkedSessionFile = PiRpcJson.TryGetString(dataEl, "sessionFile");
        }

        var newSessionId = !string.IsNullOrWhiteSpace(forkedSessionId)
            ? new ProviderThreadId(forkedSessionId)
            : ProviderThreadId.New();

        return new ForkOutcome(
            ForkedSessionId: newSessionId,
            TargetThreadId: request.TargetThreadId,
            ForkedAtCursor: request.AtCursor ?? liveSession.CurrentCursor,
            ResumeToken: forkedSessionFile);
    }

    /// <summary>
    /// Enables live compaction-point status reporting on an open Pi session by sending
    /// <c>/t3-compaction-point</c> and verifying <c>disposition=handled</c> acknowledgement.
    /// </summary>
    public async Task EnableCompactionPointAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ct.ThrowIfCancellationRequested();

        var liveSession = RequireFencedLiveSession(session);
        var reqId = liveSession.Connection.NextRequestId();
        var response = await liveSession.Connection
            .SendCommandAsync(reqId, PiRpcJson.SerializePrompt(reqId, "/t3-compaction-point", streamingBehavior: null), ct)
            .ConfigureAwait(false);

        if (!PiPreparedCompactionSupport.IsExtensionHandledResponse(response))
        {
            throw new PiRpcCommandException(
                "prompt",
                response.Error ?? "Pi live extension did not acknowledge /t3-compaction-point with disposition=handled.");
        }
    }

    /// <summary>Gets the latest observed compaction-point status for <paramref name="session"/>, if reported.</summary>
    public PiCompactionPointStatus? GetCompactionPointStatus(ProviderSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        return TryGetFencedLiveSession(session, out var liveSession, out _)
            ? liveSession.LatestCompactionPoint
            : null;
    }

    /// <summary>Waits until a <c>t3-compaction-point</c> status update is observed on <paramref name="session"/>.</summary>
    public Task<PiCompactionPointStatus> WaitForCompactionPointAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        var liveSession = RequireFencedLiveSession(session);
        return liveSession.WaitForCompactionPointAsync(ct);
    }

    /// <summary>Updates the tracked native session file path for an already-open session (used when attached without initial get_state).</summary>
    public void UpdateSessionMetadata(ProviderSession session, string? sessionFile, string? qualifiedModel = null)
    {
        ArgumentNullException.ThrowIfNull(session);
        var liveSession = RequireFencedLiveSession(session);
        liveSession.UpdateMetadata(sessionFile, qualifiedModel);
    }

    /// <summary>Closes a single open session and shuts down its Pi RPC transport cleanly.</summary>
    public async Task CloseSessionAsync(ProviderSession session, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (_sessions.TryRemove(session.NativeSessionId, out var liveSession))
        {
            await liveSession.DisposeAsync().ConfigureAwait(false);
        }
    }

    public async ValueTask DisposeAsync()
    {
        var sessions = _sessions.Values.ToArray();
        _sessions.Clear();
        foreach (var liveSession in sessions)
        {
            await liveSession.DisposeAsync().ConfigureAwait(false);
        }
    }

    internal bool TryGetLiveSessionById(ProviderThreadId nativeSessionId, [NotNullWhen(true)] out PiLiveSession? liveSession) =>
        _sessions.TryGetValue(nativeSessionId, out liveSession);

    internal bool TryGetFencedLiveSession(
        ProviderSession session,
        [NotNullWhen(true)] out PiLiveSession? liveSession,
        out NoeError? error)
    {
        if (!_sessions.TryGetValue(session.NativeSessionId, out liveSession))
        {
            error = new NoeError(NoeErrorCode.NotFound, $"Pi session '{session.NativeSessionId}' is not open.");
            return false;
        }

        if (liveSession.Session.ThreadId != session.ThreadId || liveSession.Session.OwnerEpoch != session.OwnerEpoch)
        {
            liveSession = null;
            error = new NoeError(
                NoeErrorCode.StaleEpoch,
                $"OwnerEpochMismatch: session '{session.NativeSessionId}' does not match ({session.ThreadId}, epoch {session.OwnerEpoch}).");
            return false;
        }

        error = null;
        return true;
    }

    internal PiRpcLaunchSpec BuildHelperLaunchSpec(PiLiveSession liveSession)
    {
        var workingDir = ResolveWorkingDirectory(liveSession.OpenRequest.WorkspacePath);
        var isolatedEnv = PiEnvironmentBuilder.BuildIsolatedEnvironment(
            _options.InstanceId,
            _options.InstanceStateDirectory,
            grantRef: liveSession.OpenRequest.GrantRef,
            environmentRef: liveSession.OpenRequest.EnvironmentRef,
            explicitOverrides: _options.EnvironmentOverrides,
            hostEnvironment: _hostEnvironment);

        var args = new List<string> { "--mode", "rpc", "--fork" };
        if (!string.IsNullOrWhiteSpace(liveSession.SessionFile))
        {
            args.Add("--session");
            args.Add(PiArgumentGuard.RequireSafePath(liveSession.SessionFile, nameof(liveSession.SessionFile)));
        }

        return new PiRpcLaunchSpec(
            Role: PiRpcProcessRole.CompactionHelper,
            BinaryPath: _options.BinaryPath,
            Arguments: args,
            WorkingDirectory: workingDir,
            Environment: isolatedEnv,
            ShutdownGracePeriod: _options.ShutdownGracePeriod,
            RequestIdPrefix: _options.HelperRequestIdPrefix);
    }

    private PiLiveSession RequireFencedLiveSession(ProviderSession session)
    {
        if (!TryGetFencedLiveSession(session, out var liveSession, out var error))
        {
            throw new InvalidOperationException(error!.Message);
        }

        return liveSession;
    }

    private string ResolveWorkingDirectory(string? candidate)
    {
        if (!string.IsNullOrWhiteSpace(candidate))
        {
            return PiArgumentGuard.RequireSafePath(candidate, nameof(candidate));
        }

        return !string.IsNullOrWhiteSpace(_options.DefaultWorkingDirectory)
            ? PiArgumentGuard.RequireSafePath(_options.DefaultWorkingDirectory, nameof(_options.DefaultWorkingDirectory))
            : Directory.GetCurrentDirectory();
    }

    private async Task TryAbortDuringCancellationAsync(PiLiveSession liveSession)
    {
        try
        {
            using var abortCts = new CancellationTokenSource(TimeSpan.FromSeconds(2), _timeProvider);
            var reqId = liveSession.Connection.NextRequestId();
            await liveSession.Connection
                .SendCommandAsync(reqId, PiRpcJson.SerializeAbort(reqId), abortCts.Token)
                .ConfigureAwait(false);
        }
        catch
        {
            // Best-effort abort during cancellation.
        }
    }

    private static async Task<bool> DrainUntilSettledAsync(
        System.Threading.Channels.ChannelReader<PiRpcFrame> reader,
        CancellationToken ct)
    {
        try
        {
            await foreach (var frame in reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                if (string.Equals(frame.Type, "agent_settled", StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (PiProtocolException)
        {
        }

        return false;
    }

    private static string MapStreamingBehavior(DeliveryMode delivery) => delivery switch
    {
        DeliveryMode.Steer => "steer",
        DeliveryMode.Queue => "followUp",
        DeliveryMode.Interrupt => "steer",
        _ => "steer",
    };

    private static TurnStopReason MapStopReason(string? stopReason) => stopReason switch
    {
        "max_tokens" or "length" => TurnStopReason.MaxTokens,
        "aborted" or "interrupted" or "cancelled" => TurnStopReason.Interrupted,
        "steered" => TurnStopReason.Steered,
        "tool_limit" => TurnStopReason.ToolLimit,
        "budget_exhausted" => TurnStopReason.BudgetExhausted,
        _ => TurnStopReason.EndTurn,
    };

    private static CompactionTrigger MapCompactionTrigger(string? reason) => reason switch
    {
        "threshold" => CompactionTrigger.Threshold,
        "idle" => CompactionTrigger.Idle,
        "overflow" => CompactionTrigger.Overflow,
        "manual" => CompactionTrigger.Manual,
        _ => CompactionTrigger.Manual,
    };

    private static (ProviderFailureKind Kind, bool Retryable) ClassifyCommandError(string errorText)
    {
        if (IsCompactionInProgressError(errorText))
        {
            return (ProviderFailureKind.Protocol, true);
        }

        if (errorText.Contains("rate limit", StringComparison.OrdinalIgnoreCase)
            || errorText.Contains("429", StringComparison.OrdinalIgnoreCase))
        {
            return (ProviderFailureKind.RateLimited, true);
        }

        if (errorText.Contains("overloaded", StringComparison.OrdinalIgnoreCase))
        {
            return (ProviderFailureKind.Overloaded, true);
        }

        if (errorText.Contains("unauthorized", StringComparison.OrdinalIgnoreCase)
            || errorText.Contains("authentication", StringComparison.OrdinalIgnoreCase))
        {
            return (ProviderFailureKind.Authentication, false);
        }

        if (errorText.Contains("context", StringComparison.OrdinalIgnoreCase)
            && errorText.Contains("overflow", StringComparison.OrdinalIgnoreCase))
        {
            return (ProviderFailureKind.ContextOverflow, false);
        }

        return (ProviderFailureKind.Protocol, false);
    }

    private static bool IsCompactionInProgressError(string errorText) =>
        errorText.Contains("compaction is in progress", StringComparison.OrdinalIgnoreCase)
        || errorText.Contains("while compacting", StringComparison.OrdinalIgnoreCase);

    internal static bool TryExtractSemanticVersion(string? rawOutput, out string version)
    {
        version = string.Empty;
        if (string.IsNullOrWhiteSpace(rawOutput))
        {
            return false;
        }

        var trimmed = rawOutput.Trim();
        if (trimmed.Contains('<') || trimmed.IndexOfAny(['\r', '\n']) >= 0)
        {
            return false;
        }

        var match = SemVerPattern().Match(trimmed);
        if (!match.Success)
        {
            return false;
        }

        version = match.Groups["ver"].Value;
        return true;
    }

    [GeneratedRegex(@"^(?:pi\s+)?[vV]?(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex SemVerPattern();
}

/// <summary>Tracks live Pi RPC connection state, compaction gate, cursor, and extension status for one session.</summary>
internal sealed class PiLiveSession : IAsyncDisposable
{
    private readonly Lock _stateLock = new();
    private TaskCompletionSource<PiCompactionPointStatus> _compactionPointTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private PiCompactionPointStatus? _latestCompactionPoint;
    private string? _sessionFile;
    private string? _modelQualifiedId;
    private long? _contextWindowTokens;
    private long _cursor;
    private long _compactionEpoch;
    private int _compactionGate;
    private int _wireCompacting;
    private int _streaming;

    public PiLiveSession(
        ProviderSession session,
        OpenSessionRequest openRequest,
        PiRpcConnection connection,
        PiSessionState? initialState,
        string? sessionFile,
        bool supportsSteering)
    {
        Session = session;
        OpenRequest = openRequest;
        Connection = connection;
        _sessionFile = sessionFile;
        SupportsSteering = supportsSteering;

        if (initialState is not null)
        {
            _modelQualifiedId = initialState.Model?.QualifiedId;
            _contextWindowTokens = initialState.Model?.ContextWindow;
            _cursor = initialState.MessageCount;
            _wireCompacting = initialState.IsCompacting ? 1 : 0;
            _streaming = initialState.IsStreaming ? 1 : 0;
        }
    }

    public ProviderSession Session { get; }
    public OpenSessionRequest OpenRequest { get; }
    public PiRpcConnection Connection { get; }
    public bool SupportsSteering { get; }

    public string? SessionFile
    {
        get { lock (_stateLock) return _sessionFile; }
    }

    public string? ModelQualifiedId
    {
        get { lock (_stateLock) return _modelQualifiedId; }
    }

    public long? ContextWindowTokens
    {
        get { lock (_stateLock) return _contextWindowTokens; }
    }

    public long CurrentCursor => Interlocked.Read(ref _cursor);

    public long CompactionEpoch => Interlocked.Read(ref _compactionEpoch);

    public bool IsCompacting =>
        Volatile.Read(ref _compactionGate) != 0 || Volatile.Read(ref _wireCompacting) != 0;

    public bool IsStreaming => Volatile.Read(ref _streaming) != 0;

    public PiCompactionPointStatus? LatestCompactionPoint
    {
        get { lock (_stateLock) return _latestCompactionPoint; }
    }

    public void SetStreaming(bool streaming) => Volatile.Write(ref _streaming, streaming ? 1 : 0);

    public void IncrementCursor() => Interlocked.Increment(ref _cursor);

    public void SyncCursorAtLeast(long observedCursor)
    {
        while (true)
        {
            var current = Interlocked.Read(ref _cursor);
            if (current >= observedCursor)
            {
                return;
            }

            if (Interlocked.CompareExchange(ref _cursor, observedCursor, current) == current)
            {
                return;
            }
        }
    }

    public void AdvanceCompactionEpoch() => Interlocked.Increment(ref _compactionEpoch);

    public bool TryEnterCompaction()
    {
        if (Volatile.Read(ref _wireCompacting) != 0)
        {
            return false;
        }

        return Interlocked.CompareExchange(ref _compactionGate, 1, 0) == 0;
    }

    public void ExitCompaction() => Volatile.Write(ref _compactionGate, 0);

    public void UpdateMetadata(string? sessionFile, string? qualifiedModel)
    {
        lock (_stateLock)
        {
            if (!string.IsNullOrWhiteSpace(sessionFile))
            {
                _sessionFile = sessionFile;
            }

            if (!string.IsNullOrWhiteSpace(qualifiedModel))
            {
                _modelQualifiedId = qualifiedModel;
            }
        }
    }

    public void HandleInboundEvent(PiRpcFrame frame, DateTimeOffset now)
    {
        switch (frame.Type)
        {
            case "compaction_start":
                Volatile.Write(ref _wireCompacting, 1);
                break;

            case "compaction_end":
                Volatile.Write(ref _wireCompacting, 0);
                break;

            case "extension_ui_request":
                if (PiRpcJson.TryParseCompactionPointStatus(frame.Root, now) is { } status)
                {
                    lock (_stateLock)
                    {
                        _latestCompactionPoint = status;
                        if (!string.IsNullOrWhiteSpace(status.Model))
                        {
                            _modelQualifiedId = status.Model;
                        }

                        _compactionPointTcs.TrySetResult(status);
                    }
                }

                break;
        }
    }

    public Task<PiCompactionPointStatus> WaitForCompactionPointAsync(CancellationToken ct)
    {
        Task<PiCompactionPointStatus> task;
        lock (_stateLock)
        {
            if (_latestCompactionPoint is { } existing)
            {
                return Task.FromResult(existing);
            }

            task = _compactionPointTcs.Task;
        }

        return task.WaitAsync(ct);
    }

    public ValueTask DisposeAsync() => Connection.DisposeAsync();
}
