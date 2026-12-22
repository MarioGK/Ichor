using System.Globalization;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Ui;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Background scheduler for Project Bot routines. Every <see cref="PollInterval"/> it fires enabled
/// <see cref="RoutineTriggerKind.Cron"/>, <see cref="RoutineTriggerKind.Interval"/> and <see cref="RoutineTriggerKind.Once"/>
/// routines whose next time (after their scheduling cursor) has passed, and enabled <see cref="RoutineTriggerKind.Idle"/>
/// routines once per quiet period. Each slot is claimed with a
/// compare-and-set on the cursor, so a slot fires once even with several runners, and missed slots are not backfilled.
/// Event triggers (<c>OnTurnComplete</c>, <c>OnWorkerComplete</c>) are driven by
/// <see cref="BotIntelligenceService.NotifyTurnCompletedAsync"/> and <see cref="BotIntelligenceService.NotifyWorkerCompletedAsync"/>.
/// </summary>
public sealed class BotRoutineRunnerService(
    BotIntelligenceService intelligence,
    TimeProvider? clock = null,
    ILogger<BotRoutineRunnerService>? logger = null) : BackgroundService
{
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly ILogger _logger = logger ?? NullLogger<BotRoutineRunnerService>.Instance;

    public TimeSpan PollInterval { get; init; } = TimeSpan.FromSeconds(30);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using PeriodicTimer timer = new(PollInterval, _clock);
        do
        {
            try
            {
                await RunDueAsync(_clock.GetUtcNow(), stoppingToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Bot routine scheduler pass failed");
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    /// <summary>One scheduler pass at <paramref name="now"/>; returns the routines that ran.</summary>
    public async Task<IReadOnlyList<BotRoutineSummary>> RunDueAsync(DateTimeOffset now, CancellationToken ct = default)
    {
        LiveRoutineStore routines = intelligence.RoutineStore;
        List<BotRoutineSummary> ran = [];
        long nowMs = now.ToUnixTimeMilliseconds();
        long slotMs = nowMs - (nowMs % 60_000);

        // Also starts what another process queued, such as the command line.
        routines.WakeRuns();
        foreach (var kind in Timed)
            foreach (var scheduled in routines.ListAllEnabled(kind))
            {
                ct.ThrowIfCancellationRequested();
                var routine = scheduled.Routine;
                long anchor = scheduled.LastSlotMs ?? routine.UpdatedAt.ToUnixTimeMilliseconds();
                if (LiveRoutineStore.NextRun(kind, routine.ScheduleExpression, DateTimeOffset.FromUnixTimeMilliseconds(anchor)) is not { } next || next > now) continue;
                if (!routines.TryClaimSlot(routine.RoutineId, scheduled.LastSlotMs, Math.Max(slotMs, anchor))) continue;
                if (await RunAsync(scheduled, "schedule", ct) is { } done) ran.Add(done);
            }

        var idleRoutines = routines.ListAllEnabled(RoutineTriggerKind.Idle);
        if (idleRoutines.Count > 0)
        {
            var lastActivityByProject = routines.LastActivityMsByProject(idleRoutines);
            foreach (var scheduled in idleRoutines)
            {
                ct.ThrowIfCancellationRequested();
                var routine = scheduled.Routine;
                int minutes = int.TryParse(routine.ScheduleExpression, NumberStyles.None, CultureInfo.InvariantCulture, out int m) && m > 0
                    ? m : LiveRoutineStore.DefaultIdleMinutes;
                if (!lastActivityByProject.TryGetValue((scheduled.WorkspaceId, routine.ProjectId), out long lastActivity)) continue;
                if (nowMs - lastActivity < minutes * 60_000L) continue;
                if (scheduled.LastSlotMs is { } last && last >= lastActivity) continue; // already ran for this quiet period
                if (!routines.TryClaimSlot(routine.RoutineId, scheduled.LastSlotMs, lastActivity)) continue;
                if (await RunAsync(scheduled, "idle", ct) is { } done) ran.Add(done);
            }
        }
        return ran;
    }

    private static readonly RoutineTriggerKind[] Timed = [RoutineTriggerKind.Cron, RoutineTriggerKind.Interval, RoutineTriggerKind.Once];

    private async Task<BotRoutineSummary?> RunAsync(ScheduledBotRoutine scheduled, string trigger, CancellationToken ct)
    {
        try
        {
            return await intelligence.ExecuteRoutineAsync(scheduled.WorkspaceId, scheduled.Routine.ProjectId, scheduled.Routine, trigger, null, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Scheduled bot routine {RoutineId} failed", scheduled.Routine.RoutineId);
            return null;
        }
    }
}
