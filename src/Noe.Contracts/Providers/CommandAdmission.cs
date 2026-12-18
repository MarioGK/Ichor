using System.Text.Json.Serialization;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Contracts.Providers;

public enum ThreadCommandKind { Turn, Steer, Interrupt, Respond, Compact, Fork, Cancel, Detach, Drain }

public enum AdmissionOutcome
{
    Admitted,
    /// <summary>The same <c>commandId</c> and payload digest was admitted before; the stored result is returned.</summary>
    Replayed,
    RejectedStaleEpoch,
    RejectedDigestMismatch,
    /// <summary>No permit is available, including the last <c>turns</c> permit reserved for foreground human turns.</summary>
    RejectedNoPermit,
    RejectedNotOwner,
    RejectedPolicy
}

/// <summary>
/// A client command addressed to a thread actor. Admission is fenced by <see cref="ExpectedOwnerEpoch"/> and made
/// idempotent by <c>(CommandId, PayloadDigest)</c> (§6.5).
/// </summary>
public sealed record ThreadCommand(
    CommandId CommandId,
    ThreadId ThreadId,
    OwnerEpoch ExpectedOwnerEpoch,
    ThreadCommandKind Kind,
    DeliveryMode Delivery,
    bool Foreground,
    string PayloadJson,
    Sha256Digest PayloadDigest,
    DateTimeOffset IssuedAt)
{
    /// <summary>Creates a command whose digest is the SHA-256 of the canonical JSON payload.</summary>
    public static ThreadCommand Create(
        CommandId commandId, ThreadId threadId, OwnerEpoch expectedOwnerEpoch, ThreadCommandKind kind,
        DeliveryMode delivery, bool foreground, string payloadJson, DateTimeOffset issuedAt) =>
        new(commandId, threadId, expectedOwnerEpoch, kind, delivery, foreground, payloadJson,
            ComputePayloadDigest(payloadJson), issuedAt);

    public static Sha256Digest ComputePayloadDigest(string payloadJson) =>
        Sha256Digest.Compute(NoeJsonConventions.Canonicalize(payloadJson));

    /// <summary>Outbox lane for a command kind (§12.4): control commands never wait behind turns.</summary>
    public static QueueLane LaneFor(ThreadCommandKind kind) => kind switch
    {
        ThreadCommandKind.Turn or ThreadCommandKind.Fork => QueueLane.Turns,
        ThreadCommandKind.Compact => QueueLane.Housekeeping,
        _ => QueueLane.Control
    };

    [JsonIgnore]
    public QueueLane Lane => LaneFor(Kind);
}

/// <summary>Durable admission receipt (<c>command_receipts</c>, §6.5), written in the command's own transaction.</summary>
public sealed record CommandReceipt(
    CommandId CommandId,
    ThreadId ThreadId,
    PeerId OwnerPeerId,
    OwnerEpoch OwnerEpoch,
    Sha256Digest PayloadDigest,
    AdmissionOutcome Admission,
    string? ResultJson,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset RecordedAt);

/// <summary>A command that passed admission and is bound to the epoch, term and lane it was admitted under.</summary>
public sealed record AdmittedCommand(
    ThreadCommand Command,
    OwnerEpoch OwnerEpoch,
    AuthorityTerm AuthorityTerm,
    QueueLane Lane,
    long AdmissionSequence,
    QuotaPermit? ForegroundPermit,
    DateTimeOffset AdmittedAt);

public sealed record AdmissionDecision(
    AdmissionOutcome Outcome,
    CommandId CommandId,
    OwnerEpoch CurrentOwnerEpoch,
    AdmittedCommand? Command,
    CommandReceipt? Receipt,
    string? Reason)
{
    [JsonIgnore]
    public bool Accepted => Outcome is AdmissionOutcome.Admitted or AdmissionOutcome.Replayed;
}

/// <summary>Pure admission rules shared by every <c>ICommandAdmissionService</c> implementation.</summary>
public static class CommandAdmissionRules
{
    /// <summary>
    /// Replays are resolved first (a stored result stays valid after the epoch moves on), then the owner epoch is
    /// fenced: anything other than the current epoch is rejected.
    /// </summary>
    public static AdmissionOutcome Classify(ThreadCommand command, OwnerEpoch currentOwnerEpoch, CommandReceipt? existing)
    {
        ArgumentNullException.ThrowIfNull(command);
        if (existing is not null)
        {
            if (existing.CommandId != command.CommandId || existing.ThreadId != command.ThreadId)
                throw new ArgumentException("The receipt belongs to a different command.", nameof(existing));
            return existing.PayloadDigest == command.PayloadDigest
                ? AdmissionOutcome.Replayed
                : AdmissionOutcome.RejectedDigestMismatch;
        }
        return command.ExpectedOwnerEpoch == currentOwnerEpoch
            ? AdmissionOutcome.Admitted
            : AdmissionOutcome.RejectedStaleEpoch;
    }
}
