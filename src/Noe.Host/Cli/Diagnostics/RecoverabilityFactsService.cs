using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Data.Backup;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Canonical keys and titles matching the 9 recoverability tiles in <c>RecoverabilityDashboardView.razor</c> (§21.1).</summary>
public static class RecoverabilityTileKeys
{
    public const string JournalAck = "journal-ack";
    public const string CheckpointGaps = "checkpoint-gaps";
    public const string DeletionEligibility = "deletion-eligibility";
    public const string UncertainEffects = "uncertain-effects";
    public const string MeshSyncAge = "mesh-sync-age";
    public const string Authority = "authority";
    public const string BackupsDrills = "backups-drills";
    public const string ProviderImageCompat = "provider-image-compat";
    public const string Agent37NativeBackups = "agent37-native-backups";

    public static readonly IReadOnlyList<string> All =
    [
        JournalAck,
        CheckpointGaps,
        DeletionEligibility,
        UncertainEffects,
        MeshSyncAge,
        Authority,
        BackupsDrills,
        ProviderImageCompat,
        Agent37NativeBackups,
    ];
}

/// <summary>Single recoverability tile fact aligned 1:1 with <see cref="RecoverabilityTileProjection"/>.</summary>
public sealed record RecoverabilityTileFact(
    string Key,
    string Title,
    string Value,
    string Detail,
    TileHealth Health,
    string? ActionLabel = null,
    string? ActionEndpoint = null,
    DateTimeOffset UpdatedAtUtc = default,
    IReadOnlyList<string>? BlockingReasons = null)
{
    public RecoverabilityTileProjection ToProjection() => new(
        Key,
        Title,
        Value,
        Detail,
        Health,
        ActionLabel,
        ActionEndpoint,
        UpdatedAtUtc);
}

/// <summary>Aggregated 9-tile recoverability facts payload served by <c>GET /api/diagnostics/recoverability</c>.</summary>
public sealed record RecoverabilityFactsReport(
    DateTimeOffset GeneratedAtUtc,
    string NodeName,
    string AuthorityMode,
    bool IsQuarantined,
    int HealthyCount,
    int WarningCount,
    int CriticalCount,
    int InfoCount,
    IReadOnlyList<RecoverabilityTileFact> Tiles)
{
    public IReadOnlyList<RecoverabilityTileProjection> ToProjections() =>
        Tiles.Select(static t => t.ToProjection()).ToArray();
}

/// <summary>Optional live runtime facts input for <see cref="RecoverabilityFactsService"/>.</summary>
public sealed record RecoverabilityFactsSnapshot
{
    public JournalAckFacts? JournalAck { get; init; }
    public CheckpointGapFacts? CheckpointGaps { get; init; }
    public DeletionEligibilityFacts? DeletionEligibility { get; init; }
    public UncertainEffectsFacts? UncertainEffects { get; init; }
    public MeshSyncAgeFacts? MeshSyncAge { get; init; }
    public AuthorityFacts? Authority { get; init; }
    public BackupsAndDrillsFacts? BackupsAndDrills { get; init; }
    public ProviderImageCompatFacts? ProviderImageCompat { get; init; }
    public Agent37NativeBackupsFacts? Agent37NativeBackups { get; init; }
}

