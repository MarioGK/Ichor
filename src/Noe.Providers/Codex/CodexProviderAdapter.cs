using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.Codex.Transport;

namespace Noe.Providers.Codex;

/// <summary>
/// Direct <c>codex app-server</c> JSON-RPC 2.0 provider adapter (<see cref="HarnessParity.Codex"/>, packet E06a).
/// Probes CLI version and handshake metadata truthfully, isolates <c>CODEX_HOME</c> and strips ambient
/// secrets, emits version-gated native async compaction config, normalizes streaming notifications into
/// ordered fenced <see cref="ProviderEvent"/>s, and handles malformed frames, duplicate/out-of-order
/// response IDs, unexpected exits, and cancellation cleanly.
/// </summary>
public sealed class CodexProviderAdapter : INoeProviderAdapter, IAsyncDisposable
{
    private readonly CodexProviderOptions _options;
    private readonly ICodexAppServerTransportFactory _transportFactory;
    private readonly ICodexCliVersionRunner _versionRunner;
    private readonly ICodexInteractionHandler _interactionHandler;
    private readonly TimeProvider _timeProvider;
    private readonly IReadOnlyDictionary<string, string>? _hostEnvironment;
    private readonly ConcurrentDictionary<ProviderThreadId, CodexLiveSession> _sessions = new();
    private ProviderGeneration _generation = ProviderGeneration.Codex("0.0.0-unprobed");
    private ProviderCapabilities _capabilities = ProviderCapabilities.None;
    private CodexVersionInfo _versionInfo = CodexVersionInfo.Unknown();

    public CodexProviderAdapter(
        CodexProviderOptions options,
        ICodexAppServerTransportFactory? transportFactory = null,
        ICodexCliVersionRunner? versionRunner = null,
        ICodexInteractionHandler? interactionHandler = null,
        TimeProvider? timeProvider = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null,
        CodexNativeCompactionObserver? compactionObserver = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _transportFactory = transportFactory ?? new ProcessCodexAppServerTransportFactory(timeProvider);
        _versionRunner = versionRunner ?? new ProcessCodexCliVersionRunner();
        _interactionHandler = interactionHandler ?? FailClosedCodexInteractionHandler.Instance;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _hostEnvironment = hostEnvironment;
        CompactionObserver = compactionObserver ?? new CodexNativeCompactionObserver();
    }

    public ProviderInstanceId InstanceId => _options.InstanceId;
    public ProviderGeneration Generation => _generation;
    public ProviderCapabilities Capabilities => _capabilities;

    /// <summary>Codex uses native in-place async compaction, not speculative shadow copies.</summary>
    public IPreparedCompactionSupport? PreparedCompaction => null;

    public CodexVersionInfo VersionInfo => _versionInfo;
    public CodexNativeCompactionObserver CompactionObserver { get; }

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        var workingDir = ResolveWorkingDirectory(_options.DefaultWorkingDirectory);
        var (result, versionInfo) = await CodexVersionProbe.ProbeAsync(
            _options,
            _versionRunner,
            workingDir,
            _hostEnvironment,
            _timeProvider,
            ct).ConfigureAwait(false);

        _versionInfo = versionInfo;
        _capabilities = result.Capabilities;
        if (result.Generation is not null)
        {
            _generation = result.Generation;
        }

