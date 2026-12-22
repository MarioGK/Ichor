using System.Buffers;
using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;

namespace Noe.Policy.Engine;

/// <summary>
/// Discrete capability flags granted to an <c>@noe/events</c> handler version (Astra B07).
/// </summary>
public enum HandlerCapability
{
    EmitCustomEvent,
    DispatchSpecialist,
    RequestMerge,
    CommentPr,
    ReadDrive,
    WriteDriveNotes,
    HttpFetch,
    RunGates,
    WakeSandbox,
    AskUser,
}

public enum HandlerProposalOrigin
{
    BotAuthored,
    RepositoryProposed,
    OwnerApproved,
}

public enum HandlerActivationStatus
{
    AutoEnabled,
    RequiresOwnerApproval,
    InactiveUntilApproved,
}

public enum PolicyProposalKind
{
    Policy,
    Handler,
    Skill,
    Specialist,
}

public sealed record HandlerActivationDecision(
    HandlerActivationStatus Status,
    ImmutableHashSet<HandlerCapability> AddedCapabilities,
    string Reason);

public sealed record OperationAuthorizationResult(
    bool IsAllowed,
    string Reason,
    HandlerCapability? RequiredCapability = null,
    bool IsDirectMergeCredential = false,
    bool RequiresDeterministicMergeService = false)
{
    public static OperationAuthorizationResult Deny(string reason, HandlerCapability? required = null) =>
        new(false, reason, required);
}

/// <summary>
/// Immutable capability manifest bound to a single handler version (Astra B07).
/// </summary>
public sealed class HandlerCapabilityManifest
{
    public const string CustomEventPrefix = "custom.";

    public string HandlerId { get; }
    public string Version { get; }
    public ImmutableHashSet<HandlerCapability> Capabilities { get; }
    public string Digest { get; }

    public HandlerCapabilityManifest(
        string handlerId,
        string version,
        IEnumerable<HandlerCapability> capabilities)
    {
        if (string.IsNullOrWhiteSpace(handlerId))
        {
            throw new ArgumentException("Handler ID must not be empty.", nameof(handlerId));
        }

        if (string.IsNullOrWhiteSpace(version))
        {
            throw new ArgumentException("Version must not be empty.", nameof(version));
        }

        ArgumentNullException.ThrowIfNull(capabilities);

        HandlerId = handlerId.Trim();
        Version = version.Trim();
        Capabilities = capabilities.ToImmutableHashSet();
        Digest = ComputeDigest(HandlerId, Version, Capabilities);
    }

    /// <summary>
    /// Validates whether this handler may emit the given event type.
    /// Scripts may emit <c>custom.*</c> event types ONLY; all system namespaces are denied.
    /// </summary>
    public OperationAuthorizationResult EvaluateEmitEvent(string eventType)
    {
        if (string.IsNullOrWhiteSpace(eventType))
        {
            return OperationAuthorizationResult.Deny("Event type must not be empty.", HandlerCapability.EmitCustomEvent);
        }

        if (!eventType.StartsWith(CustomEventPrefix, StringComparison.Ordinal))
        {
            return OperationAuthorizationResult.Deny(
                $"Event type '{eventType}' is in a reserved system namespace. Scripts may only emit '{CustomEventPrefix}*'.",
                HandlerCapability.EmitCustomEvent);
        }

        var suffix = eventType[CustomEventPrefix.Length..];
        if (!IsValidCustomEventSuffix(suffix))
        {
            return OperationAuthorizationResult.Deny(
                $"Event type '{eventType}' is not a valid custom event identifier.",
                HandlerCapability.EmitCustomEvent);
        }

        if (!Capabilities.Contains(HandlerCapability.EmitCustomEvent))
        {
            return OperationAuthorizationResult.Deny(
                $"Handler '{HandlerId}@{Version}' does not hold capability '{HandlerCapability.EmitCustomEvent}'.",
                HandlerCapability.EmitCustomEvent);
        }

        return new OperationAuthorizationResult(
            IsAllowed: true,
            Reason: $"Custom event '{eventType}' permitted.",
            RequiredCapability: HandlerCapability.EmitCustomEvent);
    }

