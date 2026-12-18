namespace Noe.Authority.ModeA;

public enum AuthorityLiveness { Unreachable, Healthy }

/// <summary>UI signal only. No expiry path changes the holder or the authority epoch.</summary>
public sealed class AuthorityLivenessDetector(TimeProvider timeProvider)
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);
    private long _lastHeartbeat = long.MinValue;

    public void Heartbeat() => Volatile.Write(ref _lastHeartbeat, timeProvider.GetTimestamp());

    public AuthorityLiveness Status
    {
        get
        {
            long last = Volatile.Read(ref _lastHeartbeat);
            return last != long.MinValue && timeProvider.GetElapsedTime(last) < Timeout
                ? AuthorityLiveness.Healthy : AuthorityLiveness.Unreachable;
        }
    }
}
