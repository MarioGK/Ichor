using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Fleet;

public sealed class FleetTelemetryService
{
    private const string LocalId = "local";
    private const long HostStatsTtlMs = 2_000;
    private static readonly TimeSpan HeartbeatTimeout = TimeSpan.FromMinutes(2);
    private static readonly ConditionalWeakTable<SQLitePCL.sqlite3, object> FleetSumHandles = new();
    private static readonly object FleetSumSentinel = new();

    private static readonly Lock CpuLock = new();
    private static long _lastCpuTotal;
    private static long _lastCpuIdle;
    private static long _lastCpuSampleMs;
    private static double _lastCpuPercent;
    private static bool _hasCpuBaseline;

    private static readonly Lock HostStatsLock = new();
    private static long _lastHostStatsSampleMs;
    private static HostHardwareSample _cachedHostStats;
    private static bool _hasHostStats;

    private readonly SqliteLiveWorkspaceStore _store;
    private readonly INoeRealtimeBroker? _broker;
    private readonly IThreadServers? _servers;
    private readonly Dictionary<WorkspaceId, DateTimeOffset> _lastHeartbeatPublish = new();
    private DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(_store.Now);

    internal readonly record struct NormalizedSpend(
        string Source,
        string Provider,
        string Model,
        string CostUsd,
        long InputTokens,
        long OutputTokens,
        string? ProjectSlug,
        string? ThreadRef,
        long OccurredAtMs);

    private readonly record struct HostHardwareSample(
        long MemoryUsedMb,
        long MemoryTotalMb,
        double DiskUsedGb,
        double DiskTotalGb,
        double Load1m,
        long UptimeSeconds);

    private sealed class FleetSumState
    {
        public decimal Sum;
    }

    public FleetTelemetryService(SqliteLiveWorkspaceStore store, INoeRealtimeBroker? broker = null, IThreadServers? servers = null)
    {
        _store = store;
        _broker = broker;
        _servers = servers;
        store.Write(db => db.Execute("""
            CREATE TABLE IF NOT EXISTS app_fleet_nodes(
                workspace_id TEXT NOT NULL, node_id TEXT NOT NULL COLLATE NOCASE,
                heartbeat_ms INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
                PRIMARY KEY(workspace_id,node_id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS app_fleet_spend(
                id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, source TEXT NOT NULL,
                provider TEXT NOT NULL, model TEXT NOT NULL, cost_usd TEXT NOT NULL,
                input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
                project_slug TEXT, thread_ref TEXT, occurred_at_ms INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS app_fleet_spend_window
                ON app_fleet_spend(workspace_id,occurred_at_ms,source,provider,model,cost_usd,input_tokens,output_tokens);
            CREATE INDEX IF NOT EXISTS app_fleet_spend_history
                ON app_fleet_spend(workspace_id,source,provider,model,cost_usd,occurred_at_ms,input_tokens,output_tokens);
            CREATE INDEX IF NOT EXISTS app_usage_history ON app_usage(workspace_id,model,created_at_ms,cost,input,output);
            """));
    }

