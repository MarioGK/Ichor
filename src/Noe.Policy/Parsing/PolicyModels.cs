using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Policy.Parsing;

/// <summary>
/// Exception thrown when a repository <c>.noe/policy.toml</c> document violates schema,
/// syntax, or security invariants (fail-closed).
/// </summary>
public sealed class PolicyParseException : FormatException
{
    public PolicyParseException(string message) : base(message)
    {
    }

    public PolicyParseException(string message, Exception innerException) : base(message, innerException)
    {
    }
}

public sealed record CheckDefinition(
    string Name,
    IReadOnlyList<string> Command,
    int? TimeoutMinutes = null);

public sealed record HandlersPolicy(
    bool AutoEnableWithinGranted,
    IReadOnlyList<string> GrantedCapabilities,
    IReadOnlyList<OutboundDestination> OutboundAllowlist);

public sealed record AgentsPolicy(
    IReadOnlyList<string> ReviewAngles,
    IReadOnlyDictionary<string, int> MaxReturns);

/// <summary>
/// Parsed representation of <c>.noe/policy.toml</c> (schema v2) or fail-closed defaults when absent.
/// </summary>
public sealed record ParsedPolicyDocument(
    int Schema,
    bool IsFromFile,
    bool HasEmptyProtectedPathsDeclaration,
    MergePolicy Merge,
    IReadOnlyList<string> ProtectedPaths,
    IReadOnlyDictionary<string, CheckDefinition> Checks,
    TrustGroup TrustGroup,
    HandlersPolicy Handlers,
    AgentsPolicy Agents);

/// <summary>
/// Administrative policy overlay stored outside the repository (e.g., SQLite <c>policy_versions</c>).
/// Only this overlay may opt out of default protected paths via <see cref="AllowEmptyProtectedPaths"/>.
/// </summary>
public sealed record AdminPolicyOverride(
    long Version = 0,
    bool AllowEmptyProtectedPaths = false,
    IReadOnlyList<string>? ProtectedPathsOverride = null,
    TrustGroup? TrustGroupOverride = null,
    bool? AutoMergeOverride = null,
    bool? PreferMergeQueueOverride = null,
    bool? RequireStrictUpToDateOverride = null,
    IReadOnlyList<string>? RequiredChecksOverride = null,
    IReadOnlyDictionary<HandlerId, IReadOnlyList<Capability>>? GrantedHandlerCapabilities = null,
    IReadOnlyList<OutboundDestination>? OutboundAllowlistAdditions = null,
    bool AutoMergeFrozen = false)
{
    public static AdminPolicyOverride Empty { get; } = new();
}