    /// <summary>
    /// Evaluates whether a handler version may execute the named SDK operation.
    /// <c>github.mergePr</c> is strictly mapped to <see cref="HandlerCapability.RequestMerge"/>
    /// and NEVER grants a direct merge credential.
    /// </summary>
    public OperationAuthorizationResult EvaluateOperation(string operationName)
    {
        if (string.IsNullOrWhiteSpace(operationName))
        {
            return OperationAuthorizationResult.Deny("Operation name must not be empty.");
        }

        var normalized = operationName.Trim();
        var (required, isMergeRequest) = normalized switch
        {
            "github.mergePr" or "merge.request" => (HandlerCapability.RequestMerge, true),
            "github.comment" => (HandlerCapability.CommentPr, false),
            "dispatch" or "specialist.dispatch" => (HandlerCapability.DispatchSpecialist, false),
            "drive.read" or "notes.read" => (HandlerCapability.ReadDrive, false),
            "drive.writeNotes" or "drive.propose" => (HandlerCapability.WriteDriveNotes, false),
            "http.fetch" => (HandlerCapability.HttpFetch, false),
            "gates.run" => (HandlerCapability.RunGates, false),
            "sandbox.wake" => (HandlerCapability.WakeSandbox, false),
            "bot.askUser" => (HandlerCapability.AskUser, false),
            "events.emit" => (HandlerCapability.EmitCustomEvent, false),
            _ => ((HandlerCapability?)null, false),
        };

        if (required is null)
        {
            return OperationAuthorizationResult.Deny($"Unknown handler operation '{normalized}'.");
        }

        if (!Capabilities.Contains(required.Value))
        {
            return OperationAuthorizationResult.Deny(
                $"Handler '{HandlerId}@{Version}' lacks capability '{required.Value}' for operation '{normalized}'.",
                required.Value);
        }

        return new OperationAuthorizationResult(
            IsAllowed: true,
            Reason: isMergeRequest
                ? $"Operation '{normalized}' permitted as merge request only (no direct merge credential)."
                : $"Operation '{normalized}' permitted.",
            RequiredCapability: required.Value,
            IsDirectMergeCredential: false,
            RequiresDeterministicMergeService: isMergeRequest);
    }

    /// <summary>
    /// Scripts never receive direct merge credentials regardless of manifest contents.
    /// </summary>
    public bool CanGrantDirectMergeCredential() => false;

    /// <summary>
    /// Evaluates activation rules for a newly authored handler version.
    /// Bot-authored versions auto-enable ONLY when their capabilities are a subset of <paramref name="authoringGrant"/>.
    /// Repository-proposed changes always remain <see cref="HandlerActivationStatus.InactiveUntilApproved"/>.
    /// </summary>
    public static HandlerActivationDecision EvaluateActivation(
        HandlerCapabilityManifest proposed,
        IEnumerable<HandlerCapability> authoringGrant,
        HandlerProposalOrigin origin = HandlerProposalOrigin.BotAuthored)
    {
        ArgumentNullException.ThrowIfNull(proposed);
        ArgumentNullException.ThrowIfNull(authoringGrant);

        var grantSet = authoringGrant.ToImmutableHashSet();
        var added = proposed.Capabilities.Except(grantSet);

        if (origin == HandlerProposalOrigin.RepositoryProposed)
        {
            return new HandlerActivationDecision(
                HandlerActivationStatus.InactiveUntilApproved,
                added,
                "Repository-proposed handler changes remain inactive until approved by trusted policy.");
        }

        if (origin == HandlerProposalOrigin.OwnerApproved)
        {
            return new HandlerActivationDecision(
                HandlerActivationStatus.AutoEnabled,
                added,
                "Explicitly approved by owner.");
        }

        if (proposed.Capabilities.IsSubsetOf(grantSet))
        {
            return new HandlerActivationDecision(
                HandlerActivationStatus.AutoEnabled,
                [],
                "Bot-authored handler capabilities are within the existing authoring grant.");
        }

        var expandedList = string.Join(", ", added.OrderBy(c => c.ToString(), StringComparer.Ordinal));
        return new HandlerActivationDecision(
            HandlerActivationStatus.RequiresOwnerApproval,
            added,
            $"Capability expansion requires owner approval: {expandedList}.");
    }

    /// <summary>
    /// Repository-proposed edits to policies, handlers, skills, or specialists remain inactive until approved.
    /// </summary>
    public static HandlerActivationDecision EvaluateProposal(
        PolicyProposalKind kind,
        HandlerProposalOrigin origin)
    {
        if (origin == HandlerProposalOrigin.RepositoryProposed)
        {
            return new HandlerActivationDecision(
                HandlerActivationStatus.InactiveUntilApproved,
                [],
                $"Repository-proposed edit to {kind} remains inactive until approved by trusted policy.");
        }

        return origin == HandlerProposalOrigin.OwnerApproved
            ? new HandlerActivationDecision(
                HandlerActivationStatus.AutoEnabled,
                [],
                $"Owner-approved {kind} change permitted.")
            : new HandlerActivationDecision(
                HandlerActivationStatus.RequiresOwnerApproval,
                [],
                $"Non-repository {kind} change requires owner approval.");
    }

    private static bool IsValidCustomEventSuffix(string suffix)
    {
        if (suffix.Length == 0 || suffix.StartsWith('.') || suffix.EndsWith('.') || suffix.Contains("..", StringComparison.Ordinal))
        {
            return false;
        }

        foreach (var ch in suffix)
        {
            var isValid = char.IsAsciiLetterOrDigit(ch) || ch is '.' or '_' or '-';
            if (!isValid)
            {
                return false;
            }
        }

        return true;
    }

    private const int DigestStackAllocThreshold = 512;

