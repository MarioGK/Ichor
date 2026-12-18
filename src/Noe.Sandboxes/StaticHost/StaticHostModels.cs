using System.Globalization;
using System.Net;
using System.Text;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.StaticHost;

/// <summary>
/// Declared compute and disk capacity of an operator-registered BYO static host (§10.9, S02).
/// </summary>
public sealed record StaticHostCapacity(
    int VCpus,
    int MemoryGb,
    int DiskGb,
    int? MaxConcurrentTurns = null)
{
    public int EffectiveMaxConcurrentTurns =>
        MaxConcurrentTurns ?? checked(VCpus * SandboxDefaults.MaxTurnsPerVCpu);

    public SandboxShape ToSandboxShape() =>
        new(VCpus, MemoryGb, string.Create(CultureInfo.InvariantCulture, $"{VCpus}x{MemoryGb}"));

    public NoeResult<StaticHostCapacity> Validate()
    {
        if (VCpus <= 0)
            return NoeResult<StaticHostCapacity>.Failure(NoeErrorCode.ValidationFailed, "Static host VCpus must be positive.");

        if (MemoryGb <= 0)
            return NoeResult<StaticHostCapacity>.Failure(NoeErrorCode.ValidationFailed, "Static host MemoryGb must be positive.");

        if (DiskGb <= 0)
            return NoeResult<StaticHostCapacity>.Failure(NoeErrorCode.ValidationFailed, "Static host DiskGb must be positive.");

        if (MaxConcurrentTurns is <= 0)
            return NoeResult<StaticHostCapacity>.Failure(NoeErrorCode.ValidationFailed, "Static host MaxConcurrentTurns must be positive when specified.");

        return NoeResult<StaticHostCapacity>.Success(this);
    }
}

/// <summary>
/// Operator-registered BYO server (homelab, VPS, static workstation) managed by <see cref="StaticHostProvider"/> (§1.1 D9, S02).
/// </summary>
public sealed record StaticHostDefinition(
    string HostId,
    Uri BaseUrl,
    string? MeshAddress,
    string Pool,
    IReadOnlyList<TrustGroup> TrustGroups,
    StaticHostCapacity Capacity,
    string Region = "local",
    int GuestPort = SandboxDefaults.DefaultGuestPort,
    PeerId? MeshPeerId = null,
    IReadOnlyDictionary<string, string>? Metadata = null)
{
    /// <summary>
    /// Derives a valid lowercase alphanumeric <see cref="SandboxExternalId"/> from <see cref="HostId"/>.
    /// If <see cref="HostId"/> is already a valid <see cref="SandboxExternalId"/>, it is preserved verbatim;
    /// otherwise ASCII letters and digits are lowercased and compacted (up to 63 chars).
    /// </summary>
    public SandboxExternalId ResolveExternalId()
    {
        if (SandboxExternalId.TryParse(HostId, out SandboxExternalId direct))
            return direct;

        var builder = new StringBuilder(Math.Min(HostId?.Length ?? 0, 63));
        if (!string.IsNullOrEmpty(HostId))
        {
            foreach (char ch in HostId)
            {
                if (builder.Length >= 63)
                    break;

                if (char.IsAsciiLetterOrDigit(ch))
                    builder.Append(char.ToLowerInvariant(ch));
            }
        }

        if (builder.Length == 0)
        {
            throw new ArgumentException(
                $"Static host HostId '{HostId}' must contain at least one ASCII letter or digit.",
                nameof(HostId));
        }

        return new SandboxExternalId(builder.ToString());
    }

    public NoeResult<StaticHostDefinition> Validate(bool supportsUnixUidIsolation = false)
    {
        if (string.IsNullOrWhiteSpace(HostId))
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, "Static host HostId is required.");

        try
        {
            _ = ResolveExternalId();
        }
        catch (ArgumentException ex)
        {
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }

        if (BaseUrl is null || !BaseUrl.IsAbsoluteUri ||
            (!string.Equals(BaseUrl.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
             !string.Equals(BaseUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) ||
            !string.IsNullOrEmpty(BaseUrl.UserInfo))
        {
            return NoeResult<StaticHostDefinition>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Static host '{HostId}' BaseUrl must be an absolute HTTP or HTTPS URI without embedded credentials.");
        }

        if (!string.IsNullOrEmpty(BaseUrl.Query) ||
            !string.IsNullOrEmpty(BaseUrl.Fragment) ||
            BaseUrl.OriginalString.Contains('?', StringComparison.Ordinal) ||
            BaseUrl.OriginalString.Contains('#', StringComparison.Ordinal) ||
            BaseUrl.AbsolutePath.Contains("%3F", StringComparison.OrdinalIgnoreCase) ||
            BaseUrl.AbsolutePath.Contains("%23", StringComparison.OrdinalIgnoreCase))
        {
            return NoeResult<StaticHostDefinition>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Static host '{HostId}' BaseUrl must not contain a query string, fragment, or encoded '?'/'#' characters.");
        }

        if (!string.IsNullOrWhiteSpace(MeshAddress) && !IPAddress.TryParse(MeshAddress.Trim(), out _))
        {
            return NoeResult<StaticHostDefinition>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Static host '{HostId}' MeshAddress '{MeshAddress}' must be a valid IP address.");
        }

        if (string.IsNullOrWhiteSpace(Pool))
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, $"Static host '{HostId}' Pool is required.");

        if (string.IsNullOrWhiteSpace(Region))
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, $"Static host '{HostId}' Region is required.");

        if (TrustGroups is null || TrustGroups.Count == 0)
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, $"Static host '{HostId}' must declare at least one TrustGroup.");

        if (!TrustGroupRules.IsPoolTrustGroupSetValid(TrustGroups, supportsUnixUidIsolation))
        {
            return NoeResult<StaticHostDefinition>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Static host '{HostId}' cannot co-locate public and private/sensitive trust groups without Unix UID isolation.");
        }

        if (Capacity is null)
            return NoeResult<StaticHostDefinition>.Failure(NoeErrorCode.ValidationFailed, $"Static host '{HostId}' Capacity is required.");

        NoeResult<StaticHostCapacity> capValidation = Capacity.Validate();
        if (!capValidation.IsSuccess)
            return NoeResult<StaticHostDefinition>.Failure(capValidation.Error);

        if (GuestPort is < 1 or > 65535 || SandboxDefaults.IsReservedGuestPort(GuestPort))
        {
            return NoeResult<StaticHostDefinition>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Static host '{HostId}' GuestPort {GuestPort} is invalid or reserved.");
        }

        return NoeResult<StaticHostDefinition>.Success(this);
    }
}

