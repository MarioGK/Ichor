using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Secrets.Service;
using Noe.Web.Blazor.Adapters;

namespace Noe.Web.Projections.Live;

/// <summary>
/// The secrets that the bot and workers of a project can use in commands: the project's own ones and those that an owner
/// shares with all projects. People enter them. Agents only know their names. Callers check who may do that.
/// </summary>
public sealed class ProjectSecrets(SqliteLiveWorkspaceStore store, IVaultService? vault = null)
{
    internal const int MaxBytes = 16_384;

    /// <summary>Shorter values cannot be taken out of a command's output without damage to the rest of it.</summary>
    internal const int MinLength = 6;

    private const string SharedPrefix = "vault.shared.";
    private static readonly Principal Noe = new(PrincipalKind.System);

    public bool IsAvailable => vault is not null;

    /// <summary>A name that a shell accepts for a variable. The token for reviews is not for commands.</summary>
    internal static bool IsName(string? name) => name is { Length: > 0 and <= 128 } && !char.IsAsciiDigit(name[0]) &&
        name.All(static c => char.IsAsciiLetterOrDigit(c) || c == '_') && name != VaultReviewCredentialStore.SecretName;

    /// <summary>What commands of this project can use. Its own secret wins over a shared one with the same name.</summary>
    public async Task<IReadOnlyList<SecretMetadata>> ListAsync(ProjectId project, CancellationToken ct)
    {
        var own = await OwnAsync(project, ct);
        var workspace = store.Read(db => db.Text("SELECT workspace_id FROM app_projects WHERE project_id=$0", project.Value));
        if (workspace is null || Shared(new(workspace)) is not { Count: > 0 } shared) return own;
        var all = await NamedAsync(SecretScope.Provider, WorkspaceVaultSettings.ScopeId(new(workspace)), ct);
        return [.. own.Concat(all.Where(s => shared.Contains(s.Name))).DistinctBy(static s => s.Name).OrderBy(static s => s.Name, StringComparer.Ordinal)];
    }

    internal Task<IReadOnlyList<SecretMetadata>> OwnAsync(ProjectId project, CancellationToken ct) => NamedAsync(SecretScope.Project, project.Value, ct);

    private async Task<IReadOnlyList<SecretMetadata>> NamedAsync(SecretScope scope, string id, CancellationToken ct)
    {
        if (vault is null) return [];
        var found = await vault.ListAsync(Noe, scope, id, ct);
        return found.IsSuccess ? [.. found.Value.Where(static s => IsName(s.Name)).OrderBy(static s => s.Name, StringComparer.Ordinal)]
            : throw new LiveCommandException("vault_denied", 403);
    }

    /// <summary>The values. Only for the environment of a command.</summary>
    public async Task<Dictionary<string, string>> ReadAsync(ProjectId project, CancellationToken ct)
    {
        Dictionary<string, string> values = new(StringComparer.Ordinal);
        foreach (var secret in await ListAsync(project, ct))
        {
            var read = await vault!.ReadAsync(Noe, secret.Scope, secret.ScopeId, secret.SecretId, bytes => values[secret.Name] = Encoding.UTF8.GetString(bytes), ct);
            if (!read.IsSuccess) throw new LiveCommandException("vault_denied", 403);
        }
        return values;
    }

    /// <summary>The workspace's secrets that all projects can use.</summary>
    internal HashSet<string> Shared(WorkspaceId workspace) => store.Read(db => db.Query("""
        SELECT substr(key,length($1)+1) FROM app_settings_state WHERE workspace_id=$0 AND substr(key,1,length($1))=$1 AND json_extract(value_json,'$')='true'
        """, static r => r.GetString(0), workspace.Value, SharedPrefix)).ToHashSet(StringComparer.Ordinal);

    internal void Share(ViewerContext viewer, string name, bool shared) => store.Write(db =>
    {
        db.Set(viewer.WorkspaceId, SharedPrefix + name, shared ? "true" : "false", store.Now);
        db.Audit(viewer, shared ? "secret.shared" : "secret.unshared", viewer.WorkspaceId.Value, store.Now, name);
        return true;
    });

    internal async Task<SecretMetadata> SaveAsync(ProjectId project, string name, string value, CancellationToken ct)
    {
        if (vault is null) throw new LiveCommandException("vault_unavailable", 503);
        if (!IsName(name)) throw new LiveCommandException("invalid_secret_name");
        if (value is null || value.Trim().Length < MinLength || value.Contains('\0') || Encoding.UTF8.GetByteCount(value) > MaxBytes) throw new LiveCommandException("invalid_secret_value");
        var bytes = Encoding.UTF8.GetBytes(value);
        try
        {
            var saved = await vault.WriteAsync(Noe, SecretScope.Project, project.Value, name, bytes, ct);
            return saved.IsSuccess ? saved.Value : throw new LiveCommandException("vault_denied", 403);
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal async Task<bool> DeleteAsync(ProjectId project, SecretId secret, CancellationToken ct) =>
        vault is VaultService store && await store.DeleteAsync(Noe, SecretScope.Project, project.Value, secret, ct) is { IsSuccess: true, Value: true };
}
