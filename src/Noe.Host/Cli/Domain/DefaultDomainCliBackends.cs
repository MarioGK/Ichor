using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Events.Catalog;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Registry.Mcp;
using Noe.Sandboxes.Snapshots;

namespace Noe.Host.Cli.Domain;

internal static class CliPrincipal
{
    public static Principal LocalOperator { get; } = new(PrincipalKind.System, PeerTrustLevel: PeerTrustLevel.TrustedAdmin);
}

internal static class NoeErrorMapper
{
    public static DomainCliResult<T> FromError<T>(NoeError error)
    {
        var outcome = error.Code switch
        {
            NoeErrorCode.ValidationFailed => DomainCliOutcome.InvalidArguments,
            NoeErrorCode.PolicyDenied => DomainCliOutcome.PolicyRejected,
            NoeErrorCode.CapabilityNotSupported => DomainCliOutcome.InvalidArguments,
            NoeErrorCode.BudgetExceeded => DomainCliOutcome.PolicyRejected,
            NoeErrorCode.EvacuationIncomplete => DomainCliOutcome.OperationalFailure,
            _ => DomainCliOutcome.OperationalFailure,
        };

        return outcome switch
        {
            DomainCliOutcome.InvalidArguments => DomainCliResult<T>.Invalid(error.Code.ToString(), error.Message),
            DomainCliOutcome.PolicyRejected => DomainCliResult<T>.PolicyDenied(error.Code.ToString(), error.Message),
            _ => DomainCliResult<T>.Fail(error.Code.ToString(), error.Message),
        };
    }
}

