using System.Globalization;
using System.Text.Json.Serialization;
using Noe.Primitives.Serialization;

namespace Noe.Primitives;

[JsonConverter(typeof(StringValueConverter<HlcTimestamp>))]
public readonly record struct HlcTimestamp(long PhysicalMs, uint Logical, string NodeId)
    : IComparable<HlcTimestamp>, ISpanParsable<HlcTimestamp>
{
    public long PhysicalMs { get; } = PhysicalMs >= 0
        ? PhysicalMs : throw new ArgumentOutOfRangeException(nameof(PhysicalMs));

    public string NodeId { get; } = IdText.IsOpaque(NodeId)
        ? NodeId : throw new ArgumentException("Invalid clock node.", nameof(NodeId));

    public int CompareTo(HlcTimestamp other)
    {
        int physical = PhysicalMs.CompareTo(other.PhysicalMs);
        if (physical != 0)
            return physical;
        int logical = Logical.CompareTo(other.Logical);
        return logical != 0 ? logical : string.CompareOrdinal(NodeId, other.NodeId);
    }

    // Fixed-width decimal fields preserve tuple order under ordinal string comparison.
    public override string ToString() => NodeId is null ? string.Empty :
        string.Create(CultureInfo.InvariantCulture, $"{PhysicalMs:D19}:{Logical:D10}:{NodeId}");

    public static HlcTimestamp Parse(string s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HlcTimestamp.");

    public static HlcTimestamp Parse(ReadOnlySpan<char> s, IFormatProvider? provider = null) =>
        TryParse(s, out var result) ? result : throw new FormatException("Invalid HlcTimestamp.");

    public static bool TryParse(string? s, IFormatProvider? provider, out HlcTimestamp result) => TryParse(s, out result);
    public static bool TryParse(ReadOnlySpan<char> s, IFormatProvider? provider, out HlcTimestamp result) => TryParse(s, out result);
    public static bool TryParse(string? s, out HlcTimestamp result) => TryParse(s.AsSpan(), out result);

    public static bool TryParse(ReadOnlySpan<char> s, out HlcTimestamp result)
    {
        result = default;
        if (s.Length < 32 || s[19] != ':' || s[30] != ':' ||
            s[..19].ContainsAnyExceptInRange('0', '9') || s[20..30].ContainsAnyExceptInRange('0', '9') ||
            !long.TryParse(s[..19], NumberStyles.None, CultureInfo.InvariantCulture, out long physical) ||
            !uint.TryParse(s[20..30], NumberStyles.None, CultureInfo.InvariantCulture, out uint logical) ||
            !IdText.IsOpaque(s[31..]))
            return false;

        result = new(physical, logical, s[31..].ToString());
        return true;
    }
}

public sealed class ClockSkewException(long physicalMs, long nowMs, TimeSpan maxSkew)
    : InvalidOperationException($"Clock at {physicalMs} ms exceeds the skew limit of {maxSkew} from {nowMs} ms.")
{
    public NoeErrorCode Code => NoeErrorCode.ClockSkewQuarantined;
    public long PhysicalMs { get; } = physicalMs;
    public long NowMs { get; } = nowMs;
    public TimeSpan MaxSkew { get; } = maxSkew;
}

public sealed class HybridLogicalClock
{
    public static TimeSpan DefaultMaxSkew { get; } = TimeSpan.FromMinutes(5);

    private readonly Lock _gate = new();
    private HlcTimestamp _current;

    public HybridLogicalClock(string nodeId) : this(new HlcTimestamp(0, 0, nodeId)) { }

    public HybridLogicalClock(PeerId peerId, PeerIncarnationId incarnation)
        : this($"{peerId.Value}:{incarnation.Value}")
    {
        ArgumentException.ThrowIfNullOrEmpty(peerId.Value);
        ArgumentException.ThrowIfNullOrEmpty(incarnation.Value);
    }

    public HybridLogicalClock(HlcTimestamp persisted)
    {
        ArgumentNullException.ThrowIfNull(persisted.NodeId);
        _current = persisted;
    }

    public HlcTimestamp Current
    {
        get { lock (_gate) return _current; }
    }

    public HlcTimestamp Tick(long nowMs, TimeSpan maxSkew) => Advance(null, nowMs, maxSkew);

    public HlcTimestamp Receive(HlcTimestamp remote, long nowMs, TimeSpan maxSkew)
    {
        ArgumentNullException.ThrowIfNull(remote.NodeId);
        return Advance(remote, nowMs, maxSkew);
    }

    private HlcTimestamp Advance(HlcTimestamp? remote, long nowMs, TimeSpan maxSkew)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(nowMs);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxSkew, TimeSpan.Zero);
        lock (_gate)
        {
            long physical = Math.Max(nowMs, Math.Max(_current.PhysicalMs, remote?.PhysicalMs ?? 0));
            // Subtract nonnegative times to avoid overflowing nowMs + maxSkew.
            if (physical - nowMs > maxSkew.Ticks / TimeSpan.TicksPerMillisecond)
                throw new ClockSkewException(physical, nowMs, maxSkew);

            uint logical = 0;
            if (physical == _current.PhysicalMs)
            {
                uint prior = remote is { } other && physical == other.PhysicalMs
                    ? Math.Max(_current.Logical, other.Logical) : _current.Logical;
                logical = checked(prior + 1);
            }
            else if (remote is { } newer && physical == newer.PhysicalMs)
            {
                logical = checked(newer.Logical + 1);
            }

            return _current = new(physical, logical, _current.NodeId);
        }
    }
}
