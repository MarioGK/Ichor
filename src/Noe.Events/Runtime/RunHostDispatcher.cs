using System.Text;
using System.Text.Json.Nodes;
using Jint;
using Jint.Native;
using Noe.Events.Catalog;
using Noe.Events.Replay;

namespace Noe.Events.Runtime;

/// <summary>
/// Routes facade host calls for one engine run through the capability check, <see cref="DurableCallLedger"/>,
/// and <see cref="IEventHostBridge"/>, enforces host-call and response-byte caps, and drains in-flight calls
/// when the script finishes or stops.
/// </summary>
internal sealed class RunHostDispatcher
{
    private readonly IEventHostBridge _bridge;
    private readonly Func<WaitSubscriptionSpec, CancellationToken, ValueTask>? _onWaitSuspended;
    private readonly CompiledEventScript _script;
    private readonly EventRunRequest? _request;
    private readonly EventRuntimeLimits _limits;
    private readonly long _clockMs;
    private readonly CancellationTokenSource _hostCts;
    private readonly CancellationTokenSource _cts;
    private readonly SliceBudgetTracker _budget;
    private readonly CallSession? _session;
    private readonly Lock _gate = new();
    private readonly List<HostCallTrace> _calls = [];
    private readonly List<PendingCall> _pending = [];
    private bool _executing;
    private int _hostCalls;
    private long _responseBytes;

    public RunHostDispatcher(
        IEventHostBridge bridge,
        DurableCallLedger ledger,
        Func<WaitSubscriptionSpec, CancellationToken, ValueTask>? onWaitSuspended,
        CompiledEventScript script,
        EventRunRequest? request,
        EventRuntimeLimits limits,
        long clockMs,
        CancellationTokenSource hostCts,
        CancellationTokenSource cts,
        SliceBudgetTracker budget)
    {
        _bridge = bridge;
        _onWaitSuspended = onWaitSuspended;
        _script = script;
        _request = request;
        _limits = limits;
        _clockMs = clockMs;
        _hostCts = hostCts;
        _cts = cts;
        _budget = budget;

        if (request is not null)
        {
            var handlerVersion = request.HandlerVersion ?? $"{script.Meta.Name}@{script.Meta.Version}";
            // Recompute from script.Meta.Raw when request.ManifestDigest is omitted so direct caller mutations
            // to Meta.Raw are never masked; durable runs always pass request.ManifestDigest explicitly.
            var manifestDigest = request.ManifestDigest ?? Hashing.CanonicalSha256Hex(script.Meta.Raw);
            _session = ledger.OpenSession(
                request.HandlerRunId,
                script.ScriptSha256,
                request.Attempt,
                handlerVersion,
                manifestDigest,
                request.PolicyDigest);
        }
    }

    public int HostCalls => Volatile.Read(ref _hostCalls);

    public long ResponseBytes => Volatile.Read(ref _responseBytes);

    public ValueTask EnsureSessionPinnedAsync(CancellationToken cancellationToken) =>
        _session is null ? ValueTask.CompletedTask : _session.EnsurePinnedAsync(cancellationToken);

    public void BeginExecution() => _executing = true;

    public IReadOnlyList<HostCallTrace> SnapshotCalls()
    {
        lock (_gate)
        {
            return [.. _calls];
        }
    }

    public JsValue HostCall(Engine engine, JsValue self, JsValue[] arguments)
    {
        var path = arguments.Length > 0 && arguments[0].IsString() ? arguments[0].AsString() : string.Empty;
        if (!_executing)
        {
            var error = new RegistrationSideEffectException(path);
            _budget.SetFatal(error);
            throw error;
        }

        var json = arguments.Length > 1 && arguments[1].IsString() ? arguments[1].AsString() : null;
        return JsValue.FromObject(engine, HostCallAsync(path, json));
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
            _budget.SetFatal(new DrainTimeoutException(_limits.DrainTimeout, outstanding.Length, outstanding, timeoutEx), supersedeSuspend: true);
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
            _budget.SetFatal(ex);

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
            if (_onWaitSuspended is not null)
            {
                await _onWaitSuspended(spec, hostToken).ConfigureAwait(false);
            }

            throw new SuspendForWaitException(spec);
        }

        var call = new HostCall(path, arguments, stepKey, itemKey, ticket.Identity, request.HandlerRunId, request.Attempt, _script.Meta, ticket.Disposition == CallDisposition.Reattach);
        JsonNode? result;
        try
        {
            result = await _bridge.InvokeAsync(call, hostToken).ConfigureAwait(false);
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

    private sealed class PendingCall(string operation)
    {
        public string Operation { get; } = operation;

        public string? StepKey { get; set; }

        public Task Task { get; set; } = Task.CompletedTask;

        public string Label => string.IsNullOrEmpty(StepKey) ? Operation : $"{Operation}:{StepKey}";
    }
}