        return result;
    }

    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        var workingDir = ResolveWorkingDirectory(request.WorkspacePath);
        var isolatedEnv = CodexEnvironmentBuilder.BuildIsolatedEnvironment(
            _options.InstanceId,
            codexHomeRoot: _options.CodexHomeDirectory,
            workspacePath: workingDir,
            sandboxId: request.SandboxId,
            grantRef: request.GrantRef,
            environmentRef: request.EnvironmentRef,
            allowedAmbientKeys: _options.AllowedAmbientEnvironmentKeys,
            explicitOverrides: _options.EnvironmentOverrides,
            hostEnvironment: _hostEnvironment);

        var args = new List<string> { "app-server" };
        foreach (var extra in _options.AdditionalArguments)
        {
            args.Add(CodexArgumentGuard.RequireSafeToken(extra, nameof(_options.AdditionalArguments)));
        }

        var launchSpec = new CodexAppServerLaunchSpec(
            Role: CodexProcessRole.LiveSession,
            BinaryPath: _options.BinaryPath,
            Arguments: args,
            WorkingDirectory: workingDir,
            Environment: isolatedEnv,
            ShutdownGracePeriod: _options.ShutdownGracePeriod);

        var transport = await _transportFactory.StartAsync(launchSpec, ct).ConfigureAwait(false);
        CodexJsonRpcConnection? connection = null;

        try
        {
            connection = new CodexJsonRpcConnection(
                transport,
                _options.RpcResponseTimeout,
                _timeProvider,
                (frame, handlerCt) => CodexInteractionDispatcher.DispatchAsync(frame, _interactionHandler, handlerCt),
                onNotification: frame => ObserveOutOfBandNotification(frame, request.ThreadId, request.OwnerEpoch));

            var initId = connection.NextRequestId();
            var initFrame = CodexJsonRpcProtocol.BuildInitialize(
                initId,
                _options.EnableExperimentalApi,
                _options.OptOutNotificationMethods,
                _options.ClientName,
                _options.ClientTitle,
                _options.ClientVersion);

            var initResponse = await connection.SendRequestAsync(initId, initFrame, ct).ConfigureAwait(false);
            var effectiveVersion = ResolveHandshakeVersion(initResponse, _versionInfo);
            _versionInfo = effectiveVersion;
            if (effectiveVersion.ParsedVersion is not null)
            {
                _generation = ProviderGeneration.Codex(effectiveVersion.NormalizedVersion);
            }

            _capabilities = CodexVersionProbe.BuildCapabilities(effectiveVersion, _options.EnableAsyncCompaction);

            await connection.SendNotificationAsync(CodexJsonRpcProtocol.BuildInitialized(), ct).ConfigureAwait(false);

            var configReadId = connection.NextRequestId();
            var configReadFrame = CodexJsonRpcProtocol.BuildConfigRead(configReadId, workingDir, includeLayers: false);
            var configReadResponse = await connection.SendRequestAsync(configReadId, configReadFrame, ct).ConfigureAwait(false);
            var tokenLimit = ExtractAutoCompactTokenLimit(configReadResponse.Result);

            var configEntries = CodexCompactionConfigBuilder.BuildThreadConfigEntries(effectiveVersion, tokenLimit, _options);
            var model = _options.DefaultModel;

            string nativeThreadId;
            if (!string.IsNullOrWhiteSpace(request.ResumeToken))
            {
                var resumeId = connection.NextRequestId();
                var resumeFrame = CodexJsonRpcProtocol.BuildThreadResume(
                    resumeId,
                    request.ResumeToken,
                    workingDir,
                    configEntries);

                var resumeResponse = await connection.SendRequestAsync(resumeId, resumeFrame, ct).ConfigureAwait(false);
                nativeThreadId = ExtractThreadId(resumeResponse.Result) ?? request.ResumeToken;
            }
            else
            {
                var startId = connection.NextRequestId();
                var startFrame = CodexJsonRpcProtocol.BuildThreadStart(
                    startId,
                    configEntries,
                    workingDir,
                    model);

                var startResponse = await connection.SendRequestAsync(startId, startFrame, ct).ConfigureAwait(false);
                nativeThreadId = ExtractThreadId(startResponse.Result)
                    ?? throw new CodexProtocolException("Codex thread/start response did not include 'result.thread.id'.");
            }

            var providerThreadId = new ProviderThreadId(nativeThreadId);
            var openedAt = _timeProvider.GetUtcNow();
            var session = new ProviderSession(
                InstanceId,
                _generation,
                request.ThreadId,
                request.OwnerEpoch,
                providerThreadId,
                ResumeToken: nativeThreadId,
                OpenedAt: openedAt);

            var live = new CodexLiveSession(session, connection, workingDir, model, effectiveVersion, tokenLimit);
            _sessions[providerThreadId] = live;
            return session;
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

        var live = GetLiveSession(session);
        using var subscription = live.Connection.Subscribe();

        var state = new TurnState();
        var stamp = new CodexEventStamp(session.InstanceId, session.ThreadId, session.OwnerEpoch, turn.RunId, _timeProvider);
        var eventBuffer = new List<ProviderEvent>(2);

        var startId = live.Connection.NextRequestId();
        var startFrame = CodexJsonRpcProtocol.BuildTurnStart(
            startId,
            session.NativeSessionId.Value,
            live.WorkingDirectory,
            live.Model,
            _options.ApprovalPolicy,
            _options.SandboxPolicyType,
            _options.TurnSummaryMode,
            turn.Prompt);

        CodexRpcFrame? startResponse = null;
        Exception? startError = null;
        var startCancelled = false;
        try
        {
            startResponse = await live.Connection.SendRequestAsync(startId, startFrame, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            startCancelled = true;
        }
        catch (Exception ex)
        {
            startError = ex;
        }

        if (startCancelled)
        {
            yield return stamp.Failed(ProviderFailureKind.Cancelled, "Turn start was cancelled.", retryable: false);
            yield break;
        }

        if (startError is not null)
        {
            var failureKind = startError is CodexProtocolException ? ProviderFailureKind.Protocol : ProviderFailureKind.Transport;
            yield return stamp.Failed(failureKind, startError.Message, retryable: failureKind == ProviderFailureKind.Transport);
            yield break;
        }

        var activeTurnId = ExtractTurnId(startResponse!.Result);
        if (!string.IsNullOrEmpty(activeTurnId))
        {
            live.SetActiveTurnId(activeTurnId);
        }

        try
        {
            while (!state.Finished)
            {
                CodexJsonRpcConnection.CodexRpcEvent item = default;
                var readCancelled = false;
                string? channelClosedMessage = null;

                try
                {
                    item = await subscription.Reader.ReadAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    readCancelled = true;
                }
                catch (System.Threading.Channels.ChannelClosedException ex)
                {
                    channelClosedMessage = ex.InnerException?.Message ?? "Codex app-server exited before turn/completed.";
                }

                if (readCancelled)
                {
                    await TryInterruptQuietlyAsync(live, activeTurnId).ConfigureAwait(false);
                    yield return stamp.Failed(ProviderFailureKind.Cancelled, "Turn cancelled by caller.", retryable: false);
                    yield break;
                }

                if (channelClosedMessage is not null)
                {
                    yield return stamp.Failed(ProviderFailureKind.Transport, channelClosedMessage, retryable: true);
                    yield break;
                }

                if (item.Diagnostic is { } diag)
                {
                    yield return stamp.Diagnostic($"codex.{diag.Kind}", $"{diag.Message} | {diag.RawPayload}");
                    continue;
                }

                var frame = item.Frame;
                if (frame is null || frame.Kind != CodexRpcFrameKind.Notification)
                {
                    continue;
                }

                eventBuffer.Clear();
                NormalizeNotification(frame, session, state, stamp, eventBuffer);
                for (var i = 0; i < eventBuffer.Count; i++)
                {
                    yield return eventBuffer[i];
                }
            }
        }
        finally
        {
            if (activeTurnId is not null)
            {
                live.ClearActiveTurnId(activeTurnId);
            }
        }
    }

    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);

        var live = GetLiveSession(session);
        var activeTurnId = live.ActiveTurnId
            ?? throw new InvalidOperationException("Cannot steer Codex session without an active turn.");

        var steerId = live.Connection.NextRequestId();
        var frame = CodexJsonRpcProtocol.BuildTurnSteer(
            steerId,
            session.NativeSessionId.Value,
            activeTurnId,
            steer.ClientCommandId.Value,
            steer.Message);

        await live.Connection.SendRequestAsync(steerId, frame, ct).ConfigureAwait(false);
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);

        var live = GetLiveSession(session);
        var activeTurnId = live.ActiveTurnId;
        if (string.IsNullOrEmpty(activeTurnId))
        {
            return;
        }

        var id = live.Connection.NextRequestId();
        var frame = CodexJsonRpcProtocol.BuildTurnInterrupt(id, session.NativeSessionId.Value, activeTurnId);
        await live.Connection.SendRequestAsync(id, frame, ct).ConfigureAwait(false);
    }

    public async Task<CompactionOutcome> CompactAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);

        var live = GetLiveSession(session);
        var id = live.Connection.NextRequestId();
        var frame = CodexJsonRpcProtocol.BuildThreadCompactStart(id, session.NativeSessionId.Value);

        try
        {
            var response = await live.Connection.SendRequestAsync(id, frame, ct).ConfigureAwait(false);
            long before = 0;
            long after = 0;
            if (response.Result is { ValueKind: JsonValueKind.Object } result)
            {
                before = GetOptionalInt64(result, "tokensBefore"u8) ?? 0;
                after = GetOptionalInt64(result, "tokensAfter"u8) ?? 0;
            }

            CompactionObserver.Record(new CodexNativeCompactionEvent(
                session.ThreadId,
                session.OwnerEpoch,
                CompactionItemId: null,
                Status: "accepted",
                ObservedAt: _timeProvider.GetUtcNow()));

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                before,
                after,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Codex native thread/compact/start accepted.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            CompactionObserver.Record(new CodexNativeCompactionEvent(
                session.ThreadId,
                session.OwnerEpoch,
                CompactionItemId: null,
                Status: "failed",
                ObservedAt: _timeProvider.GetUtcNow()));

            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                0,
                0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: ex.Message);
        }
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);

        var live = GetLiveSession(session);
        var id = live.Connection.NextRequestId();
        var frame = CodexJsonRpcProtocol.BuildThreadFork(id, session.NativeSessionId.Value);
        var response = await live.Connection.SendRequestAsync(id, frame, ct).ConfigureAwait(false);
        var forkedId = ExtractThreadId(response.Result)
            ?? throw new CodexProtocolException("Codex thread/fork response did not include 'result.thread.id'.");

        return new ForkOutcome(
            new ProviderThreadId(forkedId),
            request.TargetThreadId,
            request.AtCursor,
            ResumeToken: forkedId);
    }

    /// <summary>Issues <c>thread/resume</c> on an existing live Codex app-server connection.</summary>
    public async Task<ProviderSession> ResumeThreadAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);

        var live = GetLiveSession(session);
        var configEntries = CodexCompactionConfigBuilder.BuildThreadConfigEntries(
            live.VersionInfo,
            live.AutoCompactTokenLimit,
            _options);

        var resumeId = live.Connection.NextRequestId();
        var resumeFrame = CodexJsonRpcProtocol.BuildThreadResume(
            resumeId,
            session.NativeSessionId.Value,
            live.WorkingDirectory,
            configEntries);

        var response = await live.Connection.SendRequestAsync(resumeId, resumeFrame, ct).ConfigureAwait(false);
        var resolvedId = ExtractThreadId(response.Result) ?? session.NativeSessionId.Value;
        return session with
        {
            NativeSessionId = new ProviderThreadId(resolvedId),
            ResumeToken = resolvedId,
        };
    }

    private void ObserveOutOfBandNotification(CodexRpcFrame frame, ThreadId threadId, OwnerEpoch ownerEpoch)
    {
        if (frame.Method is not ("item/started" or "item/completed")
            || frame.Params is not { ValueKind: JsonValueKind.Object } obj
            || !obj.TryGetProperty("item"u8, out var item)
            || item.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        if (!HasStringPropertyEqual(item, "type"u8, "contextCompaction"u8))
        {
            return;
        }

        var itemId = GetOptionalString(item, "id"u8);
        var defaultStatus = string.Equals(frame.Method, "item/started", StringComparison.Ordinal) ? "started" : "completed";
        var status = GetOptionalString(item, "status"u8) ?? defaultStatus;
        CompactionObserver.Record(new CodexNativeCompactionEvent(
            threadId,
            ownerEpoch,
            itemId,
            status,
            _timeProvider.GetUtcNow()));
    }

    public async Task CloseSessionAsync(ProviderSession session, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (_sessions.TryRemove(session.NativeSessionId, out var live))
        {
            await live.DisposeAsync().ConfigureAwait(false);
        }
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var (key, live) in _sessions)
        {
            if (_sessions.TryRemove(key, out _))
            {
                await live.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    internal ProviderSession? FindLiveSession(ThreadId threadId, OwnerEpoch ownerEpoch)
    {
        foreach (var live in _sessions.Values)
        {
            if (live.Session.ThreadId == threadId && live.Session.OwnerEpoch == ownerEpoch)
            {
                return live.Session;
            }
        }

        return null;
    }

    private CodexLiveSession GetLiveSession(ProviderSession session)
    {
        if (session.InstanceId != InstanceId)
        {
            throw new InvalidOperationException(
                $"Session belongs to provider instance '{session.InstanceId.Value}', not '{InstanceId.Value}'.");
        }

        if (!_sessions.TryGetValue(session.NativeSessionId, out var live))
        {
            throw new InvalidOperationException($"No active Codex session found for native thread '{session.NativeSessionId.Value}'.");
        }

        if (live.Session.ThreadId != session.ThreadId || live.Session.OwnerEpoch != session.OwnerEpoch)
        {
            throw new InvalidOperationException("Codex session owner epoch does not match the active session.");
        }

        return live;
    }

    private void NormalizeNotification(
        CodexRpcFrame frame,
        ProviderSession session,
        TurnState state,
        CodexEventStamp stamp,
        List<ProviderEvent> output)
    {
        var method = frame.Method ?? string.Empty;
        var p = frame.Params;

        switch (method)
        {
            case "item/agentMessage/delta":
            {
                if (p is { ValueKind: JsonValueKind.Object } obj)
                {
                    var delta = GetOptionalString(obj, "delta"u8);
                    var itemId = GetOptionalString(obj, "itemId"u8);
                    if (!string.IsNullOrEmpty(delta))
                    {
                        if (itemId is not null)
                        {
                            if (!state.StreamedTextByItemId.TryGetValue(itemId, out var sb))
                            {
                                sb = new StringBuilder(delta.Length);
                                state.StreamedTextByItemId[itemId] = sb;
                            }

                            sb.Append(delta);
                        }

                        output.Add(stamp.TextDelta(delta, itemId));
                    }
                }

                break;
            }

            case "item/reasoning/summaryTextDelta":
            case "item/reasoning/textDelta":
            {
                if (p is { ValueKind: JsonValueKind.Object } obj)
                {
                    var delta = GetOptionalString(obj, "delta"u8);
                    if (!string.IsNullOrEmpty(delta))
                    {
                        output.Add(stamp.ReasoningDelta(delta));
                    }
                }

                break;
            }

            case "item/started":
            {
                if (p is { ValueKind: JsonValueKind.Object } obj
                    && obj.TryGetProperty("item"u8, out var item)
                    && item.ValueKind == JsonValueKind.Object
                    && item.TryGetProperty("type"u8, out var typeProp)
                    && typeProp.ValueKind == JsonValueKind.String)
                {
                    var itemId = GetOptionalString(item, "id"u8) ?? string.Empty;
                    if (typeProp.ValueEquals("contextCompaction"u8))
                    {
                        output.Add(stamp.Compaction(GetOptionalInt64(item, "tokensBefore"u8)));
                    }
                    else if (IsToolItemType(typeProp))
                    {
                        var toolName = GetOptionalString(item, "tool"u8)
                            ?? GetOptionalString(item, "name"u8)
                            ?? typeProp.GetString()!;
                        var argsJson = item.TryGetProperty("arguments"u8, out var args)
                            ? args.GetRawText()
                            : item.TryGetProperty("command"u8, out var cmd)
                                ? cmd.GetRawText()
                                : null;

                        output.Add(stamp.ToolStarted(itemId, toolName, argsJson));
                    }
                }

                break;
            }

            case "item/completed":
            {
                if (p is { ValueKind: JsonValueKind.Object } obj
                    && obj.TryGetProperty("item"u8, out var item)
                    && item.ValueKind == JsonValueKind.Object
                    && item.TryGetProperty("type"u8, out var typeProp)
                    && typeProp.ValueKind == JsonValueKind.String)
                {
                    var itemId = GetOptionalString(item, "id"u8) ?? string.Empty;
                    if (typeProp.ValueEquals("contextCompaction"u8))
                    {
                        output.Add(stamp.Compaction(GetOptionalInt64(item, "tokensBefore"u8)));
                    }
                    else if (typeProp.ValueEquals("agentMessage"u8))
                    {
                        var text = GetOptionalString(item, "text"u8);
                        if (!string.IsNullOrEmpty(text) && state.EmittedFinalMessageIds.Add(itemId))
                        {
                            if (!state.StreamedTextByItemId.TryGetValue(itemId, out var streamed)
                                || !StringBuilderEquals(streamed, text))
                            {
                                output.Add(stamp.TextDelta(text, string.IsNullOrEmpty(itemId) ? null : itemId));
                            }
                        }
                    }
                    else if (IsToolItemType(typeProp))
                    {
                        var outcome = ParseToolOutcome(item);
                        var summary = GetOptionalString(item, "aggregatedOutput"u8)
                            ?? GetOptionalString(item, "result"u8)
                            ?? (item.TryGetProperty("error"u8, out var err) && err.ValueKind != JsonValueKind.Null ? err.GetRawText() : null);

                        output.Add(stamp.ToolCompleted(itemId, outcome, summary));
                    }
                }

                break;
            }

            case "thread/tokenUsage/updated":
            {
                if (p is { ValueKind: JsonValueKind.Object } obj)
                {
                    var (usage, usedContext, contextWindow) = ExtractUsage(obj);
                    state.CumulativeUsage = usage;
                    output.Add(stamp.Usage(usage, usedContext, contextWindow));
                }

                break;
            }

            case "turn/completed":
            {
                state.Finished = true;
                var stopReason = TurnStopReason.EndTurn;
                string? failureMessage = null;

                if (p is { ValueKind: JsonValueKind.Object } obj
                    && obj.TryGetProperty("turn"u8, out var turnObj)
                    && turnObj.ValueKind == JsonValueKind.Object)
                {
                    if (turnObj.TryGetProperty("items"u8, out var items) && items.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var item in items.EnumerateArray())
                        {
                            if (item.ValueKind != JsonValueKind.Object
                                || !item.TryGetProperty("type"u8, out var typeProp)
                                || typeProp.ValueKind != JsonValueKind.String)
                            {
                                continue;
                            }

                            if (typeProp.ValueEquals("agentMessage"u8))
                            {
                                var itemId = GetOptionalString(item, "id"u8) ?? string.Empty;
                                var text = GetOptionalString(item, "text"u8);
                                if (!string.IsNullOrEmpty(text) && state.EmittedFinalMessageIds.Add(itemId))
                                {
                                    if (!state.StreamedTextByItemId.TryGetValue(itemId, out var streamed)
                                        || !StringBuilderEquals(streamed, text))
                                    {
                                        output.Add(stamp.TextDelta(text, string.IsNullOrEmpty(itemId) ? null : itemId));
                                    }
                                }
                            }
                            else if (typeProp.ValueEquals("contextCompaction"u8))
                            {
                                var itemId = GetOptionalString(item, "id"u8);
                                var status = GetOptionalString(item, "status"u8) ?? "completed";
                                CompactionObserver.Record(new CodexNativeCompactionEvent(
                                    session.ThreadId,
                                    session.OwnerEpoch,
                                    itemId,
                                    status,
                                    _timeProvider.GetUtcNow()));
                            }
                        }
                    }

                    if (turnObj.TryGetProperty("usage"u8, out var usageProp) && usageProp.ValueKind == JsonValueKind.Object)
                    {
                        state.CumulativeUsage = ParseUsageObject(usageProp);
                    }

                    if (turnObj.TryGetProperty("status"u8, out var statusProp) && statusProp.ValueKind == JsonValueKind.String)
                    {
                        if (statusProp.ValueEquals("interrupted"u8))
                        {
                            stopReason = TurnStopReason.Interrupted;
                        }
                        else if (statusProp.ValueEquals("steered"u8))
                        {
                            stopReason = TurnStopReason.Steered;
                        }
                        else if (statusProp.ValueEquals("failed"u8))
                        {
                            failureMessage = turnObj.TryGetProperty("error"u8, out var errProp) && errProp.ValueKind != JsonValueKind.Null
                                ? ExtractErrorMessage(errProp)
                                : "Codex turn failed.";
                        }
                    }
                }

                if (failureMessage is not null)
                {
                    output.Add(stamp.Failed(ClassifyFailure(failureMessage), failureMessage, false));
                }
                else
                {
                    output.Add(stamp.Completed(state.CumulativeUsage, stopReason));
                }

                break;
            }

            case "error":
            {
                var message = p is { ValueKind: JsonValueKind.Object } obj
                    ? ExtractErrorMessage(obj.TryGetProperty("error"u8, out var err) ? err : obj)
                    : "Codex app-server error.";

                var retryable = p is { ValueKind: JsonValueKind.Object } o
                    && o.TryGetProperty("willRetry"u8, out var wr)
                    && wr.ValueKind == JsonValueKind.True;

                if (!retryable)
                {
                    state.Finished = true;
                }

                output.Add(stamp.Failed(ClassifyFailure(message), message, retryable));
                break;
            }

            case "thread/started":
                break;

            default:
                output.Add(stamp.Diagnostic($"codex.notification.{method}", frame.RawJson));
                break;
        }
    }

    private sealed class TurnState
    {
        public Dictionary<string, StringBuilder> StreamedTextByItemId { get; } = new(StringComparer.Ordinal);
        public HashSet<string> EmittedFinalMessageIds { get; } = new(StringComparer.Ordinal);
        public TokenUsage CumulativeUsage { get; set; } = TokenUsage.Zero;
        public bool Finished { get; set; }
    }

    private sealed class CodexEventStamp(
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        TimeProvider timeProvider)
    {
        private long _sequence;

        private long NextSeq() => Interlocked.Increment(ref _sequence);
        private DateTimeOffset Now => timeProvider.GetUtcNow();

        public ProviderEvent.TextDelta TextDelta(string text, string? messageId) => new(text, messageId)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.ReasoningDelta ReasoningDelta(string text) => new(text)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.ToolCallStarted ToolStarted(string callId, string toolName, string? argsJson) => new(callId, toolName, argsJson, null)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.ToolCallCompleted ToolCompleted(string callId, ToolCallOutcome outcome, string? summary) => new(callId, outcome, summary)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.UsageUpdated Usage(TokenUsage usage, long? used, long? window) => new(usage, used, window)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.CompactionTriggered Compaction(long? tokensBefore) => new(CompactionMode.Native, CompactionTrigger.Threshold, tokensBefore)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.TurnCompleted Completed(TokenUsage usage, TurnStopReason stopReason) => new(usage, stopReason)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.TurnFailed Failed(ProviderFailureKind kind, string message, bool retryable) => new(kind, message, retryable)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

        public ProviderEvent.RawDiagnostic Diagnostic(string source, string payload) => new(source, payload)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };
    }

    private static bool StringBuilderEquals(StringBuilder sb, string text)
    {
        if (sb.Length != text.Length)
        {
            return false;
        }

        var offset = 0;
        foreach (var chunk in sb.GetChunks())
        {
            if (!chunk.Span.SequenceEqual(text.AsSpan(offset, chunk.Length)))
            {
                return false;
            }

            offset += chunk.Length;
        }

        return true;
    }

    private static bool IsToolItemType(JsonElement typeProp) =>
        typeProp.ValueEquals("commandExecution"u8)
        || typeProp.ValueEquals("fileChange"u8)
        || typeProp.ValueEquals("mcpToolCall"u8)
        || typeProp.ValueEquals("dynamicToolCall"u8)
        || typeProp.ValueEquals("webSearch"u8);

    private static ToolCallOutcome ParseToolOutcome(JsonElement item)
    {
        if (item.TryGetProperty("status"u8, out var statusProp) && statusProp.ValueKind == JsonValueKind.String)
        {
            if (statusProp.ValueEquals("failed"u8))
            {
                return ToolCallOutcome.Failed;
            }

            if (statusProp.ValueEquals("declined"u8))
            {
                return ToolCallOutcome.Denied;
            }

            if (statusProp.ValueEquals("cancelled"u8) || statusProp.ValueEquals("interrupted"u8))
            {
                return ToolCallOutcome.Cancelled;
            }
        }

        return ToolCallOutcome.Succeeded;
    }

    private static bool HasStringPropertyEqual(JsonElement el, ReadOnlySpan<byte> name, ReadOnlySpan<byte> expected) =>
        el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String && prop.ValueEquals(expected);

    private static async Task TryInterruptQuietlyAsync(CodexLiveSession live, string? activeTurnId)
    {
        if (string.IsNullOrEmpty(activeTurnId))
        {
            return;
        }

        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            var id = live.Connection.NextRequestId();
            var frame = CodexJsonRpcProtocol.BuildTurnInterrupt(id, live.Session.NativeSessionId.Value, activeTurnId);
            await live.Connection.SendRequestAsync(id, frame, cts.Token).ConfigureAwait(false);
        }
        catch
        {
            // Best-effort interrupt on cancellation.
        }
    }

    private static CodexVersionInfo ResolveHandshakeVersion(CodexRpcFrame initResponse, CodexVersionInfo fallback)
    {
        if (initResponse.Result is { ValueKind: JsonValueKind.Object } result)
        {
            var userAgent = GetOptionalString(result, "userAgent"u8);
            var parsed = CodexVersionProbe.ParseUserAgentVersion(userAgent);
            if (parsed.ParsedVersion is not null)
            {
                return parsed;
            }
        }

        return fallback;
    }

    private static long? ExtractAutoCompactTokenLimit(JsonElement? configReadResult)
    {
        if (configReadResult is not { ValueKind: JsonValueKind.Object } root)
        {
            return null;
        }

        if (!root.TryGetProperty("config"u8, out var config) || config.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        return GetOptionalInt64(config, "model_auto_compact_token_limit"u8);
    }

    private static string? ExtractThreadId(JsonElement? result)
    {
        if (result is not { ValueKind: JsonValueKind.Object } root)
        {
            return null;
        }

        if (root.TryGetProperty("thread"u8, out var thread) && thread.ValueKind == JsonValueKind.Object)
        {
            return GetOptionalString(thread, "id"u8);
        }

        return GetOptionalString(root, "threadId"u8);
    }

    private static string? ExtractTurnId(JsonElement? result)
    {
        if (result is not { ValueKind: JsonValueKind.Object } root)
        {
            return null;
        }

        if (root.TryGetProperty("turn"u8, out var turn) && turn.ValueKind == JsonValueKind.Object)
        {
            return GetOptionalString(turn, "id"u8);
        }

        return GetOptionalString(root, "turnId"u8);
    }

    private static (TokenUsage Usage, long? UsedContext, long? ContextWindow) ExtractUsage(JsonElement obj)
    {
        long? contextWindow = null;
        TokenUsage usage = TokenUsage.Zero;

        if (obj.TryGetProperty("tokenUsage"u8, out var tokenUsage) && tokenUsage.ValueKind == JsonValueKind.Object)
        {
            contextWindow = GetOptionalInt64(tokenUsage, "modelContextWindow"u8);
            if (tokenUsage.TryGetProperty("total"u8, out var total) && total.ValueKind == JsonValueKind.Object)
            {
                usage = ParseUsageObject(total);
            }
            else if (tokenUsage.TryGetProperty("last"u8, out var last) && last.ValueKind == JsonValueKind.Object)
            {
                usage = ParseUsageObject(last);
            }
            else
            {
                usage = ParseUsageObject(tokenUsage);
            }
        }
        else
        {
            contextWindow = GetOptionalInt64(obj, "modelContextWindow"u8);
            usage = ParseUsageObject(obj);
        }

        var inputSide = SaturatingAdd(SaturatingAdd(usage.Input, usage.CacheRead), usage.CacheWrite);
        var usedContext = inputSide > 0 ? inputSide : (long?)null;
        return (usage, usedContext, contextWindow);
    }

    private static TokenUsage ParseUsageObject(JsonElement el)
    {
        var input = Math.Max(0, GetOptionalInt64(el, "inputTokens"u8) ?? GetOptionalInt64(el, "input_tokens"u8) ?? 0);
        var cached = Math.Max(0, GetOptionalInt64(el, "cachedInputTokens"u8) ?? GetOptionalInt64(el, "cached_input_tokens"u8) ?? 0);
        var cacheWrite = Math.Max(0, GetOptionalInt64(el, "cacheWriteTokens"u8) ?? GetOptionalInt64(el, "cache_creation_input_tokens"u8) ?? 0);
        var output = Math.Max(0, GetOptionalInt64(el, "outputTokens"u8) ?? GetOptionalInt64(el, "output_tokens"u8) ?? 0);
        var reasoning = Math.Max(0, GetOptionalInt64(el, "reasoningOutputTokens"u8) ?? GetOptionalInt64(el, "reasoning_output_tokens"u8) ?? 0);
        var cost = Math.Max(0m, GetOptionalDecimal(el, "costUsd"u8) ?? GetOptionalDecimal(el, "cost_usd"u8) ?? 0m);

        return new TokenUsage(
            Input: input > cached ? input - cached : 0,
            Output: output > reasoning ? output - reasoning : 0,
            CacheRead: cached,
            CacheWrite: cacheWrite,
            Reasoning: reasoning,
            CostUsd: cost);
    }

    private static long SaturatingAdd(long left, long right)
    {
        if (left <= 0)
        {
            return Math.Max(0, right);
        }

        if (right <= 0)
        {
            return left;
        }

        return left > long.MaxValue - right ? long.MaxValue : left + right;
    }

    private static ProviderFailureKind ClassifyFailure(string message)
    {
        if (message.Contains("rate limit", StringComparison.OrdinalIgnoreCase)
            || message.Contains("429", StringComparison.OrdinalIgnoreCase))
        {
            return ProviderFailureKind.RateLimited;
        }

        if (message.Contains("overloaded", StringComparison.OrdinalIgnoreCase)
            || message.Contains("503", StringComparison.OrdinalIgnoreCase))
        {
            return ProviderFailureKind.Overloaded;
        }

        if (message.Contains("unauthorized", StringComparison.OrdinalIgnoreCase)
            || message.Contains("authentication", StringComparison.OrdinalIgnoreCase)
            || message.Contains("401", StringComparison.OrdinalIgnoreCase))
        {
            return ProviderFailureKind.Authentication;
        }

        if (message.Contains("context", StringComparison.OrdinalIgnoreCase)
            && (message.Contains("overflow", StringComparison.OrdinalIgnoreCase)
                || message.Contains("limit", StringComparison.OrdinalIgnoreCase)
                || message.Contains("length", StringComparison.OrdinalIgnoreCase)))
        {
            return ProviderFailureKind.ContextOverflow;
        }

        return ProviderFailureKind.Unknown;
    }

    private static string ExtractErrorMessage(JsonElement el)
    {
        if (el.ValueKind == JsonValueKind.String)
        {
            return el.GetString() ?? "Codex error.";
        }

        if (el.ValueKind == JsonValueKind.Object)
        {
            var msg = GetOptionalString(el, "message"u8);
            if (!string.IsNullOrEmpty(msg))
            {
                return msg;
            }
        }

        return el.GetRawText();
    }

    private static string? GetOptionalString(JsonElement el, ReadOnlySpan<byte> name) =>
        el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String
            ? prop.GetString()
            : null;

    private static long? GetOptionalInt64(JsonElement el, ReadOnlySpan<byte> name) =>
        el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var val)
            ? val
            : null;

    private static decimal? GetOptionalDecimal(JsonElement el, ReadOnlySpan<byte> name) =>
        el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetDecimal(out var val)
            ? val
            : null;

    private static string ResolveWorkingDirectory(string? requested)
    {
        if (!string.IsNullOrWhiteSpace(requested))
        {
            return requested;
        }

        return Directory.GetCurrentDirectory();
    }

    private sealed class CodexLiveSession(
        ProviderSession session,
        CodexJsonRpcConnection connection,
        string workingDirectory,
        string? model,
        CodexVersionInfo versionInfo,
        long? autoCompactTokenLimit) : IAsyncDisposable
    {
        private string? _activeTurnId;

        public ProviderSession Session { get; } = session;
        public CodexJsonRpcConnection Connection { get; } = connection;
        public string WorkingDirectory { get; } = workingDirectory;
        public string? Model { get; } = model;
        public CodexVersionInfo VersionInfo { get; } = versionInfo;
        public long? AutoCompactTokenLimit { get; } = autoCompactTokenLimit;
        public string? ActiveTurnId => Volatile.Read(ref _activeTurnId);

        public void SetActiveTurnId(string turnId) => Volatile.Write(ref _activeTurnId, turnId);

        public void ClearActiveTurnId(string turnId) =>
            Interlocked.CompareExchange(ref _activeTurnId, null, turnId);

        public ValueTask DisposeAsync() => Connection.DisposeAsync();
    }
}
