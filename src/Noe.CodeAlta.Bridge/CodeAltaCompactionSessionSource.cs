using System.Collections.Concurrent;
using CodeAlta.Orchestration.NoeBridge;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.CodeAlta.Bridge;

public sealed class CodeAltaCompactionSessionSource(CodeAltaRuntimeHostedService runtime) : ICompactionSessionSource
{
    private sealed record Attachment(ProviderSession Session, NoeSessionTarget Target, AuthorityTerm Term);
    private readonly ConcurrentDictionary<ThreadId, Attachment> _live = new();

    internal void Attach(ProviderSession session, NoeSessionTarget target, AuthorityTerm term) =>
        _live[session.ThreadId] = new(session, target, term);

    internal void Detach(ThreadId thread) => _live.TryRemove(thread, out _);

    public async ValueTask<CompactionContext?> GetCurrentAsync(ThreadId threadId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (runtime.Current is not { } host || !_live.TryGetValue(threadId, out var live)) return null;
        var usage = await host.RuntimeService.GetUsageStateAsync(live.Session.NativeSessionId.Value, ct);
        if (usage.CoordinatorTransitionInProgress || usage.IsRetiring || usage.IsTerminated ||
            usage.RuntimeInstanceId != live.Target.RuntimeInstanceId || usage.AttachmentGeneration != live.Target.AttachmentGeneration ||
            !_live.TryGetValue(threadId, out var current) || current != live) return null;
        var observation = usage.Observation;
        return new(live.Session, observation?.Sequence ?? 0, observation?.Window?.CurrentTokens,
            observation?.Window?.TokenLimit, AuthorityTerm: live.Term);
    }

    // C08b cannot prove exclusive ownership of a speculative copy.
    public ValueTask<bool> IsUnusedAsync(PreparedCompactionHandle copy, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(false);
    }
}
