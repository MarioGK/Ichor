using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Owner-managed secrets in a dedicated namespace for each workspace.</summary>
public sealed class WorkspaceVaultSettings(IIdentityStore? identity = null, IVaultService? vault = null)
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

    private static string ScopeId(WorkspaceId workspace) => $"workspace-vault:{workspace.Value}";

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

    public async Task<IReadOnlyList<SecretMetadata>> ListAsync(ViewerContext viewer, CancellationToken ct = default, Principal? actor = null)
    {
        var validated = await AuthorizeAsync(viewer, actor, ct);
        return await ReadAsync(validated, ScopeId(viewer.WorkspaceId), ct);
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
