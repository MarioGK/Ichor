using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Host.Config;
using Noe.Primitives;

namespace Noe.Host.Cli.Core;

/// <summary>DI registration for core Noe CLI commands and default injectable seams.</summary>
public static class NoeCoreCliServiceCollectionExtensions
{
    public static IServiceCollection AddNoeCoreCli(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(sp => NoeCliContext.CreateDefault(sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<INoeProcessControl, SystemProcessControl>();
        services.TryAddSingleton<INoeDaemonController>(sp =>
            new PidFileDaemonController(
                sp.GetRequiredService<INoeProcessControl>(),
                sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<INoeServerRunner, UnconfiguredServerRunner>();
        services.TryAddSingleton<INoeJoinCoordinator, UnconfiguredJoinCoordinator>();
        services.TryAddSingleton<INoeAuthorityCliService, UnconfiguredAuthorityCliService>();
        services.TryAddSingleton<INoePeerCliService, UnconfiguredPeerCliService>();
        services.TryAddSingleton<CoreCliServices>();
        services.TryAddSingleton<CoreCliRunner>();

        return services;
    }
}

internal sealed class UnconfiguredServerRunner(NoeCliContext context) : INoeServerRunner
{
    public Task<int> RunAsync(NoeUpOptions options, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        context.Error.WriteLine("No server runner is configured for 'noe up'. Wire INoeServerRunner in the host composition root.");
        return Task.FromResult(NoeCliExitCodes.Error);
    }
}

internal sealed class UnconfiguredJoinCoordinator : INoeJoinCoordinator
{
    public Task<JoinResult> JoinAsync(JoinRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new JoinResult(
            Success: false,
            PeerId: null,
            NodeName: request.NodeName,
            Role: request.Role,
            AnchorUrl: request.AnchorUrl,
            ConfigPath: request.ConfigPath,
            DataDir: request.DataDir,
            Message: "No join coordinator is configured. Wire INoeJoinCoordinator in the host composition root.",
            ErrorCode: "not_configured"));
    }
}

internal sealed class UnconfiguredAuthorityCliService : INoeAuthorityCliService
{
    public Task<AuthorityStatusSnapshot> GetStatusAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new AuthorityStatusSnapshot(
            Mode: AuthorityMode.AnchorAuthoritative,
            Term: default,
            LocalPeerId: null,
            LeaderPeerId: null,
            IsAuthority: false,
            IsQuarantined: false));
    }

    public Task<AuthorityTransferCliResult> TransferAsync(AuthorityTransferCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new AuthorityTransferCliResult(
            Success: false,
            NewTerm: default,
            PreviousHolder: null,
            NewHolder: null,
            Message: "No authority control client is configured. Wire INoeAuthorityCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }

    public Task<AuthorityForceRecoverCliResult> ForceRecoverAsync(AuthorityForceRecoverCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new AuthorityForceRecoverCliResult(
            Success: false,
            NewTerm: default,
            NewHolder: null,
            Message: "No authority control client is configured. Wire INoeAuthorityCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }

    public Task<AuthorityUnfreezeCliResult> UnfreezeAsync(AuthorityUnfreezeCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new AuthorityUnfreezeCliResult(
            Success: false,
            IsFrozen: true,
            Message: "No authority control client is configured. Wire INoeAuthorityCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }

    public Task<IReadOnlyList<AuthorityVoterInfo>> ListVotersAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult<IReadOnlyList<AuthorityVoterInfo>>([]);
    }
}

internal sealed class UnconfiguredPeerCliService : INoePeerCliService
{
    public Task<IReadOnlyList<PeerCliInfo>> ListPeersAsync(NoeNodeRole? roleFilter, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult<IReadOnlyList<PeerCliInfo>>([]);
    }

    public Task<PeerCliInfo?> InspectPeerAsync(PeerId peerId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult<PeerCliInfo?>(null);
    }

    public Task<PeerRevokeCliResult> RevokePeerAsync(PeerRevokeCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new PeerRevokeCliResult(
            Success: false,
            PeerId: request.PeerId,
            Message: "No peer management service is configured. Wire INoePeerCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }

    public Task<PeerApproveCliResult> ApprovePeerAsync(PeerApproveCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new PeerApproveCliResult(
            Success: false,
            PeerId: request.PeerId,
            TrustTier: request.TrustTier ?? PeerTrustLevel.Worker,
            Message: "No peer management service is configured. Wire INoePeerCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }

    public Task<PeerInviteCliResult> CreateInviteAsync(PeerInviteCliRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new PeerInviteCliResult(
            Success: false,
            InviteId: string.Empty,
            TrustTier: request.TrustTier,
            ExpiresAtUtc: DateTimeOffset.MinValue,
            SingleUse: true,
            RedeemHint: string.Empty,
            Message: "No peer management service is configured. Wire INoePeerCliService in the host composition root.",
            ErrorCode: "not_configured"));
    }
}
