using Noe.Host.Config;
using Noe.Host.Cli.Core;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Domain;

/// <summary>Default adapters may also serve a command against a specific local data directory.</summary>
public abstract class DomainCliBackend
{
    internal NoeLocalCliBackendFactory? Local { get; set; }

    internal DomainCliBackend WithLocal(NoeLocalCliBackendFactory local)
    {
        var copy = (DomainCliBackend)MemberwiseClone();
        copy.Local = local;
        return copy;
    }

    internal DomainCliBackend ForDirectory(string directory) =>
        WithLocal(new NoeLocalCliBackendFactory(Local?.Context ?? NoeCliContext.CreateDefault(), directory));
}

public interface IProjectCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> ListAsync(string? workspace, CancellationToken ct);
    ValueTask<DomainCliResult<ProjectSummary>> AddAsync(ProjectAddRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<ProjectSummary>> ShowAsync(string slug, CancellationToken ct);
    ValueTask<DomainCliResult<ProjectArchiveResult>> ArchiveAsync(string slug, CancellationToken ct);
}

public interface ISecretCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<SecretMetadataView>>> ListAsync(string? scope, CancellationToken ct);

    /// <summary>
    /// Stores the secret bytes in the vault and MUST treat <paramref name="value"/> as ephemeral (caller zeroes it in finally).
    /// </summary>
    ValueTask<DomainCliResult<SecretWriteConfirmation>> SetAsync(
        string name,
        string scope,
        ReadOnlyMemory<byte> value,
        CancellationToken ct);

    ValueTask<DomainCliResult<SecretDeleteResult>> DeleteAsync(string name, string? scope, CancellationToken ct);
    ValueTask<DomainCliResult<SecretRotateResult>> RotateAsync(int overlapHours, CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<SecretGrantView>>> ListGrantsAsync(string? sandbox, CancellationToken ct);
    ValueTask<DomainCliResult<SecretGrantRevokeResult>> RevokeGrantAsync(string grantId, CancellationToken ct);
}