/// <summary>
/// Configuration options for <see cref="StaticHostProvider"/>.
/// </summary>
public sealed class StaticHostProviderOptions
{
    public IList<StaticHostDefinition> Hosts { get; } = [];

    /// <summary>
    /// Whether operator static hosts enforce Unix UID separation between co-located trust groups.
    /// Defaults to false (fail-closed D8 trust-group isolation).
    /// </summary>
    public bool SupportsUnixUidIsolation { get; set; }

    /// <summary>
    /// Optional per-host <c>X-Noe-Token</c> getter sent when probing <c>/_noe/livez</c> and <c>/_noe/readyz</c>.
    /// </summary>
    public Func<SandboxExternalId, string?>? HostTokenProvider { get; set; }

    public NoeResult<StaticHostProviderOptions> Validate()
    {
        var seenExternalIds = new HashSet<string>(StringComparer.Ordinal);
        var seenHostIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (StaticHostDefinition host in Hosts)
        {
            if (host is null)
                return NoeResult<StaticHostProviderOptions>.Failure(NoeErrorCode.ValidationFailed, "Static host entry cannot be null.");

            NoeResult<StaticHostDefinition> validation = host.Validate(SupportsUnixUidIsolation);
            if (!validation.IsSuccess)
                return NoeResult<StaticHostProviderOptions>.Failure(validation.Error);

            string trimmedHostId = host.HostId.Trim();
            if (!seenHostIds.Add(trimmedHostId))
            {
                return NoeResult<StaticHostProviderOptions>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Duplicate static host HostId '{trimmedHostId}'.");
            }

            SandboxExternalId externalId = host.ResolveExternalId();
            if (!seenExternalIds.Add(externalId.Value))
            {
                return NoeResult<StaticHostProviderOptions>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Static host '{host.HostId}' collides on normalized external ID '{externalId.Value}'.");
            }
        }

        return NoeResult<StaticHostProviderOptions>.Success(this);
    }
}

/// <summary>
/// Explicit <see cref="NotSupportedException"/> carrying <see cref="NoeErrorCode.CapabilityNotSupported"/>
/// thrown by <see cref="StaticHostProvider"/> for unsupported cloud lifecycle operations (Create, Start, Sleep, Delete, Snapshot, Exec).
/// </summary>
public sealed class StaticHostCapabilityNotSupportedException : NotSupportedException
{
    public StaticHostCapabilityNotSupportedException(string operation, SandboxExternalId? externalId = null)
        : base(FormatMessage(operation, externalId))
    {
        Operation = operation;
        ExternalId = externalId;
    }

    public NoeErrorCode ErrorCode => NoeErrorCode.CapabilityNotSupported;
    public string Operation { get; }
    public SandboxExternalId? ExternalId { get; }

    private static string FormatMessage(string operation, SandboxExternalId? externalId) =>
        externalId is { } id
            ? $"[{NoeErrorCode.CapabilityNotSupported}] StaticHostProvider does not support '{operation}' for operator-managed BYO host '{id.Value}'."
            : $"[{NoeErrorCode.CapabilityNotSupported}] StaticHostProvider does not support '{operation}' on operator-managed BYO hosts.";
}
