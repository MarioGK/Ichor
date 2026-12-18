using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Providers.Codex;

/// <summary>Observed Codex native async compaction lifecycle notification.</summary>
public sealed record CodexNativeCompactionEvent(
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    string? CompactionItemId,
    string Status,
    DateTimeOffset ObservedAt);

/// <summary>
/// Thread-safe observer recording native Codex <c>contextCompaction</c> lifecycle transitions
/// so <c>K01</c>/<c>K02b</c> can monitor native async compaction progress.
/// </summary>
public sealed class CodexNativeCompactionObserver
{
    private readonly ConcurrentQueue<CodexNativeCompactionEvent> _events = new();
    private readonly ConcurrentDictionary<ThreadId, CodexNativeCompactionEvent> _latestByThread = new();
    private const int MaxRetainedEvents = 1024;
    private int _count;

    public event Action<CodexNativeCompactionEvent>? CompactionObserved;

    public void Record(CodexNativeCompactionEvent ev)
    {
        ArgumentNullException.ThrowIfNull(ev);

        _latestByThread[ev.ThreadId] = ev;
        _events.Enqueue(ev);
        if (Interlocked.Increment(ref _count) > MaxRetainedEvents)
        {
            while (_events.Count > MaxRetainedEvents && _events.TryDequeue(out _))
            {
                Interlocked.Decrement(ref _count);
            }
        }

        CompactionObserved?.Invoke(ev);
    }

    public CodexNativeCompactionEvent? GetLatest(ThreadId threadId) =>
        _latestByThread.TryGetValue(threadId, out var ev) ? ev : null;

    public IReadOnlyList<CodexNativeCompactionEvent> Snapshot() => _events.ToArray();
}

/// <summary>
/// <see cref="IBackgroundCompactionService"/> implementation backed by Codex native async compaction.
/// Codex compacts in-place via <c>features.async_compaction</c> and <c>thread/compact/start</c>
/// rather than Noe-owned speculative shadow copies, so <see cref="GetPreparedAsync"/> returns
/// <see langword="null"/>, adoption-intent swaps fail closed with
/// <see cref="NoeErrorCode.CapabilityNotSupported"/>, and <see cref="ScavengeAsync"/> removes 0 copies.
/// </summary>
public sealed class CodexBackgroundCompactionService : IBackgroundCompactionService
{
    private readonly CodexProviderAdapter _adapter;
    private readonly CodexNativeCompactionObserver _observer;

    public CodexBackgroundCompactionService(
        CodexProviderAdapter adapter,
        CodexNativeCompactionObserver? observer = null)
    {
        _adapter = adapter ?? throw new ArgumentNullException(nameof(adapter));
        _observer = observer ?? adapter.CompactionObserver;
    }

    public CodexNativeCompactionObserver Observer => _observer;

    public async ValueTask ScheduleAsync(
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        CompactionTrigger trigger,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        var session = _adapter.FindLiveSession(threadId, ownerEpoch);
        if (session is null)
        {
            return;
        }

        var request = new CompactionRequest(
            Mode: CompactionMode.Native,
            Trigger: trigger,
            CommandId: null,
            TargetTokens: null,
            Prepared: null);

        await _adapter.CompactAsync(session, request, ct).ConfigureAwait(false);
    }

    public ValueTask<PreparedCompactionHandle?> GetPreparedAsync(ThreadId threadId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<PreparedCompactionHandle?>(null);
    }

    public ValueTask<NoeResult<CompactionAdoptionIntent>> RecordAdoptionIntentAsync(
        CompactionAdoptionIntent intent,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(NoeResult<CompactionAdoptionIntent>.Failure(
            NoeErrorCode.CapabilityNotSupported,
            "Codex native async compaction runs in-place and does not use speculative copy adoption intents."));
    }

    public async IAsyncEnumerable<(CompactionAdoptionIntent Intent, AdoptionRecoveryAction Action)> RecoverAsync(
        [EnumeratorCancellation] CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        await Task.CompletedTask.ConfigureAwait(false);
        yield break;
    }

    public ValueTask<int> ScavengeAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(0);
    }
}
