namespace Noe.Identity.Sessions;

/// <summary>
/// Throttles passphrase verification (T15-M4). Each account key gets exponential lockout after repeated failures
/// (reset by a success), and a process-wide slot pool caps concurrent PBKDF2 work so a flood of sign-ins cannot pin
/// every core. Unknown accounts are tracked by the same rules, so lockout never reveals whether a handle exists.
/// </summary>
internal sealed class PassphraseAttemptLimiter : IDisposable
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _hashSlots;
    private readonly TimeProvider _time;
    private readonly IdentitySessionOptions _options;
    private int _disposed;

    public PassphraseAttemptLimiter(IdentitySessionOptions options, TimeProvider time)
    {
        _options = options;
        _time = time;
        _hashSlots = new SemaphoreSlim(options.MaxConcurrentPassphraseHashes, options.MaxConcurrentPassphraseHashes);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
            _hashSlots.Dispose();
    }

    private sealed class Entry
    {
        public int Failures;
        public DateTimeOffset LockedUntil;
        public DateTimeOffset LastFailure;
    }

    /// <summary>
    /// Quiet time that forgives earlier failures. It is longer than the longest lockout, so retrying the moment a capped
    /// lockout ends keeps the account at the cap instead of restarting the backoff.
    /// </summary>
    private TimeSpan ForgiveAfter => _options.MaxSignInLockout * 2;

    public static string UserKey(Noe.Primitives.UserId user) => "user:" + user.Value;

    private const string HandleKeyPrefix = "handle:";

    public static string HandleKey(string? normalizedHandle) => HandleKeyPrefix + (normalizedHandle ?? string.Empty);

    /// <summary>True while <paramref name="key"/> is locked out; no passphrase work may run for it.</summary>
    public bool IsLockedOut(string key)
    {
        var now = _time.GetUtcNow();
        lock (_gate)
        {
            return _entries.TryGetValue(key, out var entry) && entry.LockedUntil > now;
        }
    }

    public void RecordFailure(string key)
    {
        var now = _time.GetUtcNow();
        lock (_gate)
        {
            if (!_entries.TryGetValue(key, out var entry))
            {
                if (_entries.Count >= _options.MaxTrackedSignInKeys)
                    Prune(now);
                entry = new Entry();
                _entries[key] = entry;
            }
            else if (entry.LockedUntil <= now && now - entry.LastFailure >= ForgiveAfter)
            {
                // A long quiet period forgives earlier failures.
                entry.Failures = 0;
            }

            entry.Failures = entry.Failures == int.MaxValue ? int.MaxValue : entry.Failures + 1;
            entry.LastFailure = now;
            int excess = entry.Failures - _options.MaxFailedSignInAttempts;
            if (excess >= 0)
            {
                // 30 s, 60 s, 120 s ... capped at the maximum lockout.
                double factor = Math.Pow(2, Math.Min(excess, 30));
                var lockout = TimeSpan.FromTicks((long)Math.Min(_options.InitialSignInLockout.Ticks * factor, _options.MaxSignInLockout.Ticks));
                entry.LockedUntil = now + lockout;
            }
        }
    }

    public void RecordSuccess(string key)
    {
        lock (_gate)
        {
            _entries.Remove(key);
        }
    }

    /// <summary>A slot for one PBKDF2 operation, or null when none frees up within the queue timeout.</summary>
    public async ValueTask<HashSlot?> EnterHashAsync(CancellationToken ct)
    {
        if (!await _hashSlots.WaitAsync(_options.PassphraseHashQueueTimeout, ct).ConfigureAwait(false))
            return null;
        return new HashSlot(_hashSlots);
    }

    /// <summary>
    /// Makes room for one new key. Afterwards fewer than <see cref="IdentitySessionOptions.MaxTrackedSignInKeys"/> keys
    /// remain, so the table never exceeds the bound even when every tracked key is locked out (R-RET15A M5).
    /// </summary>
    private void Prune(DateTimeOffset now)
    {
        foreach (var (key, entry) in _entries)
        {
            if (entry.LockedUntil <= now && now - entry.LastFailure >= ForgiveAfter)
                _entries.Remove(key);
        }

        // Still full of live entries: drop the stalest unlocked ones rather than grow without bound.
        if (_entries.Count >= _options.MaxTrackedSignInKeys)
        {
            foreach (var key in _entries.Where(e => e.Value.LockedUntil <= now)
                         .OrderBy(e => e.Value.LastFailure).Take(_entries.Count / 4 + 1).Select(e => e.Key).ToArray())
                _entries.Remove(key);
        }

        // Every remaining key is locked. Release only as many as the new key needs: unknown-handle keys before real
        // accounts, so a spray of made-up handles cannot unlock a real account, then the soonest to expire, which
        // lose the least lockout, then the oldest failure.
        int excess = _entries.Count - _options.MaxTrackedSignInKeys + 1;
        if (excess > 0)
        {
            foreach (var key in _entries
                         .OrderBy(e => e.Key.StartsWith(HandleKeyPrefix, StringComparison.Ordinal) ? 0 : 1)
                         .ThenBy(e => e.Value.LockedUntil)
                         .ThenBy(e => e.Value.LastFailure)
                         .Take(excess).Select(e => e.Key).ToArray())
                _entries.Remove(key);
        }
    }

    internal sealed class HashSlot(SemaphoreSlim slots) : IDisposable
    {
        private int _released;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) == 0)
            {
                try
                {
                    slots.Release();
                }
                catch (ObjectDisposedException)
                {
                }
            }
        }
    }
}