    public async Task RecordNodeHeartbeatAsync(WorkspaceId workspaceId, FleetNodeUtilizationDto node,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (InvalidLabel(node.NodeId) || node.NodeId.Trim().Equals(LocalId, StringComparison.OrdinalIgnoreCase)
            || InvalidLabel(node.Hostname) || InvalidLabel(node.Role) || node.EndpointHint?.Length > 1024
            || !double.IsFinite(node.CpuPercent) || node.CpuPercent is < 0 or > 100
            || node.MemoryUsedMb < 0 || node.MemoryUsedMb > node.MemoryTotalMb
            || !double.IsFinite(node.DiskUsedGb) || !double.IsFinite(node.DiskTotalGb)
            || node.DiskUsedGb < 0 || node.DiskUsedGb > node.DiskTotalGb
            || !double.IsFinite(node.Load1m) || node.Load1m < 0 || node.UptimeSeconds < 0
            || node.RunningThreads is < 0 or > 1_000_000 || node.QueuedThreads < 0 || node.ActiveSandboxes < 0)
            throw new LiveCommandException("invalid_heartbeat");

        var now = Now;
        var at = node.LastHeartbeatUtc;
        node = node with
        {
            NodeId = node.NodeId.Trim(),
            LastHeartbeatUtc = at == default || at > now ? now : at.ToUniversalTime()
        };
        int changed = _store.Write(db => db.Execute("""
            INSERT INTO app_fleet_nodes(workspace_id,node_id,heartbeat_ms,snapshot_json) VALUES($0,$1,$2,$3)
            ON CONFLICT(workspace_id,node_id) DO UPDATE SET
                heartbeat_ms=excluded.heartbeat_ms,snapshot_json=excluded.snapshot_json
            WHERE excluded.heartbeat_ms >= app_fleet_nodes.heartbeat_ms
            """, workspaceId.Value, node.NodeId, node.LastHeartbeatUtc.ToUnixTimeMilliseconds(),
            JsonSerializer.Serialize(node, NoeJsonConventions.Options)));
        if (changed == 0 || _broker is null) return;
        lock (_lastHeartbeatPublish)
        {
            if (_lastHeartbeatPublish.TryGetValue(workspaceId, out var last)
                && now >= last && now - last < TimeSpan.FromSeconds(1))
                return;
            _lastHeartbeatPublish[workspaceId] = now;
        }
        await PublishAsync(workspaceId, now).ConfigureAwait(false);
    }

    internal NormalizedSpend NormalizeSpend(RecordExternalSpendRequest entry) =>
        NormalizeSpend(entry, Now);

    private static NormalizedSpend NormalizeSpend(RecordExternalSpendRequest entry, DateTimeOffset now)
    {
        if (InvalidLabel(entry.Source) || InvalidLabel(entry.Provider) || InvalidLabel(entry.Model)
            || entry.ProjectSlug?.Length > 256 || entry.ThreadRef?.Length > 512
            || entry.CostUsd is < 0 or > 1_000_000_000m || entry.InputTokens is < 0 or > 1_000_000_000_000
            || entry.OutputTokens is < 0 or > 1_000_000_000_000)
            throw new LiveCommandException("invalid_spend");

        var source = entry.Source.Trim().ToLowerInvariant() switch
        {
            "t3 code" or "t3code" => "t3-code",
            "agent 37" => "agent37",
            "open code" => "opencode",
            var other => other
        };
        return new(
            source,
            entry.Provider.Trim().ToLowerInvariant(),
            entry.Model.Trim(),
            entry.CostUsd.ToString(CultureInfo.InvariantCulture),
            entry.InputTokens,
            entry.OutputTokens,
            entry.ProjectSlug,
            entry.ThreadRef,
            (entry.OccurredAtUtc ?? now).ToUnixTimeMilliseconds());
    }

    public async Task RecordSpendAsync(WorkspaceId workspaceId, RecordExternalSpendRequest entry,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var now = Now;
        var normalized = NormalizeSpend(entry, now);
        _store.Write(db => db.Execute("""
            INSERT INTO app_fleet_spend(workspace_id,source,provider,model,cost_usd,input_tokens,
                output_tokens,project_slug,thread_ref,occurred_at_ms)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9)
            """, workspaceId.Value, normalized.Source, normalized.Provider, normalized.Model,
            normalized.CostUsd, normalized.InputTokens, normalized.OutputTokens,
            normalized.ProjectSlug, normalized.ThreadRef, normalized.OccurredAtMs));
        await PublishAsync(workspaceId, now).ConfigureAwait(false);
    }

