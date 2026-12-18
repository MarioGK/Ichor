using System.Globalization;
using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Capabilities advertised by an <c>ISandboxProvider</c> implementation (§22).
/// </summary>
[Flags]
public enum SandboxProviderCapabilities
{
    None = 0,
    Sleep = 1 << 0,
    SnapshotFilesystem = 1 << 1,
    SnapshotFull = 1 << 2,
    IdempotentCreate = 1 << 3,
    NativeBackups = 1 << 4,
    FixedRecoveryExec = 1 << 5,
    UnixUidIsolation = 1 << 6
}

/// <summary>
/// Execution isolation trust group assigned to projects and sandbox pools (§7.6, §24.1).
/// </summary>
public enum TrustGroup
{
    Private,
    Public,
    Sensitive
}

public static class TrustGroupRules
{
    /// <summary>
    /// Where guest Unix UID isolation is unavailable, <see cref="TrustGroup.Public"/> must never
    /// be co-located with <see cref="TrustGroup.Private"/> or <see cref="TrustGroup.Sensitive"/> (§7.6).
    /// </summary>
    public static bool CanCoLocate(TrustGroup first, TrustGroup second, bool guestSupportsUidIsolation) =>
        guestSupportsUidIsolation ||
        first == second ||
        (first != TrustGroup.Public && second != TrustGroup.Public);

    public static bool IsPoolTrustGroupSetValid(IReadOnlyCollection<TrustGroup> groups, bool guestSupportsUidIsolation)
    {
        ArgumentNullException.ThrowIfNull(groups);
        if (groups.Count == 0)
            return false;

        if (guestSupportsUidIsolation)
            return true;

        bool hasPublic = false;
        bool hasNonPublic = false;
        foreach (var group in groups)
        {
            if (group == TrustGroup.Public)
                hasPublic = true;
            else
                hasNonPublic = true;
        }

        return !(hasPublic && hasNonPublic);
    }
}

/// <summary>
/// Compute shape (vCPUs and RAM GiB) for a sandbox pool (§10.2).
/// </summary>
public sealed record SandboxShape(int VCpus, int MemoryGb, string? Label = null)
{
    public static SandboxShape Small4x16 { get; } = new(4, 16, "4x16");
    public static SandboxShape Medium4x32 { get; } = new(4, 32, "4x32");
    public static SandboxShape Large8x64 { get; } = new(8, 64, "8x64");

    public string DisplayLabel => string.IsNullOrWhiteSpace(Label)
        ? $"{VCpus.ToString(CultureInfo.InvariantCulture)}x{MemoryGb.ToString(CultureInfo.InvariantCulture)}"
        : Label;

    public int MaxTurnSlots => checked(VCpus * SandboxDefaults.MaxTurnsPerVCpu);

    public static bool TryParse(string? text, out SandboxShape? shape)
    {
        shape = null;
        if (string.IsNullOrWhiteSpace(text))
            return false;

        string trimmed = text.Trim();
        int sep = trimmed.IndexOfAny(['x', 'X', '/']);
        if (sep <= 0 || sep >= trimmed.Length - 1)
            return false;

        if (!int.TryParse(trimmed.AsSpan(0, sep), NumberStyles.None, CultureInfo.InvariantCulture, out int vcpus) ||
            !int.TryParse(trimmed.AsSpan(sep + 1), NumberStyles.None, CultureInfo.InvariantCulture, out int memGb) ||
            vcpus <= 0 || memGb <= 0)
        {
            return false;
        }

        shape = new SandboxShape(vcpus, memGb, $"{vcpus.ToString(CultureInfo.InvariantCulture)}x{memGb.ToString(CultureInfo.InvariantCulture)}");
        return true;
    }

    public NoeResult<SandboxShape> Validate()
    {
        if (VCpus <= 0)
            return NoeResult<SandboxShape>.Failure(NoeErrorCode.ValidationFailed, "Sandbox shape VCpus must be positive.");
        if (MemoryGb <= 0)
            return NoeResult<SandboxShape>.Failure(NoeErrorCode.ValidationFailed, "Sandbox shape MemoryGb must be positive.");
        return NoeResult<SandboxShape>.Success(this);
    }
}

/// <summary>
/// Named sandbox pool profile separating pool name from runtime type and shape (§10.2, §24.1).
/// </summary>
public sealed record SandboxPoolConfig(
    string Name,
    SandboxPoolType RuntimeType,
    string Region,
    SandboxShape Shape,
    int DiskGb = SandboxDefaults.DefaultDiskGb,
    IReadOnlyList<TrustGroup>? TrustGroups = null,
    SnapshotId? BaseSnapshotId = null,
    bool SupportsUnixUidIsolation = false,
    decimal? EstimatedComputeUsdPerMonth = null)
{
    public const int DefaultDiskGb = SandboxDefaults.DefaultDiskGb;
    public const int VmMaxDiskGb = SandboxDefaults.VmMaxDiskGb;

    private static readonly IReadOnlyList<TrustGroup> DefaultTrustGroups = [TrustGroup.Private];

    public IReadOnlyList<TrustGroup> EffectiveTrustGroups =>
        TrustGroups is { Count: > 0 } ? TrustGroups : DefaultTrustGroups;

    public bool SupportsSnapshotMode(SnapshotMode mode) =>
        mode == SnapshotMode.Filesystem ||
        RuntimeType is SandboxPoolType.Vm or SandboxPoolType.Performance;

    public bool AllowsTrustGroup(TrustGroup group) => EffectiveTrustGroups.Contains(group);

    public NoeResult<SandboxPoolConfig> Validate()
    {
        if (string.IsNullOrWhiteSpace(Name))
            return NoeResult<SandboxPoolConfig>.Failure(NoeErrorCode.ValidationFailed, "Sandbox pool name is required.");

        if (string.IsNullOrWhiteSpace(Region))
            return NoeResult<SandboxPoolConfig>.Failure(NoeErrorCode.ValidationFailed, "Sandbox pool region is required.");

        if (Shape is null)
            return NoeResult<SandboxPoolConfig>.Failure(NoeErrorCode.ValidationFailed, "Sandbox pool shape is required.");

        var shapeValidation = Shape.Validate();
        if (!shapeValidation.IsSuccess)
            return NoeResult<SandboxPoolConfig>.Failure(shapeValidation.Error);

        if (DiskGb <= 0)
            return NoeResult<SandboxPoolConfig>.Failure(NoeErrorCode.ValidationFailed, "Sandbox pool disk_gb must be positive.");

        if (RuntimeType == SandboxPoolType.Vm && DiskGb > VmMaxDiskGb)
        {
            return NoeResult<SandboxPoolConfig>.Failure(
                NoeErrorCode.ValidationFailed,
                $"VM pool '{Name}' disk_gb ({DiskGb}) exceeds the platform maximum of {VmMaxDiskGb} GB.");
        }

        if (!TrustGroupRules.IsPoolTrustGroupSetValid(EffectiveTrustGroups, SupportsUnixUidIsolation))
        {
            return NoeResult<SandboxPoolConfig>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Pool '{Name}' cannot co-locate public and private/sensitive trust groups without guest Unix UID isolation.");
        }

        if (EstimatedComputeUsdPerMonth is < 0m)
        {
            return NoeResult<SandboxPoolConfig>.Failure(
                NoeErrorCode.ValidationFailed, "Estimated monthly compute cost cannot be negative.");
        }

        return NoeResult<SandboxPoolConfig>.Success(this);
    }
}
