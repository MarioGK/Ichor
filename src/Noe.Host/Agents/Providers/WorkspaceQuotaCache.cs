using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

internal enum QuotaFetchStatus
{
    Success,
    TransientFailure,
    SignedOut,
}

internal readonly record struct QuotaFetchOutcome<TValue>(
    QuotaFetchStatus Status,
    TValue? Value = default,
    bool HasFallback = false)
{
    public static QuotaFetchOutcome<TValue> Ok(TValue value) => new(QuotaFetchStatus.Success, value, true);
    public static QuotaFetchOutcome<TValue> Failed() => new(QuotaFetchStatus.TransientFailure);
    public static QuotaFetchOutcome<TValue> Failed(TValue fallback) => new(QuotaFetchStatus.TransientFailure, fallback, true);
    public static QuotaFetchOutcome<TValue> Cleared() => new(QuotaFetchStatus.SignedOut);
    public static QuotaFetchOutcome<TValue> Cleared(TValue fallback) => new(QuotaFetchStatus.SignedOut, fallback, true);
}

internal readonly record struct QuotaCacheResult<TValue>(TValue Value, bool IsFresh);

/// <summary>
/// Per-workspace/account serialized rate-limit/quota cache with stamp-based invalidation, refresh coalescing,
/// optional reset-time expiration, and transient last-good retention.
/// </summary>
internal sealed class WorkspaceQuotaCache<TStamp, TValue>(
    TimeProvider clock,
    TimeSpan cacheFor,
    TimeSpan keepLastGoodFor,
    TValue empty,
    Func<TValue, DateTimeOffset, bool>? isExpired = null,
    IEqualityComparer<TStamp>? stampComparer = null) : IDisposable
    where TStamp : notnull
{
    private readonly IEqualityComparer<TStamp> _stampComparer = stampComparer ?? EqualityComparer<TStamp>.Default;
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, string Account), Account> _accounts = new();

    private sealed class Account
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Entry? Last { get; set; }
    }

    private sealed record Entry(TStamp Stamp, DateTimeOffset FetchedAt, TValue Value);

    public async Task<TValue> GetOrFetchAsync(
        WorkspaceId workspace,
        bool refresh,
        Func<CancellationToken, ValueTask<(bool Present, TStamp Stamp)>> readStampAsync,
        Func<TStamp, DateTimeOffset, CancellationToken, Task<QuotaFetchOutcome<TValue>>> fetchAsync,
        CancellationToken ct,
        bool verifyStampAfterFetch = false,
        string? accountId = null,
        bool hasMissingValue = false,
        TValue? missingValue = default) =>
        (await GetOrFetchResultAsync(workspace, refresh, readStampAsync, fetchAsync, ct,
            verifyStampAfterFetch, accountId, hasMissingValue, missingValue).ConfigureAwait(false)).Value;

    public async Task<QuotaCacheResult<TValue>> GetOrFetchResultAsync(
        WorkspaceId workspace,
        bool refresh,
        Func<CancellationToken, ValueTask<(bool Present, TStamp Stamp)>> readStampAsync,
        Func<TStamp, DateTimeOffset, CancellationToken, Task<QuotaFetchOutcome<TValue>>> fetchAsync,
        CancellationToken ct,
        bool verifyStampAfterFetch = false,
        string? accountId = null,
        bool hasMissingValue = false,
        TValue? missingValue = default)
    {
        var requested = clock.GetUtcNow();
        var account = _accounts.GetOrAdd((workspace, accountId ?? string.Empty), static _ => new());
        await account.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var (present, stamp) = await readStampAsync(ct).ConfigureAwait(false);
            if (!present)
            {
                account.Last = null;
                return new(hasMissingValue ? missingValue! : empty, IsFresh: false);
            }

            if (account.Last is { } previous && !_stampComparer.Equals(previous.Stamp, stamp))
            {
                account.Last = null;
            }

            var now = clock.GetUtcNow();
            if (account.Last is { } cached &&
                now - cached.FetchedAt < cacheFor &&
                (!refresh || cached.FetchedAt >= requested) &&
                (isExpired is null || !isExpired(cached.Value, now)))
            {
                return new(cached.Value, IsFresh: true);
            }

            if (keepLastGoodFor <= TimeSpan.Zero)
            {
                account.Last = null;
            }

            var outcome = await fetchAsync(stamp, now, ct).ConfigureAwait(false);
            switch (outcome.Status)
            {
                case QuotaFetchStatus.SignedOut:
                    account.Last = null;
                    return new(outcome.HasFallback ? outcome.Value! : empty, IsFresh: false);

                case QuotaFetchStatus.TransientFailure:
                    if (keepLastGoodFor <= TimeSpan.Zero)
                    {
                        account.Last = null;
                        return new(outcome.HasFallback ? outcome.Value! : empty, IsFresh: false);
                    }

                    return account.Last is { } good && now - good.FetchedAt < keepLastGoodFor
                        ? new(good.Value, IsFresh: false)
                        : new(outcome.HasFallback ? outcome.Value! : empty, IsFresh: false);

                case QuotaFetchStatus.Success:
                    if (verifyStampAfterFetch)
                    {
                        var (stillPresent, currentStamp) = await readStampAsync(ct).ConfigureAwait(false);
                        if (!stillPresent || !_stampComparer.Equals(currentStamp, stamp))
                        {
                            account.Last = null;
                            return new(empty, IsFresh: false);
                        }
                    }

                    var fetchedAt = clock.GetUtcNow();
                    account.Last = new Entry(stamp, fetchedAt, outcome.Value!);
                    return new(outcome.Value!, IsFresh: true);

                default:
                    return new(empty, IsFresh: false);
            }
        }
        finally
        {
            account.Gate.Release();
        }
    }

    public void Dispose()
    {
        foreach (var account in _accounts.Values)
        {
            account.Gate.Dispose();
        }

        _accounts.Clear();
    }
}
