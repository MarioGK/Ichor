using Microsoft.Data.Sqlite;
using Noe.Agents.Orchestration;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>Maps a project to the one workspace that owns it.</summary>
public interface INoeAgentProjectDirectory
{
    WorkspaceId? GetWorkspace(ProjectId project);
}

/// <summary>Reads <c>app_projects</c> directly. An ID present in more than one workspace resolves to none.</summary>
public sealed class LiveAgentProjectDirectory(SqliteLiveWorkspaceStore store) : INoeAgentProjectDirectory
{
    public WorkspaceId? GetWorkspace(ProjectId project)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = store.DatabasePath, Mode = SqliteOpenMode.ReadOnly, Pooling = false,
        }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT DISTINCT workspace_id FROM app_projects WHERE project_id=$p LIMIT 2";
        command.Parameters.AddWithValue("$p", project.Value);
        using var reader = command.ExecuteReader();
        if (!reader.Read()) return null;
        var workspace = reader.GetString(0);
        return reader.Read() ? null : new WorkspaceId(workspace);
    }
}

/// <summary>
/// Runs fan-out branches and specialist turns on the native engine inside the branch's workspace. Writes are
/// allowed only for branches that declare write paths, and each write renews the fenced worktree mutation lease.
/// </summary>
public sealed class NoeAgentBranchRunner(NoeAgentEngine engine, INoeAgentProjectDirectory projects,
    FanOutDispatcherOptions? budgets = null) : IBranchRunner
{
    public async Task<BranchRunResult> RunAsync(BranchRunContext context, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var route = context.RoutingDecision;
        var limits = budgets ?? new FanOutDispatcherOptions();
        if (context.Depth > limits.MaxDepth || context.CausationDepth > limits.MaxCausationDepth ||
            limits.MaxTotalCostUsd <= 0 || route.EstimatedCostUsd > limits.MaxTotalCostUsd || route.Limits.MaxTokens <= 0)
            return new("", false, ErrorMessage: "Branch budget exceeded.");
        if (projects.GetWorkspace(context.ProjectId) is not { } workspace)
            return new("", false, FaultKind: null, ErrorMessage: "The project has no unique workspace.");

        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (limits.DefaultBranchTimeout is { } timeout) lifetime.CancelAfter(timeout);
        // The dispatcher grants a fenced lease only to branches that may edit the repository.
        var writes = context.Lease is not null;
        if (context.Branch.WritePaths.Count > 0 && !writes) return new("", false, ErrorMessage: "The branch has no mutation lease.");
        var folder = context.Lease?.WorktreePath ?? (Path.IsPathFullyQualified(context.WorktreeId) ? context.WorktreeId : null);
        if (writes) folder = (await context.RequireMutationLeaseAsync(lifetime.Token)).WorktreePath;
        if (folder is null) return new("", false, ErrorMessage: "The branch has no worktree.");

        // Prefer the routed model when this workspace subscribes to that endpoint, else the workspace default.
        var providers = await engine.ResolveProvidersAsync(workspace, lifetime.Token);
        var routed = providers.FirstOrDefault(p => p.Supported &&
            string.Equals(p.ProviderKey, route.Endpoint, StringComparison.OrdinalIgnoreCase) && p.Allows(route.Wire.WireModelId));
        var prompt = context.ScopedContext.Render() + context.Prompt;
        var runId = RunId.New().Value;
        var result = await engine.RunAsync(new(workspace, context.ThreadId, runId, [NoeChatMessage.UserText(prompt)], folder,
            routed?.ProviderKey, routed is null ? null : route.Wire.WireModelId,
            AllowWrites: writes,
            RequireWriteAsync: writes ? async token => await context.RequireMutationLeaseAsync(token) : null,
            BotProject: context.ProjectId,
            WriteScope: context.Branch.WritePaths.Count > 0 ? context.Branch.WritePaths : null,
            Limits: new(MaxModelCalls: 48, MaxOutputTokens: route.Limits.MaxTokens, MaxCostUsd: limits.MaxTotalCostUsd)),
            lifetime.Token);

        var outcome = result.Outcome;
        var usage = outcome?.Usage ?? default;
        var success = result.Succeeded;
        return new(outcome?.Output ?? "", success,
            InputTokens: usage.TotalInput, OutputTokens: usage.Output, CacheHitTokens: usage.CacheRead,
            CacheMissTokens: usage.Input + usage.CacheWrite, CostUsd: usage.CostUsd,
            RunId: result.Admission == NoeRunAdmission.Accepted ? new RunId(result.RunId) : null,
            ErrorMessage: success ? null : outcome?.Status == NoeRunStatus.BudgetExceeded ? "Branch budget exceeded."
                : outcome?.ErrorMessage ?? result.Code ?? "Branch failed.");
    }
}
