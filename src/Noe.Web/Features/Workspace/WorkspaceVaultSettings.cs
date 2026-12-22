using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Web.Projections.Live;

/// <param name="Project">The project that owns the secret. Null for one of the workspace.</param>
/// <param name="Usable">Bots can use it in commands.</param>
public sealed record VaultEntry(SecretMetadata Secret, ProjectId? Project, bool Usable);

/// <summary>Owner-managed secrets: those of the workspace, in a dedicated namespace, and those of its projects.</summary>
public sealed class WorkspaceVaultSettings(SqliteLiveWorkspaceStore store, ProjectSecrets projects, IIdentityStore? identity = null, IVaultService? vault = null)
{
    private const SecretScope Scope = SecretScope.Provider;
    private const int GateStripes = 64;
    private readonly SemaphoreSlim[] _gates = CreateGates();

    public bool IsAvailable => identity is not null && vault is not null;

    private static SemaphoreSlim[] CreateGates()
    {
        var gates = new SemaphoreSlim[GateStripes];
        for (int i = 0; i < gates.Length; i++)
            gates[i] = new SemaphoreSlim(1, 1);
        return gates;
    }

    private SemaphoreSlim GateFor(WorkspaceId workspace) =>
        _gates[(uint)StringComparer.Ordinal.GetHashCode(workspace.Value) % GateStripes];

    internal static string ScopeId(WorkspaceId workspace) => $"workspace-vault:{workspace.Value}";

    private async ValueTask<Principal> AuthorizeAsync(ViewerContext viewer, Principal? actor, CancellationToken ct)
    {
        if (!IsAvailable)
            throw new LiveCommandException("vault_unavailable", 503);
        if (actor is not { Kind: PrincipalKind.User, SessionId: { } session, WorkspaceRole: WorkspaceRole.Owner } ||
            session == default || actor.UserId != viewer.UserId || actor.WorkspaceId != viewer.WorkspaceId ||
            !await WorkspaceMembershipGuard.IsActiveOwnerAsync(identity, viewer, ct))
            throw new LiveCommandException("vault_denied", 403);
        return actor with { IsInstanceAdmin = false };
    }

    public async Task<IReadOnlyList<VaultEntry>> ListAsync(ViewerContext viewer, CancellationToken ct = default, Principal? actor = null)
    {
        var validated = await AuthorizeAsync(viewer, actor, ct);
        var shared = projects.Shared(viewer.WorkspaceId);
        List<VaultEntry> found = [.. (await ReadAsync(validated, ScopeId(viewer.WorkspaceId), ct)).Select(s => new VaultEntry(s, null, shared.Contains(s.Name)))];
        foreach (var project in store.Read(db => db.Query("SELECT project_id FROM app_projects WHERE workspace_id=$0", static r => new ProjectId(r.GetString(0)), viewer.WorkspaceId.Value)))
            found.AddRange((await projects.OwnAsync(project, ct)).Select(s => new VaultEntry(s, project, true)));
        return found;
    }

    /// <summary>Bots of all projects can use a workspace secret in commands, or no longer can.</summary>
    public async Task ShareAsync(ViewerContext viewer, string name, bool shared, CancellationToken ct = default, Principal? actor = null)
    {
        await AuthorizeAsync(viewer, actor, ct);
        if (shared && !ProjectSecrets.IsName(name)) throw new LiveCommandException("invalid_secret_name");
        projects.Share(viewer, name, shared);
    }

    public async Task DeleteAsync(ViewerContext viewer, VaultEntry entry, CancellationToken ct = default, Principal? actor = null)
    {
        var validated = await AuthorizeAsync(viewer, actor, ct);
        if (entry.Project is { } project)
        {
            if (!InWorkspace(viewer, project) || !await projects.DeleteAsync(project, entry.Secret.SecretId, ct)) throw new LiveCommandException("secret_not_found", 404);
        }
        else
        {
            if (vault is not VaultService concrete || await concrete.DeleteAsync(validated, Scope, ScopeId(viewer.WorkspaceId), entry.Secret.SecretId, ct) is not { IsSuccess: true })
                throw new LiveCommandException("secret_not_found", 404);
            projects.Share(viewer, entry.Secret.Name, false);
        }
        store.Write(db => { db.Audit(viewer, "secret.deleted", entry.Project?.Value ?? viewer.WorkspaceId.Value, store.Now, entry.Secret.Name); return true; });
    }

    private bool InWorkspace(ViewerContext viewer, ProjectId project) =>
        store.Read(db => db.Text("SELECT project_id FROM app_projects WHERE project_id=$0 AND workspace_id=$1", project.Value, viewer.WorkspaceId.Value)) is not null;

    /// <summary>Saves a secret for the commands of one project.</summary>
    public async Task<SecretMetadata> SaveForProjectAsync(ViewerContext viewer, ProjectId project, string name, string value,
        SecretId? replaceId = null, CancellationToken ct = default, Principal? actor = null)
    {
        await AuthorizeAsync(viewer, actor, ct);
        if (!InWorkspace(viewer, project)) throw new LiveCommandException("project_not_found", 404);
        if (replaceId is null && (await projects.OwnAsync(project, ct)).Any(s => s.Name == name)) throw new LiveCommandException("secret_already_exists", 409);
        var saved = await projects.SaveAsync(project, name, value, ct);
        store.Write(db => { db.Audit(viewer, "secret.saved", project.Value, store.Now, name); return true; });
        return saved;
    }

    private async Task<IReadOnlyList<SecretMetadata>> ReadAsync(Principal actor, string scopeId, CancellationToken ct)
    {
        var result = await vault!.ListAsync(actor, Scope, scopeId, ct);
        return result.IsSuccess ? result.Value : throw new LiveCommandException("vault_denied", 403);
    }

    public async Task<SecretMetadata> SaveAsync(ViewerContext viewer, string name, string value,
        SecretId? replaceId = null, CancellationToken ct = default, Principal? actor = null)
    {
        if (name is not { Length: > 0 and <= 128 } || !(char.IsAsciiLetter(name[0]) || name[0] == '_') ||
            name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '-' or '.')))
            throw new LiveCommandException("invalid_secret_name");
        if (string.IsNullOrEmpty(value) || Encoding.UTF8.GetByteCount(value) > 16_384)
            throw new LiveCommandException("invalid_secret_value");
        await AuthorizeAsync(viewer, actor, ct);
        var gate = GateFor(viewer.WorkspaceId);
        await gate.WaitAsync(ct);
        try
        {
            var validated = await AuthorizeAsync(viewer, actor, ct);
            var scopeId = ScopeId(viewer.WorkspaceId);
            var current = (await ReadAsync(validated, scopeId, ct)).FirstOrDefault(s => s.Name == name);
            if (replaceId is not null && current?.SecretId != replaceId)
                throw new LiveCommandException("secret_not_found", 404);
            if (replaceId is null && current is not null)
                throw new LiveCommandException("secret_already_exists", 409);

            byte[] bytes = Encoding.UTF8.GetBytes(value);
            try
            {
                var result = await vault!.WriteAsync(validated, Scope, scopeId, name, bytes, ct);
                return result.IsSuccess ? result.Value : throw new LiveCommandException("vault_denied", 403);
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        finally { gate.Release(); }
    }
}
