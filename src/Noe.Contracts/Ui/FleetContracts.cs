using Noe.Primitives;

namespace Noe.Contracts.Ui;

public sealed record FleetNodeUtilizationDto(
    string NodeId,
    string Hostname,
    string Role,
    bool Online,
    double CpuPercent,
    long MemoryUsedMb,
    long MemoryTotalMb,
    double DiskUsedGb,
    double DiskTotalGb,
    double Load1m,
    int RunningThreads,
    int QueuedThreads,
    int ActiveSandboxes,
    long UptimeSeconds,
    DateTimeOffset LastHeartbeatUtc,
    string? EndpointHint = null);

public sealed record SpendBreakdownItemDto(
    string Source,
    string Provider,
    string Model,
    decimal TodayUsd,
    decimal MonthUsd,
    decimal TotalUsd,
    long InputTokens,
    long OutputTokens,
    long RequestCount,
    DateTimeOffset LastSeenUtc);

public sealed record RecordExternalSpendRequest(
    string Source,
    string Provider,
    string Model,
    decimal CostUsd,
    long InputTokens,
    long OutputTokens,
    string? ProjectSlug = null,
    string? ThreadRef = null,
    DateTimeOffset? OccurredAtUtc = null);

public sealed record DailySpendPointDto(DateOnly DateUtc, decimal CostUsd);

public sealed record FleetSnapshotDto(
    WorkspaceId WorkspaceId,
    DateTimeOffset GeneratedAtUtc,
    int TotalRunningThreads,
    int TotalOnlineNodes,
    decimal TotalTodayUsd,
    decimal TotalMonthUsd,
    IReadOnlyList<FleetNodeUtilizationDto> Nodes,
    IReadOnlyList<SpendBreakdownItemDto> SpendBySource,
    IReadOnlyList<SpendBreakdownItemDto> SpendByProvider,
    IReadOnlyList<DailySpendPointDto> DailyTrendUsd);