    private static readonly (HandlerCapability Capability, string Name)[] OrderedKnownCapabilities =
    [
        (HandlerCapability.AskUser, nameof(HandlerCapability.AskUser)),
        (HandlerCapability.CommentPr, nameof(HandlerCapability.CommentPr)),
        (HandlerCapability.DispatchSpecialist, nameof(HandlerCapability.DispatchSpecialist)),
        (HandlerCapability.EmitCustomEvent, nameof(HandlerCapability.EmitCustomEvent)),
        (HandlerCapability.HttpFetch, nameof(HandlerCapability.HttpFetch)),
        (HandlerCapability.ReadDrive, nameof(HandlerCapability.ReadDrive)),
        (HandlerCapability.RequestMerge, nameof(HandlerCapability.RequestMerge)),
        (HandlerCapability.RunGates, nameof(HandlerCapability.RunGates)),
        (HandlerCapability.WakeSandbox, nameof(HandlerCapability.WakeSandbox)),
        (HandlerCapability.WriteDriveNotes, nameof(HandlerCapability.WriteDriveNotes)),
    ];

    private static string ComputeDigest(
        string handlerId,
        string version,
        ImmutableHashSet<HandlerCapability> capabilities)
    {
        var knownMask = 0;
        var matchedKnown = 0;
        var capBytes = 0;
        for (var i = 0; i < OrderedKnownCapabilities.Length; i++)
        {
            if (capabilities.Contains(OrderedKnownCapabilities[i].Capability))
            {
                knownMask |= 1 << i;
                matchedKnown++;
                capBytes += 1 + OrderedKnownCapabilities[i].Name.Length;
            }
        }

        if (matchedKnown == capabilities.Count)
        {
            var totalBytes = Encoding.UTF8.GetByteCount(handlerId)
                + 1
                + Encoding.UTF8.GetByteCount(version)
                + capBytes;

            if (totalBytes <= DigestStackAllocThreshold)
            {
                Span<byte> buffer = stackalloc byte[totalBytes];
                var written = WriteCanonicalKnown(buffer, handlerId, version, knownMask);
                return HashToHexLower(buffer[..written]);
            }

            var rented = ArrayPool<byte>.Shared.Rent(totalBytes);
            try
            {
                var written = WriteCanonicalKnown(rented.AsSpan(0, totalBytes), handlerId, version, knownMask);
                return HashToHexLower(rented.AsSpan(0, written));
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }

        return ComputeDigestFallback(handlerId, version, capabilities);
    }

    private static int WriteCanonicalKnown(Span<byte> destination, string handlerId, string version, int knownMask)
    {
        var offset = Encoding.UTF8.GetBytes(handlerId.AsSpan(), destination);
        destination[offset++] = (byte)'\n';
        offset += Encoding.UTF8.GetBytes(version.AsSpan(), destination[offset..]);

        for (var i = 0; i < OrderedKnownCapabilities.Length; i++)
        {
            if ((knownMask & (1 << i)) == 0)
            {
                continue;
            }

            destination[offset++] = (byte)'\n';
            offset += Encoding.UTF8.GetBytes(OrderedKnownCapabilities[i].Name.AsSpan(), destination[offset..]);
        }

        return offset;
    }

    private static string ComputeDigestFallback(
        string handlerId,
        string version,
        ImmutableHashSet<HandlerCapability> capabilities)
    {
        var names = new string[capabilities.Count];
        var index = 0;
        foreach (var cap in capabilities)
        {
            names[index++] = cap.ToString();
        }

        Array.Sort(names, StringComparer.Ordinal);

        var totalBytes = Encoding.UTF8.GetByteCount(handlerId) + 1 + Encoding.UTF8.GetByteCount(version);
        for (var i = 0; i < names.Length; i++)
        {
            totalBytes += 1 + Encoding.UTF8.GetByteCount(names[i]);
        }

        if (totalBytes <= DigestStackAllocThreshold)
        {
            Span<byte> buffer = stackalloc byte[totalBytes];
            var written = WriteCanonicalNames(buffer, handlerId, version, names);
            return HashToHexLower(buffer[..written]);
        }

        var rented = ArrayPool<byte>.Shared.Rent(totalBytes);
        try
        {
            var written = WriteCanonicalNames(rented.AsSpan(0, totalBytes), handlerId, version, names);
            return HashToHexLower(rented.AsSpan(0, written));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private static int WriteCanonicalNames(Span<byte> destination, string handlerId, string version, string[] names)
    {
        var offset = Encoding.UTF8.GetBytes(handlerId.AsSpan(), destination);
        destination[offset++] = (byte)'\n';
        offset += Encoding.UTF8.GetBytes(version.AsSpan(), destination[offset..]);

        for (var i = 0; i < names.Length; i++)
        {
            destination[offset++] = (byte)'\n';
            offset += Encoding.UTF8.GetBytes(names[i].AsSpan(), destination[offset..]);
        }

        return offset;
    }

    private static string HashToHexLower(ReadOnlySpan<byte> bytes)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(bytes, hash);
        return Convert.ToHexStringLower(hash);
    }
}
