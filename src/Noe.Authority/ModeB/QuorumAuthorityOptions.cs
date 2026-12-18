using System.Net;
using Noe.Primitives;

namespace Noe.Authority.ModeB;

public sealed record QuorumVoter(PeerId PeerId, IPEndPoint EndPoint, NodeRole Role, bool CoordinatorEligible);

public sealed record QuorumAuthorityOptions(
    PeerId LocalPeerId, IReadOnlyList<QuorumVoter> Voters, string WalDirectory)
{
    public int LowerElectionTimeoutMs { get; init; } = 1000;
    public int UpperElectionTimeoutMs { get; init; } = 2000;
    public double HeartbeatThreshold { get; init; } = 0.5;
    public TimeSpan OperationTimeout { get; init; } = TimeSpan.FromSeconds(5);
    public int SnapshotInterval { get; init; } = 1024;

    public void Validate()
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(WalDirectory);
        if (Voters is not { Count: 3 or 5 })
            throw new ArgumentException("Mode B requires exactly three or five voters.", nameof(Voters));

        var peers = new HashSet<PeerId>();
        var addresses = new HashSet<IPEndPoint>();
        foreach (var voter in Voters)
        {
            if (voter is null || voter.PeerId == default || !peers.Add(voter.PeerId))
                throw new ArgumentException("Each voter requires a distinct peer ID.", nameof(Voters));
            if (voter.Role is not (NodeRole.Anchor or NodeRole.Desktop or NodeRole.Worker))
                throw new ArgumentException("Sandboxes and unknown roles cannot vote.", nameof(Voters));
            if (voter.EndPoint is not { Port: > 0 } address || address.Address.Equals(IPAddress.Any)
                || address.Address.Equals(IPAddress.IPv6Any) || !addresses.Add(address))
                throw new ArgumentException("Each voter requires a distinct advertised endpoint.", nameof(Voters));
        }

        if (!peers.Contains(LocalPeerId))
            throw new ArgumentException("The local peer must be a configured voter.", nameof(LocalPeerId));
        if (!Voters.Any(v => v.CoordinatorEligible))
            throw new ArgumentException("At least one voter must be eligible to lead.", nameof(Voters));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(LowerElectionTimeoutMs);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(UpperElectionTimeoutMs, LowerElectionTimeoutMs);
        ArgumentOutOfRangeException.ThrowIfEqual(UpperElectionTimeoutMs, int.MaxValue);
        if (HeartbeatThreshold is not (> 0 and < 1) || LowerElectionTimeoutMs * HeartbeatThreshold < 1)
            throw new ArgumentOutOfRangeException(nameof(HeartbeatThreshold));
        if (OperationTimeout.TotalMilliseconds is < 1 or > int.MaxValue)
            throw new ArgumentOutOfRangeException(nameof(OperationTimeout));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(SnapshotInterval);
    }

    internal QuorumAuthorityOptions Freeze()
    {
        Validate();
        return this with
        {
            WalDirectory = Path.GetFullPath(WalDirectory),
            Voters = Voters.OrderBy(v => v.PeerId)
                .Select(v => v with { EndPoint = IPEndPoint.Parse(v.EndPoint.ToString()) }).ToArray()
        };
    }
}