    internal int RecordImportedSpendChunk(
        WorkspaceId workspaceId,
        IReadOnlyList<NormalizedSpend> entries,
        (string Path, long Offset, string Tail)? bookmark = null)
    {
        if (entries.Count == 0 && bookmark is null)
            return 0;

        return _store.Write(db =>
        {
            int inserted = 0;
            foreach (var entry in entries)
            {
                inserted += db.Execute("""
                    INSERT OR IGNORE INTO app_fleet_spend(workspace_id,source,provider,model,cost_usd,input_tokens,
                        output_tokens,project_slug,thread_ref,occurred_at_ms)
                    VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9)
                    """, workspaceId.Value, entry.Source, entry.Provider, entry.Model,
                    entry.CostUsd, entry.InputTokens, entry.OutputTokens,
                    entry.ProjectSlug, entry.ThreadRef, entry.OccurredAtMs);
            }

            if (bookmark is { } b)
            {
                db.Execute("""
                    INSERT INTO app_fleet_feed_offsets VALUES($0,$1,$2,$3)
                    ON CONFLICT(workspace_id,path) DO UPDATE SET offset_bytes=excluded.offset_bytes,tail=excluded.tail
                    """, workspaceId.Value, b.Path, b.Offset, b.Tail);
            }

            return inserted;
        });
    }

    internal ValueTask PublishUpdatedAsync(WorkspaceId workspaceId) =>
        PublishAsync(workspaceId, Now);

    private static bool InvalidLabel(string? value) => string.IsNullOrWhiteSpace(value) || value.Length > 256;

    private ValueTask PublishAsync(WorkspaceId workspace, DateTimeOffset now) =>
        _broker?.PublishLocalAsync(new(0, "fleet.updated", workspace, null, null, "{}", now)) ?? ValueTask.CompletedTask;

    public Task<FleetSnapshotDto> GetSnapshotAsync(WorkspaceId workspaceId, CancellationToken ct = default) =>
        GetSnapshotForCalendarAsync(workspaceId, BrowserTime.Fallback, ct);

    internal async Task<FleetSnapshotDto> GetSnapshotForCalendarAsync(WorkspaceId workspaceId, BrowserTime calendar,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var cpu = SampleCpuAsync(ct);
        var now = Now;
        var (running, queued, nodes, spend) = ReadTelemetry(workspaceId, now, calendar, ct);
        // The coordinator only queues work. Connected servers run it and report how much each has right now.
        foreach (var server in _servers?.Connected(workspaceId) ?? [])
        {
            int known = nodes.FindIndex(n => n.NodeId.Equals(server.NodeId, StringComparison.OrdinalIgnoreCase));
            if (known >= 0) nodes[known] = server;
            else nodes.Add(server);
        }
        nodes.Insert(0, SampleHost(await cpu.ConfigureAwait(false), _servers is null ? running : 0, queued, now));

        DateOnly today = calendar.Date(now);
        var sources = Breakdown(spend.GroupBy(s => s.Source), today);
        var providers = Breakdown(spend.GroupBy(s => s.Provider), today);
        var daily = new decimal[30];
        foreach (var item in spend)
        {
            int index = daily.Length - 1 - (today.DayNumber - item.Day.DayNumber);
            if (index >= 0) daily[index] += item.Cost;
        }
        return new(workspaceId, now, _servers is null ? nodes.Where(n => n.Online).Sum(n => n.RunningThreads) : running, nodes.Count(n => n.Online),
            sources.Sum(s => s.TodayUsd), sources.Sum(s => s.MonthUsd), nodes, sources, providers,
            daily.Select((cost, i) => new DailySpendPointDto(today.AddDays(i + 1 - daily.Length), cost)).ToArray());
    }

