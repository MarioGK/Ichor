using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>The durable user block is also the dispatcher's idempotency key. Only admission
/// removes its pending row, so a crash on either side of admission reuses the same command.</summary>
internal sealed class LiveDispatch(SqliteLiveWorkspaceStore store, IServiceProvider services, LiveTranscriptRecorder recorder,
    ILogger<LiveDispatch> logger)
{
    private readonly SemaphoreSlim[] _gates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    internal SemaphoreSlim Gate(string thread) => _gates[(uint)thread.GetHashCode() % _gates.Length];
    internal bool Configured => services.GetService<INoeLiveChatDispatcher>() is { IsConfigured: true };

    internal async Task SubmitAsync(string thread, string block, CancellationToken ct)
    {
        var gate = Gate(thread);
        await gate.WaitAsync(ct);
        try
        {
            if (services.GetService<INoeLiveChatDispatcher>() is not { IsConfigured: true } dispatcher) return;
            using var db = store.Open();
            if (db.Thread(thread) is not { Holder: null } t) return;
            var request = db.Query("""
                SELECT author_id,author_name,markdown,client_command_id,kind FROM app_messages m
                JOIN app_pending_dispatches d USING(message_id) WHERE m.message_id=$0 AND thread_id=$1
                  AND role='user' AND status='complete' AND kind!='aside'
                """, r => new LiveChatTurnRequest(t.Workspace.Value, t.Project.Value, t.Slug, thread, r.GetString(0),
                    r.GetString(1), r.GetString(2), block, r.Optional(3), t.Repo, r.GetString(4)), block, thread).SingleOrDefault();
            if (request is null) return;
            var files = db.Attachments(block);
            if (files.Count > 0)
            {
                var cas = services.GetRequiredService<AttachmentCasStore>();
                List<LiveChatAttachment> resolved = [];
                foreach (var file in files)
                {
                    var digest = new Sha256Digest(file.Digest);
                    if (!(await cas.VerifyIntegrityAsync(digest, ct)).IsValid) throw new InvalidDataException("Attachment unavailable.");
                    resolved.Add(new(file.Name, file.ContentType, file.Size, file.Digest, cas.GetObjectPath(digest)));
                }
                request = request with { Attachments = resolved };
            }
            bool admitted = false;
            // Text-only steering has no attachment channel. Submit a full turn for files.
            if (request.Mode == "interrupt" || request.Mode == "steer" && files.Count == 0)
            {
                bool controlled = await dispatcher.ControlThreadAsync(thread, request.Mode, request.Mode == "steer" ? request.Text : null, ct);
                admitted = request.Mode == "steer" && controlled;
            }
            if (!admitted) admitted = (await dispatcher.DispatchUserMessageAsync(request, ct)).Accepted;
            if (admitted)
                db.Execute("DELETE FROM app_pending_dispatches WHERE message_id=$0", block);
            else
                await recorder.RecordErrorAsync(thread, "The provider declined this turn. Check your provider configuration.", ct);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
        {
            logger.LogWarning("Chat dispatch failed ({Kind})", ex.GetType().Name);
            await recorder.RecordErrorAsync(thread, "Unable to start a turn. Check the provider connection and try again.", ct);
        }
        finally { gate.Release(); }
    }
}

internal sealed class LivePendingDispatchRecoveryHostedService(SqliteLiveWorkspaceStore store, LiveDispatch dispatch) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        using var db = store.Open();
        var pending = db.Query("""
            SELECT thread_id,message_id FROM app_pending_dispatches JOIN app_messages USING(message_id) ORDER BY seq
            """, r => (Thread: r.GetString(0), Block: r.GetString(1)));
        foreach (var item in pending)
            await dispatch.SubmitAsync(item.Thread, item.Block, cancellationToken);
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
