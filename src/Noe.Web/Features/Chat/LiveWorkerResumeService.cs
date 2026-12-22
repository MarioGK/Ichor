using System.Threading.Channels;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;

namespace Noe.Web.Projections.Live;

/// <summary>A dispatcher that enforces read-only interaction modes in the engine.</summary>
public interface IReadOnlyWorkerResumeDispatcher : INoeLiveChatDispatcher;

/// <summary>Completion events wake the drain. SQLite owns the work across process restarts.</summary>
internal sealed class LiveWorkerResumeService(SqliteLiveWorkspaceStore store, LiveDispatch dispatch, LivePeerBots peers,
    LiveRoutineRuns routines, LiveRoutineStore queue, ILogger<LiveWorkerResumeService> logger) : BackgroundService
{
    private readonly Channel<bool> _wake = Channel.CreateBounded<bool>(new BoundedChannelOptions(1)
    {
        FullMode = BoundedChannelFullMode.DropWrite,
        SingleReader = true
    });

    internal void Signal() => _wake.Writer.TryWrite(true);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Signal();
        queue.RunQueued += Signal;
        await foreach (var _ in _wake.Reader.ReadAllAsync(stoppingToken))
        {
            try
            {
                var pending = store.Read(db => db.Query("""
                    SELECT m.thread_id,m.message_id FROM app_worker_resumes r
                    JOIN app_messages m ON m.message_id=r.report_id WHERE r.claimed<2 ORDER BY m.seq
                    """, r => (Thread: r.GetString(0), Report: r.GetString(1))));
                foreach (var entry in pending)
                {
                    try { await dispatch.ResumeWorkerAsync(entry.Thread, entry.Report, stoppingToken); }
                    catch (Exception ex) when (ex is not OutOfMemoryException && !stoppingToken.IsCancellationRequested)
                    {
                        logger.LogWarning("Could not process worker report {ReportId} ({Kind})", entry.Report, ex.GetType().Name);
                    }
                }
                // Worker reports go first: a delivered bot message starts a turn that reads them anyway.
                await peers.PumpAsync(stoppingToken);
                await routines.PumpAsync(stoppingToken);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Worker resume drain failed ({Kind})", ex.GetType().Name);
            }
        }
    }
}
