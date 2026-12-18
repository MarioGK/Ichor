using System.Runtime.CompilerServices;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Providers;
using Noe.Primitives;
using static Noe.Compaction.Background.CompactionAdoptionStatus;
using static Noe.Contracts.Providers.AdoptionRecoveryAction;

namespace Noe.Compaction.Background;

public sealed partial class BackgroundCompactionService
{
    private static AdoptionRecoveryAction Resolve(CompactionAdoptionRecord row, CompactionContext? context)
    {
        var pointer = context?.Session;
        var intent = row.Intent!;
        var action = intent.ResolveAfterRestart(context?.NativePointerDigest);
        if (pointer == null || pointer.ThreadId != row.ThreadId || pointer.InstanceId != row.ProviderInstanceId ||
            pointer.OwnerEpoch != row.OwnerEpoch || pointer.Generation != row.Generation || context!.SandboxId != row.SandboxId ||
            action == RollForward && pointer.NativeSessionId != intent.CopyId ||
            action == RollBack && pointer.NativeSessionId != intent.ProviderThreadId)
            return BlockNativeFallback;
        return action;
    }

    private static CompactionAdoptionStatus Status(AdoptionRecoveryAction action) => action switch
    {
        RollForward => Completed,
        RollBack => Aborted,
        _ => FallbackNative
    };

    public async ValueTask<IReadOnlyList<(CompactionAdoptionIntent Intent, AdoptionRecoveryAction Action)>>
        RecoverPendingIntentsAsync(CancellationToken ct = default)
    {
        var results = new List<(CompactionAdoptionIntent, AdoptionRecoveryAction)>();
        await foreach (var result in RecoverAsync(ct)) results.Add(result);
        return results;
    }

    public async IAsyncEnumerable<(CompactionAdoptionIntent Intent, AdoptionRecoveryAction Action)> RecoverAsync(
        [EnumeratorCancellation] CancellationToken ct)
    {
        foreach (var row in await store.ListOpenAsync(null, ct))
        {
            ct.ThrowIfCancellationRequested();
            if (row.State is not (Adopting or FallbackNative)) continue;

            AdoptionRecoveryAction action;
            CompactionAdoptionRecord resolved;
            using (var flight = flights.TryEnter(row.Handle))
            {
                if (flight == null || await store.GetAsync(row.IntentId, ct) != row) continue;
                var context = await sessions.GetCurrentAsync(row.ThreadId, ct);
                action = Resolve(row, context);
                if (row.State == FallbackNative && action == BlockNativeFallback) continue;
                resolved = await FinishAsync(row, Status(action));
                if (action == RollBack) await DiscardAsync(resolved, context, ct);
            }
            yield return (resolved.Intent!, action);
        }
    }

    public async ValueTask<int> ScavengeAsync(CancellationToken ct)
    {
        var now = clock.GetUtcNow();
        foreach (var entry in _skips)
            if (entry.Value.Until <= now) _skips.TryRemove(entry);

        var removed = 0;
        foreach (var row in await store.ListOpenAsync(null, ct))
        {
            ct.ThrowIfCancellationRequested();
            if (row.State is Adopting or FallbackNative || now - row.Handle.PreparedAt < _options.ArtifactTtl) continue;
            using var flight = flights.TryEnter(row.Handle);
            if (flight == null || await store.GetAsync(row.IntentId, ct) != row) continue;
            var context = await sessions.GetCurrentAsync(row.ThreadId, ct);
            if (await DiscardAsync(row, context, ct)) removed++;
        }
        return removed;
    }

    // The caller owns both native IDs and the thread flight. Keep the row retryable until
    // the adapter acknowledges discard. An interrupted cleanup can never become adoptable.
    private async ValueTask<bool> DiscardAsync(CompactionAdoptionRecord row, CompactionContext? context, CancellationToken ct)
    {
        var copy = row.Handle;
        if (row.Discarded || row.State is not (Prepared or Aborted) || copy.SourceSessionId == copy.CopySessionId ||
            copy.CopySessionId == default || context?.Session.NativeSessionId == copy.CopySessionId ||
            context?.NativePointerDigest == copy.CopyDigest ||
            providers.Get(copy.InstanceId) is not { PreparedCompaction: { } support } adapter ||
            adapter.InstanceId != copy.InstanceId || adapter.Generation != row.Generation ||
            row.SandboxId != null && context?.SandboxId != row.SandboxId) return false;

        // A previous copy may now be the source of another thread's in-flight adoption.
        if (await store.HasPendingReferenceAsync(copy.InstanceId, copy.CopySessionId, ct)) return false;

        await using var hold = row.SandboxId == null ? null : await AcquireAsync(context!, ct);
        if (row.SandboxId != null && hold == null) return false;
        var token = hold?.Token ?? ct;
        if (row.State == Prepared) row = await FinishAsync(row, Aborted);
        try
        {
            if (!await sessions.IsUnusedAsync(copy, token)) return false;
            await support.DiscardAsync(copy, token);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            logger?.LogWarning("Compaction cleanup deferred for {IntentId} ({ErrorType})", row.IntentId, e.GetType().Name);
            return false;
        }
        var discarded = row with { Discarded = true, UpdatedAt = clock.GetUtcNow() };
        return await store.TryReplaceAsync(row, discarded, CancellationToken.None);
    }
}
