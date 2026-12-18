using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Secrets.Service;

public readonly record struct OAuthGrantId(string Value);
public abstract record OAuthRefreshResult;
public sealed record DelegatedToAuthority(PeerId RefreshAuthorityPeerId) : OAuthRefreshResult;
public sealed record Refreshed : OAuthRefreshResult;
public sealed record RefreshFailed : OAuthRefreshResult;

/// <summary>
/// Register the authoritative assignment for each provider/MCP account. The exchange callback owns
/// storage of the rotated tokens. Only status and routing metadata are shared with waiting callers.
/// </summary>
public sealed class OAuthRefreshCoordinator
{
    private sealed class Assignment(PeerId peer)
    {
        public readonly Lock Gate = new();
        public PeerId RefreshAuthorityPeerId = peer;
        public Task<OAuthRefreshResult>? Flight;
    }

    /// <summary>Default bound on one token exchange. A hung upstream must not pin the grant's in-flight slot forever.</summary>
    public static readonly TimeSpan DefaultExchangeTimeout = TimeSpan.FromSeconds(30);

    private readonly ConcurrentDictionary<OAuthGrantId, Assignment> _assignments = new();
    private readonly TimeProvider _time;
    private readonly TimeSpan _exchangeTimeout;

    public OAuthRefreshCoordinator(TimeProvider? timeProvider = null, TimeSpan? exchangeTimeout = null)
    {
        var timeout = exchangeTimeout ?? DefaultExchangeTimeout;
        if (timeout <= TimeSpan.Zero || timeout > TimeSpan.FromMinutes(10))
            throw new ArgumentOutOfRangeException(nameof(exchangeTimeout), timeout, "The exchange timeout must be positive and at most 10 minutes.");
        _time = timeProvider ?? TimeProvider.System;
        _exchangeTimeout = timeout;
    }

    public bool RegisterAuthority(OAuthGrantId grant, PeerId peer)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(grant.Value);
        if (peer == default)
            throw new ArgumentException("An authority peer is required.", nameof(peer));
        return _assignments.TryAdd(grant, new(peer));
    }

    /// <summary>Compare-and-swap after any exchange already admitted by the former authority completes.</summary>
    public async ValueTask<bool> TransferAuthorityAsync(OAuthGrantId grant, PeerId current, PeerId next,
        CancellationToken ct = default)
    {
        if (next == default || !_assignments.TryGetValue(grant, out var assignment))
            return false;
        while (true)
        {
            Task<OAuthRefreshResult> flight;
            lock (assignment.Gate)
            {
                ct.ThrowIfCancellationRequested();
                if (assignment.RefreshAuthorityPeerId != current)
                    return false;
                if (assignment.Flight == null)
                {
                    assignment.RefreshAuthorityPeerId = next;
                    return true;
                }
                flight = assignment.Flight;
            }
            await flight.WaitAsync(ct).ConfigureAwait(false);
        }
    }

    public Task<OAuthRefreshResult> RefreshIfAuthorityAsync(OAuthGrantId grant, PeerId caller,
        Func<CancellationToken, Task> exchange, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!_assignments.TryGetValue(grant, out var assignment))
            throw new InvalidOperationException("OAuth grant has no refresh authority.");

        TaskCompletionSource<OAuthRefreshResult> completion;
        lock (assignment.Gate)
        {
            if (assignment.RefreshAuthorityPeerId != caller)
                return Task.FromResult<OAuthRefreshResult>(new DelegatedToAuthority(assignment.RefreshAuthorityPeerId));
            if (assignment.Flight != null)
                return assignment.Flight.WaitAsync(ct);
            completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
            assignment.Flight = completion.Task;
        }
        // A cancelled waiter must not abandon an exchange that may already have rotated the token.
        _ = ExchangeAsync(assignment, completion, exchange);
        return completion.Task.WaitAsync(ct);
    }

    // Waiters never cancel the exchange, but the coordinator bounds it: the exchange token fires after the timeout
    // and the flight is abandoned even if the callback ignores it, so the next caller can retry (T15-L9).
    private async Task ExchangeAsync(Assignment assignment, TaskCompletionSource<OAuthRefreshResult> completion,
        Func<CancellationToken, Task> exchange)
    {
        OAuthRefreshResult result = new RefreshFailed();
        using var timeout = new CancellationTokenSource(_exchangeTimeout, _time);
        Task? flight = null;
        try
        {
            flight = exchange(timeout.Token);
            await flight.WaitAsync(timeout.Token).ConfigureAwait(false);
            result = new Refreshed();
        }
        catch (OperationCanceledException) when (flight is { IsCompleted: false } abandoned)
        {
            // Observe a late failure of the abandoned exchange; its exception may include credentials.
            _ = abandoned.ContinueWith(static t => _ = t.Exception, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            result = new RefreshFailed();
        }
        catch (Exception)
        {
            // Timeouts and upstream failures alike. An upstream exception may include credentials.
            result = new RefreshFailed();
        }
        finally
        {
            lock (assignment.Gate)
            {
                assignment.Flight = null;
                completion.TrySetResult(result);
            }
        }
    }
}