public sealed class DefaultProjectCliBackend(IProjectBotService? projectBots = null) : DomainCliBackend, IProjectCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> ListAsync(string? workspace, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.Projects(workspace, ct));

        if (projectBots is null)
            return DomainCliResult<IReadOnlyList<ProjectSummary>>.NotConfigured(nameof(IProjectBotService));

        if (!WorkspaceId.TryParse(workspace ?? "ws_default", out var wsId))
            return DomainCliResult<IReadOnlyList<ProjectSummary>>.Invalid("project.invalid_workspace", $"Invalid workspace id '{workspace}'.");

        var bots = await projectBots.ListBotsAsync(wsId, ct).ConfigureAwait(false);
        var summaries = bots.Select(static b => new ProjectSummary(
            b.ProjectId.Value,
            b.ProjectId.Value,
            b.RepositoryId,
            b.RepositoryId,
            b.WorkspaceId.Value,
            b.DefaultBranch,
            b.AccentToken,
            Archived: false,
            b.CreatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<ProjectSummary>>.Ok(summaries);
    }

    public async ValueTask<DomainCliResult<ProjectSummary>> AddAsync(ProjectAddRequest request, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.CreateProject(request, ct));

        if (projectBots is null)
            return DomainCliResult<ProjectSummary>.NotConfigured(nameof(IProjectBotService));

        if (!ProjectId.TryParse(request.Slug, out var projectId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_slug", $"Invalid project slug '{request.Slug}'.");

        if (!WorkspaceId.TryParse(request.Workspace ?? "ws_default", out var workspaceId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_workspace", "Invalid workspace id.");
        var accent = string.IsNullOrWhiteSpace(request.Accent) ? "default" : request.Accent.Trim();
        var result = await projectBots.EnsureBotAsync(projectId, workspaceId, request.Repo, "main", accent, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<ProjectSummary>(result.Error);

        var b = result.Value;
        return DomainCliResult<ProjectSummary>.Ok(new ProjectSummary(
            b.ProjectId.Value,
            request.Slug,
            string.IsNullOrWhiteSpace(request.Name) ? request.Slug : request.Name.Trim(),
            b.RepositoryId,
            b.WorkspaceId.Value,
            b.DefaultBranch,
            b.AccentToken,
            Archived: false,
            b.CreatedAtUtc));
    }

    public async ValueTask<DomainCliResult<ProjectSummary>> ShowAsync(string slug, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.ShowProject(slug, ct));

        if (projectBots is null)
            return DomainCliResult<ProjectSummary>.NotConfigured(nameof(IProjectBotService));

        if (!ProjectId.TryParse(slug, out var projectId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_slug", $"Invalid project slug '{slug}'.");

        var bot = await projectBots.GetBotAsync(projectId, ct).ConfigureAwait(false);
        if (bot is null)
            return DomainCliResult<ProjectSummary>.Fail("project.not_found", $"Project '{slug}' was not found.");

        return DomainCliResult<ProjectSummary>.Ok(new ProjectSummary(
            bot.ProjectId.Value,
            slug,
            bot.RepositoryId,
            bot.RepositoryId,
            bot.WorkspaceId.Value,
            bot.DefaultBranch,
            bot.AccentToken,
            Archived: false,
            bot.CreatedAtUtc));
    }

    public ValueTask<DomainCliResult<ProjectArchiveResult>> ArchiveAsync(string slug, CancellationToken ct)
    {
        if (projectBots is null)
            return ValueTask.FromResult(DomainCliResult<ProjectArchiveResult>.NotConfigured(nameof(IProjectBotService)));

        return ValueTask.FromResult(DomainCliResult<ProjectArchiveResult>.NotConfigured("ProjectLifecycleArchive"));
    }
}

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

public sealed class DefaultSandboxCliBackend(
    ISandboxProvider? provider = null,
    ISandboxBudgetService? budget = null,
    ISandboxEvacuationService? evacuation = null,
    NoeConfig? config = null,
    ISandboxLifecycleArbiter? lifecycleArbiter = null,
    IAuthorityLog? authorityLog = null,
    INoeAuthorityCliService? authorityCliService = null) : DomainCliBackend, ISandboxCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> ListAsync(string? pool, CancellationToken ct)
    {
        if (provider is null && Local is not null)
            return await Local.Run(store => store.Sandboxes(pool, ct));

        if (provider is null)
            return DomainCliResult<IReadOnlyList<SandboxView>>.NotConfigured(nameof(ISandboxProvider));

        var filter = string.IsNullOrWhiteSpace(pool)
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(StringComparer.Ordinal) { ["pool"] = pool };

        var items = await provider.ListByMetadataAsync(filter, ct).ConfigureAwait(false);
        var views = items.Select(static s => new SandboxView(
            s.SandboxId.Value,
            s.ExternalId.Value,
            s.PoolName,
            s.RuntimeType.ToString().ToLowerInvariant(),
            s.Region,
            s.Shape.DisplayLabel,
            s.DiskGb,
            s.State.ToString(),
            s.AutoSleep,
            s.AutoWake,
            s.AutoDeleteSeconds,
            s.UpdatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<SandboxView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<SandboxCreateCliResult>> CreateAsync(SandboxCreateCliRequest request, CancellationToken ct)
    {
        if (provider is null)
            return DomainCliResult<SandboxCreateCliResult>.NotConfigured(nameof(ISandboxProvider));

        var runtimeType = string.Equals(request.Pool, "vm", StringComparison.OrdinalIgnoreCase)
            ? SandboxPoolType.Vm
            : SandboxPoolType.Default;
        var shape = runtimeType == SandboxPoolType.Vm ? SandboxShape.Medium4x32 : SandboxShape.Small4x16;
        var region = config?.Sandboxes.Pools.FirstOrDefault(p => string.Equals(p.Name, request.Pool, StringComparison.OrdinalIgnoreCase))?.Region ?? "us";
        var sandboxId = new SandboxId($"sbx_{Guid.NewGuid():N}");
        var createRequest = new SandboxCreateRequest(
            sandboxId,
            request.Pool,
            runtimeType,
            region,
            shape,
            DiskGb: request.DiskGb,
            AutoSleep: SandboxDefaults.NativeAutoSleep,
            IdleTimeoutSeconds: config?.Sandboxes.Agent37.NativeIdleTimeoutSeconds ?? SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: SandboxDefaults.NativeAutoWake,
            AutoDeleteSeconds: null,
            GuestPort: config?.Sandboxes.Agent37.GuestPort ?? SandboxDefaults.DefaultGuestPort,
            Metadata: request.WorkspaceId is { } workspaceId
                ? new Dictionary<string, string> { [SandboxDefaults.WorkspaceMetadataKey] = workspaceId.Value }
                : null);

        var validation = createRequest.Validate();
        if (!validation.IsSuccess)
            return NoeErrorMapper.FromError<SandboxCreateCliResult>(validation.Error);

        var idempotencyKey = SandboxDefaults.FormatCreateIdempotencyKey(new IntentKey($"cli-{sandboxId.Value}"));
        var outcome = await provider.CreateAsync(createRequest, idempotencyKey, ct).ConfigureAwait(false);
        var diskMonthly = Math.Round(outcome.Sandbox.DiskGb * SandboxDefaults.DiskUsdPerGbMonth, 2, MidpointRounding.AwayFromZero);
        return DomainCliResult<SandboxCreateCliResult>.Ok(new SandboxCreateCliResult(
            outcome.Sandbox.SandboxId.Value,
            outcome.Sandbox.ExternalId.Value,
            outcome.Sandbox.PoolName,
            outcome.Sandbox.RuntimeType.ToString().ToLowerInvariant(),
            outcome.Sandbox.DiskGb,
            SandboxDefaults.DiskUsdPerGbMonth,
            diskMonthly,
            outcome.Sandbox.State.ToString(),
            outcome.Sandbox.AutoSleep,
            outcome.Sandbox.AutoWake,
            outcome.Sandbox.AutoDeleteSeconds,
            $"${diskMonthly.ToString("0.00", CultureInfo.InvariantCulture)}/mo ({outcome.Sandbox.DiskGb} GB @ $0.08/GB-mo)"));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> WakeAsync(string id, CancellationToken ct)
    {
        if (lifecycleArbiter is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxLifecycleArbiter));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var result = await lifecycleArbiter.WakeAsync(sandboxId, term.Value, "cli.sandbox.wake", ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(result.Error);

        var outcome = result.Value;
        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "wake",
            outcome.CurrentState.ToString(),
            outcome.DiagnosticMessage ?? $"Sandbox '{id}' transitioned from {outcome.PreviousState} to {outcome.CurrentState}."));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> SleepAsync(string id, CancellationToken ct)
    {
        if (lifecycleArbiter is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxLifecycleArbiter));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var result = await lifecycleArbiter.TryAtomicSleepAsync(sandboxId, term.Value, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(result.Error);

        var outcome = result.Value;
        if (!outcome.Slept)
        {
            return DomainCliResult<SandboxActionResult>.PolicyDenied(
                "sandbox.sleep_blocked",
                outcome.Reason ?? $"Sandbox '{id}' could not sleep while in state '{outcome.ResultingState}'.");
        }

        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "sleep",
            outcome.ResultingState.ToString(),
            outcome.Reason ?? $"Sandbox '{id}' put to sleep (disk remains billed at $0.08/GB-mo)."));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> DeleteAsync(string id, bool forceAfterEvacuation, CancellationToken ct)
    {
        if (!forceAfterEvacuation)
        {
            return DomainCliResult<SandboxActionResult>.PolicyDenied(
                "sandbox.evacuation_receipt_required",
                $"Refusing to delete sandbox '{id}' without a verified evacuation receipt. Evacuate first and re-run with --force-after-evacuation.");
        }

        if (evacuation is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxEvacuationService));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var receiptResult = await evacuation.EvacuateAndDeleteAsync(sandboxId, term.Value, ct).ConfigureAwait(false);
        if (!receiptResult.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(receiptResult.Error);

        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "delete",
            SandboxState.Deleted.ToString(),
            $"Sandbox '{id}' deleted after verified evacuation receipt '{receiptResult.Value.ReceiptId.Value}'.",
            RequiresEvacuationReceipt: true,
            EvacuationReceiptId: receiptResult.Value.ReceiptId.Value));
    }

    private async ValueTask<AuthorityTerm?> ResolveAuthorityTermAsync(CancellationToken ct)
    {
        if (authorityLog is not null && authorityLog.CurrentTerm.Value > 0)
            return authorityLog.CurrentTerm;

        if (authorityCliService is not null)
        {
            var status = await authorityCliService.GetStatusAsync(ct).ConfigureAwait(false);
            if (status.Term.Value > 0)
                return status.Term;
        }

        return null;
    }

    public async ValueTask<DomainCliResult<SandboxBudgetView>> GetBudgetAsync(CancellationToken ct)
    {
        if (budget is null)
            return DomainCliResult<SandboxBudgetView>.NotConfigured(nameof(ISandboxBudgetService));

        var snapshot = await budget.GetSnapshotAsync(ct).ConfigureAwait(false);
        return DomainCliResult<SandboxBudgetView>.Ok(new SandboxBudgetView(
            snapshot.PeriodStartUtc,
            snapshot.PeriodEndUtc,
            snapshot.Policy.MonthlyBudgetUsd,
            snapshot.Policy.SoftCapPercent,
            snapshot.Policy.DispatchCapPercent,
            snapshot.Policy.DiskUsdPerGbMonth,
            snapshot.Policy.SnapshotUsdPerGbMonth,
            snapshot.TotalAccruedUsd,
            snapshot.ActiveReservedUsd,
            snapshot.ProjectedUsd,
            snapshot.RemainingDispatchBudgetUsd,
            snapshot.State.ToString()));
    }
}

public sealed class DefaultImageCliBackend(
    ISandboxSnapshotPipeline? snapshots = null,
    string? lockFilePath = null) : DomainCliBackend, IImageCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> ListAsync(CancellationToken ct)
    {
        if (snapshots is null && Local is not null)
            return await Local.Run(store => store.Images(ct));

        if (snapshots is null)
            return DomainCliResult<IReadOnlyList<ImageSnapshotView>>.NotConfigured(nameof(ISandboxSnapshotPipeline));

        var list = await snapshots.ListSnapshotsAsync(poolName: null, ct).ConfigureAwait(false);
        var views = list.Select(static s => new ImageSnapshotView(
            s.SnapshotId.Value,
            s.SourceSandboxExternalId.Value,
            s.Mode.ToString(),
            s.RuntimeType.ToString().ToLowerInvariant(),
            s.Region,
            s.DiskGb,
            s.StoredBytes,
            s.EstimatedMonthlyStorageUsd,
            s.StampDigest.Value,
            s.CredentialFreeVerified,
            s.CreatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<ImageSnapshotView>>.Ok(views);
    }

    public ValueTask<DomainCliResult<ImageBuildResult>> BuildAsync(ImageBuildRequest request, CancellationToken ct)
    {
        if (request.DryRun)
        {
            return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.Ok(new ImageBuildResult(
                request.Variant,
                DryRun: true,
                BuilderModeEnv: "NOE_BUILDER_MODE=1",
                CredentialFree: true,
                SnapshotId: null,
                Message: $"Dry-run golden image build for variant '{request.Variant}' with credential-free NOE_BUILDER_MODE=1 invariant.")));
        }

        if (snapshots is null)
            return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.NotConfigured(nameof(ISandboxSnapshotPipeline)));

        return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.NotConfigured("GoldenImageBuildRunner"));
    }

    public ValueTask<DomainCliResult<ImagePromoteResult>> PromoteAsync(string snapshotId, CancellationToken ct)
    {
        if (snapshots is null)
            return ValueTask.FromResult(DomainCliResult<ImagePromoteResult>.NotConfigured(nameof(ISandboxSnapshotPipeline)));

        return ValueTask.FromResult(DomainCliResult<ImagePromoteResult>.NotConfigured("GoldenImagePromoter"));
    }

    public ValueTask<DomainCliResult<ImageLockVerifyResult>> VerifyLockAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        string lockPath = string.IsNullOrWhiteSpace(lockFilePath)
            ? "docker/manifest/toolchain.lock.json"
            : lockFilePath;

        if (!File.Exists(lockPath))
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Fail(
                "image.lock_missing",
                $"Toolchain lock file '{lockPath}' was not found."));
        }

        byte[] rawBytes;
        try
        {
            rawBytes = File.ReadAllBytes(lockPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Fail(
                "image.lock_unreadable",
                $"Cannot read toolchain lock file '{lockPath}': {ex.Message}"));
        }

        NoeResult<ToolchainLockManifest> parsed = ToolchainLockInspector.ParseBytes(rawBytes);
        if (!parsed.IsSuccess)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
                Valid: false,
                LockPath: lockPath,
                Message: parsed.Error.Message,
                Issues: [parsed.Error.Message])));
        }

        var issues = new List<string>();
        ToolchainLockManifest manifest = parsed.Value;

        ValidateToolchainLockSchemaAndDigests(rawBytes, issues);

        foreach (UnpinnedToolchainEntry entry in manifest.UnpinnedEntries)
        {
            issues.Add($"Unpinned artifact '{entry.ArtifactPath}' has placeholder/empty digest '{entry.PlaceholderValue}'.");
        }

        if (issues.Count > 0)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
                Valid: false,
                LockPath: lockPath,
                Message: $"Toolchain lock file '{lockPath}' failed verification with {issues.Count} issue(s).",
                Issues: issues)));
        }

        return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
            Valid: true,
            LockPath: lockPath,
            Message: $"Toolchain lock file '{lockPath}' is valid ({manifest.ToolVersions.Count} pinned tool(s), sha256={manifest.ContentDigest.Value}).",
            Issues: [])));
    }

    private static void ValidateToolchainLockSchemaAndDigests(byte[] rawBytes, List<string> issues)
    {
        using JsonDocument document = JsonDocument.Parse(rawBytes);
        JsonElement root = document.RootElement;

        if (!root.TryGetProperty("manifestVersion", out JsonElement versionEl)
            || versionEl.ValueKind != JsonValueKind.Number
            || !versionEl.TryGetInt32(out int manifestVersion)
            || manifestVersion < 1)
        {
            issues.Add("Missing or invalid 'manifestVersion' (expected positive integer).");
        }

        if (!root.TryGetProperty("toolchains", out JsonElement toolchainsEl)
            || toolchainsEl.ValueKind != JsonValueKind.Object
            || !toolchainsEl.EnumerateObject().MoveNext())
        {
            issues.Add("Missing or empty 'toolchains' object.");
        }

        ValidateSectionDigests(root, "toolchains", issues);
        ValidateSectionDigests(root, "vendorClis", issues);
        ValidateSectionDigests(root, "vmExtras", issues);

        if (root.TryGetProperty("referenceBaseImages", out JsonElement baseImagesEl)
            && baseImagesEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty entry in baseImagesEl.EnumerateObject())
            {
                if (entry.Value.ValueKind != JsonValueKind.Object)
                {
                    issues.Add($"referenceBaseImages.{entry.Name} must be a JSON object.");
                    continue;
                }

                if (!entry.Value.TryGetProperty("digest", out JsonElement digestEl))
                {
                    issues.Add($"Missing required 'digest' on 'referenceBaseImages.{entry.Name}'.");
                    continue;
                }

                if (digestEl.ValueKind != JsonValueKind.String)
                {
                    issues.Add($"Invalid 'digest' on 'referenceBaseImages.{entry.Name}': expected string.");
                    continue;
                }

                string digest = digestEl.GetString()?.Trim() ?? string.Empty;
                if (string.IsNullOrEmpty(digest))
                {
                    issues.Add($"Empty or whitespace 'digest' on 'referenceBaseImages.{entry.Name}'.");
                    continue;
                }

                if (!string.Equals(digest, ToolchainLockInspector.PlaceholderToken, StringComparison.OrdinalIgnoreCase))
                {
                    bool validOciDigest = digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase)
                        && Sha256Digest.TryParse(digest["sha256:".Length..], out _);
                    if (!validOciDigest)
                    {
                        issues.Add($"Malformed OCI digest on 'referenceBaseImages.{entry.Name}': expected 'sha256:<64 hex chars>'.");
                    }
                }
            }
        }
    }

    private static void ValidateSectionDigests(JsonElement root, string sectionName, List<string> issues)
    {
        if (!root.TryGetProperty(sectionName, out JsonElement sectionEl))
        {
            return;
        }

        if (sectionEl.ValueKind != JsonValueKind.Object)
        {
            issues.Add($"Section '{sectionName}' must be a JSON object.");
            return;
        }

        foreach (JsonProperty entry in sectionEl.EnumerateObject())
        {
            if (entry.Value.ValueKind != JsonValueKind.Object)
            {
                issues.Add($"Entry '{sectionName}.{entry.Name}' must be a JSON object.");
                continue;
            }

            ValidateArtifactDigests($"{sectionName}.{entry.Name}", entry.Value, issues);
        }
    }

    private static void ValidateArtifactDigests(string artifactPath, JsonElement obj, List<string> issues)
    {
        if (obj.TryGetProperty("sha256", out JsonElement shaEl))
        {
            if (shaEl.ValueKind != JsonValueKind.String)
            {
                issues.Add($"Artifact '{artifactPath}' has non-string 'sha256'.");
            }
            else
            {
                string rawSha = shaEl.GetString()?.Trim() ?? string.Empty;
                if (string.IsNullOrEmpty(rawSha))
                {
                    issues.Add($"Artifact '{artifactPath}' has empty or whitespace 'sha256'.");
                }
                else if (!string.Equals(rawSha, ToolchainLockInspector.PlaceholderToken, StringComparison.OrdinalIgnoreCase)
                    && !Sha256Digest.TryParse(rawSha, out _))
                {
                    issues.Add($"Artifact '{artifactPath}' has malformed 'sha256' digest (expected 64 hex characters).");
                }
            }
        }
        else
        {
            issues.Add($"Artifact '{artifactPath}' is missing required 'sha256'.");
        }

        if (obj.TryGetProperty("auxiliaryArtifacts", out JsonElement auxEl) && auxEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty aux in auxEl.EnumerateObject())
            {
                if (aux.Value.ValueKind == JsonValueKind.Object)
                {
                    ValidateArtifactDigests($"{artifactPath}.{aux.Name}", aux.Value, issues);
                }
            }
        }

        if (obj.TryGetProperty("v1CompatibilityPin", out JsonElement compatEl) && compatEl.ValueKind == JsonValueKind.Object)
        {
            ValidateArtifactDigests($"{artifactPath}.v1CompatibilityPin", compatEl, issues);
        }
    }
}

