using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using Noe.Compaction.Idle;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Background;

public sealed record ProjectBotCompactionOptions
{
    public int TurnThreshold { get; init; } = 24;
    public long? TokenThreshold { get; init; }
    public TimeSpan MinInterval { get; init; } = TimeSpan.FromMinutes(3);

    internal ProjectBotCompactionOptions Validate()
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(TurnThreshold);
        if (TokenThreshold is <= 0) throw new ArgumentOutOfRangeException(nameof(TokenThreshold));
        if (MinInterval < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(MinInterval));
        return this;
    }
}

/// <summary>SummaryMarkdown is the complete anchor, including the verbatim pinned block.</summary>
public sealed record CompactedBotSnapshot(
    string SummaryMarkdown,
    string PinnedMemoryMarkdown,
    DateTimeOffset CompactedAtUtc,
    int TurnsCompacted,
    int PreservedUncheckedCount);

/// <summary>Share one coordinator across sends. The host supplies turns since the last compaction
/// and can use the published anchor to seed the next Project Bot context.</summary>
public sealed class ProjectBotCompactionCoordinator(
    Func<WorkspaceId, ProjectId, CancellationToken, Task<string>> pinnedMemoryProvider,
    BackgroundCompactionService? background = null,
    IdleCompactionService? idle = null,
    ProjectBotCompactionOptions? options = null,
    TimeProvider? clock = null,
    ILogger<ProjectBotCompactionCoordinator>? logger = null)
{
    private readonly record struct BotKey(WorkspaceId Workspace, ProjectId Project, ThreadId Thread);

    private readonly ProjectBotCompactionOptions _options = (options ?? new()).Validate();
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly ConcurrentDictionary<BotKey, byte> _active = new();
    private readonly ConcurrentDictionary<BotKey, CompactedBotSnapshot> _anchors = new();
    private readonly ConcurrentDictionary<ProjectId, DateTimeOffset> _last = new();

    public event Action<WorkspaceId, ProjectId, ThreadId, CompactedBotSnapshot>? OnCompacted;

    public DateTimeOffset? GetLastCompactedAt(ProjectId projectId) =>
        _last.TryGetValue(projectId, out var time) ? time : null;

    public CompactedBotSnapshot? GetLastSnapshot(WorkspaceId workspaceId, ProjectId projectId, ThreadId threadId) =>
        _anchors.GetValueOrDefault(new(workspaceId, projectId, threadId));

    /// <summary>Call after a turn. Chat sends can discard completion. Await it off the send path
    /// to observe the anchor, or null for a skip, cancellation or failure.</summary>
    public bool TryTrigger(WorkspaceId workspaceId, ProjectId projectId, CompactionContext context,
        int turnsSinceCompaction, out Task<CompactedBotSnapshot?> completion, CancellationToken ct = default)
    {
        completion = Task.FromResult<CompactedBotSnapshot?>(null);
        var useIdle = idle != null && context.Session.Generation.Parity == HarnessParity.ClaudeCode;
        if (ct.IsCancellationRequested || (!useIdle && background == null) || turnsSinceCompaction < 0 ||
            (turnsSinceCompaction < _options.TurnThreshold &&
             !(_options.TokenThreshold is { } threshold && context.UsedContextTokens >= threshold)))
            return false;

        var key = new BotKey(workspaceId, projectId, context.Session.ThreadId);
        if (!_active.TryAdd(key, 0)) return false;
        if (_anchors.TryGetValue(key, out var anchor) && _clock.GetUtcNow() - anchor.CompactedAtUtc < _options.MinInterval)
        {
            _active.TryRemove(key, out _);
            return false;
        }

        // Even a synchronous memory read must run off the send path. Cancellation must still run finally.
        completion = Task.Run(() => CompactAsync(key, context.Session, turnsSinceCompaction, useIdle, ct));
        return true;
    }

    private async Task<CompactedBotSnapshot?> CompactAsync(BotKey key, ProviderSession session,
        int turns, bool useIdle, CancellationToken ct)
    {
        try
        {
            ct.ThrowIfCancellationRequested();
            var pinned = await pinnedMemoryProvider(key.Workspace, key.Project, ct);
            if (string.IsNullOrWhiteSpace(pinned)) return null;
            ct.ThrowIfCancellationRequested();

            string? summary = null;
            if (useIdle)
            {
                if (await idle!.TryCompactIdleAsync(key.Thread, ct) != IdleCompactionOutcome.Compacted)
                    return null;
            }
            else
            {
                var request = new CompactionRequest(CompactionMode.Native, CompactionTrigger.Threshold, null, null, null);
                var result = await background!.CompactAsync(session, request, ct);
                if (result.Kind != CompactionOutcomeKind.Compacted) return null;
                // Pi returns its summary in Reason. Other adapters put diagnostic status there.
                if (session.Generation.Parity == HarnessParity.Pi) summary = result.Reason;
            }

            // Re-read edits made while the provider worked. Once committed, even late cancellation
            // or an unavailable memory store must leave a usable anchor.
            var at = _clock.GetUtcNow();
            try
            {
                var latest = await pinnedMemoryProvider(key.Workspace, key.Project, CancellationToken.None);
                if (!string.IsNullOrWhiteSpace(latest)) pinned = latest;
            }
            catch (Exception ex)
            {
                logger?.LogWarning("Using pinned memory from before compaction after {Error}", ex.GetType().Name);
            }

            var markdown = string.IsNullOrWhiteSpace(summary) ? pinned : $"{summary}\n\n{pinned}";
            var snapshot = new CompactedBotSnapshot(markdown, pinned, at, turns, CountUnchecked(pinned));
            _anchors[key] = snapshot;
            _last.AddOrUpdate(key.Project, at, (_, previous) => previous > at ? previous : at);
            if (OnCompacted is { } handlers)
            {
                foreach (var handler in Delegate.EnumerateInvocationList(handlers))
                {
                    try { handler(key.Workspace, key.Project, key.Thread, snapshot); }
                    catch (Exception ex)
                    {
                        logger?.LogWarning("Project Bot compaction listener failed with {Error}", ex.GetType().Name);
                    }
                }
            }
            return snapshot;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return null; }
        catch (Exception ex)
        {
            logger?.LogWarning("Project Bot compaction failed for {Thread} with {Error}", key.Thread, ex.GetType().Name);
            return null;
        }
        finally
        {
            _active.TryRemove(key, out _);
        }
    }

    private static int CountUnchecked(string markdown)
    {
        var count = 0;
        foreach (var line in markdown.AsSpan().EnumerateLines())
        {
            var item = line.TrimStart();
            if (item is ['-' or '*' or '+', ' ', '[', ' ', ']', ..] &&
                (item.Length == 5 || char.IsWhiteSpace(item[5]))) count++;
        }
        return count;
    }
}
