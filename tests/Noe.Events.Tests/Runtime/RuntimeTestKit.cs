using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

/// <summary>Thrown by a test bridge to simulate the process dying mid-call.</summary>
public sealed class SimulatedCrashException(string message) : Exception(message);

/// <summary>A bridge that records every call and answers through a configurable handler.</summary>
public sealed class RecordingBridge : IEventHostBridge
{
    private readonly ConcurrentQueue<HostCall> _calls = new();

    public Func<HostCall, Task<JsonNode?>> Handler { get; set; } = static call =>
        Task.FromResult<JsonNode?>(new JsonObject { ["ok"] = true, ["operation"] = call.Operation, ["stepKey"] = call.StepKey });

    /// <summary>When set, answers instead of <see cref="Handler"/> and also sees the host-call token.</summary>
    public Func<HostCall, CancellationToken, Task<JsonNode?>>? TokenHandler { get; set; }

    public IReadOnlyList<HostCall> Calls => [.. _calls];

    public int Count(string operation) => Calls.Count(c => c.Operation == operation);

    public HostCall Single(string operation) => Assert.Single(Calls, c => c.Operation == operation);

    public async ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
    {
        _calls.Enqueue(call);
        return TokenHandler is { } tokenHandler
            ? await tokenHandler(call, cancellationToken).ConfigureAwait(false)
            : await Handler(call).ConfigureAwait(false);
    }
}

internal static class Kit
{
    public static readonly DateTimeOffset Clock = new(2026, 12, 18, 9, 30, 0, TimeSpan.Zero);

    private static readonly Lazy<CompiledEventScript> DefaultFlow = new(() => EventScriptCompiler.Compile(DefaultHandlers.DefaultPrFlow));

    public static CompiledEventScript DefaultPrFlow => DefaultFlow.Value;

    public static EventEnvelope Event(string type, JsonObject payload, string id = "evt-1") =>
        new(id, type, Clock.ToUnixTimeMilliseconds(), payload);

    public static JsonObject PrCreatedPayload(string headSha = "abc1234def5678") => new()
    {
        ["prNumber"] = 42,
        ["headSha"] = headSha,
        ["baseSha"] = "0011223344",
        ["baseRef"] = "main",
        ["draft"] = false,
    };

    public static (NoeEventRuntime Runtime, RecordingBridge Bridge, DurableCallLedger Ledger) Create(
        ICallStore? store = null, EventRuntimeLimits? limits = null)
    {
        var bridge = new RecordingBridge();
        var ledger = new DurableCallLedger(store ?? new InMemoryCallStore());
        return (new NoeEventRuntime(bridge, ledger, limits), bridge, ledger);
    }

    public static Task<HandlerRunResult> RunAsync(
        this NoeEventRuntime runtime,
        CompiledEventScript script,
        EventEnvelope evt,
        string handlerRunId = "run-1",
        int attempt = 1)
    {
        var registrations = runtime.Register(script);
        var index = registrations.For(evt.Type).First().Index;
        return runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = handlerRunId,
            HandlerIndex = index,
            Event = evt,
            Attempt = attempt,
            Clock = Clock,
        });
    }

    public static string Script(string body, string capabilities = "\"bot.postSummary\"", string imports = "on, bot") => $$"""
import { {{imports}} } from "@noe/events";

export const meta = { name: "test-handler", version: 1, capabilities: [{{capabilities}}] };

{{body}}
""";

    public static void AssertCompleted(HandlerRunResult result) =>
        Assert.True(result.Status == HandlerRunStatus.Completed, $"Expected Completed but was {result.Status}: {result.Error}");
}
