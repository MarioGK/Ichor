using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Background;

public sealed record BackgroundCompactionOptions
{
    public double Watermark { get; init; } = 0.72;
    public TimeSpan FailureCooldown { get; init; } = TimeSpan.FromMinutes(1);
    public TimeSpan ArtifactTtl { get; init; } = TimeSpan.FromHours(1);
    public TimeSpan HoldTtl { get; init; } = TimeSpan.FromMinutes(5);

    internal BackgroundCompactionOptions Validate()
    {
        if (Watermark is not (> 0 and <= 1)) throw new ArgumentOutOfRangeException(nameof(Watermark));
        if (FailureCooldown < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(FailureCooldown));
        if (ArtifactTtl <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(ArtifactTtl));
        if (HoldTtl < TimeSpan.FromSeconds(1) || HoldTtl > TimeSpan.FromDays(1))
            throw new ArgumentOutOfRangeException(nameof(HoldTtl));
        return this;
    }
}

/// <summary>One consistent read of the thread owner, native pointer and latest context usage.</summary>
public sealed record CompactionContext(
    ProviderSession Session,
    long Cursor,
    long? UsedContextTokens,
    long? ContextWindowTokens,
    Sha256Digest? NativePointerDigest = null,
    SandboxId? SandboxId = null,
    AuthorityTerm AuthorityTerm = default);

/// <summary>Owner-side session lookup. Reads must never wake a sandbox or open a new session.</summary>
public interface ICompactionSessionSource
{
    ValueTask<CompactionContext?> GetCurrentAsync(ThreadId threadId, CancellationToken ct);

    /// <summary>
    /// Verify the recorded copy's identity and that no live pointer or writer anywhere uses it.
    /// Unknown means false. The adapter must also enforce these preconditions at deletion.
    /// </summary>
    ValueTask<bool> IsUnusedAsync(PreparedCompactionHandle copy, CancellationToken ct);
}

/// <summary>
/// Shared by speculative, native, manual and idle work. Claim both the logical thread and the
/// native identities in one critical section, including a possible destination during a swap.
/// </summary>
public sealed class CompactionFlightGate
{
    private readonly Lock _gate = new();
    private readonly HashSet<(ProviderInstanceId, ThreadId)> _threads = [];
    private readonly HashSet<(ProviderInstanceId, ProviderThreadId)> _sessions = [];

    public IDisposable? TryEnter(ProviderSession session) =>
        TryEnter(session.InstanceId, session.ThreadId, session.NativeSessionId, default);

    internal IDisposable? TryEnter(PreparedCompactionHandle handle) =>
        TryEnter(handle.InstanceId, handle.ThreadId, handle.SourceSessionId, handle.CopySessionId);

    private IDisposable? TryEnter(ProviderInstanceId provider, ThreadId thread,
        ProviderThreadId source, ProviderThreadId copy)
    {
        lock (_gate)
        {
            if (_threads.Contains((provider, thread)) || _sessions.Contains((provider, source)) ||
                _sessions.Contains((provider, copy))) return null;

            _threads.Add((provider, thread));
            _sessions.Add((provider, source));
            if (copy != default) _sessions.Add((provider, copy));
            return new Flight(() =>
            {
                lock (_gate)
                {
                    _threads.Remove((provider, thread));
                    _sessions.Remove((provider, source));
                    if (copy != default) _sessions.Remove((provider, copy));
                }
            });
        }
    }

    private sealed class Flight(Action release) : IDisposable
    {
        private Action? _release = release;
        public void Dispose() => Interlocked.Exchange(ref _release, null)?.Invoke();
    }
}
