using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Primitives;
using Noe.Web.Streaming;
using Noe.Web.Sse;

namespace Noe.Web.Projections.Live;

internal sealed class LiveTranscriptRecorder(SqliteLiveWorkspaceStore store, IServiceProvider services) : INoeLiveTranscriptRecorder
{
    // Keep the initial row, deltas and final block ordered without an unbounded per-thread lock cache.
    private readonly SemaphoreSlim[] _gates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    internal SemaphoreSlim Gate(string threadId) => _gates[(uint)threadId.GetHashCode() % _gates.Length];

    public Task AppendAssistantDeltaAsync(string threadId, string messageId, string delta, CancellationToken ct = default) =>
        RecordAsync(threadId, messageId, delta, "assistant", "Assistant", false, ct);

    public Task CompleteAssistantMessageAsync(string threadId, string messageId, string? markdown = null, CancellationToken ct = default) =>
        RecordAsync(threadId, messageId, markdown, "assistant", "Assistant", true, ct);

    public Task RecordToolAsync(string threadId, string toolName, string summary, CancellationToken ct = default) =>
        RecordAsync(threadId, LiveWorkspaceMutator.Id("tool"), summary, "tool", toolName, true, ct);

    public Task RecordErrorAsync(string threadId, string error, CancellationToken ct = default) =>
        RecordAsync(threadId, LiveWorkspaceMutator.Id("error"), error, "error", "Noe", true, ct);

    internal Task NoticeAsync(string threadId, string notice, CancellationToken ct) =>
        RecordAsync(threadId, LiveWorkspaceMutator.Id("notice"), notice, "notice", "Noe", true, ct);

    internal static async ValueTask PublishMessageAsync(NoeStreamPublisher stream, LiveThread t, MessageCreatedPayload payload, CancellationToken ct, UserId? onlyUser = null)
    {
        await stream.PublishAsync(NoeStreamKinds.MessageCreated, payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
            t.Workspace, t.Project, t.Id, onlyUser is { } user ? NoeTopics.User(user) : null, ct);
        await stream.PublishAsync("message.append", payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
            t.Workspace, t.Project, t.Id, onlyUser is { } recipient ? NoeTopics.User(recipient) : null, ct);
    }

    internal static async ValueTask StatusAsync(NoeStreamPublisher stream, LiveThread t, string status, CancellationToken ct)
    {
        var payload = new SwarmStatusPayload(ThreadId: t.Id.Value, Status: status);
        await stream.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload, t.Workspace, t.Project, t.Id, ct: ct);
        await stream.PublishAsync("thread.status", payload, NoeStreamingJsonContext.Default.SwarmStatusPayload, t.Workspace, t.Project, t.Id, ct: ct);
    }

    private async Task RecordAsync(string threadId, string messageId, string? content, string kind, string author, bool final, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(messageId);
        string block = "blk-" + Sha256Digest.Compute(threadId + "\n" + messageId).Value;
        string role = kind == "assistant" ? "assistant" : "system";
        var gate = Gate(threadId);
        await gate.WaitAsync(ct);
        try
        {
            var result = store.Write(db =>
            {
                LiveThread t = db.Thread(threadId) ?? throw new KeyNotFoundException();
                // Check ownership inside the same BEGIN IMMEDIATE as the transcript write.
                if (t.Holder is not null) return default;
                long now = store.Now;
                bool fresh = db.Execute("""
                    INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'',$5,'streaming',$6,$6) ON CONFLICT(message_id) DO NOTHING
                    """, block, threadId, t.Workspace.Value, role, author, kind, now) == 1;
                bool changed = db.Execute("""
                    UPDATE app_messages SET markdown=CASE WHEN $1 THEN coalesce($2,markdown) ELSE markdown||$2 END,
                        status=CASE WHEN $1 THEN 'complete' ELSE 'streaming' END,updated_at_ms=$3
                    WHERE message_id=$0 AND status='streaming'
                    """, block, final, content, now) == 1;
                var status = kind == "tool" ? t.Status : kind == "error" ? ThreadStatus.Failed : final ? ThreadStatus.Idle : ThreadStatus.Working;
                if (changed && (fresh || final))
                {
                    db.Execute("UPDATE app_threads SET status=$1,updated_at_ms=$2 WHERE thread_id=$0", threadId, status.ToString(), now);
                    db.Execute("UPDATE app_projects SET updated_at_ms=$1 WHERE project_id=$0", t.Project.Value, now);
                    db.Audit(t.Workspace, null, author, kind + (final ? ".completed" : ".started"), threadId, now);
                }
                var interrupted = kind != "error" ? [] : db.Query("""
                    SELECT message_id,markdown FROM app_messages WHERE thread_id=$0 AND status='streaming'
                    """, r => (Id: r.GetString(0), Text: r.GetString(1)), threadId);
                if (interrupted.Count > 0)
                    db.Execute("UPDATE app_messages SET status='failed',updated_at_ms=$1 WHERE thread_id=$0 AND status='streaming'", threadId, now);
                long seq = fresh ? db.Number("SELECT seq FROM app_messages WHERE message_id=$0", block) : 0;
                string? full = final ? content ?? db.Text("SELECT markdown FROM app_messages WHERE message_id=$0", block) : null;
                return (t, now, seq, full, status, fresh, changed, interrupted);
            });
            if (!result.changed || services.GetService<NoeStreamPublisher>() is not { } stream) return;
            var thread = result.t;
            var shutdown = stream.ShutdownToken;
            try
            {
                foreach (var interrupted in result.interrupted)
                    await stream.FinalizeBlockAsync(thread.Workspace, thread.Project, thread.Id, interrupted.Id, interrupted.Text, shutdown);
                if (result.fresh)
                    await PublishMessageAsync(stream, thread, new(threadId, block, result.seq, role, author, result.full,
                        DateTimeOffset.FromUnixTimeMilliseconds(result.now), thread.Slug, IsStreaming: !final, AccentHex: thread.Accent), shutdown);
                if (!final)
                    await stream.AppendDeltaAsync(thread.Workspace, thread.Project, thread.Id, block, content!, shutdown);
                else if (!result.fresh)
                    await stream.FinalizeBlockAsync(thread.Workspace, thread.Project, thread.Id, block, result.full!, shutdown);
                if (final && kind != "tool")
                    await stream.CompleteTurnAsync(thread.Workspace, thread.Project, thread.Id, kind == "error", kind == "error" ? content : null, shutdown);
                if ((final || result.fresh) && kind != "tool")
                    await StatusAsync(stream, thread, result.status.ToString().ToLowerInvariant(), shutdown);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                services.GetService<ILogger<LiveTranscriptRecorder>>()?.LogWarning(ex, "Unable to stream committed block {BlockId}", block);
            }
        }
        finally { gate.Release(); }
    }

    public Task RecordUsageAsync(string threadId, string model, long inputTokens, long outputTokens, long cachedInputTokens = 0,
        decimal costUsd = 0, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (inputTokens < 0 || outputTokens < 0 || cachedInputTokens < 0 || costUsd < 0) throw new ArgumentOutOfRangeException(nameof(inputTokens));
        store.Write(db =>
        {
            var t = db.Thread(threadId) ?? throw new KeyNotFoundException();
            db.Audit(t.Workspace, null, "Noe", "usage.recorded", threadId, store.Now);
            return db.Execute("INSERT INTO app_usage VALUES($0,$1,$2,$3,$4,$5,$6,$7)",
                t.Workspace.Value, threadId, model, inputTokens, outputTokens, cachedInputTokens, (double)costUsd, store.Now);
        });
        return Task.CompletedTask;
    }
}