    private static void EnsureFleetSum(SqliteConnection connection)
    {
        // Register once per physical pooled SQLite handle via SQLitePCL.raw so SqliteConnection.Close()
        // does not tear down the aggregate when returning the handle to the pool.
        if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
        {
            if (FleetSumHandles.TryGetValue(handle, out _))
                return;

            int rc = SQLitePCL.raw.sqlite3_create_function(
                handle,
                "fleet_sum",
                2,
                SQLitePCL.raw.SQLITE_UTF8 | SQLitePCL.raw.SQLITE_DETERMINISTIC,
                null,
                static (ctx, _, args) =>
                {
                    if (ctx.state is not FleetSumState state)
                    {
                        state = new FleetSumState();
                        ctx.state = state;
                    }
                    string? rawPrice = SQLitePCL.raw.sqlite3_value_text(args[0]).utf8_to_string();
                    if (!string.IsNullOrEmpty(rawPrice)
                        && decimal.TryParse(rawPrice, NumberStyles.Float, CultureInfo.InvariantCulture, out decimal price))
                    {
                        state.Sum += price * SQLitePCL.raw.sqlite3_value_int64(args[1]);
                    }
                },
                static (ctx, _) =>
                {
                    decimal sum = ctx.state is FleetSumState state ? state.Sum : 0m;
                    SQLitePCL.raw.sqlite3_result_text(ctx, sum.ToString(CultureInfo.InvariantCulture));
                });
            if (rc != SQLitePCL.raw.SQLITE_OK)
                SqliteException.ThrowExceptionForRC(rc, handle);
            FleetSumHandles.AddOrUpdate(handle, FleetSumSentinel);
            return;
        }

        connection.CreateAggregate<decimal, long, decimal>("fleet_sum", 0m,
            static (sum, price, count) => sum + price * count);
    }

    private (int, int, List<FleetNodeUtilizationDto>, List<Spend>) ReadTelemetry(
        WorkspaceId workspaceId, DateTimeOffset now, BrowserTime calendar, CancellationToken ct)
    {
        using var db = _store.OpenRead();
        using var transaction = db.ReadTransaction();
        // External prices are decimal text. Combine repeated historical prices in
        // SQLite before adding them, without converting through binary floating point.
        EnsureFleetSum(transaction.Connection!);
        var (running, queued) = ThreadCounts(db, workspaceId);
        var nodes = db.Query("""
            SELECT snapshot_json FROM app_fleet_nodes WHERE workspace_id=$0 ORDER BY node_id
            """, r =>
            {
                var node = JsonSerializer.Deserialize<FleetNodeUtilizationDto>(r.GetString(0), NoeJsonConventions.Options)!;
                return node with { Online = node.Online && now - node.LastHeartbeatUtc <= HeartbeatTimeout };
            }, workspaceId.Value);
        var today = calendar.Date(now);
        var windowStart = calendar.Boundary(today.AddDays(-Math.Max(29, today.Day - 1)));
        transaction.Connection!.CreateFunction<long, int>("fleet_calendar_day",
            milliseconds => calendar.Date(DateTimeOffset.FromUnixTimeMilliseconds(milliseconds)).DayNumber,
            isDeterministic: true);
        // Historical groups end before both reporting windows. Their latest timestamp
        // can therefore be used for LastSeen without ever contributing to a daily bin.
        var spend = db.Query("""
            SELECT 'noe',NULL,model,sum(cost),sum(input),sum(output),max(created_at_ms),count(*)
              FROM app_usage INDEXED BY app_usage_history
             WHERE workspace_id=$0 AND created_at_ms<$1 GROUP BY model
            UNION ALL
            SELECT 'noe',NULL,model,sum(cost),sum(input),sum(output),max(created_at_ms),count(*)
              FROM app_usage INDEXED BY app_usage_workspace_time
             WHERE workspace_id=$0 AND created_at_ms >= $1 AND created_at_ms <= $2
             GROUP BY model,fleet_calendar_day(created_at_ms)
            UNION ALL
            SELECT source,provider,model,fleet_sum(cost_usd,requests),sum(inputs),sum(outputs),max(last_ms),sum(requests)
              FROM (
                SELECT source,provider,model,cost_usd,count(*) requests,sum(input_tokens) inputs,
                       sum(output_tokens) outputs,max(occurred_at_ms) last_ms
                  FROM app_fleet_spend INDEXED BY app_fleet_spend_history
                 WHERE workspace_id=$0 AND occurred_at_ms<$1 GROUP BY source,provider,model,cost_usd
              ) GROUP BY source,provider,model
            UNION ALL
            SELECT source,provider,model,fleet_sum(cost_usd,1),sum(input_tokens),sum(output_tokens),max(occurred_at_ms),count(*)
              FROM app_fleet_spend INDEXED BY app_fleet_spend_window
             WHERE workspace_id=$0 AND occurred_at_ms >= $1 AND occurred_at_ms <= $2
             GROUP BY source,provider,model,fleet_calendar_day(occurred_at_ms)
            """, r =>
            {
                ct.ThrowIfCancellationRequested();
                string model = r.GetString(2);
                int separator = model.IndexOf('/');
                string provider = r.Optional(1) ?? (separator > 0 ? model[..separator].ToLowerInvariant() : "unknown");
                var at = r.Date(6);
                return new Spend(r.GetString(0), provider, model, r.GetDecimal(3), r.GetInt64(4), r.GetInt64(5),
                    at, r.GetInt64(7), calendar.Date(at));
            }, workspaceId.Value, windowStart.ToUnixTimeMilliseconds(), now.ToUnixTimeMilliseconds());
        return (running, queued, nodes, spend);
    }

