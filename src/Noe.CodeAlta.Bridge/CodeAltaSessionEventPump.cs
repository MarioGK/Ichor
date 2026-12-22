using System.Text;
using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Orchestration.NoeBridge;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.CodeAlta.Bridge;

/// <summary>Includes the upstream item for projections that need completed messages or interaction IDs.</summary>
public sealed record LiveSessionEvent(ProviderSession Session, CommandId CommandId, NoeSessionEvent Event,
    ProviderEvent? ProviderEvent);

public interface ILiveSessionEventObserver
{
    ValueTask OnEventAsync(LiveSessionEvent item, CancellationToken ct);
    ValueTask OnTurnSettledAsync(ProviderSession session, CommandId commandId, CancellationToken ct) =>
        ValueTask.CompletedTask;
}

internal sealed record PumpResult(NoeSessionCommandResult Receipt, string Output, TokenUsage Usage);

public sealed class CodeAltaSessionEventPump(IExecutionEventSink sink, IEnumerable<ILiveSessionEventObserver> observers,
    TimeProvider? timeProvider = null)
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;

    internal async ValueTask ReportSettledAsync(ProviderSession session, CommandId commandId, CancellationToken ct)
    {
        foreach (var observer in observers)
            await observer.OnTurnSettledAsync(session, commandId, ct);
    }

    // Some command failures precede the first run. Deliver those to the live transcript only.
    internal async ValueTask ReportFailureAsync(ProviderSession session, CommandId commandId, string? code, CancellationToken ct)
    {
        var error = new NoeSessionEvent(default, session.NativeSessionId.Value, _time.GetUtcNow(),
            "error", Detail: code ?? "command_failed");
        foreach (var observer in observers)
            await observer.OnEventAsync(new(session, commandId, error, null), ct);
    }

    // One subscription per in-flight turn. Concurrent controls share that subscription.
    internal async Task<PumpResult> RunAsync(INoeSessionActorBridge bridge, ProviderSession session,
        CommandId commandId, Func<CancellationToken, Task<NoeSessionCommandResult>> execute, CancellationToken ct,
        string? model = null, bool foreground = false, TurnBudget? budget = null)
    {
        using var stop = new CancellationTokenSource();
        await using var reader = bridge.SubscribeAsync(session.NativeSessionId.Value, stop.Token).GetAsyncEnumerator();
        // SubscribeAsync is an iterator. The first MoveNext, not construction, installs the reader.
        var next = reader.MoveNextAsync().AsTask();
        if (next.IsCompleted && !await next) throw new InvalidOperationException("Session event stream closed.");

        var projection = new Projection(session);
        using var operation = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var work = execute(operation.Token);
        var overBudget = false;
        var reportedFailure = false;
        RunId? described = null;
        try
        {
            // The delegate waits for CodeAlta settlement. Drain already-published events before releasing the reader.
            while (true)
            {
                if (!next.IsCompleted) await Task.WhenAny(work, next);
                if (!next.IsCompleted || !await next) break;
                var item = reader.Current;
                var mapped = projection.Translate(item);
                reportedFailure |= item.Kind == "error" || mapped is ProviderEvent.TurnFailed;
                if (mapped is not null)
                {
                    if (described != mapped.RunId && sink is ExecutionEventSink kernel && model is not null)
                    {
                        kernel.DescribeRun(new(mapped.RunId, session.ThreadId, RunFactSanitizer.SanitizeToken(model),
                            ModelTier.Standard, Foreground: foreground));
                        described = mapped.RunId;
                    }
                    if (mapped is ProviderEvent.UsageUpdated && budget is not null &&
                        (projection.Usage.Output > budget.MaxOutputTokens || projection.Usage.CostUsd > budget.MaxCostUsd))
                    {
                        overBudget = true;
                        operation.Cancel();
                    }
                    var written = await sink.IngestAsync(session, mapped, ct);
                    if (!written.IsSuccess) throw new InvalidOperationException($"Execution event rejected ({written.Error.Code}).");
                }
                var live = new LiveSessionEvent(session, commandId, item, mapped);
                foreach (var observer in observers) await observer.OnEventAsync(live, ct);
                next = reader.MoveNextAsync().AsTask();
            }
            var receipt = await work;
            if (overBudget) receipt = receipt with { Status = NoeSessionCommandStatus.Failed, Code = "branch_budget_exceeded" };
            if (!reportedFailure && model is not null && receipt.Status is NoeSessionCommandStatus.Failed or NoeSessionCommandStatus.NotFound)
                await ReportFailureAsync(session, commandId, receipt.Code, ct);
            return new(receipt with { RunId = receipt.RunId ?? projection.Run }, projection.Output, projection.Usage);
        }
        finally
        {
            // A rejected epoch or failed observer must not leave an unobserved provider running.
            operation.Cancel();
            stop.Cancel();
            try { await Task.WhenAll(next, work); }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        }
    }

    private sealed class Projection(ProviderSession session)
    {
        private readonly StringBuilder _completed = new();
        private readonly StringBuilder _streamed = new();
        private readonly HashSet<string> _streamedIds = [];
        private int _lastCompletion;
        private TokenUsage _runUsage;
        public string? Run { get; private set; }
        public string Output => (_completed.Length > 0 ? _completed : _streamed).ToString();
        public TokenUsage Usage { get; private set; }

        public ProviderEvent? Translate(NoeSessionEvent e)
        {
            if (e.RunId is { } run && run != Run)
            {
                Run = run;
                _runUsage = default;
                _streamedIds.Clear();
            }
            if (Run is null) return null; // Session-level metadata still reaches live observers.
            var runId = new RunId(Run);
            var text = e.Text ?? string.Empty;
            var detail = e.Detail ?? string.Empty;
            var id = e.ItemId ?? string.Empty;
            switch (e.Kind, detail)
            {
                case ("contentDelta", "Assistant"):
                    _streamedIds.Add(id);
                    _streamed.Append(text);
                    return new ProviderEvent.TextDelta(text, id)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("contentDelta", "Reasoning" or "ReasoningSummary"):
                case ("contentCompleted", "Reasoning" or "ReasoningSummary") when !_streamedIds.Contains(id):
                    _streamedIds.Add(id);
                    return new ProviderEvent.ReasoningDelta(text)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("contentCompleted", "Assistant"):
                    _completed.Append(text);
                    // Providers may omit AssistantPartContentIds. In that case the journal assigns a fresh id.
                    var echoed = _streamedIds.Remove(id) || (_streamed.Length - _lastCompletion == text.Length &&
                        _streamed.ToString(_lastCompletion, text.Length) == text);
                    _lastCompletion = _streamed.Length;
                    if (!echoed)
                        return new ProviderEvent.TextDelta(text, id)
                        {
                            InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                            RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                        };
                    break;
                case ("activity", _) when detail.Split('.') is
                    ["ToolCall" or "McpToolCall" or "DynamicToolCall" or "CollabAgentToolCall" or
                     "CommandExecution" or "FileChange" or "ImageGeneration" or "WebSearch", var phase]:
                    if (phase == "Started")
                        return new ProviderEvent.ToolCallStarted(id, text, null, null)
                        {
                            InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                            RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                        };
                    var outcome = phase switch
                    {
                        "Completed" => ToolCallOutcome.Succeeded,
                        "Canceled" => ToolCallOutcome.Cancelled,
                        "Failed" => ToolCallOutcome.Failed,
                        _ => (ToolCallOutcome?)null
                    };
                    if (outcome is null) return null;
                    // Activity.Text is the tool name. CodeAlta publishes output in a separate content event.
                    return new ProviderEvent.ToolCallCompleted(id, outcome.Value, null)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("sessionUpdate", "UsageUpdated") when e.Usage is { } usage:
                    var tokens = Tokens(usage);
                    Usage += tokens;
                    _runUsage += tokens;
                    return new ProviderEvent.UsageUpdated(_runUsage, usage.InputTokens, usage.ContextSize)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("sessionUpdate", "CompactionStarted"):
                    return new ProviderEvent.CompactionTriggered(CompactionMode.Native, CompactionTrigger.Manual, e.Usage?.InputTokens)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("sessionUpdate", "Idle"):
                case ("lifecycle", "RunCompleted" or "RunAborted"):
                    return new ProviderEvent.TurnCompleted(_runUsage,
                        detail == "RunAborted" ? TurnStopReason.Interrupted : TurnStopReason.EndTurn)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("error", _):
                case ("lifecycle", "RunFailed"):
                    var failure = detail switch
                    {
                        "Auth" => ProviderFailureKind.Authentication,
                        "RateLimited" or "QuotaExhausted" => ProviderFailureKind.RateLimited,
                        "Unavailable" => ProviderFailureKind.Transport,
                        _ => ProviderFailureKind.Unknown
                    };
                    return new ProviderEvent.TurnFailed(failure, e.Detail ?? "Provider run failed.", false)
                    {
                        InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                        RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
                    };
                case ("contentDelta", "ToolOutput" or "FileChangeOutput" or "CommandOutput"):
                case ("permission" or "userInput" or "interaction" or "contentCompleted", _):
                    break;
                default: return null;
            }

            // Noe has no dedicated completed-message, permission or question variant.
            return new ProviderEvent.RawDiagnostic($"codealta.{e.Kind}",
                JsonSerializer.Serialize(new { e.ItemId, e.Detail, e.Text }, NoeJsonConventions.Options))
            {
                InstanceId = session.InstanceId, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch,
                RunId = runId, Sequence = e.Cursor.Position, OccurredAt = e.Timestamp
            };
        }

        private static TokenUsage Tokens(AgentOperationUsageSnapshot usage)
        {
            var input = AgentInputTokenUsage.From(usage) ?? default;
            var cost = usage.Cost is > 0 and < (double)decimal.MaxValue &&
                (usage.CostUnit is null || usage.CostUnit.Equals("USD", StringComparison.OrdinalIgnoreCase))
                ? decimal.Round((decimal)usage.Cost.Value, 15) : 0m;
            return new(input.Uncached, usage.OutputTokens ?? 0, input.CacheRead, input.CacheWrite,
                usage.ReasoningTokens ?? 0, cost);
        }
    }
}
