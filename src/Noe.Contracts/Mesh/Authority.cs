using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Mesh;

public sealed record ThreadOwnership(ThreadId ThreadId, PeerId OwnerPeerId, OwnerEpoch OwnerEpoch);

public sealed record AuthoritativeCommand(
    CommandId CommandId, string Kind, Sha256Digest PayloadDigest, JsonElement Payload, ThreadOwnership? Ownership = null);

public sealed record CommittedCommand(
    long Index, AuthorityTerm Term, PeerId AuthorityPeerId, AuthoritativeCommand Command, long CommittedAtMs)
{
    public long Index { get; } = Index > 0 ? Index : throw new ArgumentOutOfRangeException(nameof(Index));
    public AuthoritativeCommand Command { get; } = Command ?? throw new ArgumentNullException(nameof(Command));
}

public enum CommandStatus { PendingAuthority, Committed, Rejected }

public sealed record CommandResult
{
    public CommandResult(CommandId commandId, CommandStatus status, CommittedCommand? commit = null, NoeError? error = null)
    {
        bool valid = status switch
        {
            CommandStatus.Committed => commit?.Command.CommandId == commandId && error is null,
            CommandStatus.PendingAuthority => commit is null && error is null,
            CommandStatus.Rejected => commit is null && error is not null,
            _ => false
        };
        if (!valid)
            throw new ArgumentException("Command result must match the submission and its disposition.", nameof(status));

        CommandId = commandId;
        Status = status;
        Commit = commit;
        Error = error;
    }

    public CommandId CommandId { get; }
    public CommandStatus Status { get; }
    public CommittedCommand? Commit { get; }
    public NoeError? Error { get; }
}

/// <summary>Mode A compares the expected term and current anchor atomically before transferring authority.</summary>
public sealed record AuthorityTransferRequest(AuthorityTerm ExpectedTerm, PeerId CurrentAnchor, PeerId Target)
{
    [JsonIgnore]
    public AuthorityTerm NextTerm => ExpectedTerm.Next();
}

/// <summary>The authority must verify the owner's step-up receipt and target eligibility before recovery.</summary>
public sealed record AuthorityRecoverRequest(
    AuthorityTerm ExpectedTerm, PeerId PreviousAnchor, PeerId Target, UserId Owner, RequestId StepUpReceipt,
    bool ConfirmAnchorDown)
{
    public UserId Owner { get; } = Owner != default
        ? Owner : throw new ArgumentException("Recovery requires an owner.", nameof(Owner));
    public RequestId StepUpReceipt { get; } = StepUpReceipt != default
        ? StepUpReceipt : throw new ArgumentException("Recovery requires a step-up receipt.", nameof(StepUpReceipt));
    public bool ConfirmAnchorDown { get; } = ConfirmAnchorDown
        ? true : throw new ArgumentException("Confirm the previous anchor is down.", nameof(ConfirmAnchorDown));

    [JsonIgnore]
    public AuthorityTerm NextTerm => ExpectedTerm.Next();
}
