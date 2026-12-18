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
        _onWaitSuspended = onWaitSuspended;
    }

    public EventRuntimeLimits Limits { get; }

    /// <summary>Collect the script's <c>on(…)</c> registrations without any host call.</summary>
    /// <exception cref="RegistrationSideEffectException">The script made a host call while registering.</exception>
    public HandlerRegistrationSet Register(CompiledEventScript script)
    {
        ArgumentNullException.ThrowIfNull(script);
        using var cts = new CancellationTokenSource();
        var run = new Run(this, script, null, cts);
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
    }

    /// <summary>Execute the matched callback in a fresh engine.</summary>
    public async Task<HandlerRunResult> ExecuteAsync(CompiledEventScript script, EventRunRequest request, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(request);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var run = new Run(this, script, request, cts);
        Exception? error = null;
        try
        {
            await run.EnsureSessionPinnedAsync(cts.Token).ConfigureAwait(false);
            var internals = run.Load();
            var registrations = ReadRegistrations(internals);
            if (request.HandlerIndex < 0 || request.HandlerIndex >= registrations.Count
                || !string.Equals(registrations[request.HandlerIndex].Type, request.Event.Type, StringComparison.Ordinal))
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

    private static IReadOnlyList<EventRegistration> ReadRegistrations(ObjectInstance internals)
    {
        var json = internals.Get("list").Call().AsString();
        var list = new List<EventRegistration>();
        foreach (var item in JsonNode.Parse(json)!.AsArray())
        {
            var pair = item!.AsArray();
            var options = pair[1] is JsonValue o && o.TryGetValue<string>(out var text) ? JsonNode.Parse(text) as JsonObject : null;
            list.Add(new EventRegistration(list.Count, pair[0]!.GetValue<string>(), options));
        }

        return list;
    }

    /// <summary>The state of one engine: registration only (<c>request == null</c>) or a handler run.</summary>
    private sealed class Run
    {
        private readonly NoeEventRuntime _runtime;
        private readonly CompiledEventScript _script;
        private readonly EventRunRequest? _request;
        private readonly CancellationTokenSource _cts;
        private readonly EventRuntimeLimits _limits;
        private readonly CallSession? _session;
        private readonly Lock _gate = new();
        private readonly List<HostCallTrace> _calls = [];
        private readonly List<PendingCall> _pending = [];
        private readonly Stopwatch _wall = Stopwatch.StartNew();
        private readonly long _clockMs;
        private bool _executing;
        private int _hostCalls;
        private long _responseBytes;
        private long _cpuTicks;
        private long _allocated;
        private long _lastCheck;
        private long _lastAllocation;
        private int _lastThread = -1;

        public Run(NoeEventRuntime runtime, CompiledEventScript script, EventRunRequest? request, CancellationTokenSource cts)
        {
            _runtime = runtime;
            _script = script;
            _request = request;
            _cts = cts;
            _limits = runtime.Limits;
            var clock = request?.Clock ?? (request is null ? DateTimeOffset.UnixEpoch : DateTimeOffset.FromUnixTimeMilliseconds(request.Event.OccurredAtMs));
            _clockMs = clock.ToUnixTimeMilliseconds();
            if (request is not null)
            {
                var handlerVersion = request.HandlerVersion ?? $"{script.Meta.Name}@{script.Meta.Version}";
                var manifestDigest = request.ManifestDigest ?? Hashing.Sha256Hex(Hashing.CanonicalJson(script.Meta.Raw));
                _session = runtime._ledger.OpenSession(
                    request.HandlerRunId,
                    script.ScriptSha256,
                    request.Attempt,
                    handlerVersion,
                    manifestDigest,
                    request.PolicyDigest);
                cts.CancelAfter(_limits.MaxWallTime);
            }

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
            var ctx = new JsonObject
            {
                ["event"] = new JsonObject
                {
                    ["id"] = request.Event.Id,
                    ["type"] = request.Event.Type,
                    ["occurredAtMs"] = request.Event.OccurredAtMs,
                    ["payload"] = request.Event.Payload.DeepClone(),
                },
                ["run"] = new JsonObject { ["handlerRunId"] = request.HandlerRunId, ["attempt"] = request.Attempt },
            };
            return ctx.ToJsonString();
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
                var usage = new RunUsage(_hostCalls, Stopwatch.GetElapsedTime(0, _cpuTicks), _wall.Elapsed, _responseBytes, _allocated);
                return new HandlerRunResult(status, error, (error as SuspendForWaitException)?.Spec, [.. _calls], usage);
            }
        }

        private Exception? Translate(Exception? error, CancellationToken callerToken) => error switch
        {
            null => null,
            OperationCanceledException when callerToken.IsCancellationRequested => error,
            OperationCanceledException or ExecutionCanceledException when _wall.Elapsed >= _limits.MaxWallTime =>
                new ResourceLimitExceededException("MaxWallTime", $"The run exceeded its {_limits.MaxWallTime} wall-time limit.", error),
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

        /// <summary>Record an error the script must not observe or catch, and stop the engine.</summary>
        private void SetFatal(Exception error)
        {
            lock (_gate)
            {
                Fatal ??= error;
            }

            try
            {
                _cts.Cancel();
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
            return engine;
        }

        private static double Seed(string handlerRunId) =>
            BinaryPrimitives.ReadUInt32BigEndian(SHA256.HashData(Encoding.UTF8.GetBytes("noe-events-seed\0" + handlerRunId)));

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

                // Set DrainTimeoutException as fatal BEFORE cancelling _cts so cooperative bridges throwing
                // OperationCanceledException cannot overwrite the reconciliation-required outcome with Cancelled.
                SetFatal(new DrainTimeoutException(_limits.DrainTimeout, outstanding.Length, outstanding, timeoutEx));
            }
            catch (Exception)
            {
                // All pending tasks completed (faulted/cancelled); their outcomes or fatal errors are already recorded.
            }
        }

        private async Task<string> HostCallAsync(string path, string? json)
        {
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
            var ticket = await _session!.BeginAsync(new CallRequest(path, stepKey, itemKey, arguments, operation.Resumable), _cts.Token).ConfigureAwait(false);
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
                await _session.SuspendAsync(ticket, spec, _cts.Token).ConfigureAwait(false);
                if (_runtime._onWaitSuspended is not null)
                {
                    await _runtime._onWaitSuspended(spec, _cts.Token).ConfigureAwait(false);
                }

                throw new SuspendForWaitException(spec);
            }

            var call = new HostCall(path, arguments, stepKey, itemKey, ticket.Identity, request.HandlerRunId, request.Attempt, _script.Meta, ticket.Disposition == CallDisposition.Reattach);
            JsonNode? result;
            try
            {
                result = await _runtime._bridge.InvokeAsync(call, _cts.Token).ConfigureAwait(false);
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

        // ---- Aggregate metering (Astra M18) ----------------------------------------------------------------------

        // Called on the engine thread while JavaScript runs. Two close checks bound the script's own time; a longer gap is
        // time it waited (an await), which neither the CPU nor the allocation counter charges.
        private void CheckActivity()
        {
            var now = Stopwatch.GetTimestamp();
            var thread = Environment.CurrentManagedThreadId;
            var allocated = GC.GetAllocatedBytesForCurrentThread();
            if (_lastCheck != 0 && thread == _lastThread && now - _lastCheck < Stopwatch.Frequency / 200)
            {
                _cpuTicks += now - _lastCheck;
                _allocated += Math.Max(0, allocated - _lastAllocation);
            }

            _lastCheck = now;
            _lastThread = thread;
            _lastAllocation = allocated;
            if (Stopwatch.GetElapsedTime(0, _cpuTicks) > _limits.MaxCpuTime)
            {
                Abort(new ResourceLimitExceededException("MaxCpuTime", $"The run used more than {_limits.MaxCpuTime} of script CPU time."));
            }

            if (_allocated > _limits.MaxAllocatedBytes)
            {
                Abort(new ResourceLimitExceededException("MaxAllocatedBytes", $"The run allocated more than {_limits.MaxAllocatedBytes} bytes in total."));
            }

            if (_wall.Elapsed > _limits.MaxWallTime)
            {
                Abort(new ResourceLimitExceededException("MaxWallTime", $"The run exceeded its {_limits.MaxWallTime} wall-time limit."));
            }
        }

        private void Abort(Exception error)
        {
            SetFatal(error);
            throw error;
        }

        private sealed class AggregateConstraint(Run run) : Constraint
        {
            public override void Check() => run.CheckActivity();

            public override void Reset()
            {
            }
        }

        // A promise job is where the script resumes after an await: a new slice, so Jint's per-slice limits restart.
        private sealed class SliceHooks(Run run) : JobCallbackHooks
        {
            private static readonly object Slice = new();

            protected override object? Capture(Engine engine) => Slice;

            protected override object? Enter(Engine engine, object hostDefined)
            {
                engine.Constraints.Reset();
                run._lastCheck = 0;
                return null;
            }

            protected override void Exit(Engine engine, object? token)
            {
            }
        }

        private sealed class PendingCall(string operation)
        {
            public string Operation { get; } = operation;

            public string? StepKey { get; set; }

            public Task Task { get; set; } = Task.CompletedTask;

            public string Label => string.IsNullOrEmpty(StepKey) ? Operation : $"{Operation}:{StepKey}";
        }
    }

    private sealed class RecordedTimeSystem(DateTimeOffset clock) : DefaultTimeSystem(TimeZoneInfo.Utc, CultureInfo.InvariantCulture)
    {
        public override DateTimeOffset GetUtcNow() => clock.ToUniversalTime();
    }
}
