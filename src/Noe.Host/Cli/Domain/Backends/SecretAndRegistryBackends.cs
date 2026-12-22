using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Registry.Mcp;

namespace Noe.Host.Cli.Domain;

public sealed class DefaultSecretCliBackend(IVaultService? vault = null) : DomainCliBackend, ISecretCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<SecretMetadataView>>> ListAsync(string? scope, CancellationToken ct)
    {
        if (vault is null && Local is not null)
            return await Local.Run(store => store.Secrets(scope, ct));

        if (vault is null)
            return DomainCliResult<IReadOnlyList<SecretMetadataView>>.NotConfigured(nameof(IVaultService));

        if (!TryParseScope(scope, out var parsedScope, out var scopeId))
            return DomainCliResult<IReadOnlyList<SecretMetadataView>>.Invalid("secret.invalid_scope", $"Invalid secret scope '{scope}'.");

        var result = await vault.ListAsync(CliPrincipal.LocalOperator, parsedScope, scopeId, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<IReadOnlyList<SecretMetadataView>>(result.Error);

        var views = result.Value.Select(static m => new SecretMetadataView(
            m.SecretId.Value,
            m.Name,
            m.Scope.ToString().ToLowerInvariant(),
            m.ScopeId,
            m.Version,
            m.KeyId.Value,
            m.UpdatedAt)).ToArray();

        return DomainCliResult<IReadOnlyList<SecretMetadataView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<SecretWriteConfirmation>> SetAsync(
        string name,
        string scope,
        ReadOnlyMemory<byte> value,
        CancellationToken ct)
    {
        if (vault is null)
            return DomainCliResult<SecretWriteConfirmation>.NotConfigured(nameof(IVaultService));

        if (!TryParseScope(scope, out var parsedScope, out var scopeId))
            return DomainCliResult<SecretWriteConfirmation>.Invalid("secret.invalid_scope", $"Invalid secret scope '{scope}'.");

        var result = await vault.WriteAsync(CliPrincipal.LocalOperator, parsedScope, scopeId, name, value, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SecretWriteConfirmation>(result.Error);

        var m = result.Value;
        return DomainCliResult<SecretWriteConfirmation>.Ok(new SecretWriteConfirmation(
            m.SecretId.Value,
            m.Name,
            m.Scope.ToString().ToLowerInvariant(),
            m.ScopeId,
            m.Version,
            m.KeyId.Value,
            m.UpdatedAt));
    }

    public ValueTask<DomainCliResult<SecretDeleteResult>> DeleteAsync(string name, string? scope, CancellationToken ct)
    {
        if (vault is null)
            return ValueTask.FromResult(DomainCliResult<SecretDeleteResult>.NotConfigured(nameof(IVaultService)));

        return ValueTask.FromResult(DomainCliResult<SecretDeleteResult>.NotConfigured("IVaultService.Delete"));
    }

    public async ValueTask<DomainCliResult<SecretRotateResult>> RotateAsync(int overlapHours, CancellationToken ct)
    {
        if (vault is null)
            return DomainCliResult<SecretRotateResult>.NotConfigured(nameof(IVaultService));

        var result = await vault.RotateGenerationAsync(CliPrincipal.LocalOperator, TimeSpan.FromHours(overlapHours), ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SecretRotateResult>(result.Error);

        return DomainCliResult<SecretRotateResult>.Ok(new SecretRotateResult(
            result.Value.Value,
            overlapHours,
            $"Rotated vault key ring to generation '{result.Value.Value}' with {overlapHours}h overlap."));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<SecretGrantView>>> ListGrantsAsync(string? sandbox, CancellationToken ct)
    {
        if (vault is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretGrantView>>.NotConfigured(nameof(IVaultService)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretGrantView>>.NotConfigured("IVaultGrantStore"));
    }

    public async ValueTask<DomainCliResult<SecretGrantRevokeResult>> RevokeGrantAsync(string grantId, CancellationToken ct)
    {
        if (vault is null)
            return DomainCliResult<SecretGrantRevokeResult>.NotConfigured(nameof(IVaultService));

        if (!PeerId.TryParse(grantId, out var peerId))
            return DomainCliResult<SecretGrantRevokeResult>.Invalid("secret.invalid_grant", $"Grant revocation requires a valid peer/grant id; got '{grantId}'.");

        var result = await vault.RevokePeerGrantsAsync(CliPrincipal.LocalOperator, peerId, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SecretGrantRevokeResult>(result.Error);

        return DomainCliResult<SecretGrantRevokeResult>.Ok(new SecretGrantRevokeResult(
            grantId,
            result.Value > 0,
            $"Revoked {result.Value} grant(s) for '{grantId}'."));
    }

    internal static bool TryParseScope(string? raw, out SecretScope scope, out string? scopeId)
    {
        scopeId = null;
        if (string.IsNullOrWhiteSpace(raw))
        {
            scope = SecretScope.Global;
            return true;
        }

        var trimmed = raw.Trim();
        var colon = trimmed.IndexOf(':', StringComparison.Ordinal);
        if (colon == 0 || (colon > 0 && colon == trimmed.Length - 1))
        {
            scope = default;
            return false;
        }

        var kind = colon > 0 ? trimmed[..colon] : trimmed;
        var parsedId = colon > 0 ? trimmed[(colon + 1)..] : null;
        if (parsedId is not null && string.IsNullOrWhiteSpace(parsedId))
        {
            scope = default;
            return false;
        }

        switch (kind.ToLowerInvariant())
        {
            case "global":
                if (parsedId is not null)
                {
                    scope = default;
                    return false;
                }

                scope = SecretScope.Global;
                return true;
            case "project":
                scope = SecretScope.Project;
                scopeId = parsedId;
                return true;
            case "provider":
                scope = SecretScope.Provider;
                scopeId = parsedId;
                return true;
            case "mcp":
                scope = SecretScope.Mcp;
                scopeId = parsedId;
                return true;
            case "webhook":
                scope = SecretScope.Webhook;
                scopeId = parsedId;
                return true;
            default:
                scope = default;
                return false;
        }
    }
}

public sealed class DefaultMcpCliBackend(
    IMcpRegistry? registry = null,
    McpCompatibilityMatrix? matrix = null) : DomainCliBackend, IMcpCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<McpServerView>>> ListAsync(string? scope, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return await Local.Run(store => store.Mcp.List(scope, ct));

        if (registry is null)
            return DomainCliResult<IReadOnlyList<McpServerView>>.NotConfigured(nameof(IMcpRegistry));

        var servers = await registry.ListAsync(ct).ConfigureAwait(false);
        var views = servers.Select(static s => new McpServerView(
            s.ServerId.Value,
            s.Name,
            s.Transport.ToString().ToLowerInvariant(),
            s.Endpoint,
            "global",
            null)).ToArray();

        return DomainCliResult<IReadOnlyList<McpServerView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<McpServerView>> AddAsync(McpAddRequest request, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return await Local.Run(store => store.Mcp.Add(request, ct));

        if (registry is null)
            return DomainCliResult<McpServerView>.NotConfigured(nameof(IMcpRegistry));

        var transport = request.Transport.ToLowerInvariant() switch
        {
            "stdio" => McpTransport.Stdio,
            "http" => McpTransport.Http,
            "sse" => McpTransport.Sse,
            _ => McpTransport.Stdio,
        };

        if (string.IsNullOrWhiteSpace(request.Name) || !McpServerId.TryParse($"mcp_{request.Name.ToLowerInvariant()}", out var serverId))
            return DomainCliResult<McpServerView>.Invalid("mcp.invalid_name", $"Invalid MCP server name '{request.Name}'.");
        var result = await registry.RegisterAsync(new McpServerRegistration(serverId, request.Name, transport, request.Target), ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<McpServerView>(result.Error);

        var s = result.Value;
        return DomainCliResult<McpServerView>.Ok(new McpServerView(
            s.ServerId.Value,
            s.Name,
            s.Transport.ToString().ToLowerInvariant(),
            s.Endpoint,
            request.Scope,
            null));
    }

    public ValueTask<DomainCliResult<McpRemoveResult>> RemoveAsync(string name, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return Local.Run(store => store.Mcp.Remove(name, ct));

        if (registry is null)
            return ValueTask.FromResult(DomainCliResult<McpRemoveResult>.NotConfigured(nameof(IMcpRegistry)));

        return ValueTask.FromResult(DomainCliResult<McpRemoveResult>.NotConfigured("IMcpRegistry.Remove"));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<McpHarnessCompatibilityView>>> GetMatrixAsync(CancellationToken ct)
    {
        var effectiveMatrix = matrix ?? McpCompatibilityMatrix.Default;
        var stdioProbe = new McpServerRegistration(new McpServerId("mcp_probe_stdio"), "probe-stdio", McpTransport.Stdio, "probe");
        var httpProbe = new McpServerRegistration(new McpServerId("mcp_probe_http"), "probe-http", McpTransport.Http, "https://example.invalid/mcp");
        var sseProbe = new McpServerRegistration(new McpServerId("mcp_probe_sse"), "probe-sse", McpTransport.Sse, "https://example.invalid/sse");

        var entries = ProviderGeneration.ParityEntries;
        var views = new List<McpHarnessCompatibilityView>(entries.Count);
        foreach (var harness in entries)
        {
            var stdio = effectiveMatrix.Evaluate(stdioProbe, harness);
            var http = effectiveMatrix.Evaluate(httpProbe, harness);
            var sse = effectiveMatrix.Evaluate(sseProbe, harness);
            views.Add(new McpHarnessCompatibilityView(
                harness.ToString(),
                stdio.Status.ToString(),
                http.Status.ToString(),
                sse.Status.ToString(),
                stdio.InjectionMechanism,
                stdio.DiscoveryMode,
                stdio.ElicitationSupport,
                stdio.SupportsOAuth || http.SupportsOAuth,
                stdio.RequiresReadinessCheck || http.RequiresReadinessCheck));
        }

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<McpHarnessCompatibilityView>>.Ok(views));
    }
}

public sealed class DefaultSkillCliBackend(ISkillRegistry? registry = null) : DomainCliBackend, ISkillCliBackend
{
    public ValueTask<DomainCliResult<IReadOnlyList<SkillView>>> ListAsync(string? origin, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return Local.Run(store => store.Skills.List(origin, ct));

        if (registry is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SkillView>>.NotConfigured(nameof(ISkillRegistry)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<SkillView>>.NotConfigured("ISkillRegistry.List"));
    }

    public ValueTask<DomainCliResult<SkillView>> InstallAsync(SkillInstallRequest request, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return Local.Run(store => store.Skills.Add(request, ct));

        if (registry is null)
            return ValueTask.FromResult(DomainCliResult<SkillView>.NotConfigured(nameof(ISkillRegistry)));

        return ValueTask.FromResult(DomainCliResult<SkillView>.NotConfigured("SkillBundleInstaller"));
    }

    public async ValueTask<DomainCliResult<SkillView>> ApproveAsync(SkillApproveRequest request, CancellationToken ct)
    {
        if (registry is null)
            return DomainCliResult<SkillView>.NotConfigured(nameof(ISkillRegistry));

        if (!SkillId.TryParse(request.SkillId, out var skillId))
            return DomainCliResult<SkillView>.Invalid("skill.invalid_id", $"Invalid skill id '{request.SkillId}'.");

        var manifest = await registry.GetAsync(skillId, ct).ConfigureAwait(false);
        if (manifest is null)
            return DomainCliResult<SkillView>.Fail("skill.not_found", $"Skill '{request.SkillId}' was not found.");

        if (!string.Equals(manifest.Digest.Value, request.Sha256, StringComparison.OrdinalIgnoreCase))
            return DomainCliResult<SkillView>.PolicyDenied("skill.digest_mismatch", $"SHA-256 mismatch for skill '{request.SkillId}'.");

        return DomainCliResult<SkillView>.NotConfigured("ISkillRegistry.Approve");
    }

    public ValueTask<DomainCliResult<SkillRevokeResult>> RevokeAsync(string skillId, CancellationToken ct)
    {
        if (registry is null && Local is not null)
            return Local.Run(store => store.Skills.Remove(skillId, ct));

        if (registry is null)
            return ValueTask.FromResult(DomainCliResult<SkillRevokeResult>.NotConfigured(nameof(ISkillRegistry)));

        return ValueTask.FromResult(DomainCliResult<SkillRevokeResult>.NotConfigured("ISkillRegistry.Revoke"));
    }

    public ValueTask<DomainCliResult<SkillVerifyReport>> VerifyAsync(CancellationToken ct)
    {
        if (registry is null)
            return ValueTask.FromResult(DomainCliResult<SkillVerifyReport>.NotConfigured(nameof(ISkillRegistry)));

        return ValueTask.FromResult(DomainCliResult<SkillVerifyReport>.NotConfigured("ISkillRegistry.VerifyAll"));
    }
}
