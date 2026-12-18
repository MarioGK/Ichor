using System.Text.Json.Serialization;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Background;

public enum CompactionAdoptionStatus { Prepared, Adopting, Completed, Aborted, FallbackNative }

/// <summary>
/// One durable row per Noe-created fork, including the interval before adoption is requested.
/// The provider contract has no terminal state for an uncertain pointer. FallbackNative
/// quarantines that evidence without asserting that the provider rolled back.
/// </summary>
public sealed record CompactionAdoptionRecord(
    PreparedCompactionHandle Handle,
    ProviderGeneration Generation,
    SandboxId? SandboxId,
    CompactionAdoptionStatus State,
    DateTimeOffset UpdatedAt,
    CompactionAdoptionIntent? Intent = null,
    bool Discarded = false)
{
    [JsonIgnore] public string IntentId => Key(Handle.SourceSessionId, Handle.CopySessionId);
    [JsonIgnore] public ThreadId ThreadId => Handle.ThreadId;
    [JsonIgnore] public ProviderInstanceId ProviderInstanceId => Handle.InstanceId;
    [JsonIgnore] public OwnerEpoch OwnerEpoch => Handle.OwnerEpoch;
    [JsonIgnore] public ProviderThreadId PreparedHandleId => Handle.CopySessionId;
    [JsonIgnore] public long BaseCursor => Handle.SourceCursor;
    [JsonIgnore] public Sha256Digest ArtifactRef => Handle.CopyDigest;
    [JsonIgnore] public DateTimeOffset CreatedAt => Intent?.CreatedAt ?? Handle.PreparedAt;

    public static string Key(ProviderThreadId source, ProviderThreadId copy) => $"adopt:{source}:{copy}";

    internal bool IsPreparation => State == CompactionAdoptionStatus.Prepared && Intent == null && !Discarded &&
        Handle.State == PreparedCompactionState.Ready && Handle.SourceSessionId != Handle.CopySessionId &&
        Handle.InstanceId != default && Handle.ThreadId != default && Handle.SourceSessionId != default &&
        Handle.CopySessionId != default && Handle.SourceDigest != default && Handle.CopyDigest != default &&
        Handle.SourceCursor >= 0;

    internal CompactionAdoptionIntent Begin(DateTimeOffset now) => new(Handle.SourceSessionId,
        Handle.CopySessionId, Handle.SourceDigest, Handle.CopyDigest, ThreadId, OwnerEpoch,
        CompactionAdoptionState.Adopting, now, null);

    internal bool CanReplace(CompactionAdoptionRecord next) =>
        Handle == next.Handle && Generation == next.Generation && SandboxId == next.SandboxId &&
        !Discarded && (State, next.State) switch
        {
            (CompactionAdoptionStatus.Prepared, CompactionAdoptionStatus.Adopting) =>
                !next.Discarded && next.Intent is { } intent && intent == Begin(intent.CreatedAt),
            (CompactionAdoptionStatus.Prepared, CompactionAdoptionStatus.Aborted) =>
                !next.Discarded && next.Intent == null,
            (CompactionAdoptionStatus.Adopting or CompactionAdoptionStatus.FallbackNative, CompactionAdoptionStatus.Completed) =>
                !next.Discarded && next.Intent == Intent! with
                {
                    State = CompactionAdoptionState.Adopted, CompletionReceipt = IntentId
                },
            (CompactionAdoptionStatus.Adopting or CompactionAdoptionStatus.FallbackNative, CompactionAdoptionStatus.Aborted) =>
                !next.Discarded && next.Intent == Intent! with { State = CompactionAdoptionState.RolledBack },
            (CompactionAdoptionStatus.Adopting, CompactionAdoptionStatus.FallbackNative) =>
                !next.Discarded && next.Intent == Intent,
            (CompactionAdoptionStatus.Aborted, CompactionAdoptionStatus.Aborted) =>
                next.Discarded && next.Intent == Intent,
            _ => false
        };
}

public interface ICompactionAdoptionStore
{
    ValueTask<bool> TryAddAsync(CompactionAdoptionRecord prepared, CancellationToken ct);
    ValueTask<CompactionAdoptionRecord?> GetAsync(string intentId, CancellationToken ct);
    ValueTask<bool> TryReplaceAsync(CompactionAdoptionRecord expected, CompactionAdoptionRecord next, CancellationToken ct);
    ValueTask<bool> HasPendingReferenceAsync(ProviderInstanceId instance, ProviderThreadId session, CancellationToken ct);

    /// <summary>Preparations, pending or quarantined swaps and aborted copies awaiting cleanup.</summary>
    ValueTask<IReadOnlyList<CompactionAdoptionRecord>> ListOpenAsync(ThreadId? threadId, CancellationToken ct);
}

public sealed class InMemoryCompactionAdoptionStore : ICompactionAdoptionStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, CompactionAdoptionRecord> _rows = [];

    public ValueTask<bool> TryAddAsync(CompactionAdoptionRecord prepared, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(prepared.IsPreparation
                && !_rows.Values.Any(r => r.ProviderInstanceId == prepared.ProviderInstanceId &&
                    r.PreparedHandleId == prepared.PreparedHandleId)
                && _rows.TryAdd(prepared.IntentId, prepared));
    }

    public ValueTask<bool> HasPendingReferenceAsync(ProviderInstanceId instance, ProviderThreadId session, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_rows.Values.Any(r =>
                r.State is CompactionAdoptionStatus.Adopting or CompactionAdoptionStatus.FallbackNative &&
                r.ProviderInstanceId == instance && (r.Handle.SourceSessionId == session || r.PreparedHandleId == session)));
    }

    public ValueTask<CompactionAdoptionRecord?> GetAsync(string intentId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate) return ValueTask.FromResult(_rows.GetValueOrDefault(intentId));
    }

    public ValueTask<bool> TryReplaceAsync(CompactionAdoptionRecord expected, CompactionAdoptionRecord next, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_rows.GetValueOrDefault(expected.IntentId) != expected || !expected.CanReplace(next) ||
                next.State == CompactionAdoptionStatus.Adopting && _rows.Values.Any(r =>
                    r.State is CompactionAdoptionStatus.Adopting or CompactionAdoptionStatus.FallbackNative &&
                    (r.Handle.SourceSessionId == next.Handle.SourceSessionId ||
                        r.ProviderInstanceId == next.ProviderInstanceId && r.ThreadId == next.ThreadId)))
                return ValueTask.FromResult(false);

            _rows[expected.IntentId] = next;
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<IReadOnlyList<CompactionAdoptionRecord>> ListOpenAsync(ThreadId? threadId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult<IReadOnlyList<CompactionAdoptionRecord>>(_rows.Values.Where(r =>
                (threadId == null || r.ThreadId == threadId) && !r.Discarded &&
                r.State is CompactionAdoptionStatus.Prepared or CompactionAdoptionStatus.Adopting or
                    CompactionAdoptionStatus.FallbackNative or CompactionAdoptionStatus.Aborted).ToArray());
    }
}
