using System.Security.Cryptography;
using System.Text.Json;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Registry.Mcp;
using Noe.Registry.Skills;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;

namespace Noe.Host.Cli.Domain;

internal sealed partial class LocalCliStore
{
    private string SharePath => Path.Combine(_paths.Root, "shares", "snapshots.json");
    internal JsonMcpRegistry Mcp => new(Path.Combine(_paths.Root, "mcp.json"), Clock);
    internal JsonSkillRegistry Skills => new(Path.Combine(_paths.Root, "skills.json"), Clock);

    internal ValueTask<DomainCliResult<IReadOnlyList<SecretMetadataView>>> Secrets(string? scope, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!DefaultSecretCliBackend.TryParseScope(scope, out var kind, out var id))
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Invalid(
                "secret.invalid_scope", "Invalid secret scope."));

        var keyFile = context.GetEnvironmentVariable("NOE_VAULT_KEY_FILE");
        var master = context.GetEnvironmentVariable("NOE_VAULT_MASTER_KEY");
        const string hint = "Set NOE_VAULT_KEY_FILE or NOE_VAULT_MASTER_KEY to unlock the local vault.";
        if (string.IsNullOrWhiteSpace(keyFile) && string.IsNullOrWhiteSpace(master))
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Invalid("vault.locked", hint));

        var snapshot = new FileVaultStore(Path.Combine(_paths.Root, "vault", "vault.json")).Load();
        if (snapshot is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Ok([]));

        try
        {
            // Reuse the production key loader and verify the sentinel without opening VaultService,
            // which would decrypt values to build its masker and may advance a pending rotation.
            var services = new ServiceCollection().AddNoeProductionVault(o =>
            {
                o.DataDirectory = _paths.Root;
                o.KeyFile = keyFile;
                o.MasterKey = master;
            });
            services.AddSingleton<IVaultStore>(new ReadOnlySnapshot(snapshot));
            using var provider = services.BuildServiceProvider();
            _ = provider.GetRequiredService<VaultKeyRing>();
            var rows = snapshot.Records.Values.Select(x => x.Metadata)
                .Where(m => string.IsNullOrWhiteSpace(scope) || (m.Scope == kind && m.ScopeId == id))
                .OrderBy(m => m.Name, StringComparer.Ordinal)
                .Select(m => new SecretMetadataView(m.SecretId.Value, m.Name, m.Scope.ToString().ToLowerInvariant(),
                    m.ScopeId, m.Version, m.KeyId.Value, m.UpdatedAt)).ToArray();
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Ok(rows));
        }
        catch (Exception ex) when (ex is CryptographicException or IOException or UnauthorizedAccessException)
        {
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Fail("vault.unlock_failed",
                "Cannot unlock vault. Check the key ring and wrapping key. " + hint));
        }
    }

    private sealed class ReadOnlySnapshot(VaultSnapshot snapshot) : IVaultStore
    {
        public VaultSnapshot Load() => snapshot;
        public void Commit(VaultSnapshot value) => throw new NotSupportedException();
    }

    // FileShareSnapshotStore exposes lookup by id only. Read just its snapshot index, ignoring tokens.
    private sealed record ShareIndex(Dictionary<string, StoredShareSnapshot> Snapshots);

    internal async ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> Shares(CancellationToken ct)
    {
        if (!File.Exists(SharePath))
            return DomainCliResult<IReadOnlyList<ShareSnapshotView>>.Ok([]);

        await using var file = File.OpenRead(SharePath);
        var index = await JsonSerializer.DeserializeAsync<ShareIndex>(file, cancellationToken: ct);
        if (index?.Snapshots is null)
            throw new InvalidDataException();

        return DomainCliResult<IReadOnlyList<ShareSnapshotView>>.Ok(index.Snapshots.Values.Select(x => x.Record)
            .Select(s => new ShareSnapshotView(s.SnapshotId.Value, s.WorkspaceId.Value, s.Kind.ToString(),
                s.SourceRef, s.PublicRoute, s.ViewCount, s.ExpiresAt, s.RevokedAt)).ToArray());
    }

    internal async ValueTask<DomainCliResult<ShareRevokeResult>> RevokeShare(string shareId, CancellationToken ct)
    {
        if (!ShareSnapshotId.TryParse(shareId, out var id))
            return DomainCliResult<ShareRevokeResult>.Invalid("share.invalid_id", "Invalid share id.");
        var revoked = await new FileShareSnapshotStore(SharePath).RevokeSnapshotAsync(id, Clock.GetUtcNow(), ct);
        return revoked is null ? DomainCliResult<ShareRevokeResult>.Fail("share.not_found", "Share not found.")
            : DomainCliResult<ShareRevokeResult>.Ok(new(shareId, true, $"Revoked share snapshot '{shareId}'."));
    }
}

internal sealed class JsonMcpRegistry(string path, TimeProvider clock)
{
    private readonly McpRegistryService _registry = new(new JsonFileMcpStore(path), timeProvider: clock);

    private static McpServerView View(McpServerRecord row) => new(row.ServerId.Value, row.Name,
        row.Transport.ToContract().ToString().ToLowerInvariant(), row.ToContract().Endpoint,
        row.Scope.ToString().ToLowerInvariant(), row.ScopeId);

