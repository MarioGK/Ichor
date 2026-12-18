namespace Noe.Host.Config;

/// <summary>
/// Repository policy, <c>.noe/policy.toml</c> (§24.2). Effective only from the trusted base revision.
/// Admin-only settings (such as <c>allow_empty</c>) are never accepted here.
/// </summary>
public sealed class NoePolicyFile
{
    public const int SupportedSchema = 2;

    public int Schema { get; set; } = SupportedSchema;

    public NoePolicyMerge Merge { get; set; } = new();

    /// <summary><c>[checks.&lt;name&gt;]</c>: Noe evidence-runner checks, keyed by name.</summary>
    public Dictionary<string, NoePolicyCheck> Checks { get; set; } = new(StringComparer.Ordinal);

    public NoeTrustGroup TrustGroup { get; set; } = NoeTrustGroup.Private;

    public NoePolicyHandlers Handlers { get; set; } = new();

    public NoePolicyAgents Agents { get; set; } = new();

    /// <summary>
    /// The protected paths that actually apply: the admin set plus whatever the repository adds.
    /// A repository can only add paths; only the admin <c>allow_empty</c> opt-out drops the default set.
    /// </summary>
    public IReadOnlyList<string> EffectiveProtectedPaths(NoeAdminPolicyConfig admin)
    {
        ArgumentNullException.ThrowIfNull(admin);
        IEnumerable<string> baseline = admin.AllowEmpty ? admin.ProtectedPaths : admin.ProtectedPaths.Concat(NoeAdminPolicyConfig.DefaultProtectedPaths);
        return baseline.Concat(Merge.ProtectedPaths).Distinct(StringComparer.Ordinal).ToList();
    }
}

/// <summary><c>[merge]</c></summary>
public sealed class NoePolicyMerge
{
    public bool AutoMerge { get; set; } = true;

    public NoeMergeMethod Method { get; set; } = NoeMergeMethod.Squash;

    public bool PreferMergeQueue { get; set; } = true;

    public bool RequireStrictUpToDate { get; set; } = true;

    public int MaxUpdateAttempts { get; set; } = 3;

    /// <summary>Noe evidence-runner checks that must pass; empty means merges are refused.</summary>
    public List<string> RequiredChecks { get; set; } = [];

    public List<NoePolicyExternalCheck> ExternalChecks { get; set; } = [];

    /// <summary><c>[merge.protected_paths] paths</c>: added to the admin set, never replacing it.</summary>
    public List<string> ProtectedPaths { get; set; } = [];
}

/// <summary>An external check, identified by name plus the expected source app.</summary>
public sealed record NoePolicyExternalCheck(string Name, string App);

/// <summary><c>[checks.&lt;name&gt;]</c></summary>
public sealed class NoePolicyCheck
{
    /// <summary>Argument vector; run with no shell.</summary>
    public List<string> Command { get; set; } = [];

    public int TimeoutMinutes { get; set; } = 30;
}

/// <summary><c>[handlers]</c></summary>
public sealed class NoePolicyHandlers
{
    public bool AutoEnableWithinGranted { get; set; } = true;

    public List<string> GrantedCapabilities { get; set; } = [];

    public List<NoePolicyOutboundTarget> OutboundAllowlist { get; set; } = [];
}

/// <summary>An SSRF allowlist entry for handler outbound HTTP.</summary>
public sealed record NoePolicyOutboundTarget(string Id, string Url);

/// <summary><c>[agents]</c></summary>
public sealed class NoePolicyAgents
{
    public List<string> ReviewAngles { get; set; } = [];

    /// <summary>Per-edge return limits such as <c>"review-&gt;coding" = 2</c>.</summary>
    public Dictionary<string, int> MaxReturns { get; set; } = new(StringComparer.Ordinal);
}

/// <summary>Outcome of parsing <c>.noe/policy.toml</c>. <see cref="Policy"/> is <see langword="null"/> when there are errors.</summary>
public sealed class NoePolicyParseResult
{
    internal NoePolicyParseResult(NoePolicyFile? policy, IReadOnlyList<NoeConfigError> errors)
    {
        Policy = policy;
        Errors = errors;
    }

    public NoePolicyFile? Policy { get; }

    public IReadOnlyList<NoeConfigError> Errors { get; }

    public bool IsValid => Errors.Count == 0;

    public NoePolicyFile GetValidPolicyOrThrow() => Policy ?? throw new NoeConfigException(Errors);
}
