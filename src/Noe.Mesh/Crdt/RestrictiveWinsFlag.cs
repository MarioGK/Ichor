using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;

namespace Noe.Mesh.Crdt;

/// <summary>Peers replicate freezes. Each follower replays releases from its own committed authority log.</summary>
public sealed record RestrictiveWinsFlag
{
    public const string UnfreezeKind = "unfreeze";

    public RestrictiveWinsFlag() { }

    [JsonConstructor]
    private RestrictiveWinsFlag(long? frozenAt, long? unfrozenAt)
    {
        if (frozenAt < 0 || unfrozenAt < 0)
            throw new JsonException("Policy versions cannot be negative.");
        FrozenAt = frozenAt;
        UnfrozenAt = unfrozenAt;
    }

    public long? FrozenAt { get; }
    public long? UnfrozenAt { get; }

    [JsonIgnore]
    public bool IsFrozen => FrozenAt.HasValue && (UnfrozenAt is null || FrozenAt >= UnfrozenAt);

    public RestrictiveWinsFlag Freeze(long policyVersion)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(policyVersion);
        return FrozenAt >= policyVersion ? this : new(policyVersion, UnfrozenAt);
    }

    // A peer cannot manufacture an unfreeze by sending a high version with a false flag.
    public RestrictiveWinsFlag Merge(RestrictiveWinsFlag other) =>
        other.FrozenAt is { } version ? Freeze(version) : this;

    /// <summary>Call only for a verified commit from the current authority for this policy.</summary>
    public RestrictiveWinsFlag ApplyUnfreeze(CommittedCommand commit)
    {
        var command = commit.Command;
        if (command.Kind != UnfreezeKind || command.Payload.ValueKind != JsonValueKind.Object ||
            !command.Payload.TryGetProperty("policyVersion", out var field) || field.ValueKind != JsonValueKind.Number ||
            !field.TryGetInt64(out long version) || version < 0 || CrdtJson.Digest(command.Payload) != command.PayloadDigest)
            throw new ArgumentException("Expected a committed unfreeze with a valid policy version and digest.", nameof(commit));

        return UnfrozenAt >= version ? this : new(FrozenAt, version);
    }
}
