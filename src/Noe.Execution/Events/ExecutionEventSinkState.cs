using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

internal enum BlockChannel
{
    Text,
    Reasoning,
}

internal sealed class ThreadState(ThreadId threadId)
{
    // 1 reference owned by ExecutionEventSink._threads while not evicted; callers add a ref while holding/waiting on Gate.
    private int _refs = 1;

    public ThreadId ThreadId { get; } = threadId;
    public TopicKey Topic { get; } = ExecutionStreamKinds.ThreadTopic(threadId);
    public SemaphoreSlim Gate { get; } = new(1, 1);
    public Dictionary<RunId, RunState> Runs { get; } = [];
    public DateTimeOffset? LastStatusAt { get; set; }
    public long NextBlockIndex { get; set; }
    public bool Removed { get; set; }

    public RunState? GetRun(RunId runId) => Runs.GetValueOrDefault(runId);

    public RunState AddRun(RunId runId, OwnerEpoch epoch)
    {
        var run = new RunState(ThreadId, runId, epoch);
        Runs[runId] = run;
        return run;
    }

    public bool TryAddRef()
    {
        int current = Volatile.Read(ref _refs);
        while (current > 0)
        {
            int observed = Interlocked.CompareExchange(ref _refs, current + 1, current);
            if (observed == current)
                return true;
            current = observed;
        }
        return false;
    }

    public void ReleaseRef()
    {
        if (Interlocked.Decrement(ref _refs) == 0)
            Gate.Dispose();
    }
}

internal sealed class BlockState
{
    public MarkdownBlockSplitter Splitter { get; } = new();
    public long? OpenIndex { get; set; }
    public DateTimeOffset? BufferedSince { get; set; }
}

[Flags]
internal enum ProcessingStages
{
    None = 0,
    Built = 1 << 0,
    AttemptFinished = 1 << 1,
    FactRecorded = 1 << 2,
    EffectsPrepared = 1 << 3,
    Journaled = 1 << 4,
    Published = 1 << 5,
    EffectsPlanned = 1 << 6,
}

internal sealed class PendingEvent(
    RunAttemptId? attemptId,
    long sequence,
    long ingestSeq,
    DateTimeOffset occurredAt,
    ExecutionPendingTerminalState? terminal,
    List<StreamAppend> pendingAppends,
    IReadOnlyList<OutboxEffectRequest> plannedEffects)
{
    public RunAttemptId? AttemptId { get; } = attemptId;
    public long Sequence { get; } = sequence;
    public long IngestSeq { get; } = ingestSeq;
    public DateTimeOffset OccurredAt { get; } = occurredAt;
    public ExecutionPendingTerminalState? Terminal { get; } = terminal;
    public ProcessingStages Completed { get; set; }
    public List<StreamAppend> PendingAppends { get; } = pendingAppends;
    public int NextAppendIndex { get; set; }
    public IReadOnlyList<OutboxEffectRequest> PlannedEffects { get; set; } = plannedEffects;
    public int NextEffectIndex { get; set; }
    public ProviderSession? Session { get; set; }
    public ProviderEvent? Event { get; set; }
}

internal sealed class RunState(ThreadId threadId, RunId runId, OwnerEpoch ownerEpoch)
{
    private readonly BlockState _text = new();
    private readonly BlockState _reasoning = new();

    public ThreadId ThreadId { get; } = threadId;
    public RunId RunId { get; } = runId;
    public OwnerEpoch OwnerEpoch { get; } = ownerEpoch;
    public long LastSequence { get; set; } = -1;
    public long LastIngestSeq { get; set; }
    public DateTimeOffset LastActivityAt { get; set; }
    public RunAttemptRecord? Attempt { get; set; }
    public PendingEvent? Pending { get; set; }
    public bool Terminal { get; set; }
    public TokenUsage Usage { get; set; }
    public int ToolCalls { get; set; }
    public int Compactions { get; set; }
    public long TextChars { get; set; }
    public long ReasoningChars { get; set; }
    public List<CompletedBlock> Scratch { get; } = [];
    public List<JournalFrameDraft> Unwritten { get; } = [];

    public BlockState Channel(BlockChannel channel) => channel == BlockChannel.Text ? _text : _reasoning;
}
