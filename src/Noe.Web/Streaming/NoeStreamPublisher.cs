using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>
/// Producer side of the streaming engine: appends UI stream entries to <see cref="IEventStream"/> with the payloads
/// <see cref="NoeSseFrameWriter"/> renders, and owns the two coalescers so hot data is coalesced ONCE before it reaches
/// <c>stream_events</c> (never per connection):
/// <list type="bullet">
/// <item><see cref="AppendDelta"/> → <see cref="TailDeltaCoalescer"/> → one <c>token.delta</c> entry per 30–60 ms window;</item>
/// <item><see cref="UpdateSwarm"/> → <see cref="BadgeSignalCoalescer"/> → one <c>swarm.status</c> entry per 250–1000 ms.</item>
/// </list>
/// <see cref="FinalizeBlockAsync"/> and <see cref="CompleteTurnAsync"/> flush the tail first, so the last delta always
/// precedes the immutable block in the stream.
/// </summary>
public sealed class NoeStreamPublisher : IAsyncDisposable
{
    private const int MaxTrackedThreads = 16_384;

    private readonly IEventStream _events;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly TailDeltaCoalescer _tail;
    private readonly BadgeSignalCoalescer _badges;
    private readonly ConcurrentDictionary<string, ThreadScope> _scopes = new(StringComparer.Ordinal);
    private readonly CancellationTokenSource _shutdown = new();

    public NoeStreamPublisher(
        IEventStream events,
        IOptions<NoeWebStreamingOptions> options,
        TimeProvider timeProvider,
        ILogger<NoeStreamPublisher> logger)
    {
        _events = events;
        _time = timeProvider;
        _logger = logger;
        NoeWebStreamingOptions o = options.Value;
        _tail = new TailDeltaCoalescer(PublishTailAsync, o.TailWindow, timeProvider, logger);
        _badges = new BadgeSignalCoalescer(PublishBadgesAsync, o.BadgeWindow, timeProvider, logger);
    }

    public TailDeltaCoalescer Tail => _tail;
    public BadgeSignalCoalescer Badges => _badges;

    /// <summary>Cancelled when the publisher shuts down (background demo work stops with it).</summary>
    public CancellationToken ShutdownToken => _shutdown.Token;

    /// <summary>Appends one entry; <paramref name="topic"/> defaults to the thread, else project, else workspace topic.</summary>
    public ValueTask<long> PublishAsync<T>(
        string kind,
        T payload,
        JsonTypeInfo<T> typeInfo,
        WorkspaceId workspaceId,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        TopicKey? topic = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return PublishJsonAsync(kind, JsonSerializer.Serialize(payload, typeInfo), workspaceId, projectId, threadId, topic, ct);
    }

    /// <summary>Appends one entry whose payload is already JSON (an object).</summary>
    public ValueTask<long> PublishJsonAsync(
        string kind,
        string payloadJson,
        WorkspaceId workspaceId,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        TopicKey? topic = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(kind);
        ArgumentException.ThrowIfNullOrEmpty(payloadJson);
        TopicKey effectiveTopic = topic
            ?? (threadId is { } t ? NoeTopics.Thread(t) : projectId is { } p ? NoeTopics.Project(p) : NoeTopics.Workspace(workspaceId));
        var append = new StreamAppend(effectiveTopic, workspaceId, kind, payloadJson, _time.GetUtcNow(), projectId, threadId);
        return _events.AppendAsync(append, ct);
    }

    /// <summary>Buffers a hot token delta for a focused thread (published as coalesced <c>token.delta</c> entries).</summary>
    public void AppendDelta(WorkspaceId workspaceId, ProjectId? projectId, ThreadId threadId, string? blockId, string text)
    {
        Track(threadId, workspaceId, projectId);
        _tail.Add(threadId.Value, blockId, text);
    }