public sealed class DefaultEventsCliBackend(
    IEventBus? eventBus = null,
    TimeProvider? clock = null) : DomainCliBackend, IEventsCliBackend
{
    public ValueTask<DomainCliResult<EventCatalogView>> GetCatalogAsync(CancellationToken ct)
    {
        var view = new EventCatalogView(
            EventCatalog.CustomPrefix,
            EventCatalog.All,
            "System namespaces are emitted by trusted C# only. CLI/user/handler emits must use 'custom.*'. Zero user-cron/schedule triggers are allowed.");

        return ValueTask.FromResult(DomainCliResult<EventCatalogView>.Ok(view));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> ListHandlersAsync(string? project, CancellationToken ct)
    {
        if (eventBus is null && Local is not null)
            return Local.Run(store => store.Handlers(project, ct));

        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventHandlerView>>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventHandlerView>>.NotConfigured("IEventHandlerRegistry"));
    }

    public async ValueTask<DomainCliResult<EventEmitResult>> EmitAsync(EventEmitRequest request, CancellationToken ct)
    {
        if (eventBus is null)
            return DomainCliResult<EventEmitResult>.NotConfigured(nameof(IEventBus));

        var now = (clock ?? TimeProvider.System).GetUtcNow();
        var eventId = new Noe.Primitives.EventId($"evt_{Guid.NewGuid():N}");
        var payload = string.IsNullOrWhiteSpace(request.PayloadJson) ? "{}" : request.PayloadJson;
        var envelope = new NoeEventEnvelope(
            eventId,
            request.EventType,
            new ProjectId("prj_default"),
            new WorkspaceId("ws_default"),
            "user:cli",
            now,
            CorrelationId: eventId.Value,
            CausationId: null,
            payload,
            EventRouting.React);

        var result = await eventBus.PublishAsync(envelope, ct).ConfigureAwait(false);
        return DomainCliResult<EventEmitResult>.Ok(new EventEmitResult(
            result.EventId.Value,
            request.EventType,
            result.Decision.ToString(),
            Accepted: true,
            $"Emitted '{request.EventType}' as '{result.EventId.Value}' (routing: {result.Decision})."));
    }

    public ValueTask<DomainCliResult<EventReplayResult>> ReplayAsync(string eventId, bool dryRun, CancellationToken ct)
    {
        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<EventReplayResult>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<EventReplayResult>.NotConfigured("IEventReplayService"));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> ListRunsAsync(string? handler, int limit, CancellationToken ct)
    {
        if (eventBus is null && Local is not null)
            return Local.Run(store => store.Runs(handler, limit, ct));

        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventRunView>>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventRunView>>.NotConfigured("IEventRunStore"));
    }
}