    private readonly record struct Spend(string Source, string Provider, string Model, decimal Cost,
        long Input, long Output, DateTimeOffset At, long Requests, DateOnly Day);

    private static SpendBreakdownItemDto[] Breakdown(IEnumerable<IGrouping<string, Spend>> groups, DateOnly today)
    {
        var month = new DateOnly(today.Year, today.Month, 1);
        return groups.OrderBy(g => g.Key, StringComparer.Ordinal).Select(group =>
        {
            var first = group.First();
            return new SpendBreakdownItemDto(
                group.All(s => s.Source == first.Source) ? first.Source : "multiple",
                group.All(s => s.Provider == first.Provider) ? first.Provider : "multiple",
                group.All(s => s.Model == first.Model) ? first.Model : "multiple",
                group.Sum(s => s.Day == today ? s.Cost : 0m), group.Sum(s => s.Day >= month ? s.Cost : 0m),
                group.Sum(s => s.Cost), group.Sum(s => s.Input), group.Sum(s => s.Output),
                group.Sum(s => s.Requests), group.Max(s => s.At));
        }).ToArray();
    }

    private static (int Running, int Queued) ThreadCounts(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace)
    {
        // The workboard is initialized lazily. A worker can appear in both tables.
        // Match exact stored casings instead of lower(status) so SQLite uses app_threads_workspace_status.
        bool workboard = db.Has("app_work_items");
        const string workers = """
            UNION ALL
            SELECT coalesce('thread:' || worker_thread_id,'item:' || work_item_id),status IN ('Running','running')
            FROM app_work_items WHERE workspace_id=$0 AND status IN ('Running','running','Queued','queued')
            """;
        return db.Query($"""
            WITH activity(id,running) AS (
                SELECT 'thread:' || thread_id,status NOT IN ('Queued','queued') FROM app_threads
                WHERE workspace_id=$0 AND status IN ('Working','working','Running','running','Queued','queued')
                {(workboard ? workers : "")}
            ), distinct_workers AS (SELECT max(running) AS active FROM activity GROUP BY id)
            SELECT count(*) FILTER (WHERE active=1),count(*) FILTER (WHERE active=0) FROM distinct_workers
            """, r => (r.GetInt32(0), r.GetInt32(1)), workspace.Value).Single();
    }

    private static FleetNodeUtilizationDto SampleHost(double cpu, int running, int queued, DateTimeOffset now)
    {
        HostHardwareSample stats = GetCachedHostHardwareStats();
        return new(LocalId, Environment.MachineName, "local", true, cpu, stats.MemoryUsedMb,
            stats.MemoryTotalMb, stats.DiskUsedGb, stats.DiskTotalGb, stats.Load1m, running, queued, 0, stats.UptimeSeconds, now);
    }

    private static HostHardwareSample GetCachedHostHardwareStats()
    {
        long nowMs = Environment.TickCount64;
        lock (HostStatsLock)
        {
            if (_hasHostStats && nowMs - _lastHostStatsSampleMs < HostStatsTtlMs)
                return _cachedHostStats;
        }

        HostHardwareSample fresh = ReadHostHardwareStats();
        lock (HostStatsLock)
        {
            _cachedHostStats = fresh;
            _lastHostStatsSampleMs = Environment.TickCount64;
            _hasHostStats = true;
            return fresh;
        }
    }