    /// <summary>Flushes the block's tail, then appends <c>block.final</c> (rendered once, immutable afterwards).</summary>
    public async ValueTask<long> FinalizeBlockAsync(
        WorkspaceId workspaceId,
        ProjectId? projectId,
        ThreadId threadId,
        string blockId,
        string markdown,
        CancellationToken ct = default)
    {
        Track(threadId, workspaceId, projectId);
        await _tail.FlushAsync(threadId.Value, blockId, TailFlushReason.BlockFinal, ct).ConfigureAwait(false);
        return await PublishAsync(
            NoeStreamKinds.BlockFinal,
            new BlockFinalPayload(threadId.Value, blockId, markdown),
            NoeStreamingJsonContext.Default.BlockFinalPayload,
            workspaceId, projectId, threadId, ct: ct).ConfigureAwait(false);
    }

    /// <summary>Flushes every tail of the thread, then appends <c>turn.completed</c> or <c>turn.failed</c>.</summary>
    public async ValueTask<long> CompleteTurnAsync(
        WorkspaceId workspaceId,
        ProjectId? projectId,
        ThreadId threadId,
        bool failed = false,
        string? error = null,
        CancellationToken ct = default)
    {
        await _tail.FlushThreadAsync(threadId.Value, failed ? TailFlushReason.TurnFailed : TailFlushReason.TurnCompleted, ct).ConfigureAwait(false);
        return await PublishAsync(
            failed ? NoeStreamKinds.TurnFailed : NoeStreamKinds.TurnCompleted,
            new TurnPayload(threadId.Value, null, error),
            NoeStreamingJsonContext.Default.TurnPayload,
            workspaceId, projectId, threadId, ct: ct).ConfigureAwait(false);
    }

    /// <summary>Records a swarm's latest counters (published as a coalesced <c>swarm.status</c> on the workspace topic).</summary>
    public void UpdateSwarm(WorkspaceId workspaceId, ProjectId? projectId, ThreadId parentThreadId, SwarmBadge badge)
    {
        Track(parentThreadId, workspaceId, projectId);
        _badges.Update(parentThreadId.Value, badge);
    }

    public async ValueTask DisposeAsync()
    {
        if (_shutdown.IsCancellationRequested)
            return;

        await _shutdown.CancelAsync().ConfigureAwait(false);
        await _tail.DisposeAsync().ConfigureAwait(false);
        await _badges.DisposeAsync().ConfigureAwait(false);
        _shutdown.Dispose();
    }

    private void Track(ThreadId threadId, WorkspaceId workspaceId, ProjectId? projectId)
    {
        if (_scopes.Count >= MaxTrackedThreads && !_scopes.ContainsKey(threadId.Value))
            _scopes.Clear(); // coarse bound; scopes are re-learned on the next delta

        _scopes[threadId.Value] = new ThreadScope(workspaceId, projectId);
    }

    private async ValueTask PublishTailAsync(TailDeltaFlush flush, CancellationToken ct)
    {
        if (!_scopes.TryGetValue(flush.ThreadId, out ThreadScope? scope) || !ThreadId.TryParse(flush.ThreadId, out var threadId))
        {
            _logger.LogDebug("Dropping tail flush for unknown thread {ThreadId}.", flush.ThreadId);
            return;
        }

        await PublishAsync(NoeStreamKinds.TokenDelta, flush.ToPayload(), NoeStreamingJsonContext.Default.TokenDeltaPayload,
            scope.WorkspaceId, scope.ProjectId, threadId, ct: ct).ConfigureAwait(false);
    }

    private async ValueTask PublishBadgesAsync(BadgeSignalFlush flush, CancellationToken ct)
    {
        foreach (var group in flush.Swarm.GroupBy(p => _scopes.TryGetValue(p.Key, out ThreadScope? s) ? s.WorkspaceId : (WorkspaceId?)null))
        {
            if (group.Key is not { } workspaceId)
                continue;

            var swarm = group.ToDictionary(static p => p.Key, static p => p.Value, StringComparer.Ordinal);
            await PublishAsync(NoeStreamKinds.SwarmStatus, new SwarmStatusPayload(swarm), NoeStreamingJsonContext.Default.SwarmStatusPayload,
                workspaceId, ct: ct).ConfigureAwait(false);
        }
    }

    private sealed record ThreadScope(WorkspaceId WorkspaceId, ProjectId? ProjectId);
}