public sealed class DefaultLedgerCliBackend(IExecutionLedger? ledger = null) : DomainCliBackend, ILedgerCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListEffectsAsync(string? status, int limit, CancellationToken ct)
    {
        if (ledger is null && Local is not null)
            return await Local.Run(store => store.Effects(status, limit, ct));

        if (ledger is null)
            return DomainCliResult<IReadOnlyList<LedgerEffectView>>.NotConfigured(nameof(IExecutionLedger));

        var results = new List<LedgerEffectView>();
        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (!string.IsNullOrWhiteSpace(status) &&
                !string.Equals(record.EffectState.ToString(), status, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            results.Add(ToView(record));
            if (results.Count >= limit)
                break;
        }

        return DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok(results);
    }

    public async ValueTask<DomainCliResult<LedgerEffectView>> ShowEffectAsync(string effectId, CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<LedgerEffectView>.NotConfigured(nameof(IExecutionLedger));

        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (string.Equals(record.EffectId.Value, effectId, StringComparison.Ordinal))
                return DomainCliResult<LedgerEffectView>.Ok(ToView(record));
        }

        return DomainCliResult<LedgerEffectView>.Fail("ledger.effect_not_found", $"Effect '{effectId}' was not found among unsettled ledger entries.");
    }

    public async ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListQuarantinedAsync(CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<IReadOnlyList<LedgerEffectView>>.NotConfigured(nameof(IExecutionLedger));

        var results = new List<LedgerEffectView>();
        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (record.EffectState == EffectState.OutcomeUnknown)
                results.Add(ToView(record));
        }

        return DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok(results);
    }

    public async ValueTask<DomainCliResult<LedgerResolveResult>> ResolveAsync(LedgerResolveRequest request, CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<LedgerResolveResult>.NotConfigured(nameof(IExecutionLedger));

        if (!EffectId.TryParse(request.EffectId, out var id))
            return DomainCliResult<LedgerResolveResult>.Invalid("ledger.invalid_effect_id", $"Invalid effect id '{request.EffectId}'.");

        var normalizedOutcome = request.Outcome?.Trim().ToLowerInvariant();
        if (normalizedOutcome is not ("succeeded" or "failed"))
            return DomainCliResult<LedgerResolveResult>.Invalid("ledger.invalid_outcome", $"Invalid outcome '{request.Outcome}'. Expected succeeded or failed.");

        var isSucceeded = normalizedOutcome == "succeeded";
        EffectRecord updated = isSucceeded
            ? await ledger.ConfirmAsync(id, new ExternalReceipt(JsonSerializer.Serialize(request.Reason, Noe.Primitives.Serialization.NoeJsonConventions.Options)), ct).ConfigureAwait(false)
            : await ledger.FailAsync(id, new EffectFailure(request.Reason), ct).ConfigureAwait(false);

        return DomainCliResult<LedgerResolveResult>.Ok(new LedgerResolveResult(
            updated.EffectId.Value,
            EffectState.OutcomeUnknown.ToString(),
            updated.EffectState.ToString(),
            normalizedOutcome,
            request.Reason));
    }

    private static LedgerEffectView ToView(EffectRecord r) => new(
        r.EffectId.Value,
        r.IntentKey.Value,
        r.EffectKind,
        r.EffectState.ToString(),
        r.PlannedTerm.Value,
        r.DispatchedTerm?.Value,
        r.Attempts,
        r.ProjectId.Value,
        r.CorrelationId,
        r.FailureReason,
        r.ReceiptJson,
        r.CreatedAt,
        r.UpdatedAt);
}

