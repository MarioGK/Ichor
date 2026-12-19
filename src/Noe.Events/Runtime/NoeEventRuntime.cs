using System.Buffers;
using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Jint;
using Jint.Native;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Interop;
using Noe.Events.Catalog;
using Noe.Events.Replay;

namespace Noe.Events.Runtime;

/// <summary>
/// The <c>@noe/events</c> runtime on Jint 4.18.2 (plan §16.4–§16.6). Registration runs the script in a fresh engine where
/// every host call throws <see cref="RegistrationSideEffectException"/>. Each run uses another fresh engine with stripped
/// globals, a recorded clock, a seeded <c>Math.random</c>, per-slice Jint limits and aggregate whole-run limits, and
/// routes every facade call through the capability check, the <see cref="DurableCallLedger"/> and
/// <see cref="IEventHostBridge"/>.
/// </summary>
public sealed class NoeEventRuntime
{
    private static readonly string OpsJson = JsonSerializer.Serialize(
        NoeEventsFacade.Operations.Select(static o => new[] { o.Module, o.Function }).ToArray(),
        NoeEventsJsonContext.Default.StringArrayArray);

    private static readonly Prepared<Acornima.Ast.Script> Prelude = Engine.PrepareScript(FacadePrelude.Source, "noe-events-prelude.js", strict: true);

    private readonly IEventHostBridge _bridge;
    private readonly DurableCallLedger _ledger;
    private readonly Func<WaitSubscriptionSpec, CancellationToken, ValueTask>? _onWaitSuspended;

    public NoeEventRuntime(
        IEventHostBridge bridge,
        DurableCallLedger ledger,
        EventRuntimeLimits? limits = null,
        Func<WaitSubscriptionSpec, CancellationToken, ValueTask>? onWaitSuspended = null)
    {
        _bridge = bridge ?? throw new ArgumentNullException(nameof(bridge));
        _ledger = ledger ?? throw new ArgumentNullException(nameof(ledger));
        Limits = limits ?? EventRuntimeLimits.Default;
        Limits.Validate();
        _onWaitSuspended = onWaitSuspended;
    }

    public EventRuntimeLimits Limits { get; }

    /// <summary>
    /// Collect the script's <c>on(…)</c> registrations without any host call. Registration runs under the same
    /// per-slice limits, aggregate limits and promise-job guard as a handler run, bounded by
    /// <see cref="EventRuntimeLimits.MaxRegistrationTime"/> and <paramref name="cancellationToken"/> (FX-EVSEC3 B1).
    /// </summary>
    /// <exception cref="RegistrationSideEffectException">The script made a host call while registering.</exception>
    /// <exception cref="ResourceLimitExceededException">Registration exceeded a limit (time, slices, statements, memory).</exception>
    /// <exception cref="OperationCanceledException"><paramref name="cancellationToken"/> was cancelled.</exception>
    public HandlerRegistrationSet Register(CompiledEventScript script, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(script);
        cancellationToken.ThrowIfCancellationRequested();
        using var hostCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(hostCts.Token);
        var run = new Run(this, script, null, cancellationToken, hostCts, cts);
        try
        {
            var internals = run.Load();
            return new HandlerRegistrationSet(script.Meta, script.ScriptSha256, ReadRegistrations(internals));
        }
        catch (Exception ex) when (run.Fatal is { } fatal && !ReferenceEquals(ex, fatal))
        {
            throw fatal;
        }
        catch (JavaScriptException ex)
        {
            throw new EventScriptCompileException("Registration failed: " + ex.Message, ex);
        }
        catch (Exception ex) when (ex is JsonException or (InvalidOperationException and not ObjectDisposedException))
        {
            throw new EventScriptCompileException("Registration metadata is invalid: " + ex.Message, ex);
        }
        catch (Exception ex) when (run.Fatal is null && run.Translate(ex, cancellationToken) is { } translated && !ReferenceEquals(translated, ex))
        {
            throw translated;
        }
    }