    internal async ValueTask<DomainCliResult<IReadOnlyList<McpServerView>>> List(string? scope, CancellationToken ct)
    {
        var servers = await _registry.ListServersAsync(ct: ct);
        return DomainCliResult<IReadOnlyList<McpServerView>>.Ok(servers.Select(View)
            .Where(s => scope is null || scope == s.Scope || scope == $"{s.Scope}:{s.ScopeId}").ToArray());
    }

    internal async ValueTask<DomainCliResult<McpServerView>> Add(McpAddRequest request, CancellationToken ct)
    {
        var project = request.Scope.StartsWith("project:", StringComparison.Ordinal) ? request.Scope[8..] : null;
        if (request.Scope != "global" && !ProjectId.TryParse(project, out _))
            return DomainCliResult<McpServerView>.Invalid("mcp.invalid_scope", "Use global or project:<id>.");
        var result = await _registry.RegisterServerAsync(new McpServerRegistrationRequest
        {
            Name = request.Name,
            Scope = project is null ? McpScope.Global : McpScope.Project,
            ScopeId = project,
            Transport = request.Transport switch
            {
                "stdio" => McpTransportKind.Stdio,
                "http" => McpTransportKind.StreamableHttp,
                "sse" => McpTransportKind.Sse,
                _ => throw new ArgumentException("Invalid transport."),
            },
            Command = request.Transport == "stdio" ? request.Target : null,
            Url = request.Transport != "stdio" ? request.Target : null,
        }, ct);
        return result.IsSuccess ? DomainCliResult<McpServerView>.Ok(View(result.Value))
            : NoeErrorMapper.FromError<McpServerView>(result.Error);
    }

    internal async ValueTask<DomainCliResult<McpRemoveResult>> Remove(string name, CancellationToken ct)
    {
        var rows = await _registry.ListServersAsync(ct: ct);
        var matches = rows.Where(s => s.Name == name || s.ServerId.Value == name).ToArray();
        if (matches.Length != 1)
            return DomainCliResult<McpRemoveResult>.Invalid("mcp.lookup", "Specify a unique server name or id from 'noe mcp list --json'.");
        var result = await _registry.DeleteServerAsync(matches[0].ServerId, ct);
        return result.IsSuccess ? DomainCliResult<McpRemoveResult>.Ok(new(matches[0].Name, result.Value))
            : NoeErrorMapper.FromError<McpRemoveResult>(result.Error);
    }
}

internal sealed class JsonSkillRegistry(string path, TimeProvider clock)
{
    private readonly JsonFileSkillStore _store = new(path);

    private static SkillView View(SkillRecord row) => new(row.SkillId.Value, row.Name,
        row.ContractOrigin.ToString().ToLowerInvariant(), row.Digest.Value, row.ApprovalStatus.ToString(),
        row.Permissions, row.ProjectId?.Value, row.Revision?.ToString());

    internal async ValueTask<DomainCliResult<IReadOnlyList<SkillView>>> List(string? origin, CancellationToken ct)
    {
        var rows = await _store.ListAllAsync(ct);
        return DomainCliResult<IReadOnlyList<SkillView>>.Ok(rows.Where(s => s.ApprovalStatus != SkillApprovalStatus.Rejected)
            .Select(View).Where(s => origin is null || s.Origin.Equals(origin, StringComparison.OrdinalIgnoreCase)).ToArray());
    }

    internal async ValueTask<DomainCliResult<SkillView>> Add(SkillInstallRequest request, CancellationToken ct)
    {
        if (request.ApproveShadowing)
            return DomainCliResult<SkillView>.PolicyDenied("skill.owner_required",
                "Shadow approvals require an authenticated owner. Omit --approve-shadowing to register for review.");

        var directory = Path.GetFullPath(request.Source);
        if (File.Exists(directory) && Path.GetFileName(directory) == "SKILL.md")
            directory = Path.GetDirectoryName(directory)!;
        if (!Directory.Exists(directory))
            return DomainCliResult<SkillView>.Invalid("skill.source", "Supply a local directory containing SKILL.md.");
        var registry = new SkillRegistryService(_store, timeProvider: clock);
        var result = await registry.RegisterFromDirectoryAsync(directory, SkillSourceOrigin.LocalImport,
            sourceUri: directory, ct: ct);
        return result.IsSuccess ? DomainCliResult<SkillView>.Ok(View(result.Value))
            : NoeErrorMapper.FromError<SkillView>(result.Error);
    }

    internal async ValueTask<DomainCliResult<SkillRevokeResult>> Remove(string skillId, CancellationToken ct)
    {
        var rows = await _store.ListAllAsync(ct);
        var matches = rows.Where(s => s.ApprovalStatus != SkillApprovalStatus.Rejected &&
            (s.SkillId.Value == skillId || s.Name == skillId)).ToArray();
        if (matches.Length != 1)
            return DomainCliResult<SkillRevokeResult>.Invalid("skill.lookup", "Specify a unique skill id from 'noe skill list'.");
        var skill = matches[0];
        // Preserve pinned revisions and run history while removing the skill from active resolution.
        if (!await _store.RejectAsync(skill.SkillId, skill.Digest, clock.GetUtcNow(), ct))
            return DomainCliResult<SkillRevokeResult>.Fail("skill.changed", "The skill changed during removal. Check its current revision.");
        return DomainCliResult<SkillRevokeResult>.Ok(new(skill.SkillId.Value, true, $"Removed skill '{skill.Name}'."));
    }
}
