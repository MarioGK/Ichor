using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Brings interrupted work back without a person. At startup it submits every message whose turn never reached the
/// outbox (turns that did are continued by the outbox itself). While the host runs it repeats that for turns that
/// failed to start, wakes stalled worker reports and bot messages, and ends turns that can no longer continue so that
/// their threads do not look busy forever.
/// </summary>
internal sealed class LiveWorkRecoveryService(SqliteLiveWorkspaceStore store, LiveDispatch dispatch, IServiceProvider services,
    INoeLiveTranscriptRecorder recorder, ILogger<LiveWorkRecoveryService> logger, TimeProvider? clock = null) : IHostedService, IDisposable
{
    internal static readonly TimeSpan Interval = TimeSpan.FromSeconds(30);
    internal static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(5);

    /// <summary>A lost turn is only declared after its thread has been quiet for this long.</summary>
    internal static readonly TimeSpan StallAge = TimeSpan.FromMinutes(1);
    internal const string LostTurn = "Noe could not finish this turn after several restarts. Send the message again to retry.";

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly CancellationTokenSource _stopping = new();
    private readonly SemaphoreSlim _wake = new(0, 1);
    private Task _loop = Task.CompletedTask;

    /// <summary>A turn failed to start. Try it again soon instead of at the next regular pass.</summary>
    internal void Signal()
    {
        try { _wake.Release(); }
        catch (SemaphoreFullException) { }
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        DropSuperseded();
        await SubmitPendingAsync(workingOnly: false, cancellationToken);
        _loop = Task.Run(() => RunAsync(_stopping.Token), CancellationToken.None);
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        await _stopping.CancelAsync();
        await _loop.WaitAsync(cancellationToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    public void Dispose()
    {
        _stopping.Dispose();
        _wake.Dispose();
    }

    private async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (await _wake.WaitAsync(Interval, ct)) await Task.Delay(RetryDelay, _clock, ct);
                await PassAsync(ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                logger.LogWarning("Work recovery pass failed ({Kind})", ex.GetType().Name);
            }
        }
    }

    internal async Task PassAsync(CancellationToken ct)
    {
        await SubmitPendingAsync(workingOnly: true, ct);
        services.GetService<LiveWorkerResumeService>()?.Signal();
        await EndLostTurnsAsync(ct);
    }

    /// <summary>A failed message is not sent any more once a later message of the same thread was.</summary>
    private void DropSuperseded() => store.Write(db => db.Execute("""
        DELETE FROM app_pending_dispatches WHERE message_id IN (
          SELECT m.message_id FROM app_messages m JOIN app_threads t ON t.thread_id=m.thread_id
          WHERE t.status!='Working' AND EXISTS(SELECT 1 FROM app_messages later
            WHERE later.thread_id=m.thread_id AND later.seq>m.seq AND later.role='user' AND later.kind!='aside'
              AND later.status='complete'
              AND NOT EXISTS(SELECT 1 FROM app_pending_dispatches d WHERE d.message_id=later.message_id)))
        """));

    /// <summary>
    /// A failed worker has reported to its bot, which decides about a new one. Other failed messages get one more try at
    /// startup. After that they have been reported and wait for the user.
    /// </summary>
    private async Task SubmitPendingAsync(bool workingOnly, CancellationToken ct)
    {
        var pending = store.Read(db => db.Query("""
            SELECT m.thread_id,m.message_id FROM app_pending_dispatches JOIN app_messages m USING(message_id)
            JOIN app_threads t ON t.thread_id=m.thread_id
            WHERE $0=0 AND (t.status!='Failed' OR t.kind='Bot' OR t.parent_thread_id IS NULL) OR t.status='Working' AND m.created_at_ms<=$1 ORDER BY m.seq
            """, r => (Thread: r.GetString(0), Block: r.GetString(1)), workingOnly ? 1 : 0,
            store.Now - (long)RetryDelay.TotalMilliseconds));
        foreach (var item in pending)
            await dispatch.SubmitAsync(item.Thread, item.Block, ct);
    }

    private async Task EndLostTurnsAsync(CancellationToken ct)
    {
        if (services.GetService<INoeLiveChatDispatcher>() is not { TracksTurnsInOutbox: true } dispatcher) return;
        // A turn whose command became a dead letter never reports its end. Every step of a live turn hands over inside
        // one transaction, so a thread that still works on something always matches one of the excluded rows.
        var lost = store.Read(db => db.Number("""
            SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('queue_items','command_receipts')
            """) < 2 ? [] : db.Query("""
            SELECT t.workspace_id,t.thread_id,c.command_id FROM app_threads t
            JOIN command_receipts c ON c.command_id=(SELECT latest.command_id FROM command_receipts latest
                JOIN queue_items dead ON dead.queue_name='effects' AND dead.idempotency_key=latest.command_id AND dead.status='dead'
                WHERE latest.thread_id=t.thread_id AND latest.result_json IS NULL
                ORDER BY latest.recorded_at_ms DESC LIMIT 1)
            WHERE t.status='Working' AND t.takeover_by IS NULL AND t.updated_at_ms<$0
              AND NOT EXISTS(SELECT 1 FROM app_pending_dispatches d JOIN app_messages m USING(message_id) WHERE m.thread_id=t.thread_id)
              AND NOT EXISTS(SELECT 1 FROM app_worker_resumes r JOIN app_messages m ON m.message_id=r.report_id
                WHERE m.thread_id=t.thread_id AND r.claimed<2)
              AND NOT EXISTS(SELECT 1 FROM command_receipts c JOIN queue_items q
                ON q.queue_name='effects' AND q.idempotency_key=c.command_id
                WHERE c.thread_id=t.thread_id AND q.status IN ('ready','leased'))
            """, r => (Workspace: new WorkspaceId(r.GetString(0)), Thread: r.GetString(1), Turn: r.GetString(2)),
            store.Now - (long)StallAge.TotalMilliseconds));
        foreach (var item in lost)
        {
            if (dispatcher.HasActiveRun(item.Workspace, new(item.Thread))) continue;
            logger.LogWarning("Thread {Thread} lost turn {Turn} to repeated failures; ending it", item.Thread, item.Turn);
            await recorder.RecordTurnErrorAsync(item.Thread, item.Turn, LostTurn, ct);
        }
    }
}
