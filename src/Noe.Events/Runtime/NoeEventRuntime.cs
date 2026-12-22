using System.Buffers;
using System.Buffers.Binary;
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
            if (!HasMatchingRegistration(run.Engine, internals, request.HandlerIndex, request.Event.Type))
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

    private static bool HasMatchingRegistration(Engine engine, ObjectInstance internals, int handlerIndex, string expectedEventType)
    {
        if (handlerIndex < 0)
        {
            return false;
        }

        var type = engine.Call(internals.Get("typeAt"), JsValue.Undefined, [(JsValue)handlerIndex]);
        return type.IsString() && string.Equals(type.AsString(), expectedEventType, StringComparison.Ordinal);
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
        private readonly CompiledEventScript _script;
        private readonly EventRunRequest? _request;
        private readonly EventRuntimeLimits _limits;
        private readonly CancellationTokenSource _cts;
        private readonly SliceBudgetTracker _budget;
        private readonly RunHostDispatcher _dispatcher;

        public Run(
            NoeEventRuntime runtime, CompiledEventScript script, EventRunRequest? request, CancellationToken callerToken,
            CancellationTokenSource hostCts, CancellationTokenSource cts)
        {
            _script = script;
            _request = request;
            _limits = runtime.Limits;
            _cts = cts;
            var clock = request?.Clock ?? (request is null ? DateTimeOffset.UnixEpoch : DateTimeOffset.FromUnixTimeMilliseconds(request.Event.OccurredAtMs));
            var clockMs = clock.ToUnixTimeMilliseconds();
            _budget = new SliceBudgetTracker(_limits, isRegistration: request is null, callerToken, hostCts, cts);
            _dispatcher = new RunHostDispatcher(
                runtime._bridge,
                runtime._ledger,
                runtime._onWaitSuspended,
                script,
                request,
                _limits,
                clockMs,
                hostCts,
                cts,
                _budget);
            Engine = CreateEngine(clock, request?.HandlerRunId ?? script.ScriptSha256);
        }

        public Engine Engine { get; }

        public Exception? Fatal => _budget.Fatal;

        /// <summary>Evaluate the prelude and the script (the registration phase) and return the private internals.</summary>
        public ObjectInstance Load()
        {
            var internals = Engine.Evaluate(in Prelude).AsObject();
            var prepared = _script.Prepared;
            Engine.Execute(in prepared);
            _budget.ThrowIfFatal();
            return internals;
        }

        public ValueTask EnsureSessionPinnedAsync(CancellationToken cancellationToken) =>
            _dispatcher.EnsureSessionPinnedAsync(cancellationToken);

        public void BeginExecution() => _dispatcher.BeginExecution();

        public Task DrainAsync() => _dispatcher.DrainAsync();

        public Exception? Translate(Exception? error, CancellationToken callerToken) =>
            _budget.Translate(error, callerToken);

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
            var usage = _budget.StopAndBuildUsage(_dispatcher.HostCalls, _dispatcher.ResponseBytes);
            error = _budget.Fatal ?? _budget.Translate(error, callerToken);
            var status = error switch
            {
                null => HandlerRunStatus.Completed,
                SuspendForWaitException => HandlerRunStatus.Suspended,
                ReplayDivergenceException or CallInterruptedException or DrainTimeoutException => HandlerRunStatus.Interrupted,
                OperationCanceledException => HandlerRunStatus.Cancelled,
                _ => HandlerRunStatus.Failed,
            };
            return new HandlerRunResult(status, error, (error as SuspendForWaitException)?.Spec, _dispatcher.SnapshotCalls(), usage);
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
                options.Host.JobCallbacks = _budget.CreateJobHooks();
                options.Constraint(_budget.CreateConstraint());
            });

            engine.SetValue("__noe_host__", new ClrFunction(engine, "host", (self, args) => _dispatcher.HostCall(engine, self, args), 2));
            engine.SetValue("__noe_seed__", Seed(seedSource));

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
    }

    private sealed class RecordedTimeSystem(DateTimeOffset clock) : DefaultTimeSystem(TimeZoneInfo.Utc, CultureInfo.InvariantCulture)
    {
        public override DateTimeOffset GetUtcNow() => clock.ToUniversalTime();
    }
}
