using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Apply workspace policy at the policy engine's read boundary, including to projects
/// created after a freeze. A workspace unfreeze cannot lift a separate project freeze.</summary>
internal sealed class LivePolicy(SqliteLiveWorkspaceStore store, InMemoryAdminPolicyStore projects)
    : IAdminPolicyStore, IProjectRepositoryLocator
{
    internal static void Register(IServiceCollection services)
    {
        services.TryAddSingleton<InMemoryAdminPolicyStore>();
        services.TryAddSingleton<LivePolicy>();
        // Only replace Noe.Policy's built-in defaults. Preserve explicit host policy authorities.
        if (services.LastOrDefault(d => !d.IsKeyedService && d.ServiceType == typeof(IAdminPolicyStore))?.ImplementationType
            == typeof(InMemoryAdminPolicyStore))
            services.RemoveAll<IAdminPolicyStore>();
        if (services.LastOrDefault(d => !d.IsKeyedService && d.ServiceType == typeof(IProjectRepositoryLocator))?.ImplementationType
            == typeof(InMemoryProjectRepositoryLocator))
            services.RemoveAll<IProjectRepositoryLocator>();
        services.TryAddSingleton<IAdminPolicyStore>(sp => sp.GetRequiredService<LivePolicy>());
        services.TryAddSingleton<IProjectRepositoryLocator>(sp => sp.GetRequiredService<LivePolicy>());
    }

    public string? GetRepositoryPath(ProjectId project)
    {
        using var db = store.OpenRead();
        return db.Text("SELECT repo_path FROM app_projects WHERE project_id=$0", project.Value);
    }

    public async ValueTask<AdminPolicyOverride> GetOverrideAsync(ProjectId project, CancellationToken ct)
    {
        var policy = await projects.GetOverrideAsync(project, ct);
        using var db = store.OpenRead();
        using var snapshot = db.ReadTransaction();
        if (db.Text("SELECT workspace_id FROM app_projects WHERE project_id=$0", project.Value) is not { } id) return policy;
        var ws = new WorkspaceId(id);
        long version = db.Number("SELECT max(id) FROM app_audit_log WHERE workspace_id=$0 AND target IN ('policy.autoMerge','policy.frozen')", id);
        return policy with
        {
            Version = policy.Version + version,
            AutoMergeFrozen = policy.AutoMergeFrozen || db.Setting(ws, "policy.frozen") == "true",
            AutoMergeOverride = policy.AutoMergeOverride ?? (db.Setting(ws, "policy.autoMerge") switch
            {
                "true" => true,
                "false" => false,
                _ => null
            })
        };
    }

    public ValueTask SetOverrideAsync(ProjectId project, AdminPolicyOverride adminOverride, CancellationToken ct) =>
        projects.SetOverrideAsync(project, adminOverride, ct);
}
