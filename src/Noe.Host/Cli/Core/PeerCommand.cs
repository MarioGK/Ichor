using System.Globalization;
using Noe.Host.Cli.Domain;
using Noe.Host.Config;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class PeerCommandBuilder
{
    public static Command Build(CoreCliServices services, CancellationToken cancellationToken)
    {
        return new Command("peer", "List, inspect, invite, approve, and revoke mesh peers.")
        {
            new CommandUsage(),
            "",
            "Subcommands:",
            BuildList(services, cancellationToken),
            BuildShow(services, cancellationToken),
            BuildInvite(services, cancellationToken),
            BuildRevoke(services, cancellationToken),
            BuildApprove(services, cancellationToken),
            "",
            new HelpOption(),
            (runCtx, _) =>
            {
                runCtx.Error.WriteLine("Specify a peer subcommand: list, show, invite, revoke, or approve. Run 'noe peer --help' for usage.");
                return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
            },
        };
    }

    private static Command BuildList(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? roleArg = null;
        string? directory = null;
        var json = false;

        return new Command("list", "List known mesh peers.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "role=", "Filter by node {ROLE} (anchor|desktop|worker|sandbox|builder).", v => roleArg = v },
            { "data-dir=", "Node data {DIR}.", v => directory = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                NoeNodeRole? roleFilter = null;
                if (roleArg is not null)
                {
                    if (!CoreCliValidation.TryParseAnyNodeRole(roleArg, out var parsed, out var roleError))
                    {
                        runCtx.Error.WriteLine(roleError);
                        return NoeCliExitCodes.UsageOrValidation;
                    }

                    roleFilter = parsed;
                }

                IReadOnlyList<PeerCliInfo> peers;
                if (services.PeerService is UnconfiguredPeerCliService)
                {
                    var result = await new NoeLocalCliBackendFactory(services.Context, directory).Run(store => store.Peers(roleFilter));
                    if (!result.IsSuccess)
                    {
                        var error = result.Error!;
                        if (json)
                            CoreCliOutput.WriteJson(runCtx.Error, new CoreCliErrorOutput(error.Code, error.Message, error.ExitCode),
                                CoreCliJsonContext.Default.CoreCliErrorOutput);
                        else
                            runCtx.Error.WriteLine(error.Message);
                        return error.ExitCode;
                    }
                    peers = result.Value;
                }
                else
                {
                    peers = await services.PeerService.ListPeersAsync(roleFilter, cancellationToken);
                }

                var items = peers.Select(ToOutput).ToList();

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, new PeerListOutput(items), CoreCliJsonContext.Default.PeerListOutput);
                }
                else if (items.Count == 0)
                {
                    runCtx.Out.WriteLine("No peers found.");
                }
                else
                {
                    foreach (var peer in items)
                    {
                        var status = peer.Revoked ? "revoked" : (peer.Online ? "online" : "offline");
                        runCtx.Out.WriteLine($"{peer.Name} ({peer.PeerId}) role={peer.Role} tier={peer.TrustTier} status={status}");
                    }
                }

                return NoeCliExitCodes.Success;
            },
        };
    }

    private static Command BuildShow(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? peerIdArg = null;
        var json = false;

        return new Command("show", "Inspect details for a single peer.")
        {
            new CommandUsage(),
            "",
            "Arguments:",
            { "<peerId>", "Peer identifier to inspect.", v => peerIdArg = v },
            "",
            "Options:",
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(peerIdArg) || !PeerId.TryParse(peerIdArg.Trim(), out var peerId))
                {
                    runCtx.Error.WriteLine($"Invalid peer ID '{peerIdArg}'.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var peer = await services.PeerService.InspectPeerAsync(peerId, cancellationToken);
                if (peer is null)
                {
                    runCtx.Error.WriteLine($"Peer '{peerId.Value}' not found.");
                    return NoeCliExitCodes.Error;
                }

                var dto = ToOutput(peer);
                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.PeerOutput);
                }
                else
                {
                    runCtx.Out.WriteLine($"Peer ID:    {dto.PeerId}");
                    runCtx.Out.WriteLine($"Name:       {dto.Name}");
                    runCtx.Out.WriteLine($"Role:       {dto.Role}");
                    runCtx.Out.WriteLine($"Trust tier: {dto.TrustTier}");
                    runCtx.Out.WriteLine($"Online:     {(dto.Online ? "yes" : "no")}");
                    runCtx.Out.WriteLine($"Approved:   {(dto.Approved ? "yes" : "no")}");
                    runCtx.Out.WriteLine($"Revoked:    {(dto.Revoked ? "yes" : "no")}");
                    if (dto.MeshAddress is not null)
                    {
                        runCtx.Out.WriteLine($"Mesh IP:    {dto.MeshAddress}");
                    }

                    if (dto.LastSeenUtc is not null)
                    {
                        runCtx.Out.WriteLine($"Last seen:  {dto.LastSeenUtc}");
                    }
                }

                return NoeCliExitCodes.Success;
            },
        };
    }

    private static Command BuildInvite(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? tierArg = null;
        string? ttlHoursArg = null;
        var json = false;

        return new Command("invite", "Create a single-use peer enrollment invite.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "tier=", "Trust {TIER}: trusted-admin | worker | sandbox (required).", v => tierArg = v },
            { "ttl-hours=", "Invite lifetime in {HOURS} (default: 24, max: 720).", v => ttlHoursArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!CoreCliValidation.TryParseTrustTier(tierArg, out var tier, out var tierError))
                {
                    runCtx.Error.WriteLine(tierError);
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var ttlHours = 24;
                if (ttlHoursArg is not null)
                {
                    if (!int.TryParse(ttlHoursArg.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out ttlHours)
                        || ttlHours is < 1 or > 720)
                    {
                        runCtx.Error.WriteLine($"--ttl-hours must be an integer between 1 and 720 (got '{ttlHoursArg}').");
                        return NoeCliExitCodes.UsageOrValidation;
                    }
                }

                var result = await services.PeerService.CreateInviteAsync(new PeerInviteCliRequest(tier, ttlHours), cancellationToken);
                var dto = new PeerInviteOutput(
                    Success: result.Success,
                    InviteId: result.InviteId,
                    TrustTier: CoreCliValidation.FormatTrustTier(result.TrustTier),
                    ExpiresAtUtc: NoeJsonConventions.UtcIso8601(result.ExpiresAtUtc),
                    SingleUse: result.SingleUse,
                    RedeemHint: result.RedeemHint,
                    Message: result.Message,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.PeerInviteOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine($"Invite ID:  {dto.InviteId}");
                    runCtx.Out.WriteLine($"Trust tier: {dto.TrustTier}");
                    runCtx.Out.WriteLine($"Expires:    {dto.ExpiresAtUtc}");
                    runCtx.Out.WriteLine($"Single-use: {(dto.SingleUse ? "yes" : "no")}");
                    if (!string.IsNullOrWhiteSpace(dto.RedeemHint))
                    {
                        runCtx.Out.WriteLine($"Redeem:     {dto.RedeemHint}");
                    }
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Failed to create invite." : dto.Message);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static Command BuildRevoke(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? peerIdArg = null;
        string? reasonArg = null;
        var json = false;

        return new Command("revoke", "Revoke a peer's mesh credentials and access.")
        {
            new CommandUsage(),
            "",
            "Arguments:",
            { "<peerId>", "Peer identifier to revoke.", v => peerIdArg = v },
            "",
            "Options:",
            { "reason=", "Operator {REASON} recorded in the audit log (required).", v => reasonArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(peerIdArg) || !PeerId.TryParse(peerIdArg.Trim(), out var peerId))
                {
                    runCtx.Error.WriteLine($"Invalid peer ID '{peerIdArg}'.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                if (string.IsNullOrWhiteSpace(reasonArg))
                {
                    runCtx.Error.WriteLine("Refused: 'peer revoke' requires a non-empty --reason <text>.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var result = await services.PeerService.RevokePeerAsync(new PeerRevokeCliRequest(peerId, reasonArg.Trim()), cancellationToken);
                var dto = new PeerRevokeOutput(
                    Success: result.Success,
                    PeerId: result.PeerId.Value,
                    Message: result.Message,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.PeerRevokeOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? $"Revoked peer {dto.PeerId}." : dto.Message);
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Peer revocation failed." : dto.Message);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static Command BuildApprove(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? peerIdArg = null;
        string? tierArg = null;
        var json = false;

        return new Command("approve", "Approve a pending peer enrollment.")
        {
            new CommandUsage(),
            "",
            "Arguments:",
            { "<peerId>", "Peer identifier to approve.", v => peerIdArg = v },
            "",
            "Options:",
            { "tier=", "Optional trust {TIER} override: trusted-admin | worker | sandbox.", v => tierArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(peerIdArg) || !PeerId.TryParse(peerIdArg.Trim(), out var peerId))
                {
                    runCtx.Error.WriteLine($"Invalid peer ID '{peerIdArg}'.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                PeerTrustLevel? tier = null;
                if (tierArg is not null)
                {
                    if (!CoreCliValidation.TryParseTrustTier(tierArg, out var parsedTier, out var tierError))
                    {
                        runCtx.Error.WriteLine(tierError);
                        return NoeCliExitCodes.UsageOrValidation;
                    }

                    tier = parsedTier;
                }

                var result = await services.PeerService.ApprovePeerAsync(new PeerApproveCliRequest(peerId, tier), cancellationToken);
                var dto = new PeerApproveOutput(
                    Success: result.Success,
                    PeerId: result.PeerId.Value,
                    TrustTier: CoreCliValidation.FormatTrustTier(result.TrustTier),
                    Message: result.Message,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.PeerApproveOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine(string.IsNullOrWhiteSpace(dto.Message)
                        ? $"Approved peer {dto.PeerId} ({dto.TrustTier})."
                        : dto.Message);
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Peer approval failed." : dto.Message);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static PeerOutput ToOutput(PeerCliInfo peer) => new(
        PeerId: peer.PeerId.Value,
        Name: peer.Name,
        Role: NoeTomlNames.NodeRole.Name(peer.Role),
        TrustTier: CoreCliValidation.FormatTrustTier(peer.TrustTier),
        Online: peer.Online,
        Approved: peer.Approved,
        Revoked: peer.Revoked,
        MeshAddress: peer.MeshAddress,
        LastSeenUtc: peer.LastSeenUtc is { } last ? NoeJsonConventions.UtcIso8601(last) : null);
}
