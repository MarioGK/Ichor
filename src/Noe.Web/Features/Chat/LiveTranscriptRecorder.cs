using System.Collections.Concurrent;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Projections.Live;

internal sealed class LiveTranscriptRecorder : IDisposable, IAsyncDisposable
{
    private const int FlushCharThreshold = 4 * 1024;
    private static readonly TimeSpan FlushInterval = TimeSpan.FromMilliseconds(200);
    private const long IdleBufferEvictMs = 60_000;

    private readonly SqliteLiveWorkspaceStore _store;
    private readonly IServiceProvider _services;
    private readonly LiveWorkboardStore _board;

    // Keep the initial row, deltas and final block ordered without an unbounded per-thread lock cache.
    private readonly SemaphoreSlim[] _gates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly ConcurrentDictionary<string, StreamBuffer> _active = new(StringComparer.Ordinal);
    private readonly Timer _flushTimer;
    private readonly CancellationTokenSource _disposeCts = new();
    private readonly Lock _flushTaskLock = new();
    private Task _activeFlushTask = Task.CompletedTask;
    private bool _flushing;
    private int _timerArmed;
    private int _disposed;

    public LiveTranscriptRecorder(SqliteLiveWorkspaceStore store, IServiceProvider services, LiveWorkboardStore board)
    {
        _store = store;
        _services = services;
        _board = board;
        _flushTimer = new Timer(static state => ((LiveTranscriptRecorder)state!).OnFlushTimer(), this,
            Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    internal SemaphoreSlim Gate(string threadId) => _gates[(uint)threadId.GetHashCode() % _gates.Length];

    internal string? TryGetPending(string blockId) =>
        _active.TryGetValue(blockId, out var buf) ? buf.CopyPending() : null;

    private static string BlockIdFor(string threadId, string messageId) =>
        "blk-" + Sha256Digest.Compute(threadId + "\n" + messageId).Value;

    internal async Task AnnounceTurnAsync(string threadId, CancellationToken ct = default)
    {
        if (_services.GetService<NoeStreamPublisher>() is { } stream && _store.Read(db => db.Thread(threadId)) is { } thread)
            await StatusAsync(stream, thread, ThreadStatus.Working.ToString().ToLowerInvariant(), ct).ConfigureAwait(false);
    }

    public async Task AppendAssistantDeltaAsync(string threadId, string messageId, string delta, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(messageId);
        delta ??= string.Empty;
        string block = BlockIdFor(threadId, messageId);
        var gate = Gate(threadId);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (Volatile.Read(ref _disposed) == 0 && _active.TryGetValue(block, out var existing))
            {
                long nowTicks = Environment.TickCount64;
                Volatile.Write(ref existing.LastActivityTicks, nowTicks);
                int pendingLength;
                if (delta.Length > 0)
                {
                    pendingLength = existing.Append(delta);
                    Volatile.Write(ref existing.HasPending, 1);
                }
                else
                {
                    pendingLength = existing.PendingLength;
                }

                // Publish realtime token delta immediately so the UI stays instant.
                if (_services.GetService<NoeStreamPublisher>() is { } liveStream)
                {
                    try
                    {
                        await liveStream.AppendDeltaAsync(existing.Thread.Workspace, existing.Thread.Project,
                            existing.Thread.Id, block, delta, liveStream.ShutdownToken).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (ex is not OutOfMemoryException)
                    {
                        _services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(
                            ex, "Unable to stream delta for block {BlockId}", block);
                    }
                }

                if (Volatile.Read(ref _disposed) != 0)
                {
                    FlushBufferLocked(existing);
                    _active.TryRemove(block, out _);
                }
                else if (pendingLength >= FlushCharThreshold
                    || (pendingLength > 0 && nowTicks - existing.LastFlushTicks >= (long)FlushInterval.TotalMilliseconds))
                {
                    FlushBufferLocked(existing);
                }
                else if (pendingLength > 0)
                {
                    ArmFlushTimer();
                }
                return;
            }

            // If disposal already began, flush any leftover buffer for this block and bypass buffering.
            if (Volatile.Read(ref _disposed) != 0 && _active.TryRemove(block, out var stale))
                FlushBufferLocked(stale);

            // First delta (or re-attach after idle eviction, or post-dispose direct write): write once in SQLite.
            var result = _store.Write(db =>
            {
                LiveThread t = db.Thread(threadId) ?? throw new KeyNotFoundException();
                // Check ownership inside the same BEGIN IMMEDIATE as the transcript write.
                if (t.Holder is not null) return default;
                long now = _store.Now;
                bool fresh = db.Execute("""
                    INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,'assistant','Assistant',$3,'assistant','streaming',$4,$4) ON CONFLICT(message_id) DO NOTHING
                    """, block, threadId, t.Workspace.Value, delta, now) == 1;
                bool changed = fresh || db.Execute("""
                    UPDATE app_messages SET markdown=markdown||$1,updated_at_ms=$2
                    WHERE message_id=$0 AND status='streaming'
                    """, block, delta, now) == 1;
                if (changed && fresh)
                {
                    db.Execute("UPDATE app_threads SET status=$1,updated_at_ms=$2 WHERE thread_id=$0",
                        threadId, ThreadStatus.Working.ToString(), now);
                    db.Execute("UPDATE app_projects SET updated_at_ms=$2 WHERE project_id=$0 AND workspace_id=$1",
                        t.Project.Value, t.Workspace.Value, now);
                    db.Audit(t.Workspace, null, "Assistant", "assistant.started", threadId, now);
                }
                long seq = fresh ? db.Number("SELECT seq FROM app_messages WHERE message_id=$0", block) : 0;
                return (Thread: t, Now: now, Seq: seq, Fresh: fresh, Changed: changed);
            });

            if (!result.Changed) return;

            if (Volatile.Read(ref _disposed) == 0)
            {
                long ticks = Environment.TickCount64;
                _active[block] = new StreamBuffer(threadId, block, result.Thread, ticks);
            }

            if (_services.GetService<NoeStreamPublisher>() is not { } stream) return;
            var thread = result.Thread;
            var shutdown = stream.ShutdownToken;
            try
            {
                if (result.Fresh)
                {
                    await PublishMessageAsync(stream, thread, new(threadId, block, result.Seq, "assistant", "Assistant", null,
                        DateTimeOffset.FromUnixTimeMilliseconds(result.Now), thread.Slug, IsStreaming: true, AccentHex: thread.Accent), shutdown).ConfigureAwait(false);
                }
                await stream.AppendDeltaAsync(thread.Workspace, thread.Project, thread.Id, block, delta, shutdown).ConfigureAwait(false);
                if (result.Fresh)
                    await StatusAsync(stream, thread, ThreadStatus.Working.ToString().ToLowerInvariant(), shutdown).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                _services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(ex, "Unable to stream committed block {BlockId}", block);
            }
        }
        finally { gate.Release(); }
    }

    internal Task<CommittedWorker?> CompleteAssistantMessageAsync(string threadId, string messageId, string? markdown = null, CancellationToken ct = default) =>
        RecordFinalAsync(threadId, messageId, markdown, "assistant", "Assistant", ct, turn: messageId);

    /// <summary>Cut an unfinished answer back to its journaled part and show viewers the shorter text.</summary>
    public async Task RewindAssistantMessageAsync(string threadId, string messageId, int length, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(length);
        string block = BlockIdFor(threadId, messageId);
        var gate = Gate(threadId);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _active.TryGetValue(block, out var ownBuffer);
            string? pendingOwn = ownBuffer?.CopyPending();
            long nowTicks = Environment.TickCount64;

            var cut = _store.Write<(LiveThread Thread, string Text, long Seq, long Created)?>(db =>
            {
                if (db.Thread(threadId) is not { Holder: null } thread) return null;
                var row = db.Query("""
                    SELECT markdown,seq,created_at_ms FROM app_messages WHERE message_id=$0 AND thread_id=$1 AND status='streaming'
                    """, r => (Text: r.GetString(0), Seq: r.GetInt64(1), Created: r.GetInt64(2)), block, threadId).SingleOrDefault();
                if (row.Text is null) return null;
                string current = pendingOwn is null ? row.Text : row.Text + pendingOwn;
                if (current.Length <= length) return null;
                var text = current[..length];
                db.Execute("UPDATE app_messages SET markdown=$1,updated_at_ms=$2 WHERE message_id=$0", block, text, _store.Now);
                return (thread, text, row.Seq, row.Created);
            });
            if (cut is not { } kept) return;
            if (ownBuffer is not null)
            {
                ownBuffer.ClearPending();
                Volatile.Write(ref ownBuffer.HasPending, 0);
                ownBuffer.LastFlushTicks = nowTicks;
                Volatile.Write(ref ownBuffer.LastActivityTicks, nowTicks);
            }
            if (_services.GetService<NoeStreamPublisher>() is not { } stream) return;
            var (t, markdown, seq, created) = kept;
            try
            {
                // Deltas that are still buffered belong to the text that was just removed.
                await stream.Tail.FlushAsync(threadId, block, ct: stream.ShutdownToken).ConfigureAwait(false);
                await PublishMessageAsync(stream, t, new(threadId, block, seq, "assistant", "Assistant", markdown,
                    DateTimeOffset.FromUnixTimeMilliseconds(created), t.Slug, IsStreaming: true, AccentHex: t.Accent), stream.ShutdownToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                _services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(ex, "Unable to stream rewind for block {BlockId}", block);
            }
        }
        finally { gate.Release(); }
    }

    internal Task<CommittedWorker?> RecordToolAsync(string threadId, string toolName, string summary, CancellationToken ct = default) =>
        RecordFinalAsync(threadId, LiveWorkspaceMutator.Id("tool"), summary, "tool", toolName, ct);

    internal Task<CommittedWorker?> RecordCommandAsync(string threadId, string? command, string? outcome, CancellationToken ct = default) =>
        RecordFinalAsync(threadId, LiveWorkspaceMutator.Id("command"), command is null ? outcome : Fenced(command), "command", "Shell", ct);

    private static string Fenced(string command)
    {
        string fence = "```";
        while (command.Contains(fence, StringComparison.Ordinal)) fence += "`";
        return $"{fence}sh\n{(command.Length > MaxShownCommand ? command[..MaxShownCommand] + "\n…" : command).Trim()}\n{fence}";
    }

    internal Task<CommittedWorker?> RecordErrorAsync(string threadId, string error, CancellationToken ct = default, string? turn = null) =>
        RecordFinalAsync(threadId, LiveWorkspaceMutator.Id("error"), error, "error", "Noe", ct, turn);

    internal Task<CommittedWorker?> RecordCancellationAsync(string threadId, string messageId, bool unread, CancellationToken ct = default) =>
        RecordFinalAsync(threadId, "cancelled-" + messageId, unread
            ? "Turn cancelled before it read your last message. Send a message to continue from there." : "Turn cancelled.", "cancelled", "Noe", ct, turn: messageId);

    internal Task NoticeAsync(string threadId, string notice, CancellationToken ct) =>
        RecordFinalAsync(threadId, LiveWorkspaceMutator.Id("notice"), notice, "notice", "Noe", ct);

    internal void FlushAndClearThreadLocked(string threadId)
    {
        foreach (var buf in _active.Values)
        {
            if (buf.ThreadId != threadId) continue;
            FlushBufferLocked(buf);
            _active.TryRemove(buf.BlockId, out _);
        }
    }

    internal static async ValueTask PublishMessageAsync(NoeStreamPublisher stream, LiveThread t, MessageCreatedPayload payload, CancellationToken ct, UserId? onlyUser = null)
    {
        await stream.PublishAsync(NoeStreamKinds.MessageCreated, payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
            t.Workspace, t.Project, t.Id, onlyUser is { } user ? NoeTopics.User(user) : null, ct).ConfigureAwait(false);
    }

    internal static async ValueTask StatusAsync(NoeStreamPublisher stream, LiveThread t, string status, CancellationToken ct)
    {
        var payload = new SwarmStatusPayload(ThreadId: t.Id.Value, Status: status);
        await stream.PublishAsync("thread.status", payload, NoeStreamingJsonContext.Default.SwarmStatusPayload, t.Workspace, t.Project, t.Id, ct: ct).ConfigureAwait(false);
    }

    /// <summary>A command can be a whole script. The server keeps its full text.</summary>
    private const int MaxShownCommand = 4_000;

    internal sealed record CommittedWorker(WorkspaceId Workspace, List<LiveWorkboardStore.Change> Changes);

    /// <summary>The checklist line for a tool event. Finished tools keep the line of the step they belong to.</summary>
    internal static string? Activity(string tool, string? summary) => summary is "Completed" or "Failed" ? null : tool switch
    {
        "read_file" => "Reading files",
        "list_files" => "Browsing the project",
        "search" => "Searching the code",
        "write_file" or "edit_file" => "Editing files",
        "search_tool" or "explain_tool" or "execute_tool" => "Using Noe tools",
        "Shell" => summary?.StartsWith("```", StringComparison.Ordinal) == true ? "Running a command" : null,
        "Noe" => "Thinking",
        _ => $"Running {tool}"
    };

    private string OnServer(string activity, ThreadId thread) =>
        _services.GetService<IThreadServers>()?.ServerOf(thread) is { } server ? $"{activity} on {server}" : activity;

    private async Task<CommittedWorker?> RecordFinalAsync(string threadId, string messageId, string? content, string kind, string author, CancellationToken ct,
        string? turn = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(messageId);
        string block = BlockIdFor(threadId, messageId);
        string role = kind == "assistant" ? "assistant" : "system";
        // One step of a running turn. The turn goes on after it.
        bool step = kind is "tool" or "command";
        var gate = Gate(threadId);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _active.TryGetValue(block, out var ownBuffer);
            bool terminateAll = kind is "error" or "cancelled";
            List<StreamBuffer>? otherThreadBuffers = null;
            List<(StreamBuffer Buffer, string Chunk)>? otherDirtyBuffers = null;
            foreach (var buf in _active.Values)
            {
                if (buf.ThreadId != threadId || buf.BlockId == block) continue;
                if (terminateAll)
                    (otherThreadBuffers ??= []).Add(buf);
                if (buf.CopyPending() is { } chunk)
                    (otherDirtyBuffers ??= []).Add((buf, chunk));
            }

            string? pendingOwn = ownBuffer?.CopyPending();
            long nowTicks = Environment.TickCount64;
            var dispatcher = kind is "assistant" or "error" or "cancelled" ? _services.GetService<INoeLiveChatDispatcher>() : null;

            var result = _store.Write(db =>
            {
                LiveThread t = db.Thread(threadId) ?? throw new KeyNotFoundException();
                // Check ownership inside the same BEGIN IMMEDIATE as the transcript write.
                if (t.Holder is not null) return default;
                long now = _store.Now;

                if (otherDirtyBuffers is not null)
                {
                    foreach (var (buf, chunk) in otherDirtyBuffers)
                    {
                        db.Execute("""
                            UPDATE app_messages SET markdown=markdown||$1,updated_at_ms=$2
                            WHERE message_id=$0 AND status='streaming'
                            """, buf.BlockId, chunk, now);
                    }
                }

                bool fresh = db.Execute("""
                    INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'',$5,'streaming',$6,$6) ON CONFLICT(message_id) DO NOTHING
                    """, block, threadId, t.Workspace.Value, role, author, kind, now) == 1;
                bool changed = db.Execute("""
                    UPDATE app_messages SET markdown=CASE WHEN $1 IS NOT NULL THEN $1 WHEN $2 IS NOT NULL THEN markdown||$2 ELSE markdown END,
                        status='complete',updated_at_ms=$3
                    WHERE message_id=$0 AND status='streaming'
                    """, block, content, pendingOwn, now) == 1;
                // A message that arrived during this turn already waits in the outbox. The thread is still busy with it.
                var status = step ? t.Status
                    : turn is not null && LiveWorkRecoveryService.HasOtherTurn(db, threadId, turn) ? ThreadStatus.Working
                    : kind == "error" ? ThreadStatus.Failed : ThreadStatus.Idle;
                if (changed)
                {
                    db.Execute("UPDATE app_threads SET status=$1,updated_at_ms=$2 WHERE thread_id=$0", threadId, status.ToString(), now);
                    db.Execute("UPDATE app_projects SET updated_at_ms=$2 WHERE project_id=$0 AND workspace_id=$1",
                        t.Project.Value, t.Workspace.Value, now);
                    if (kind == "command") db.Audit(t.Workspace, null, author, "shell.command", threadId, now, content ?? "");
                    else db.Audit(t.Workspace, null, author, kind + ".completed", threadId, now);
                }
                var interrupted = !terminateAll ? [] : db.Query("""
                    SELECT message_id,markdown FROM app_messages WHERE thread_id=$0 AND status='streaming'
                    """, r => (Id: r.GetString(0), Text: r.GetString(1)), threadId);
                if (interrupted.Count > 0)
                    db.Execute("UPDATE app_messages SET status='failed',updated_at_ms=$1 WHERE thread_id=$0 AND status='streaming'", threadId, now);
                long seq = fresh ? db.Number("SELECT seq FROM app_messages WHERE message_id=$0", block) : 0;
                string? full = content ?? db.Text("SELECT markdown FROM app_messages WHERE message_id=$0", block);
                var workerResult = changed && (kind is "assistant" or "error" or "cancelled") && full is not null
                    ? LiveWorkerHandoff.RecordResult(db, t, block, full, kind switch
                    {
                        "assistant" => "finished",
                        "cancelled" => "was cancelled",
                        _ => "failed"
                    }, now)
                    : null;
                if (changed && turn is not null && full is not null)
                {
                    LivePeerBots.RecordOutcome(db, t, turn, kind, full, now);
                    LiveRoutineRuns.RecordOutcome(db, turn, kind, full, now);
                }
                CommittedWorker? committedWorker = null;
                if (changed && (t.Kind is ThreadKind.Specialist or ThreadKind.Subagent) &&
                    (kind is "assistant" or "error" or "cancelled"))
                {
                    var changes = _board.CompleteWorker(db, t.Workspace, t.Project, t.Id, kind != "assistant", full,
                        cancelled: kind == "cancelled");
                    if (changes.Count > 0) committedWorker = new(t.Workspace, changes);
                }
                else if (changed && step && (t.Kind is ThreadKind.Specialist or ThreadKind.Subagent) &&
                    Activity(author, content) is { } activity &&
                    LiveWorkboardStore.RecordActivity(db, t, OnServer(activity, t.Id), now) is { } active)
                    committedWorker = new(t.Workspace, [new(active)]);
                // A message that could not start must not touch the steps of the turn that runs meanwhile.
                else if (changed && t.Kind == ThreadKind.Bot && (kind is "assistant" or "error" or "cancelled") &&
                    dispatcher?.HasActiveRun(t.Workspace, t.Id) != true &&
                    LiveWorkboardStore.ReopenOwnSteps(db, t.Workspace, t.Id, now) is { Count: > 0 } reopened)
                    committedWorker = new(t.Workspace, reopened);
                return (t, now, seq, full, status, fresh, changed, interrupted, workerResult, committedWorker);
            });

            if (ownBuffer is not null)
            {
                ownBuffer.ClearPending();
                Volatile.Write(ref ownBuffer.HasPending, 0);
                ownBuffer.LastFlushTicks = nowTicks;
                _active.TryRemove(block, out _);
            }

            if (otherDirtyBuffers is not null)
            {
                foreach (var (buf, _) in otherDirtyBuffers)
                {
                    buf.ClearPending();
                    Volatile.Write(ref buf.HasPending, 0);
                    buf.LastFlushTicks = nowTicks;
                }
            }

            if (otherThreadBuffers is not null)
            {
                foreach (var buf in otherThreadBuffers)
                    _active.TryRemove(buf.BlockId, out _);
            }

            if (result.changed && (result.workerResult is not null || result.t.Kind == ThreadKind.Bot))
            {
                _services.GetService<LiveWorkerResumeService>()?.Signal();
                // Another project's bot may be waiting for this answer in its running turn.
                _services.GetService<LiveWorkSignal>()?.Pulse();
            }
            if (!result.changed || _services.GetService<NoeStreamPublisher>() is not { } stream) return result.committedWorker;
            var thread = result.t;
            var shutdown = stream.ShutdownToken;
            try
            {
                foreach (var interrupted in result.interrupted)
                    await stream.FinalizeBlockAsync(thread.Workspace, thread.Project, thread.Id, interrupted.Id, interrupted.Text, shutdown).ConfigureAwait(false);
                if (result.fresh)
                    await PublishMessageAsync(stream, thread, new(threadId, block, result.seq,
                        role == "system" && kind is "tool" or "command" or "error" ? kind : role, author, result.full,
                        DateTimeOffset.FromUnixTimeMilliseconds(result.now), thread.Slug, IsStreaming: false, AccentHex: thread.Accent), shutdown).ConfigureAwait(false);
                else
                    await stream.FinalizeBlockAsync(thread.Workspace, thread.Project, thread.Id, block, result.full!, shutdown).ConfigureAwait(false);
                if (!step)
                    await stream.CompleteTurnAsync(thread.Workspace, thread.Project, thread.Id, kind is "error" or "cancelled", kind is "error" or "cancelled" ? content : null, shutdown).ConfigureAwait(false);
                if (result.workerResult is { } workerResult)
                {
                    var parent = workerResult.Parent;
                    await PublishMessageAsync(stream, parent, new(parent.Id.Value, workerResult.Block, workerResult.Sequence,
                        "system", "Noe", workerResult.Text, DateTimeOffset.FromUnixTimeMilliseconds(result.now),
                        parent.Slug, IsStreaming: false, AccentHex: parent.Accent), shutdown).ConfigureAwait(false);
                }
                if (!step)
                    await StatusAsync(stream, thread, result.status.ToString().ToLowerInvariant(), shutdown).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                _services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(ex, "Unable to stream committed block {BlockId}", block);
            }
            return result.committedWorker;
        }
        finally { gate.Release(); }
    }

    private void FlushBufferLocked(StreamBuffer buf)
    {
        if (buf.CopyPending() is not { } chunk)
        {
            Volatile.Write(ref buf.HasPending, 0);
            return;
        }

        bool stillStreaming = _store.Write(db =>
        {
            if (db.Text("SELECT takeover_by FROM app_threads WHERE thread_id=$0", buf.ThreadId) is not null)
                return false;
            return db.Execute("""
                UPDATE app_messages SET markdown=markdown||$1,updated_at_ms=$2
                WHERE message_id=$0 AND status='streaming'
                """, buf.BlockId, chunk, _store.Now) == 1;
        });

        buf.ClearPending();
        Volatile.Write(ref buf.HasPending, 0);
        buf.LastFlushTicks = Environment.TickCount64;
        if (!stillStreaming)
            _active.TryRemove(buf.BlockId, out _);
    }

    private void ArmFlushTimer()
    {
        if (Volatile.Read(ref _disposed) != 0) return;
        if (Interlocked.CompareExchange(ref _timerArmed, 1, 0) != 0) return;
        try
        {
            _flushTimer.Change(FlushInterval, Timeout.InfiniteTimeSpan);
        }
        catch (ObjectDisposedException)
        {
            Interlocked.Exchange(ref _timerArmed, 0);
        }
    }

    private void OnFlushTimer()
    {
        Interlocked.Exchange(ref _timerArmed, 0);
        lock (_flushTaskLock)
        {
            if (Volatile.Read(ref _disposed) != 0 || _flushing)
                return;
            _flushing = true;
            _activeFlushTask = Task.Run(FlushDirtyBuffersAsync);
        }
    }

    private async Task FlushDirtyBuffersAsync()
    {
        try
        {
            bool anyRemaining = false;
            long nowTicks = Environment.TickCount64;
            foreach (var buf in _active.Values)
            {
                if (Volatile.Read(ref _disposed) != 0) return;
                bool dirty = Volatile.Read(ref buf.HasPending) != 0;
                bool stale = !dirty && nowTicks - Volatile.Read(ref buf.LastActivityTicks) >= IdleBufferEvictMs;
                if (!dirty && !stale) continue;

                var gate = Gate(buf.ThreadId);
                try
                {
                    await gate.WaitAsync(_disposeCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                catch (ObjectDisposedException)
                {
                    return;
                }

                try
                {
                    if (!_active.TryGetValue(buf.BlockId, out var current) || !ReferenceEquals(current, buf))
                        continue;

                    long currentTicks = Environment.TickCount64;
                    int pendingLength = buf.PendingLength;
                    if (pendingLength > 0)
                    {
                        if (pendingLength >= FlushCharThreshold
                            || currentTicks - buf.LastFlushTicks >= (long)FlushInterval.TotalMilliseconds)
                        {
                            FlushBufferLocked(buf);
                        }
                        else
                        {
                            anyRemaining = true;
                        }
                    }
                    else if (currentTicks - buf.LastActivityTicks >= IdleBufferEvictMs)
                    {
                        _active.TryRemove(buf.BlockId, out _);
                    }
                }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    if (Volatile.Read(ref _disposed) == 0)
                    {
                        _services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(
                            ex, "Deferred transcript flush failed for block {BlockId}", buf.BlockId);
                    }
                }
                finally { gate.Release(); }
            }

            if (anyRemaining || HasAnyDirtyBuffer())
                ArmFlushTimer();
        }
        finally
        {
            lock (_flushTaskLock)
                _flushing = false;
            if (Volatile.Read(ref _disposed) == 0 && HasAnyDirtyBuffer())
                ArmFlushTimer();
        }
    }

    private bool HasAnyDirtyBuffer()
    {
        foreach (var buf in _active.Values)
        {
            if (Volatile.Read(ref buf.HasPending) != 0)
                return true;
        }
        return false;
    }

    public Task RecordUsageAsync(string threadId, string model, long inputTokens, long outputTokens, long cachedInputTokens = 0,
        decimal costUsd = 0, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (inputTokens < 0 || outputTokens < 0 || cachedInputTokens < 0 || costUsd < 0) throw new ArgumentOutOfRangeException(nameof(inputTokens));
        _store.Write(db =>
        {
            var t = db.Thread(threadId) ?? throw new KeyNotFoundException();
            db.Audit(t.Workspace, null, "Noe", "usage.recorded", threadId, _store.Now);
            return db.Execute("INSERT INTO app_usage VALUES($0,$1,$2,$3,$4,$5,$6,$7)",
                t.Workspace.Value, threadId, model, inputTokens, outputTokens, cachedInputTokens, (double)costUsd, _store.Now);
        });
        return Task.CompletedTask;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _disposeCts.Cancel();
        _flushTimer.Dispose();

        Task activeFlush;
        lock (_flushTaskLock)
            activeFlush = _activeFlushTask;
        try
        {
            activeFlush.Wait(TimeSpan.FromSeconds(5));
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { }

        foreach (var buf in _active.Values)
        {
            var gate = Gate(buf.ThreadId);
            if (!gate.Wait(TimeSpan.FromSeconds(5))) continue;
            try
            {
                if (_active.TryRemove(buf.BlockId, out var current) && current.PendingLength > 0)
                    FlushBufferLocked(current);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException) { }
            finally { gate.Release(); }
        }
        _active.Clear();
        _disposeCts.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        await _disposeCts.CancelAsync().ConfigureAwait(false);
        await _flushTimer.DisposeAsync().ConfigureAwait(false);

        Task activeFlush;
        lock (_flushTaskLock)
            activeFlush = _activeFlushTask;
        try
        {
            await activeFlush.ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { }

        foreach (var buf in _active.Values)
        {
            var gate = Gate(buf.ThreadId);
            if (!await gate.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false)) continue;
            try
            {
                if (_active.TryRemove(buf.BlockId, out var current) && current.PendingLength > 0)
                    FlushBufferLocked(current);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException) { }
            finally { gate.Release(); }
        }
        _active.Clear();
        _disposeCts.Dispose();
    }

    private sealed class StreamBuffer(string threadId, string blockId, LiveThread thread, long nowTicks)
    {
        private readonly Lock _pendingLock = new();
        private readonly StringBuilder _pending = new(256);

        public string ThreadId => threadId;
        public string BlockId => blockId;
        public LiveThread Thread => thread;
        public long LastFlushTicks = nowTicks;
        public long LastActivityTicks = nowTicks;
        public int HasPending;

        public int PendingLength
        {
            get
            {
                lock (_pendingLock)
                    return _pending.Length;
            }
        }

        public int Append(string delta)
        {
            lock (_pendingLock)
            {
                _pending.Append(delta);
                return _pending.Length;
            }
        }

        public string? CopyPending()
        {
            lock (_pendingLock)
                return _pending.Length == 0 ? null : _pending.ToString();
        }

        public void ClearPending()
        {
            lock (_pendingLock)
                _pending.Clear();
        }
    }
}