    private static HostHardwareSample ReadHostHardwareStats()
    {
        long total = 0, available = 0, uptime = Environment.TickCount64 / 1000;
        double load = 0, diskTotal = 0, diskUsed = 0;
        if (OperatingSystem.IsLinux())
        {
            try
            {
                bool gotTotal = false, gotAvailable = false;
                foreach (string line in File.ReadLines("/proc/meminfo"))
                {
                    if (!gotTotal && line.StartsWith("MemTotal:", StringComparison.Ordinal))
                    {
                        total = Kilobytes(line);
                        gotTotal = true;
                    }
                    else if (!gotAvailable && line.StartsWith("MemAvailable:", StringComparison.Ordinal))
                    {
                        available = Kilobytes(line);
                        gotAvailable = true;
                    }
                    if (gotTotal && gotAvailable) break;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }

            double.TryParse(FirstLine("/proc/loadavg")?.Split(' ')[0], NumberStyles.Float, CultureInfo.InvariantCulture, out load);
            if (long.TryParse(FirstLine("/proc/uptime")?.Split('.')[0], out long seconds)) uptime = seconds;
        }
        try
        {
            var drive = new DriveInfo(Path.GetPathRoot(Environment.CurrentDirectory)!);
            const double gb = 1024d * 1024 * 1024;
            diskTotal = drive.TotalSize / gb;
            diskUsed = diskTotal - drive.TotalFreeSpace / gb;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }

        return new(Math.Max(0, total - available) / 1024, total / 1024, diskUsed, diskTotal, load, uptime);

        static long Kilobytes(string line) =>
            long.TryParse(line.Split(' ', StringSplitOptions.RemoveEmptyEntries)[1], out var value) ? value : 0;
    }

    private static async Task<double> SampleCpuAsync(CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux()) return 0;
        long nowMs = Environment.TickCount64;
        lock (CpuLock)
        {
            if (_hasCpuBaseline && nowMs - _lastCpuSampleMs < 500)
                return _lastCpuPercent;
        }

        if (ReadCpu() is not { } current) return 0;

        lock (CpuLock)
        {
            if (_hasCpuBaseline)
            {
                if (current.Total > _lastCpuTotal)
                {
                    _lastCpuPercent = Math.Clamp(
                        100d * (1 - (double)(current.Idle - _lastCpuIdle) / (current.Total - _lastCpuTotal)), 0, 100);
                    _lastCpuTotal = current.Total;
                    _lastCpuIdle = current.Idle;
                }
                _lastCpuSampleMs = nowMs;
                return _lastCpuPercent;
            }
        }

        // Cold first sample only: brief 25 ms delta so the first snapshot is immediately meaningful.
        await Task.Delay(25, ct).ConfigureAwait(false);
        var end = ReadCpu();
        lock (CpuLock)
        {
            if (end is { } e && e.Total > current.Total)
            {
                _lastCpuPercent = Math.Clamp(100d * (1 - (double)(e.Idle - current.Idle) / (e.Total - current.Total)), 0, 100);
                _lastCpuTotal = e.Total;
                _lastCpuIdle = e.Idle;
            }
            else
            {
                _lastCpuTotal = current.Total;
                _lastCpuIdle = current.Idle;
            }
            _lastCpuSampleMs = Environment.TickCount64;
            _hasCpuBaseline = true;
            return _lastCpuPercent;
        }

        static (long Total, long Idle)? ReadCpu()
        {
            var fields = FirstLine("/proc/stat")?.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (fields is not { Length: >= 9 } || fields[0] != "cpu") return null;
            // guest and guest_nice are included in user and nice already.
            long total = 0, idle = 0;
            for (int i = 1; i <= 8; i++)
            {
                if (!long.TryParse(fields[i], out long ticks)) return null;
                total += ticks;
                if (i is 4 or 5) idle += ticks;
            }
            return (total, idle);
        }
    }

    private static string? FirstLine(string path)
    {
        try { return File.ReadLines(path).FirstOrDefault(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }
}