public sealed class DefaultWorkspaceCliBackend(IIdentitySessionService? identity = null) : DomainCliBackend, IWorkspaceCliBackend
{
    public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> ListAsync(CancellationToken ct)
    {
        if (identity is null && Local is not null)
            return Local.Run(store => store.Workspaces(ct));

        if (identity is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceView>>.NotConfigured(nameof(IIdentitySessionService)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceView>>.NotConfigured("IIdentitySessionService.ListWorkspaces"));
    }

    public async ValueTask<DomainCliResult<WorkspaceView>> CreateAsync(string name, CancellationToken ct)
    {
        if (identity is null && Local is not null)
            return await Local.Run(store => store.CreateWorkspace(name, ct));

        if (identity is null)
            return DomainCliResult<WorkspaceView>.NotConfigured(nameof(IIdentitySessionService));

        var result = await identity.CreateWorkspaceAsync(CliPrincipal.LocalOperator, name, "default", ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceView>(result.Error);

        var w = result.Value;
        return DomainCliResult<WorkspaceView>.Ok(new WorkspaceView(
            w.WorkspaceId.Value,
            w.Name,
            w.OwnerUserId.Value,
            w.DefaultAccent,
            w.CreatedAt));
    }

    public async ValueTask<DomainCliResult<IReadOnlyList<WorkspaceMemberView>>> ListMembersAsync(string? workspace, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.NotConfigured(nameof(IIdentitySessionService));

        if (!WorkspaceId.TryParse(workspace ?? "ws_default", out var wsId))
            return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.Invalid("workspace.invalid_id", $"Invalid workspace id '{workspace}'.");

        var result = await identity.ListMembersAsync(CliPrincipal.LocalOperator, wsId, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<IReadOnlyList<WorkspaceMemberView>>(result.Error);

        var views = result.Value.Select(static m => new WorkspaceMemberView(
            m.WorkspaceId.Value,
            m.UserId.Value,
            m.Role.ToString().ToLowerInvariant(),
            m.InvitedBy?.Value,
            m.JoinedAt,
            m.RemovedAt)).ToArray();

        return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<WorkspaceInviteResult>> InviteAsync(string role, int ttlHours, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<WorkspaceInviteResult>.NotConfigured(nameof(IIdentitySessionService));

        if (!TryParseWorkspaceRole(role, out var parsedRole))
            return DomainCliResult<WorkspaceInviteResult>.Invalid("workspace.invalid_role", $"Invalid role '{role}'.");

        var wsId = new WorkspaceId("ws_default");
        var result = await identity.CreateInviteAsync(CliPrincipal.LocalOperator, wsId, parsedRole, TimeSpan.FromHours(ttlHours), ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceInviteResult>(result.Error);

        var requiresStepUp = parsedRole == WorkspaceRole.Owner;
        var notice = requiresStepUp
            ? "Owner invites require owner step-up reauthentication before acceptance."
            : $"Invite expires in {ttlHours}h. Share the token once over a secure channel.";

        return DomainCliResult<WorkspaceInviteResult>.Ok(new WorkspaceInviteResult(
            result.Value.Invite.InviteId,
            result.Value.Invite.WorkspaceId.Value,
            parsedRole.ToString().ToLowerInvariant(),
            ttlHours,
            result.Value.Invite.ExpiresAt,
            result.Value.Token,
            requiresStepUp,
            notice));
    }

    public async ValueTask<DomainCliResult<WorkspaceMemberRevokeResult>> RevokeMemberAsync(string userId, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<WorkspaceMemberRevokeResult>.NotConfigured(nameof(IIdentitySessionService));

        if (!UserId.TryParse(userId, out var parsedUser))
            return DomainCliResult<WorkspaceMemberRevokeResult>.Invalid("workspace.invalid_user", $"Invalid user id '{userId}'.");

        var result = await identity.RemoveMemberAsync(CliPrincipal.LocalOperator, new WorkspaceId("ws_default"), parsedUser, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceMemberRevokeResult>(result.Error);

        return DomainCliResult<WorkspaceMemberRevokeResult>.Ok(new WorkspaceMemberRevokeResult(
            userId,
            Revoked: true,
            $"Removed member '{userId}' from workspace."));
    }

    private static bool TryParseWorkspaceRole(string? raw, out WorkspaceRole role)
    {
        switch (raw?.Trim().ToLowerInvariant())
        {
            case "owner":
                role = WorkspaceRole.Owner;
                return true;
            case "collaborator":
                role = WorkspaceRole.Collaborator;
                return true;
            case "viewer":
                role = WorkspaceRole.Viewer;
                return true;
            default:
                role = default;
                return false;
        }
    }
}

public sealed class DefaultShareCliBackend(
    IShareSnapshotService? shares = null,
    NoeConfig? config = null,
    TimeProvider? clock = null) : DomainCliBackend, IShareCliBackend
{
    public ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> ListAsync(CancellationToken ct)
    {
        if (shares is null && Local is not null)
            return Local.Run(store => store.Shares(ct));

        if (shares is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<ShareSnapshotView>>.NotConfigured(nameof(IShareSnapshotService)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<ShareSnapshotView>>.NotConfigured("IShareSnapshotService.List"));
    }

    public async ValueTask<DomainCliResult<ShareCreateResult>> CreateAsync(string threadId, int expiresDays, CancellationToken ct)
    {
        if (shares is null)
            return DomainCliResult<ShareCreateResult>.NotConfigured(nameof(IShareSnapshotService));

        var expiresAt = (clock ?? TimeProvider.System).GetUtcNow().AddDays(expiresDays);
        var publicRoute = config?.Share.PublicRoute ?? false;
        var freezeResult = await shares.FreezeAsync(
            CliPrincipal.LocalOperator,
            new ShareSnapshotRequest(new WorkspaceId("ws_default"), ShareSnapshotKind.ThreadExcerpt, threadId, expiresAt, publicRoute),
            ct).ConfigureAwait(false);

        if (!freezeResult.IsSuccess)
            return NoeErrorMapper.FromError<ShareCreateResult>(freezeResult.Error);

        var tokenResult = await shares.CreateTokenAsync(CliPrincipal.LocalOperator, freezeResult.Value.SnapshotId, expiresAt, ct).ConfigureAwait(false);
        if (!tokenResult.IsSuccess)
            return NoeErrorMapper.FromError<ShareCreateResult>(tokenResult.Error);

        return DomainCliResult<ShareCreateResult>.Ok(new ShareCreateResult(
            freezeResult.Value.SnapshotId.Value,
            threadId,
            $"/s/{tokenResult.Value}",
            expiresDays,
            expiresAt,
            publicRoute,
            "no-store",
            $"Read-only snapshot link shown ONCE. Expires {expiresAt:O} ({expiresDays}d). Served with Cache-Control: no-store."));
    }

    public async ValueTask<DomainCliResult<ShareRevokeResult>> RevokeAsync(string shareId, CancellationToken ct)
    {
        if (shares is null && Local is not null)
            return await Local.Run(store => store.RevokeShare(shareId, ct));

        if (shares is null)
            return DomainCliResult<ShareRevokeResult>.NotConfigured(nameof(IShareSnapshotService));

        if (!ShareSnapshotId.TryParse(shareId, out var id))
            return DomainCliResult<ShareRevokeResult>.Invalid("share.invalid_id", $"Invalid share id '{shareId}'.");

        var result = await shares.RevokeAsync(CliPrincipal.LocalOperator, id, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<ShareRevokeResult>(result.Error);

        return DomainCliResult<ShareRevokeResult>.Ok(new ShareRevokeResult(
            shareId,
            Revoked: true,
            $"Revoked share snapshot '{shareId}'."));
    }
}
