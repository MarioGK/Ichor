using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Compaction.Background;

/// <summary>A bounded lease survives slow providers through renewal and expires after a process crash.</summary>
internal sealed class CompactionHold : IAsyncDisposable
{
    private readonly ISandboxLifecycleArbiter _arbiter;
    private readonly LeaseId _id;
    private readonly CancellationTokenSource _stop = new();
    private readonly CancellationTokenSource _work;
    private readonly Task _renewal;

    private CompactionHold(ISandboxLifecycleArbiter arbiter, LeaseId id, TimeSpan ttl, TimeProvider clock, CancellationToken ct)
    {
        _arbiter = arbiter;
        _id = id;
        _work = CancellationTokenSource.CreateLinkedTokenSource(ct);
        _renewal = RenewAsync(ttl, clock);
    }

    public CancellationToken Token => _work.Token;

    public static async ValueTask<CompactionHold?> AcquireAsync(ISandboxLifecycleArbiter arbiter,
        CompactionContext context, TimeSpan ttl, TimeProvider clock, CancellationToken ct)
    {
        var session = context.Session;
        var request = new HoldRequest(context.SandboxId!.Value, HoldKind.Compaction,
            $"compaction:{session.InstanceId}:{session.ThreadId}", context.AuthorityTerm, ttl, session.ThreadId);
        var result = await arbiter.AcquireHoldAsync(request, ct);
        return result.IsSuccess ? new CompactionHold(arbiter, result.Value.HoldId, ttl, clock, ct) : null;
    }

    private async Task RenewAsync(TimeSpan ttl, TimeProvider clock)
    {
        try
        {
            while (true)
            {
                await Task.Delay(ttl / 2, clock, _stop.Token);
                if (!await _arbiter.RenewHoldAsync(_id, ttl, _stop.Token))
                {
                    await _work.CancelAsync();
                    return;
                }
            }
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested) { }
        catch
        {
            await _work.CancelAsync();
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            await _stop.CancelAsync();
            await _renewal;
        }
        finally
        {
            _stop.Dispose();
            _work.Dispose();
            await _arbiter.ReleaseHoldAsync(_id, CancellationToken.None);
        }
    }
}