public interface IMcpCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<McpServerView>>> ListAsync(string? scope, CancellationToken ct);
    ValueTask<DomainCliResult<McpServerView>> AddAsync(McpAddRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<McpRemoveResult>> RemoveAsync(string name, CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<McpHarnessCompatibilityView>>> GetMatrixAsync(CancellationToken ct);
}

public interface ISkillCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<SkillView>>> ListAsync(string? origin, CancellationToken ct);
    ValueTask<DomainCliResult<SkillView>> InstallAsync(SkillInstallRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<SkillView>> ApproveAsync(SkillApproveRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<SkillRevokeResult>> RevokeAsync(string skillId, CancellationToken ct);
    ValueTask<DomainCliResult<SkillVerifyReport>> VerifyAsync(CancellationToken ct);
}

public interface ISandboxCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> ListAsync(string? pool, CancellationToken ct);
    ValueTask<DomainCliResult<SandboxCreateCliResult>> CreateAsync(SandboxCreateCliRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<SandboxActionResult>> WakeAsync(string id, CancellationToken ct);
    ValueTask<DomainCliResult<SandboxActionResult>> SleepAsync(string id, CancellationToken ct);
    ValueTask<DomainCliResult<SandboxActionResult>> DeleteAsync(string id, bool forceAfterEvacuation, CancellationToken ct);
    ValueTask<DomainCliResult<SandboxBudgetView>> GetBudgetAsync(CancellationToken ct);
}

public interface IImageCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> ListAsync(CancellationToken ct);
    ValueTask<DomainCliResult<ImageBuildResult>> BuildAsync(ImageBuildRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<ImagePromoteResult>> PromoteAsync(string snapshotId, CancellationToken ct);
    ValueTask<DomainCliResult<ImageLockVerifyResult>> VerifyLockAsync(CancellationToken ct);
}

public interface IEventsCliBackend
{
    ValueTask<DomainCliResult<EventCatalogView>> GetCatalogAsync(CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> ListHandlersAsync(string? project, CancellationToken ct);
    ValueTask<DomainCliResult<EventEmitResult>> EmitAsync(EventEmitRequest request, CancellationToken ct);
    ValueTask<DomainCliResult<EventReplayResult>> ReplayAsync(string eventId, bool dryRun, CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> ListRunsAsync(string? handler, int limit, CancellationToken ct);
}

public interface ILedgerCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListEffectsAsync(string? status, int limit, CancellationToken ct);
    ValueTask<DomainCliResult<LedgerEffectView>> ShowEffectAsync(string effectId, CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListQuarantinedAsync(CancellationToken ct);
    ValueTask<DomainCliResult<LedgerResolveResult>> ResolveAsync(LedgerResolveRequest request, CancellationToken ct);
}

public interface IWorkspaceCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> ListAsync(CancellationToken ct);
    ValueTask<DomainCliResult<WorkspaceView>> CreateAsync(string name, CancellationToken ct);
    ValueTask<DomainCliResult<IReadOnlyList<WorkspaceMemberView>>> ListMembersAsync(string? workspace, CancellationToken ct);
    ValueTask<DomainCliResult<WorkspaceInviteResult>> InviteAsync(string role, int ttlHours, CancellationToken ct);
    ValueTask<DomainCliResult<WorkspaceMemberRevokeResult>> RevokeMemberAsync(string userId, CancellationToken ct);
}

public interface IShareCliBackend
{
    ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> ListAsync(CancellationToken ct);
    ValueTask<DomainCliResult<ShareCreateResult>> CreateAsync(string threadId, int expiresDays, CancellationToken ct);
    ValueTask<DomainCliResult<ShareRevokeResult>> RevokeAsync(string shareId, CancellationToken ct);
}

/// <summary>Aggregated backend facade for all 10 domain CLI command groups.</summary>
public sealed record DomainCliBackends(
    IProjectCliBackend Projects,
    ISecretCliBackend Secrets,
    IMcpCliBackend Mcp,
    ISkillCliBackend Skills,
    ISandboxCliBackend Sandboxes,
    IImageCliBackend Images,
    IEventsCliBackend Events,
    ILedgerCliBackend Ledger,
    IWorkspaceCliBackend Workspaces,
    IShareCliBackend Shares)
{
    // CommandApp parses twice. Keep command options out of singleton backends and other invocations.
    internal DomainCliBackends ForDirectory(string directory)
    {
        T Bind<T>(T backend) where T : class =>
            backend is DomainCliBackend adapter ? (T)(object)adapter.ForDirectory(directory) : backend;

        return new(Bind(Projects), Bind(Secrets), Bind(Mcp), Bind(Skills), Bind(Sandboxes),
            Bind(Images), Bind(Events), Bind(Ledger), Bind(Workspaces), Bind(Shares));
    }
}

/// <summary>Execution context carrying deterministic streams, config, clock, and injected backends.</summary>
public sealed class DomainCliContext
{
    private readonly TextReader? _in;
    private readonly TextWriter? _out;
    private readonly TextWriter? _error;

    public DomainCliContext(
        DomainCliBackends backends,
        TextReader? input = null,
        TextWriter? output = null,
        TextWriter? error = null,
        NoeConfig? config = null,
        TimeProvider? clock = null,
        CancellationToken cancellationToken = default)
    {
        Backends = backends ?? throw new ArgumentNullException(nameof(backends));
        _in = input;
        _out = output;
        _error = error;
        Config = config ?? new NoeConfig();
        Clock = clock ?? TimeProvider.System;
        CancellationToken = cancellationToken;
    }

    public DomainCliBackends Backends { get; }
    public TextReader In => _in ?? Console.In;
    public TextWriter Out => _out ?? Console.Out;
    public TextWriter Error => _error ?? Console.Error;
    public NoeConfig Config { get; }
    public TimeProvider Clock { get; }
    public CancellationToken CancellationToken { get; }

    internal TextWriter ResolveOut(CommandRunContext runContext) => _out ?? runContext.Out;

    internal TextWriter ResolveError(CommandRunContext runContext) => _error ?? runContext.Error;

    internal DomainCliContext ForDirectory(string? directory) =>
        new(Backends.ForDirectory(directory ?? ""), _in, _out, _error, Config, Clock, CancellationToken);

    public DomainCliContext WithCancellationToken(CancellationToken cancellationToken) =>
        new(Backends, _in, _out, _error, Config, Clock, cancellationToken);
}
