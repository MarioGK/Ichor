using Noe.Agents.Orchestration;
using Noe.Primitives;
using static CodeAlta.Orchestration.NoeBridge.NoeSessionCommandStatus;

namespace Noe.CodeAlta.Bridge;

/// <summary>FanOutDispatcher supplies an isolated child thread, scoped reads, deadline and lease renewal token.</summary>
public sealed class CodeAltaBranchRunner(CodeAltaSessionDispatcher dispatcher, FanOutDispatcherOptions? budgets = null) : IBranchRunner
{
    public async Task<BranchRunResult> RunAsync(BranchRunContext context, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var route = context.RoutingDecision;
        var limits = budgets ?? new FanOutDispatcherOptions();
        if (context.Depth > limits.MaxDepth || context.CausationDepth > limits.MaxCausationDepth ||
            limits.MaxTotalCostUsd <= 0 || route.EstimatedCostUsd > limits.MaxTotalCostUsd || route.Limits.MaxTokens <= 0)
            return new("", false, ErrorMessage: "Branch budget exceeded.");
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (limits.DefaultBranchTimeout is { } timeout) lifetime.CancelAfter(timeout);
        var folder = context.Lease?.WorktreePath ?? (Path.IsPathFullyQualified(context.WorktreeId) ? context.WorktreeId : null);
        if (context.Branch.WritePaths.Count > 0)
            folder = (await context.RequireMutationLeaseAsync(lifetime.Token)).WorktreePath;
        var prompt = context.ScopedContext.Render() + context.Prompt;
        var result = await dispatcher.SendAsync(new(context.ThreadId, context.OwnerEpoch, prompt, route.Endpoint,
            route.Wire.WireModelId, Foreground: false), default, folder, lifetime.Token,
            new(null, route.Limits.MaxTokens, limits.MaxTotalCostUsd, limits.DefaultBranchTimeout), isolated: true);
        var usage = result.Usage;
        var overBudget = usage.Output > route.Limits.MaxTokens || usage.CostUsd > limits.MaxTotalCostUsd;
        var success = result.Receipt.Status == Accepted && !overBudget;
        return new(result.Output, success, InputTokens: usage.Input + usage.CacheRead + usage.CacheWrite,
            OutputTokens: usage.Output, CacheHitTokens: usage.CacheRead, CacheMissTokens: usage.Input + usage.CacheWrite,
            CostUsd: usage.CostUsd, RunId: result.Receipt.RunId is { } run ? new RunId(run) : null,
            ErrorMessage: success ? null : overBudget ? "Branch budget exceeded." : result.Receipt.Code ?? result.Receipt.Status.ToString());
    }
}