    /// <summary>Execute the matched callback in a fresh engine.</summary>
    public async Task<HandlerRunResult> ExecuteAsync(CompiledEventScript script, EventRunRequest request, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(request);

        // Two tokens (RNEW4-M15): host calls observe hostCts, cancelled only by the caller, the wall-time limit, a fatal
        // failure or a drain timeout; the engine observes cts, which a waitFor suspend also cancels, so a sibling call
        // already begun in the ledger still reaches its host and records its outcome instead of being stranded.
        using var hostCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(hostCts.Token);
        var run = new Run(this, script, request, cancellationToken, hostCts, cts);
        Exception? error = null;
        try
        {
            await run.EnsureSessionPinnedAsync(cts.Token).ConfigureAwait(false);
            var internals = run.Load();
            if (!HasMatchingRegistration(internals, request.HandlerIndex, request.Event.Type))
            {
                throw new ArgumentException($"Registration #{request.HandlerIndex} does not handle '{request.Event.Type}'.", nameof(request));
            }

            run.BeginExecution();
            var invoke = internals.Get("invoke");
            var promise = run.Engine.Invoke(invoke, request.HandlerIndex, run.ContextJson());
            await promise.UnwrapIfPromiseAsync(cts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            error = ex;
        }

        await run.DrainAsync().ConfigureAwait(false);
        return run.Finish(error, cancellationToken);
    }

    private static bool HasMatchingRegistration(ObjectInstance internals, int handlerIndex, string expectedEventType)
    {
        var json = internals.Get("list").Call().AsString();
        if (handlerIndex < 0)
        {
            return false;
        }

        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (handlerIndex >= root.GetArrayLength())
        {
            return false;
        }

        return root[handlerIndex][0].ValueEquals(expectedEventType);
    }

    private static IReadOnlyList<EventRegistration> ReadRegistrations(ObjectInstance internals)
    {
        var json = internals.Get("list").Call().AsString();
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        var list = new List<EventRegistration>(root.GetArrayLength());
        foreach (var item in root.EnumerateArray())
        {
            var type = item[0].GetString()!;
            var optionsElement = item[1];
            var options = optionsElement.ValueKind == JsonValueKind.String
                ? JsonNode.Parse(optionsElement.GetString()!) as JsonObject
                : null;
            list.Add(new EventRegistration(list.Count, type, options));
        }

        return list;
    }

    /// <summary>The state of one engine: registration only (<c>request == null</c>) or a handler run.</summary>
    private sealed class Run
    {
        private readonly NoeEventRuntime _runtime;
        private readonly CompiledEventScript _script;
        private readonly EventRunRequest? _request;

        // The caller's token: _hostCts is linked to it.
        private readonly CancellationToken _callerToken;

        // Host calls (ledger, bridge, wait persistence); a waitFor suspend does not cancel it.
        private readonly CancellationTokenSource _hostCts;

        // The engine and the script; linked to _hostCts and also cancelled by every fatal outcome, a suspend included.
        private readonly CancellationTokenSource _cts;
        private readonly EventRuntimeLimits _limits;
        private readonly long _maxCpuTicks;
        private readonly long _sliceTimeoutTicks;

        // Wall-time bound of this engine: MaxWallTime for a handler run, MaxRegistrationTime for a registration pass.
        private readonly TimeSpan _maxWall;
        private readonly CallSession? _session;
        private readonly Lock _gate = new();
        private readonly List<HostCallTrace> _calls = [];
        private readonly List<PendingCall> _pending = [];
        private readonly Stopwatch _wall = Stopwatch.StartNew();
        private readonly long _clockMs;
        private bool _executing;
        private int _hostCalls;
        private long _responseBytes;

        // Whole-run totals of finished slices (guarded by _gate).
        private long _cpuTicks;
        private long _allocated;
        private int _slices;

        // The open slice (engine thread only).
        private int _sliceDepth;
        private bool _implicitSlice;
        private int _sliceThread;
        private long _sliceStartTicks;
        private long _sliceAllocBase;
        private long _sliceAllocSeen;
        private long _sliceAllocCarried;
        private long _sliceAllocBudget;
        private long _sliceTimeBudgetTicks;
        private bool _sliceAllocRunBound;
        private bool _sliceTimeRunBound;
        private Exception? _pendingAbort;

        public Run(
            NoeEventRuntime runtime, CompiledEventScript script, EventRunRequest? request, CancellationToken callerToken,
            CancellationTokenSource hostCts, CancellationTokenSource cts)
        {
            _runtime = runtime;
            _script = script;
            _request = request;
            _callerToken = callerToken;
            _hostCts = hostCts;
            _cts = cts;
            _limits = runtime.Limits;
            _maxCpuTicks = ToStopwatchTicks(_limits.MaxCpuTime);
            _sliceTimeoutTicks = ToStopwatchTicks(_limits.TimeoutPerSlice);
            var clock = request?.Clock ?? (request is null ? DateTimeOffset.UnixEpoch : DateTimeOffset.FromUnixTimeMilliseconds(request.Event.OccurredAtMs));
            _clockMs = clock.ToUnixTimeMilliseconds();
            if (request is not null)
            {
                var handlerVersion = request.HandlerVersion ?? $"{script.Meta.Name}@{script.Meta.Version}";
                var manifestDigest = request.ManifestDigest ?? ComputeCanonicalSha256Hex(script.Meta.Raw);
                _session = runtime._ledger.OpenSession(
                    request.HandlerRunId,
                    script.ScriptSha256,
                    request.Attempt,
                    handlerVersion,
                    manifestDigest,
                    request.PolicyDigest);
            }

            // Registration is bounded as well (FX-EVSEC3 B1): PublishVersionAsync and ScheduleAsync call it synchronously.
            _maxWall = request is null ? _limits.MaxRegistrationTime : _limits.MaxWallTime;
            hostCts.CancelAfter(_maxWall);
            Engine = CreateEngine(clock, request?.HandlerRunId ?? script.ScriptSha256);
        }

        public Engine Engine { get; }

        public Exception? Fatal { get; private set; }

        /// <summary>Evaluate the prelude and the script (the registration phase) and return the private internals.</summary>
        public ObjectInstance Load()
        {
            var internals = Engine.Evaluate(in Prelude).AsObject();
            var prepared = _script.Prepared;
            Engine.Execute(in prepared);
            ThrowIfFatal();
            return internals;
        }

        public ValueTask EnsureSessionPinnedAsync(CancellationToken cancellationToken) =>
            _session is null ? ValueTask.CompletedTask : _session.EnsurePinnedAsync(cancellationToken);

        public void BeginExecution() => _executing = true;

        public string ContextJson()
        {
            var request = _request!;
            using var buffer = new PooledByteBufferWriter(4096);
            using (var writer = new Utf8JsonWriter(buffer))
            {
                writer.WriteStartObject();
                writer.WriteStartObject("event"u8);
                writer.WriteString("id"u8, request.Event.Id);
                writer.WriteString("type"u8, request.Event.Type);
                writer.WriteNumber("occurredAtMs"u8, request.Event.OccurredAtMs);
                writer.WritePropertyName("payload"u8);
                request.Event.Payload.WriteTo(writer);
                writer.WriteEndObject();
                writer.WriteStartObject("run"u8);
                writer.WriteString("handlerRunId"u8, request.HandlerRunId);
                writer.WriteNumber("attempt"u8, request.Attempt);
                writer.WriteEndObject();
                writer.WriteEndObject();
            }

            return Encoding.UTF8.GetString(buffer.WrittenSpan);
        }

        public HandlerRunResult Finish(Exception? error, CancellationToken callerToken)
        {
            _wall.Stop();
            error = Fatal ?? Translate(error, callerToken);
            var status = error switch
            {
                null => HandlerRunStatus.Completed,
                SuspendForWaitException => HandlerRunStatus.Suspended,
                ReplayDivergenceException or CallInterruptedException or DrainTimeoutException => HandlerRunStatus.Interrupted,
                OperationCanceledException => HandlerRunStatus.Cancelled,
                _ => HandlerRunStatus.Failed,
            };
            lock (_gate)
            {
                var usage = new RunUsage(_hostCalls, Stopwatch.GetElapsedTime(0, _cpuTicks), _wall.Elapsed, _responseBytes, _allocated, _slices);
                return new HandlerRunResult(status, error, (error as SuspendForWaitException)?.Spec, [.. _calls], usage);
            }
        }

        /// <summary>Map an engine failure to the runtime's typed outcome (a limit, a caller cancellation or itself).</summary>
        public Exception? Translate(Exception? error, CancellationToken callerToken) => error switch
        {
            null => null,
            OperationCanceledException when callerToken.IsCancellationRequested => error,
            ExecutionCanceledException when callerToken.IsCancellationRequested => new OperationCanceledException(error.Message, error, callerToken),
            OperationCanceledException or ExecutionCanceledException when WallTimerFired || _wall.Elapsed >= _maxWall => WallLimit(error),
            MemoryLimitExceededException => new ResourceLimitExceededException("MemoryPerSlice", $"A slice allocated more than {_limits.MemoryBytesPerSlice / (1024 * 1024)} MiB.", error),
            TimeoutException => new ResourceLimitExceededException("TimeoutPerSlice", $"A slice ran longer than {_limits.TimeoutPerSlice}.", error),
            StatementsCountOverflowException => new ResourceLimitExceededException("MaxStatements", $"A slice ran more than {_limits.MaxStatementsPerSlice} statements.", error),
            RecursionDepthOverflowException => new ResourceLimitExceededException("MaxRecursion", $"Recursion deeper than {_limits.MaxRecursionDepth}.", error),
            _ => error,
        };

        private void ThrowIfFatal()
        {
            if (Fatal is { } fatal)
            {
                throw fatal;
            }
        }

        /// <summary>
        /// Record an error the script must not observe or catch, and stop the engine. A waitFor suspend stops only the
        /// script: host calls already begun keep their token, finish and record their outcome (RNEW4-M15). Every other
        /// fatal outcome cancels the host calls too.
        /// </summary>
        /// <param name="supersedeSuspend">Replace a recorded suspend (a drain timeout leaves calls needing reconciliation).</param>
        private void SetFatal(Exception error, bool supersedeSuspend = false)
        {
            lock (_gate)
            {
                if (Fatal is null || (supersedeSuspend && Fatal is SuspendForWaitException))
                {
                    Fatal = error;
                }
            }

            Cancel(_cts);
            if (error is not SuspendForWaitException)
            {
                Cancel(_hostCts);
            }
        }

        private static void Cancel(CancellationTokenSource source)
        {
            try
            {
                source.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private Engine CreateEngine(DateTimeOffset clock, string seedSource)
        {
            var engine = new Engine(options =>
            {
                options.Strict();
                options.DisableStringCompilation();
                options.LimitMemory(_limits.MemoryBytesPerSlice);
                options.TimeoutInterval(_limits.TimeoutPerSlice);
                options.MaxStatements(_limits.MaxStatementsPerSlice);
                options.LimitRecursion(_limits.MaxRecursionDepth);
                options.RegexTimeoutInterval(_limits.RegexTimeout);
                options.MaxArraySize(_limits.MaxArraySize);
                options.Constraints.StackOverflowGuard = true;
                options.Constraints.PromiseTimeout = Timeout.InfiniteTimeSpan;
                options.ExperimentalFeatures = ExperimentalFeature.TaskInterop;
                options.CancellationToken(_cts.Token);
                options.Culture = CultureInfo.InvariantCulture;
                options.TimeZone = TimeZoneInfo.Utc;
                options.TimeSystem = new RecordedTimeSystem(clock);
                options.Host.JobCallbacks = new SliceHooks(this);
                options.Constraint(new AggregateConstraint(this));
            });

            engine.SetValue("__noe_host__", new ClrFunction(engine, "host", HostCall, 2));
            engine.SetValue("__noe_seed__", Seed(seedSource));
            engine.SetValue("__noe_ops__", OpsJson);

            // The largest single allocation a guarded intrinsic may make (FX-EVSEC3 M1): one no slice of this run could
            // ever hold is refused with a RangeError before anything is allocated. The most values a metered native
            // iteration may collect (FX-EVSEC4 B1), and the host halves of the guards (FX-EVSEC4 M1). The prelude captures
            // them and deletes the globals before any script runs.
            FacadePrelude.Install(engine, Math.Min(_limits.MemoryBytesPerSlice, _limits.MaxAllocatedBytes), _limits.MaxArraySize);
            return engine;
        }

        private static double Seed(string handlerRunId)
        {
            ReadOnlySpan<byte> prefix = "noe-events-seed\0"u8;
            var maxBytes = prefix.Length + Encoding.UTF8.GetMaxByteCount(handlerRunId.Length);
            byte[]? rented = null;
            var buffer = maxBytes <= 256
                ? stackalloc byte[256]
                : (rented = ArrayPool<byte>.Shared.Rent(maxBytes)).AsSpan(0, maxBytes);
            try
            {
                prefix.CopyTo(buffer);
                var written = prefix.Length + Encoding.UTF8.GetBytes(handlerRunId.AsSpan(), buffer[prefix.Length..]);
                Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
                SHA256.HashData(buffer[..written], hash);
                return BinaryPrimitives.ReadUInt32BigEndian(hash);
            }
            finally
            {
                if (rented is not null)
                {
                    ArrayPool<byte>.Shared.Return(rented);
                }
            }
        }

        // ---- Host calls -------------------------------------------------------------------------------------------

        private JsValue HostCall(JsValue self, JsValue[] arguments)
        {
            var path = arguments.Length > 0 && arguments[0].IsString() ? arguments[0].AsString() : string.Empty;
            if (!_executing)
            {
                var error = new RegistrationSideEffectException(path);
                SetFatal(error);
                throw error;
            }

            var json = arguments.Length > 1 && arguments[1].IsString() ? arguments[1].AsString() : null;
            return JsValue.FromObject(Engine, HostCallAsync(path, json));
        }

        /// <summary>
        /// Wait (bounded by <see cref="EventRuntimeLimits.DrainTimeout"/>) for host calls still in flight after the script
        /// ended or failed, so their outcomes are recorded before the run reports. If calls remain in flight past
        /// <see cref="EventRuntimeLimits.DrainTimeout"/>, cancels the linked run token and records
        /// <see cref="DrainTimeoutException"/> so the run reports <see cref="HandlerRunStatus.Interrupted"/> rather than
        /// <see cref="HandlerRunStatus.Completed"/> (RMERGE-M8).
        /// </summary>
        public async Task DrainAsync()
        {
            PendingCall[] pending;
            lock (_gate)
            {
                pending = [.. _pending];
            }

            if (pending.Length == 0)
            {
                return;
            }

            var tasks = new Task[pending.Length];
            for (var i = 0; i < pending.Length; i++)
            {
                tasks[i] = pending[i].Task;
            }

            try
            {
                await Task.WhenAll(tasks).WaitAsync(_limits.DrainTimeout).ConfigureAwait(false);
            }
            catch (TimeoutException timeoutEx)
            {
                var outstanding = pending
                    .Where(static p => !p.Task.IsCompleted)
                    .Select(static p => p.Label)
                    .ToArray();
                if (outstanding.Length == 0)
                {
                    outstanding = pending.Select(static p => p.Label).ToArray();
                }

                // Set DrainTimeoutException as fatal BEFORE cancelling the host calls so cooperative bridges throwing
                // OperationCanceledException cannot overwrite the reconciliation-required outcome with Cancelled. It
                // supersedes a waitFor suspend: a sibling still in flight needs reconciliation, not a silent resume.
                SetFatal(new DrainTimeoutException(_limits.DrainTimeout, outstanding.Length, outstanding, timeoutEx), supersedeSuspend: true);
            }
            catch (Exception)
            {
                // All pending tasks completed (faulted/cancelled); their outcomes or fatal errors are already recorded.
            }
        }

        private async Task<string> HostCallAsync(string path, string? json)
        {
            if (_cts.IsCancellationRequested)
            {
                // The run is stopping (suspended, failed or cancelled): begin no new call, and leave the outcome and the
                // calls already begun untouched. The script never resumes, so the promise stays pending.
                return await new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously).Task.ConfigureAwait(false);
            }

            try
            {
                var pendingCall = new PendingCall(path);
                var dispatch = DispatchAsync(path, json, pendingCall);
                pendingCall.Task = dispatch;
                lock (_gate)
                {
                    _pending.Add(pendingCall);
                }

                return await dispatch.ConfigureAwait(false);
            }
            catch (HostCallFailedException failed)
            {
                return Envelope(null, failed.Reason);
            }
            catch (Exception ex)
            {
                SetFatal(ex);

                // The script never observes the failure: the promise stays pending and the run is cancelled.
                return await new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously).Task.ConfigureAwait(false);
            }
        }

        private async Task<string> DispatchAsync(string path, string? json, PendingCall pendingCall)
        {
            var count = Interlocked.Increment(ref _hostCalls);
            if (count > _limits.MaxHostCalls)
            {
                throw new ResourceLimitExceededException("MaxHostCalls", $"The run made more than {_limits.MaxHostCalls} host calls.");
            }

            if (!NoeEventsFacade.TryGet(path, out var operation))
            {
                throw new FacadeCallException(path, "unknown operation");
            }

            if (json is null || JsonNode.Parse(json) is not JsonObject options)
            {
                throw new FacadeCallException(path, "takes exactly one plain options object");
            }

            var stepKey = options["stepKey"] is JsonValue s && s.TryGetValue<string>(out var sk) && sk.Length is > 0 and <= 200 ? sk
                : throw new FacadeCallException(path, "requires a 'stepKey' string (1–200 characters)");
            pendingCall.StepKey = stepKey;
            string? itemKey = null;
            if (options["itemKey"] is { } itemNode)
            {
                itemKey = itemNode is JsonValue i && i.TryGetValue<string>(out var ik) && ik.Length <= 200 ? ik
                    : throw new FacadeCallException(path, "'itemKey' must be a string (≤ 200 characters)");
            }

            var capability = CapabilityManifest.Required(operation, options);
            if (!CapabilityManifest.Grants(_script.Meta.Capabilities, capability))
            {
                throw new CapabilityDeniedException(path, capability);
            }

            var arguments = new JsonObject();
            foreach (var (key, value) in options)
            {
                if (!Hashing.IdentityFields.Contains(key))
                {
                    arguments[key] = value?.DeepClone();
                }
            }

            var request = _request!;
            var hostToken = _hostCts.Token;
            var ticket = await _session!.BeginAsync(new CallRequest(path, stepKey, itemKey, arguments, operation.Resumable), hostToken).ConfigureAwait(false);
            Trace(path, stepKey, itemKey, ticket.Disposition);
            switch (ticket.Disposition)
            {
                case CallDisposition.Replayed:
                    return Envelope(Respond(ticket.ResultJson), null);
                case CallDisposition.ReplayedFailure:
                    return Envelope(null, ticket.Record.Error ?? "failed");
                case CallDisposition.StillWaiting:
                    throw new SuspendForWaitException(ticket.Record.Wait!);
            }

            if (string.Equals(path, "events.waitFor", StringComparison.Ordinal))
            {
                var spec = WaitSpec(ticket.Identity, stepKey, itemKey, arguments);
                await _session.SuspendAsync(ticket, spec, hostToken).ConfigureAwait(false);
                if (_runtime._onWaitSuspended is not null)
                {
                    await _runtime._onWaitSuspended(spec, hostToken).ConfigureAwait(false);
                }

                throw new SuspendForWaitException(spec);
            }

            var call = new HostCall(path, arguments, stepKey, itemKey, ticket.Identity, request.HandlerRunId, request.Attempt, _script.Meta, ticket.Disposition == CallDisposition.Reattach);
            JsonNode? result;
            try
            {
                result = await _runtime._bridge.InvokeAsync(call, hostToken).ConfigureAwait(false);
            }
            catch (HostCallFailedException failed)
            {
                await _session.FailAsync(ticket, failed.Reason, CancellationToken.None).ConfigureAwait(false);
                throw;
            }

            var resultJson = result is null ? null : Hashing.CanonicalJson(result);
            await _session.CompleteAsync(ticket, resultJson, CancellationToken.None).ConfigureAwait(false);
            return Envelope(Respond(resultJson), null);
        }

        private string? Respond(string? resultJson)
        {
            var bytes = resultJson is null ? 0 : Encoding.UTF8.GetByteCount(resultJson);
            if (Interlocked.Add(ref _responseBytes, bytes) > _limits.MaxResponseBytes)
            {
                throw new ResourceLimitExceededException("MaxResponseBytes", $"Host responses exceeded {_limits.MaxResponseBytes} bytes in total.");
            }

            return resultJson;
        }

        private WaitSubscriptionSpec WaitSpec(CallIdentity identity, string stepKey, string? itemKey, JsonObject arguments)
        {
            var type = arguments["type"] is JsonValue t && t.TryGetValue<string>(out var tt) && tt.Length > 0 ? tt
                : throw new FacadeCallException("events.waitFor", "'type' must be a non-empty string");
            var timeout = arguments["timeoutSeconds"] is JsonValue v && v.TryGetValue<double>(out var d) && d > 0 && d <= 30 * 24 * 3600 ? (long)Math.Ceiling(d)
                : throw new FacadeCallException("events.waitFor", "'timeoutSeconds' must be a positive number of at most 30 days");
            var filter = arguments["filter"] switch
            {
                null => null,
                JsonObject f => (JsonObject)f.DeepClone(),
                _ => throw new FacadeCallException("events.waitFor", "'filter' must be an object of JSON-Pointer scalars"),
            };
            return new WaitSubscriptionSpec(_request!.HandlerRunId, identity, stepKey, itemKey, type, filter, timeout, _clockMs + (timeout * 1000));
        }

        private static string Envelope(string? valueJson, string? error)
        {
            if (error is not null)
            {
                return new JsonObject { ["ok"] = false, ["error"] = error }.ToJsonString();
            }

            return valueJson is null ? "{\"ok\":true}" : "{\"ok\":true,\"value\":" + valueJson + "}";
        }

        private void Trace(string operation, string stepKey, string? itemKey, CallDisposition disposition)
        {
            lock (_gate)
            {
                _calls.Add(new HostCallTrace(operation, stepKey, itemKey, disposition));
            }
        }

        // ---- Aggregate metering (Astra M18, T15-H2) ---------------------------------------------------------------
        //
        // A slice is one synchronous stretch of script on the engine thread: a top-level engine entry (evaluate,
        // execute, invoke) or one promise job, where the script resumes after an await. Every slice is measured from
        // its first to its last instant, however long a single statement runs, and charged to the whole-run CPU and
        // allocation totals; nothing is skipped as "probably an await". Time between slices (an await) belongs to no
        // slice. Each slice's own budget is the per-slice limit capped by what is left of the run's budget, so a fresh
        // promise job never restores an exhausted run budget, and MaxSlicesPerRun bounds a loop whose every slice stays
        // tiny (for (;;) await null;).

        /// <summary>
        /// Open a slice. Nested openings (a job drained inside an open job) belong to the outermost slice. Returns
        /// <c>true</c> when this call opened the outermost slice.
        /// </summary>
        private bool BeginSlice(bool implicitSlice)
        {
            if (_sliceDepth++ > 0)
            {
                return false;
            }

            long cpuTicks;
            long allocated;
            int slices;
            lock (_gate)
            {
                cpuTicks = _cpuTicks;
                allocated = _allocated;
                slices = ++_slices;
            }

            _implicitSlice = implicitSlice;
            var remainingBytes = Math.Max(0, _limits.MaxAllocatedBytes - allocated);
            _sliceAllocRunBound = remainingBytes < _limits.MemoryBytesPerSlice;
            _sliceAllocBudget = Math.Min(_limits.MemoryBytesPerSlice, remainingBytes);
            var remainingTicks = Math.Max(0, _maxCpuTicks - cpuTicks);
            _sliceTimeRunBound = remainingTicks < _sliceTimeoutTicks;
            _sliceTimeBudgetTicks = Math.Min(_sliceTimeoutTicks, remainingTicks);
            if (slices > _limits.MaxSlicesPerRun)
            {
                // Recorded here; thrown by the job hook (EnterJob) or by the implicit slice's first constraint check.
                var limit = new ResourceLimitExceededException("MaxSlicesPerRun", $"The run ran more than {_limits.MaxSlicesPerRun} script slices (awaits).");
                _pendingAbort ??= limit;
                SetFatal(limit);
            }

            _sliceThread = Environment.CurrentManagedThreadId;
            _sliceAllocBase = GC.GetAllocatedBytesForCurrentThread();
            _sliceAllocSeen = _sliceAllocBase;
            _sliceAllocCarried = 0;
            _sliceStartTicks = Stopwatch.GetTimestamp();
            return true;
        }

        /// <summary>Close a slice: charge its whole duration and allocation to the run and enforce the run's totals.</summary>
        private void EndSlice()
        {
            if (_sliceDepth == 0 || --_sliceDepth > 0)
            {
                return;
            }

            var ticks = Math.Max(0, Stopwatch.GetTimestamp() - _sliceStartTicks);
            var bytes = SliceAllocation();
            _implicitSlice = false;
            long cpuTicks;
            long allocated;
            lock (_gate)
            {
                cpuTicks = _cpuTicks = SaturatingAdd(_cpuTicks, ticks);
                allocated = _allocated = SaturatingAdd(_allocated, bytes);
            }

            // The last statement of a slice is checked by no later constraint check: enforce the run's totals and this
            // slice's own budget here (FX-EVSEC3 M1), even when it was the handler's last statement. A hook must not throw
            // (Exit runs in a finally), so the run is stopped through its fatal outcome; the pending abort makes the next
            // statement check or promise job throw it, and Finish reports it instead of Completed.
            ResourceLimitExceededException? limit = null;
            if (cpuTicks > _maxCpuTicks)
            {
                limit = CpuLimit();
            }
            else if (allocated > _limits.MaxAllocatedBytes)
            {
                limit = AllocationLimit();
            }
            else if (bytes > _sliceAllocBudget)
            {
                limit = _sliceAllocRunBound ? AllocationLimit() : SliceMemoryLimit();
            }
            else if (ticks > _sliceTimeBudgetTicks)
            {
                limit = _sliceTimeRunBound ? CpuLimit() : SliceTimeLimit();
            }

            if (limit is not null)
            {
                _pendingAbort ??= limit;
                SetFatal(limit);
            }
        }

        /// <summary>Bytes allocated on the engine thread since the open slice began.</summary>
        private long SliceAllocation()
        {
            var thread = Environment.CurrentManagedThreadId;
            var current = GC.GetAllocatedBytesForCurrentThread();
            if (thread != _sliceThread)
            {
                // A slice runs synchronously on one thread; should it ever move, keep what was measured and go on here.
                _sliceAllocCarried = SaturatingAdd(_sliceAllocCarried, Math.Max(0, _sliceAllocSeen - _sliceAllocBase));
                _sliceAllocBase = current;
                _sliceThread = thread;
            }

            _sliceAllocSeen = current;
            return SaturatingAdd(_sliceAllocCarried, Math.Max(0, current - _sliceAllocBase));
        }

        // Called on the engine thread before every statement (an exact, never amortized constraint). The prelude makes
        // every native loop over an iterator step through a script function (FX-EVSEC4 B1), so this also runs between
        // any two steps of Promise.all, a typed array built from an iterable, a Set method and the like.
        private void CheckActivity()
        {
            if (_pendingAbort is { } pending)
            {
                throw pending;
            }

            if (_sliceDepth == 0)
            {
                // Script outside a promise job runs inside a top-level entry; the entry's closing reset ends the slice.
                BeginSlice(implicitSlice: true);
                if (_pendingAbort is { } overSlices)
                {
                    throw overSlices;
                }
            }

            var elapsed = Stopwatch.GetTimestamp() - _sliceStartTicks;
            if (SliceAllocation() > _sliceAllocBudget)
            {
                Abort(_sliceAllocRunBound ? AllocationLimit() : SliceMemoryLimit());
            }

            if (elapsed > _sliceTimeBudgetTicks)
            {
                Abort(_sliceTimeRunBound ? CpuLimit() : SliceTimeLimit());
            }

            if (_wall.Elapsed > _maxWall)
            {
                Abort(WallLimit());
            }
        }

        // The engine resets its constraints when a top-level entry starts and ends: the end closes the entry's slice.
        private void OnConstraintsReset()
        {
            if (_implicitSlice && _sliceDepth == 1)
            {
                EndSlice();
            }
        }

        /// <summary>
        /// Enter a promise job (FX-EVSEC3 B1). A job may run no statement at all: a promise loop built from native
        /// functions (<c>obj.then = Promise.prototype.then.bind(p)</c>) re-queues itself forever without one, and Jint's
        /// drain loop checks no constraint between jobs, so the statement check never sees a pending abort, a fatal outcome,
        /// a cancellation or the wall clock. This hook runs before every job: it refuses to run one once the run must stop,
        /// and throwing here ends Jint's drain (the exception leaves <c>RunAvailableContinuations</c> and the engine entry
        /// that drained it). Nothing is opened before a refusal, so the slice bookkeeping stays balanced without the
        /// <c>Exit</c> Jint skips when <c>Enter</c> throws.
        /// </summary>
        private void EnterJob(Engine engine)
        {
            if (_implicitSlice)
            {
                // A job drained inside a top-level entry: the entry's slice ends here, the job is a slice of its own.
                EndSlice();
            }

            ThrowIfStopping();
            if (BeginSlice(implicitSlice: false))
            {
                // Jint's own per-slice limits (statements, memory, time) restart with each outermost slice; the run
                // budget does not, and this slice's budget is already capped by what is left of it.
                engine.Constraints.Reset();
            }

            if (_pendingAbort is { } overSlices)
            {
                // BeginSlice found the run past MaxSlicesPerRun: close the slice just opened, then refuse the job.
                EndSlice();
                throw overSlices;
            }
        }

        /// <summary>Throw when the run must not run another promise job (pending abort, fatal outcome, wall time, cancellation).</summary>
        private void ThrowIfStopping()
        {
            if (_pendingAbort is { } pending)
            {
                throw pending;
            }

            if (Fatal is { } fatal)
            {
                throw fatal;
            }

            if (_wall.Elapsed > _maxWall || WallTimerFired)
            {
                Abort(WallLimit());
            }

            if (_cts.IsCancellationRequested)
            {
                throw new OperationCanceledException(_cts.Token);
            }
        }

        /// <summary>
        /// Whether the wall-time timer (<see cref="CancellationTokenSource.CancelAfter(TimeSpan)"/> on <c>_hostCts</c>) has
        /// fired. Only the caller, a fatal outcome (recorded first) or that timer cancel the host token, so this needs no
        /// clock comparison: a timer may fire slightly before the stopwatch reaches the limit.
        /// </summary>
        private bool WallTimerFired => Fatal is null && _hostCts.IsCancellationRequested && !_callerToken.IsCancellationRequested;

        private ResourceLimitExceededException WallLimit(Exception? inner = null) => _request is null
            ? new("MaxRegistrationTime", $"Registration exceeded its {_limits.MaxRegistrationTime} wall-time limit.", inner)
            : new("MaxWallTime", $"The run exceeded its {_limits.MaxWallTime} wall-time limit.", inner);

        private ResourceLimitExceededException CpuLimit() =>
            new("MaxCpuTime", $"The run used more than {_limits.MaxCpuTime} of script CPU time.");

        private ResourceLimitExceededException AllocationLimit() =>
            new("MaxAllocatedBytes", $"The run allocated more than {_limits.MaxAllocatedBytes} bytes in total.");

        private ResourceLimitExceededException SliceMemoryLimit() =>
            new("MemoryPerSlice", $"A slice allocated more than {_limits.MemoryBytesPerSlice / (1024 * 1024)} MiB.");

        private ResourceLimitExceededException SliceTimeLimit() =>
            new("TimeoutPerSlice", $"A slice ran longer than {_limits.TimeoutPerSlice}.");

        private void Abort(Exception error)
        {
            _pendingAbort ??= error;
            SetFatal(error);
            throw error;
        }

        private static long SaturatingAdd(long a, long b)
        {
            var sum = a + b;
            return ((a ^ sum) & (b ^ sum)) < 0 ? long.MaxValue : sum;
        }

        /// <summary><see cref="Stopwatch"/> ticks of a limit; an infinite or out-of-range limit means no limit.</summary>
        private static long ToStopwatchTicks(TimeSpan limit)
        {
            if (limit == Timeout.InfiniteTimeSpan)
            {
                return long.MaxValue;
            }

            var ticks = limit.TotalSeconds * Stopwatch.Frequency;
            return ticks >= long.MaxValue ? long.MaxValue : Math.Max(0, (long)ticks);
        }

        private sealed class AggregateConstraint(Run run) : Constraint
        {
            public override void Check() => run.CheckActivity();

            public override void Reset() => run.OnConstraintsReset();
        }

        // A promise job is where the script resumes after an await: a new slice.
        private sealed class SliceHooks(Run run) : JobCallbackHooks
        {
            private static readonly object Slice = new();

            protected override object? Capture(Engine engine) => Slice;

            protected override object? Enter(Engine engine, object hostDefined)
            {
                run.EnterJob(engine);
                return null;
            }

            protected override void Exit(Engine engine, object? token) => run.EndSlice();
        }

        private sealed class PendingCall(string operation)
        {
            public string Operation { get; } = operation;

            public string? StepKey { get; set; }

            public Task Task { get; set; } = Task.CompletedTask;

            public string Label => string.IsNullOrEmpty(StepKey) ? Operation : $"{Operation}:{StepKey}";
        }
    }

    private static string ComputeCanonicalSha256Hex(JsonNode? node)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            WriteCanonicalJson(writer, node);
        }

        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(buffer.WrittenSpan, hash);
        return Convert.ToHexStringLower(hash);
    }

    private static void WriteCanonicalJson(Utf8JsonWriter writer, JsonNode? node)
    {
        switch (node)
        {
            case null:
                writer.WriteNullValue();
                break;
            case JsonObject obj:
                writer.WriteStartObject();
                var count = obj.Count;
                if (count == 1)
                {
                    foreach (var pair in obj)
                    {
                        writer.WritePropertyName(pair.Key);
                        WriteCanonicalJson(writer, pair.Value);
                    }
                }
                else if (count > 1)
                {
                    var rented = ArrayPool<KeyValuePair<string, JsonNode?>>.Shared.Rent(count);
                    try
                    {
                        var idx = 0;
                        foreach (var pair in obj)
                        {
                            rented[idx++] = pair;
                        }

                        Array.Sort(rented, 0, idx, OrdinalKeyComparer.Instance);
                        for (var i = 0; i < idx; i++)
                        {
                            writer.WritePropertyName(rented[i].Key);
                            WriteCanonicalJson(writer, rented[i].Value);
                        }
                    }
                    finally
                    {
                        Array.Clear(rented, 0, count);
                        ArrayPool<KeyValuePair<string, JsonNode?>>.Shared.Return(rented);
                    }
                }

                writer.WriteEndObject();
                break;
            case JsonArray array:
                writer.WriteStartArray();
                foreach (var item in array)
                {
                    WriteCanonicalJson(writer, item);
                }

                writer.WriteEndArray();
                break;
            case JsonValue value when value.TryGetValue<double>(out var number) && value.GetValueKind() == JsonValueKind.Number:
                writer.WriteNumberValue(number);
                break;
            default:
                node.WriteTo(writer);
                break;
        }
    }

    private sealed class OrdinalKeyComparer : IComparer<KeyValuePair<string, JsonNode?>>
    {
        public static readonly OrdinalKeyComparer Instance = new();

        public int Compare(KeyValuePair<string, JsonNode?> x, KeyValuePair<string, JsonNode?> y) =>
            string.CompareOrdinal(x.Key, y.Key);
    }

    private sealed class PooledByteBufferWriter(int initialCapacity) : IBufferWriter<byte>, IDisposable
    {
        private byte[] _buffer = ArrayPool<byte>.Shared.Rent(initialCapacity);
        private int _index;

        public ReadOnlySpan<byte> WrittenSpan => _buffer.AsSpan(0, _index);

        public void Advance(int count) => _index += count;

        public Memory<byte> GetMemory(int sizeHint = 0)
        {
            EnsureCapacity(sizeHint);
            return _buffer.AsMemory(_index);
        }

        public Span<byte> GetSpan(int sizeHint = 0)
        {
            EnsureCapacity(sizeHint);
            return _buffer.AsSpan(_index);
        }

        private void EnsureCapacity(int sizeHint)
        {
            var required = sizeHint > 0 ? sizeHint : 256;
            if (_buffer.Length - _index >= required)
            {
                return;
            }

            var newSize = Math.Max(_buffer.Length * 2, _index + required);
            var replacement = ArrayPool<byte>.Shared.Rent(newSize);
            _buffer.AsSpan(0, _index).CopyTo(replacement);
            var old = _buffer;
            _buffer = replacement;
            ArrayPool<byte>.Shared.Return(old, clearArray: true);
        }

        public void Dispose()
        {
            var buffer = _buffer;
            _buffer = [];
            if (buffer.Length > 0)
            {
                ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
            }
        }
    }

    private sealed class RecordedTimeSystem(DateTimeOffset clock) : DefaultTimeSystem(TimeZoneInfo.Utc, CultureInfo.InvariantCulture)
    {
        public override DateTimeOffset GetUtcNow() => clock.ToUniversalTime();
    }
}
