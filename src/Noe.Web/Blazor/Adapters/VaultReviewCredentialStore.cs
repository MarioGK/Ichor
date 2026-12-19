using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Service;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// Keeps each Project's GitHub review token in the vault under <see cref="SecretScope.Project"/> (scope id = the
/// Project's id, which is unique across workspaces), named <see cref="SecretName"/>. The Project must belong to the
/// workspace asked for, checked in the live store before every access, so a token is only ever used for the workspace
/// that stored it. Owners see the entry in Settings › Vault like any other Project secret.
/// </summary>
public sealed class VaultReviewCredentialStore(SqliteLiveWorkspaceStore store, IVaultService? vault = null) : INoeReviewCredentialStore
{
    public const string SecretName = "GITHUB_REVIEW_TOKEN";

    // Trusted host code acting after the service checked the viewer's role and workspace (as TeamSubscriptionService does).
    private static readonly Principal SystemActor = new(PrincipalKind.System);

    public bool IsAvailable => vault is not null;

    public async Task<bool> HasAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default) =>
        await FindAsync(workspace, project, ct) is not null;

    public async Task<string?> ReadAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default)
    {
        if (vault is null || await FindAsync(workspace, project, ct) is not { } entry) return null;
        string? token = null;
        var read = await vault.ReadAsync(SystemActor, SecretScope.Project, project.Value, entry.SecretId,
            bytes => token = Encoding.UTF8.GetString(bytes), ct);
        if (!read.IsSuccess || read.Value.Scope != SecretScope.Project || read.Value.ScopeId != project.Value || read.Value.Name != SecretName)
            return null;
        return string.IsNullOrWhiteSpace(token) ? null : token.Trim();
    }

    public async Task<bool> WriteAsync(WorkspaceId workspace, ProjectId project, string token, CancellationToken ct = default)
    {
        if (vault is null || !Owns(workspace, project) || string.IsNullOrWhiteSpace(token)) return false;
        var bytes = Encoding.UTF8.GetBytes(token.Trim());
        try
        {
            var saved = await vault.WriteAsync(SystemActor, SecretScope.Project, project.Value, SecretName, bytes, ct);
            return saved.IsSuccess && saved.Value.Scope == SecretScope.Project && saved.Value.ScopeId == project.Value;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    public async Task<bool> DeleteAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default)
    {
        // IVaultService has no deletion method; the production vault does.
        if (vault is not VaultService concrete || await FindAsync(workspace, project, ct) is not { } entry) return false;
        var result = await concrete.DeleteAsync(SystemActor, SecretScope.Project, project.Value, entry.SecretId, ct);
        return result.IsSuccess && result.Value;
    }

    private async Task<SecretMetadata?> FindAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct)
    {
        if (vault is null || !Owns(workspace, project)) return null;
        var listed = await vault.ListAsync(SystemActor, SecretScope.Project, project.Value, ct);
        return listed.IsSuccess
            ? listed.Value.FirstOrDefault(m => m.Scope == SecretScope.Project && m.ScopeId == project.Value && m.Name == SecretName)
            : null;
    }

    private bool Owns(WorkspaceId workspace, ProjectId project)
    {
        using var db = store.Open();
        return db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1", workspace.Value, project.Value) is not null;
    }
}