public sealed record JournalAckFacts(
    long LagBytes,
    long ArchiveRevision = 0,
    bool AllFlushed = true,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record CheckpointGapFacts(
    int GapCount,
    int OversizedBlobCount = 0,
    int MissingRefCount = 0,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record DeletionEligibilityFacts(
    int BlockedCount,
    int EligibleCount = 0,
    IReadOnlyList<string>? BlockingReasons = null,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record UncertainEffectsFacts(
    int UnknownCount,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record MeshSyncAgeFacts(
    int MaxSyncAgeSeconds,
    bool AllCursorsPastWatermark = true,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record AuthorityFacts(
    NoeAuthorityMode Mode,
    string AnchorName,
    long Term,
    bool Healthy,
    int PendingAuthorityCommands = 0,
    bool? Quarantined = null,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record BackupsAndDrillsFacts(
    DateTimeOffset? LastBackupAtUtc,
    int BackupCount,
    DateTimeOffset? LastDrillAtUtc,
    bool? LastDrillPassed,
    int ThresholdDays = 14,
    string? Detail = null);

public sealed record ProviderImageCompatFacts(
    int PassingCount,
    int TotalCount = 7,
    string? BaseSnapshotTag = null,
    bool ImageStale = false,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

public sealed record Agent37NativeBackupsFacts(
    int NightlyCount = 7,
    int ManualCount = 1,
    bool Enabled = true,
    string? Detail = null,
    DateTimeOffset? UpdatedAtUtc = null);

/// <summary>Optional provider supplying live domain facts for the 9 recoverability tiles.</summary>
public interface IRecoverabilityFactsSource
{
    ValueTask<RecoverabilityFactsSnapshot> ReadSnapshotAsync(CancellationToken ct = default);
}

/// <summary>
/// Produces the canonical 9-tile recoverability facts payload matching <c>RecoverabilityDashboardView.razor</c> (§21.1).
/// Combines live <see cref="IRecoverabilityFactsSource"/> data with local backup, restore drill, quarantine,
/// and harness parity facts without performing external network calls.
/// </summary>
public sealed class RecoverabilityFactsService
{
    private readonly NoeConfig _config;
    private readonly NoePaths _paths;
    private readonly BackupService _backupService;
    private readonly IBackupDrillHistoryProbe _drillHistoryProbe;
    private readonly IRecoverabilityFactsSource? _factsSource;
    private readonly IHarnessParityProbe? _harnessParityProbe;
    private readonly IProviderCapabilityRegistry? _providerRegistry;
    private readonly NoeDiagnosticsOptions _options;
    private readonly TimeProvider _timeProvider;

    public RecoverabilityFactsService(
        NoeConfig? config = null,
        NoePaths? paths = null,
        BackupService? backupService = null,
        IBackupDrillHistoryProbe? drillHistoryProbe = null,
        IRecoverabilityFactsSource? factsSource = null,
        IHarnessParityProbe? harnessParityProbe = null,
        IProviderCapabilityRegistry? providerRegistry = null,
        NoeDiagnosticsOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _config = config ?? new NoeConfig();
        _paths = paths ?? NoePaths.FromConfig(_config);
        _backupService = backupService ?? new BackupService(timeProvider: timeProvider);
        _drillHistoryProbe = drillHistoryProbe ?? new FileBackupDrillHistoryProbe();
        _factsSource = factsSource;
        _harnessParityProbe = harnessParityProbe;
        _providerRegistry = providerRegistry;
        _options = options ?? new NoeDiagnosticsOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async ValueTask<RecoverabilityFactsReport> GetFactsAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var now = _timeProvider.GetUtcNow();
        var snapshot = _factsSource is not null
            ? await _factsSource.ReadSnapshotAsync(ct).ConfigureAwait(false)
            : new RecoverabilityFactsSnapshot();

        var quarantineState = await TryReadQuarantineStateAsync(ct).ConfigureAwait(false);
        var isQuarantined = snapshot.Authority?.Quarantined ?? (quarantineState is not null && quarantineState.Quarantined);

        IReadOnlyList<BackupSummary> backups = [];
        string? backupListError = null;
        try
        {
            backups = await _backupService.ListBackupsAsync(_paths.Backups, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            backupListError = DoctorSecretRedactor.RedactText(ex.Message);
        }

        var lastDrill = await _drillHistoryProbe.GetLastDrillAsync(_paths.Backups, ct).ConfigureAwait(false);

        var tiles = new List<RecoverabilityTileFact>(9)
        {
            BuildJournalAckTile(snapshot.JournalAck, now),
            BuildCheckpointGapsTile(snapshot.CheckpointGaps, now),
            BuildDeletionEligibilityTile(snapshot.DeletionEligibility, now),
            BuildUncertainEffectsTile(snapshot.UncertainEffects, quarantineState, isQuarantined, now),
            BuildMeshSyncAgeTile(snapshot.MeshSyncAge, now),
            BuildAuthorityTile(snapshot.Authority, isQuarantined, now),
            BuildBackupsDrillsTile(snapshot.BackupsAndDrills, backups, backupListError, lastDrill, now),
            await BuildProviderImageCompatTileAsync(snapshot.ProviderImageCompat, now, ct).ConfigureAwait(false),
            BuildAgent37NativeBackupsTile(snapshot.Agent37NativeBackups, now),
        };

        var healthyCount = tiles.Count(static t => t.Health == TileHealth.Healthy);
        var warningCount = tiles.Count(static t => t.Health == TileHealth.Warning);
        var criticalCount = tiles.Count(static t => t.Health == TileHealth.Critical);
        var infoCount = tiles.Count(static t => t.Health == TileHealth.Info);

        var modeLabel = (_config.Authority.Mode == NoeAuthorityMode.Quorum) ? "Mode B" : "Mode A";

        return new RecoverabilityFactsReport(
            GeneratedAtUtc: now,
            NodeName: _config.Node.Name,
            AuthorityMode: modeLabel,
            IsQuarantined: isQuarantined,
            HealthyCount: healthyCount,
            WarningCount: warningCount,
            CriticalCount: criticalCount,
            InfoCount: infoCount,
            Tiles: tiles);
    }

    private static RecoverabilityTileFact BuildJournalAckTile(JournalAckFacts? facts, DateTimeOffset now)
    {
        if (facts is null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.JournalAck,
                "Last durable journal ack",
                "Unknown",
                "Live journal ack facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var health = !facts.AllFlushed
            ? (facts.LagBytes > 10 * 1024 * 1024 ? TileHealth.Critical : TileHealth.Warning)
            : facts.LagBytes > 0 ? TileHealth.Warning : TileHealth.Healthy;

        var value = FormatByteLag(facts.LagBytes);
        var detail = facts.Detail ?? (facts.LagBytes == 0
            ? $"All active & sleeping sandboxes flushed cleanly (archive rev {facts.ArchiveRevision})."
            : $"{value} pending durable journal acknowledgement (archive rev {facts.ArchiveRevision}).");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.JournalAck,
            "Last durable journal ack",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts.UpdatedAtUtc ?? now);
    }

    private static RecoverabilityTileFact BuildCheckpointGapsTile(CheckpointGapFacts? facts, DateTimeOffset now)
    {
        if (facts is null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.CheckpointGaps,
                "Unreplicated & checkpoint gaps",
                "Unknown",
                "Live checkpoint gap facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var totalGaps = Math.Max(0, facts.GapCount);
        var health = totalGaps == 0 && facts.OversizedBlobCount == 0 && facts.MissingRefCount == 0
            ? TileHealth.Healthy
            : facts.MissingRefCount > 0 ? TileHealth.Critical : TileHealth.Warning;

        var value = totalGaps == 1 ? "1 gap" : $"{totalGaps} gaps";
        var detail = facts.Detail ?? (health == TileHealth.Healthy
            ? "No oversized blobs or missing refs across active worktrees."
            : $"{totalGaps} gap(s), {facts.OversizedBlobCount} oversized blob(s), {facts.MissingRefCount} missing ref(s).");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.CheckpointGaps,
            "Unreplicated & checkpoint gaps",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts.UpdatedAtUtc ?? now);
    }

    private static RecoverabilityTileFact BuildDeletionEligibilityTile(DeletionEligibilityFacts? facts, DateTimeOffset now)
    {
        if (facts is null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.DeletionEligibility,
                "Deletion eligibility",
                "Unknown",
                "Live deletion eligibility facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var blocked = Math.Max(0, facts.BlockedCount);
        var health = blocked > 0 ? TileHealth.Info : TileHealth.Healthy;
        var value = $"{blocked} blocked";
        var detail = facts.Detail ?? (blocked > 0
            ? $"{blocked} sandbox(es) blocked pending active thread leases or verified evacuation receipts."
            : $"All {facts.EligibleCount} idle sandbox(es) have verified evacuation receipts.");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.DeletionEligibility,
            "Deletion eligibility",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts.UpdatedAtUtc ?? now,
            BlockingReasons: facts.BlockingReasons?.Select(DoctorSecretRedactor.RedactText).ToArray());
    }

    private static RecoverabilityTileFact BuildUncertainEffectsTile(
        UncertainEffectsFacts? facts,
        QuarantineFileDocument? quarantineState,
        bool isQuarantined,
        DateTimeOffset now)
    {
        if (facts is null && quarantineState is null && !isQuarantined)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.UncertainEffects,
                "Uncertain external effects",
                "Unknown",
                "Live external effect reconciliation source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var unknownCount = facts?.UnknownCount ?? quarantineState?.QuarantinedEffectsCount ?? 0;
        var health = unknownCount == 0
            ? (isQuarantined ? TileHealth.Warning : TileHealth.Healthy)
            : (isQuarantined ? TileHealth.Critical : TileHealth.Warning);

        var value = $"{unknownCount} unknown";
        var detail = facts?.Detail ?? (unknownCount > 0
            ? $"{unknownCount} external effect(s) in outcome_unknown state; reconcile against provider receipts before retry."
            : isQuarantined
                ? "Restore quarantine active; verify effects before clearing quarantine."
                : "All external effects reconciled cleanly.");

        var needsAction = unknownCount > 0 || isQuarantined;
        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.UncertainEffects,
            "Uncertain external effects",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            ActionLabel: needsAction ? "Reconcile" : null,
            ActionEndpoint: needsAction ? "/cmd/recoverability/reconcile" : null,
            UpdatedAtUtc: facts?.UpdatedAtUtc ?? now);
    }

    private static RecoverabilityTileFact BuildMeshSyncAgeTile(MeshSyncAgeFacts? facts, DateTimeOffset now)
    {
        if (facts is null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.MeshSyncAge,
                "Mesh sync age",
                "Unknown",
                "Live mesh sync age facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var ageSeconds = Math.Max(0, facts.MaxSyncAgeSeconds);
        var health = !facts.AllCursorsPastWatermark
            ? TileHealth.Critical
            : ageSeconds > 300 ? TileHealth.Warning : TileHealth.Healthy;

        var value = ageSeconds < 60
            ? $"{ageSeconds} s max"
            : $"{ageSeconds / 60} m max";

        var detail = facts.Detail ?? (facts.AllCursorsPastWatermark
            ? $"Max peer replication lag {value}; all cursors past retention watermark."
            : $"One or more peer cursors fell behind retention watermark ({value} lag).");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.MeshSyncAge,
            "Mesh sync age",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts.UpdatedAtUtc ?? now);
    }

    private RecoverabilityTileFact BuildAuthorityTile(AuthorityFacts? facts, bool isQuarantined, DateTimeOffset now)
    {
        var mode = facts?.Mode ?? _config.Authority.Mode;
        var modeLabel = mode == NoeAuthorityMode.Quorum ? "Mode B" : "Mode A";
        if (facts is null && !isQuarantined)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.Authority,
                "Authority",
                $"{modeLabel} · Unknown",
                "Live authority facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var anchorName = string.IsNullOrWhiteSpace(facts?.AnchorName) ? _config.Node.Name : facts!.AnchorName;
        var term = facts?.Term ?? 1;
        var healthy = facts?.Healthy ?? !isQuarantined;
        var pending = facts?.PendingAuthorityCommands ?? 0;

        var health = isQuarantined || !healthy
            ? TileHealth.Critical
            : pending > 0 ? TileHealth.Warning : TileHealth.Healthy;

        var value = isQuarantined ? $"{modeLabel} · Quarantined" : $"{modeLabel} · T{term}";
        var detail = facts?.Detail ?? (isQuarantined
            ? $"Authority claim disabled on {anchorName} until restore quarantine is cleared."
            : healthy
                ? $"Anchor {anchorName} reachable; {pending} pending_authority commands queued."
                : $"Authority anchor {anchorName} unreachable; {pending} pending_authority commands queued.");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.Authority,
            "Authority",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts?.UpdatedAtUtc ?? now);
    }

    private RecoverabilityTileFact BuildBackupsDrillsTile(
        BackupsAndDrillsFacts? facts,
        IReadOnlyList<BackupSummary> localBackups,
        string? backupListError,
        BackupDrillHistorySnapshot? localDrill,
        DateTimeOffset now)
    {
        if (backupListError is not null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.BackupsDrills,
                "Backups & drills",
                "Backup error",
                DoctorSecretRedactor.RedactText($"Failed to list backups: {backupListError}"),
                TileHealth.Critical,
                ActionLabel: "Run restore drill",
                ActionEndpoint: "/cmd/backup/drill",
                UpdatedAtUtc: now);
        }

        var thresholdDays = Math.Max(1, facts?.ThresholdDays ?? _options.BackupDrillThresholdDays);
        var lastBackupAt = facts?.LastBackupAtUtc ?? (localBackups.Count > 0 ? localBackups[0].CreatedAtUtc : null);
        var backupCount = facts?.BackupCount ?? localBackups.Count;
        var lastDrillAt = facts?.LastDrillAtUtc ?? localDrill?.LastDrillAtUtc;
        var lastDrillPassed = facts?.LastDrillPassed ?? localDrill?.LastDrillPassed;

        TileHealth health;
        string value;
        string detail;

        if (lastDrillPassed == false)
        {
            health = TileHealth.Critical;
            value = "Drill failed";
            detail = facts?.Detail ?? $"Last restore drill failed: {localDrill?.FailureReason ?? "verification failure"}.";
        }
        else if (backupCount == 0 || lastBackupAt is null)
        {
            health = TileHealth.Warning;
            value = "No backups";
            detail = facts?.Detail ?? "No backup generation recorded yet; run 'noe backup create' and 'noe drill'.";
        }
        else if (lastDrillAt is null || lastDrillPassed != true)
        {
            var backupAgeDays = Math.Max(0, (int)Math.Floor((now - lastBackupAt.Value).TotalDays));
            health = TileHealth.Warning;
            value = $"{backupAgeDays}d (no drill)";
            detail = facts?.Detail ?? $"{backupCount} backup(s) available, but no passing restore drill recorded.";
        }
        else
        {
            var drillAgeDays = Math.Max(0, (int)Math.Floor((now - lastDrillAt.Value).TotalDays));
            var backupAgeDays = Math.Max(0, (int)Math.Floor((now - lastBackupAt.Value).TotalDays));
            var oldestDays = Math.Max(drillAgeDays, backupAgeDays);

            health = oldestDays > thresholdDays ? TileHealth.Warning : TileHealth.Healthy;
            value = drillAgeDays == 0 ? "<1d ago" : $"{drillAgeDays}d ago";
            detail = facts?.Detail ?? (health == TileHealth.Healthy
                ? $"Last verified empty-node restore drill passed ({backupCount} backup generation(s) present)."
                : $"Backup/drill age ({oldestDays}d) exceeds {thresholdDays}-day drill threshold.");
        }

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.BackupsDrills,
            "Backups & drills",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            ActionLabel: health != TileHealth.Healthy ? "Run restore drill" : null,
            ActionEndpoint: health != TileHealth.Healthy ? "/cmd/backup/drill" : null,
            UpdatedAtUtc: lastDrillAt ?? lastBackupAt ?? now);
    }

    private async ValueTask<RecoverabilityTileFact> BuildProviderImageCompatTileAsync(
        ProviderImageCompatFacts? facts,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var total = facts?.TotalCount ?? ProviderGeneration.ParityEntries.Count;
        int passing;
        bool imageStale = facts?.ImageStale ?? false;
        string? baseTag = facts?.BaseSnapshotTag;

        if (facts is not null)
        {
            passing = facts.PassingCount;
        }
        else if (_harnessParityProbe is not null)
        {
            var entries = await _harnessParityProbe.GetParityStatusAsync(ct).ConfigureAwait(false);
            passing = entries.Count(static e => e.Passing);
        }
        else if (_providerRegistry is not null)
        {
            var map = _providerRegistry.ListParityGenerations();
            passing = ProviderGeneration.ParityEntries.Count(e => map.TryGetValue(e, out var list) && list.Count > 0);
        }
        else
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.ProviderImageCompat,
                "Provider & image compat",
                "Unknown",
                "Harness parity probe not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var health = passing < total
            ? TileHealth.Critical
            : imageStale ? TileHealth.Warning : TileHealth.Healthy;

        var value = $"{passing}/{total} pass";
        var detail = facts?.Detail ?? (health == TileHealth.Healthy
            ? $"All {total} harness parity contracts green{(string.IsNullOrWhiteSpace(baseTag) ? string.Empty : $" on {baseTag}")}."
            : passing < total
                ? $"Only {passing}/{total} day-1 harness parity contracts passing."
                : "Golden image snapshot is stale (> 30 days).");

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.ProviderImageCompat,
            "Provider & image compat",
            value,
            DoctorSecretRedactor.RedactText(detail),
            health,
            UpdatedAtUtc: facts?.UpdatedAtUtc ?? now);
    }

    private RecoverabilityTileFact BuildAgent37NativeBackupsTile(Agent37NativeBackupsFacts? facts, DateTimeOffset now)
    {
        var enabled = facts?.Enabled ?? (_config.Sandboxes.Pools.Count > 0);
        if (!enabled)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.Agent37NativeBackups,
                "Agent 37 native backups",
                "Disabled",
                DoctorSecretRedactor.RedactText(facts?.Detail ?? "StaticHostProvider-only mode; Agent 37 native snapshots not applicable."),
                TileHealth.Info,
                UpdatedAtUtc: facts?.UpdatedAtUtc ?? now);
        }

        if (facts is null)
        {
            return new RecoverabilityTileFact(
                RecoverabilityTileKeys.Agent37NativeBackups,
                "Agent 37 native backups",
                "Unknown",
                "Agent 37 native backup facts source not configured.",
                TileHealth.Info,
                UpdatedAtUtc: now);
        }

        var nightly = facts.NightlyCount;
        var manual = facts.ManualCount;
        var detail = facts.Detail ?? $"{nightly} nightly + {manual} manual provider snapshot available (included free, informational).";

        return new RecoverabilityTileFact(
            RecoverabilityTileKeys.Agent37NativeBackups,
            "Agent 37 native backups",
            $"{nightly} + {manual}",
            DoctorSecretRedactor.RedactText(detail),
            TileHealth.Info,
            UpdatedAtUtc: facts?.UpdatedAtUtc ?? now);
    }

    private async ValueTask<QuarantineFileDocument?> TryReadQuarantineStateAsync(CancellationToken ct)
    {
        var path = Path.Combine(_paths.Root, RestoreQuarantineState.QuarantineFileName);
        if (!File.Exists(path))
        {
            return null;
        }

        try
        {
            var bytes = await File.ReadAllBytesAsync(path, ct).ConfigureAwait(false);
            return JsonSerializer.Deserialize(bytes, DiagnosticsJsonContext.Default.QuarantineFileDocument);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return new QuarantineFileDocument(
                RestoreQuarantineState.CurrentSchemaVersion,
                Quarantined: true,
                Reason: "unreadable_quarantine_file",
                BackupGenerationId: "unknown",
                SourcePeerId: null,
                SourceIncarnation: null,
                NewIncarnation: null,
                RestoredAtUtc: _timeProvider.GetUtcNow(),
                QuarantinedEffectsCount: 0,
                ExternalEffectsDisabled: true,
                AuthorityClaimDisabled: true);
        }
    }

    private static string FormatByteLag(long lagBytes)
    {
        if (lagBytes <= 0)
        {
            return "0 B lag";
        }

        if (lagBytes < 1024)
        {
            return $"{lagBytes.ToString(CultureInfo.InvariantCulture)} B lag";
        }

        if (lagBytes < 1024 * 1024)
        {
            return $"{(lagBytes / 1024.0).ToString("0.0", CultureInfo.InvariantCulture)} KB lag";
        }

        return $"{(lagBytes / (1024.0 * 1024.0)).ToString("0.0", CultureInfo.InvariantCulture)} MB lag";
    }
}
