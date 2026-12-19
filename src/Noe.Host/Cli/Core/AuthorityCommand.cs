using System.Globalization;
using Noe.Host.Cli.Domain;
using Noe.Primitives;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class AuthorityCommandBuilder
{
    public static Command Build(CoreCliServices services, CancellationToken cancellationToken)
    {
        return new Command("authority", "Inspect and manage Mode A / Mode B authority state.")
        {
            new CommandUsage(),
            "",
            "Subcommands:",
            BuildStatus(services, cancellationToken),
            BuildTransfer(services, cancellationToken),
            BuildForceRecover(services, cancellationToken),
            BuildUnfreeze(services, cancellationToken),
            BuildVoters(services, cancellationToken),
            "",
            new HelpOption(),
            (runCtx, _) =>
            {
                runCtx.Error.WriteLine("Specify an authority subcommand: status, transfer, force-recover, unfreeze, or voters. Run 'noe authority --help' for usage.");
                return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
            },
        };
    }

    private static Command BuildStatus(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? directory = null;
        var json = false;
        return new Command("status", "Show current authority mode, epoch, leader, and quarantine state.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "data-dir=", "Node data {DIR}.", v => directory = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                AuthorityStatusSnapshot status;
                if (services.AuthorityService is UnconfiguredAuthorityCliService)
                {
                    var result = await new NoeLocalCliBackendFactory(services.Context, directory).Run(store => store.Status());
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
                    status = result.Value;
                }
                else
                {
                    status = await services.AuthorityService.GetStatusAsync(cancellationToken);
                }

                var dto = new AuthorityStatusOutput(
                    Mode: CoreCliValidation.FormatAuthorityMode(status.Mode),
                    Epoch: status.Term.Value,
                    LocalPeerId: status.LocalPeerId?.Value,
                    LeaderPeerId: status.LeaderPeerId?.Value,
                    IsAuthority: status.IsAuthority,
                    IsQuarantined: status.IsQuarantined,
                    QuarantineReason: status.QuarantineReason,
                    IsFrozen: status.IsFrozen,
                    FreezeReason: status.FreezeReason,
                    VoterCount: status.VoterCount);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.AuthorityStatusOutput);
                }
                else
                {
                    runCtx.Out.WriteLine($"Mode:        {dto.Mode}");
                    runCtx.Out.WriteLine($"Epoch:       {dto.Epoch.ToString(CultureInfo.InvariantCulture)}");
                    runCtx.Out.WriteLine($"Local peer:  {dto.LocalPeerId ?? "not initialized"}");
                    runCtx.Out.WriteLine($"Leader:      {dto.LeaderPeerId ?? "none"}");
                    runCtx.Out.WriteLine($"Is authority:{(dto.IsAuthority ? " yes" : " no")}");
                    runCtx.Out.WriteLine($"Quarantined: {(dto.IsQuarantined ? $"yes ({dto.QuarantineReason ?? "unspecified"})" : "no")}");
                    if (dto.IsFrozen)
                    {
                        runCtx.Out.WriteLine($"Frozen:      yes ({dto.FreezeReason ?? "unspecified"})");
                    }

                    if (dto.VoterCount > 0)
                    {
                        runCtx.Out.WriteLine($"Voters:      {dto.VoterCount.ToString(CultureInfo.InvariantCulture)}");
                    }
                }

                return NoeCliExitCodes.Success;
            },
        };
    }

    private static Command BuildTransfer(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? toArg = null;
        var json = false;

        return new Command("transfer", "Gracefully transfer Mode A authority to an eligible peer.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "to=", "Target {PEER_ID} to receive authority.", v => toArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (string.IsNullOrWhiteSpace(toArg) || !PeerId.TryParse(toArg.Trim(), out var targetPeerId))
                {
                    runCtx.Error.WriteLine("A valid --to <peerId> is required for authority transfer.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var result = await services.AuthorityService.TransferAsync(new AuthorityTransferCliRequest(targetPeerId), cancellationToken);
                var dto = new AuthorityTransferOutput(
                    Success: result.Success,
                    NewEpoch: result.NewTerm.Value,
                    PreviousHolder: result.PreviousHolder?.Value,
                    NewHolder: result.NewHolder?.Value,
                    Message: result.Message,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.AuthorityTransferOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine($"Authority transferred to {dto.NewHolder ?? targetPeerId.Value} (epoch {dto.NewEpoch.ToString(CultureInfo.InvariantCulture)}).");
                    if (!string.IsNullOrWhiteSpace(dto.Message))
                    {
                        runCtx.Out.WriteLine(dto.Message);
                    }
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Authority transfer failed." : dto.Message);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static Command BuildForceRecover(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? reasonArg = null;
        var confirmDataLoss = false;
        string? stepUpCodeArg = null;
        var json = false;

        return new Command("force-recover", "Force-recover authority when the previous anchor is confirmed down.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "reason=", "Operator {REASON} recorded in the audit log (required).", v => reasonArg = v },
            { "confirm-data-loss", "Explicitly acknowledge potential loss of unreplicated state (required).", v => confirmDataLoss = v is not null },
            { "step-up-code=", "Owner step-up verification {CODE} (when required by policy).", v => stepUpCodeArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!confirmDataLoss)
                {
                    runCtx.Error.WriteLine("Refused: 'authority force-recover' requires --confirm-data-loss to explicitly acknowledge potential loss of unreplicated state.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                if (string.IsNullOrWhiteSpace(reasonArg))
                {
                    runCtx.Error.WriteLine("Refused: 'authority force-recover' requires a non-empty --reason <text>.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var rawCode = string.IsNullOrWhiteSpace(stepUpCodeArg) ? null : stepUpCodeArg.Trim();
                var request = new AuthorityForceRecoverCliRequest(reasonArg.Trim(), ConfirmDataLoss: true, StepUpCode: rawCode);
                var result = await services.AuthorityService.ForceRecoverAsync(request, cancellationToken);
                var safeMessage = rawCode is not null ? result.Message.Replace(rawCode, "<redacted>", StringComparison.Ordinal) : result.Message;

                var dto = new AuthorityRecoverOutput(
                    Success: result.Success,
                    NewEpoch: result.NewTerm.Value,
                    NewHolder: result.NewHolder?.Value,
                    Message: safeMessage,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.AuthorityRecoverOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine($"Forced authority recovery succeeded (epoch {dto.NewEpoch.ToString(CultureInfo.InvariantCulture)}, holder {dto.NewHolder ?? "local"}).");
                    if (!string.IsNullOrWhiteSpace(safeMessage))
                    {
                        runCtx.Out.WriteLine(safeMessage);
                    }
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(safeMessage) ? "Forced authority recovery failed." : safeMessage);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static Command BuildUnfreeze(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? reasonArg = null;
        var confirm = false;
        var json = false;

        return new Command("unfreeze", "Clear an authority freeze after operator verification.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "reason=", "Operator {REASON} recorded in the audit log (required).", v => reasonArg = v },
            { "confirm", "Explicitly confirm unfreezing authority operations (required).", v => confirm = v is not null },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!confirm)
                {
                    runCtx.Error.WriteLine("Refused: 'authority unfreeze' requires --confirm.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                if (string.IsNullOrWhiteSpace(reasonArg))
                {
                    runCtx.Error.WriteLine("Refused: 'authority unfreeze' requires a non-empty --reason <text>.");
                    return NoeCliExitCodes.UsageOrValidation;
                }

                var result = await services.AuthorityService.UnfreezeAsync(
                    new AuthorityUnfreezeCliRequest(reasonArg.Trim(), Confirm: true),
                    cancellationToken);

                var dto = new AuthorityUnfreezeOutput(
                    Success: result.Success,
                    IsFrozen: result.IsFrozen,
                    Message: result.Message,
                    ErrorCode: result.ErrorCode);

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, dto, CoreCliJsonContext.Default.AuthorityUnfreezeOutput);
                }
                else if (result.Success)
                {
                    runCtx.Out.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Authority unfrozen." : dto.Message);
                }
                else
                {
                    runCtx.Error.WriteLine(string.IsNullOrWhiteSpace(dto.Message) ? "Authority unfreeze failed." : dto.Message);
                }

                return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
            },
        };
    }

    private static Command BuildVoters(CoreCliServices services, CancellationToken cancellationToken)
    {
        var json = false;
        return new Command("voters", "List Mode B quorum voters and their eligibility.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                var voters = await services.AuthorityService.ListVotersAsync(cancellationToken);
                var items = voters
                    .Select(v => new AuthorityVoterOutput(
                        PeerId: v.PeerId.Value,
                        Name: v.Name,
                        Role: CoreCliValidation.FormatNodeRole(v.Role),
                        IsLeader: v.IsLeader,
                        IsEligible: v.IsEligible,
                        Online: v.Online))
                    .ToList();

                if (json)
                {
                    CoreCliOutput.WriteJson(runCtx.Out, new AuthorityVotersOutput(items), CoreCliJsonContext.Default.AuthorityVotersOutput);
                }
                else if (items.Count == 0)
                {
                    runCtx.Out.WriteLine("No quorum voters configured.");
                }
                else
                {
                    foreach (var voter in items)
                    {
                        var leaderMarker = voter.IsLeader ? " [leader]" : string.Empty;
                        var onlineText = voter.Online ? "online" : "offline";
                        var eligibleText = voter.IsEligible ? "eligible" : "ineligible";
                        runCtx.Out.WriteLine($"{voter.Name} ({voter.PeerId}) role={voter.Role} {onlineText} {eligibleText}{leaderMarker}");
                    }
                }

                return NoeCliExitCodes.Success;
            },
        };
    }
}
