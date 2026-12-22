using System.Globalization;
using System.Text.Json;
using Noe.Data.Backup;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Check 10: Checks backup recency via <see cref="BackupService.ListBackupsAsync"/> and last restore drill status.</summary>
public sealed class BackupRecencyDrillDoctorProbe : INoeDoctorProbe
{
    private readonly BackupService _backupService;
    private readonly IBackupDrillHistoryProbe _drillHistoryProbe;
    private readonly NoeDiagnosticsOptions _options;

    public BackupRecencyDrillDoctorProbe(
        BackupService backupService,
        IBackupDrillHistoryProbe? drillHistoryProbe = null,
        NoeDiagnosticsOptions? options = null)
    {
        _backupService = backupService ?? throw new ArgumentNullException(nameof(backupService));
        _drillHistoryProbe = drillHistoryProbe ?? new FileBackupDrillHistoryProbe();
        _options = options ?? new NoeDiagnosticsOptions();
    }

    public string Id => DoctorCheckIds.BackupRecencyDrill;
    public string Category => "recoverability";
    public string Title => "Backup Recency & Restore Drill Status";
    public int Order => 10;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var backupRoot = context.Paths.Backups;
        var backups = await _backupService.ListBackupsAsync(backupRoot, ct).ConfigureAwait(false);
        var lastDrill = await _drillHistoryProbe.GetLastDrillAsync(backupRoot, ct).ConfigureAwait(false);

        var now = context.TimeProvider.GetUtcNow();
        var thresholdDays = Math.Max(1, _options.BackupDrillThresholdDays);
        var threshold = TimeSpan.FromDays(thresholdDays);

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["backupRoot"] = backupRoot,
            ["backupCount"] = backups.Count.ToString(CultureInfo.InvariantCulture),
            ["thresholdDays"] = thresholdDays.ToString(CultureInfo.InvariantCulture),
        };

        var latestBackup = backups.Count > 0 ? backups[0] : null;
        if (latestBackup is not null)
        {
            details["latestBackupGenerationId"] = latestBackup.GenerationId;
            details["latestBackupCreatedAtUtc"] = latestBackup.CreatedAtUtc.ToString("O", CultureInfo.InvariantCulture);
            details["latestBackupAgeDays"] = ((int)Math.Max(0, Math.Floor((now - latestBackup.CreatedAtUtc).TotalDays))).ToString(CultureInfo.InvariantCulture);
        }

        if (lastDrill is not null)
        {
            if (lastDrill.LastDrillAtUtc is { } drillAt)
            {
                details["lastDrillAtUtc"] = drillAt.ToString("O", CultureInfo.InvariantCulture);
                details["lastDrillAgeDays"] = ((int)Math.Max(0, Math.Floor((now - drillAt).TotalDays))).ToString(CultureInfo.InvariantCulture);
            }

            if (lastDrill.LastDrillPassed is { } passed)
            {
                details["lastDrillPassed"] = passed.ToString();
            }

            if (!string.IsNullOrWhiteSpace(lastDrill.LastDrillGenerationId))
            {
                details["lastDrillGenerationId"] = lastDrill.LastDrillGenerationId;
            }
        }

        if (lastDrill?.LastDrillPassed == false)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Last restore drill failed ({lastDrill.LastDrillGenerationId ?? "unknown"}): {lastDrill.FailureReason ?? "verification failure"}.",
                "Run 'noe backup verify' and 'noe drill' to diagnose and establish a passing recovery point.",
                0,
                details);
        }

        if (latestBackup is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"No backup generations found in '{backupRoot}'.",
                "Run 'noe backup create' followed by 'noe drill' to create and verify a recovery point.",
                0,
                details);
        }

        var backupAge = now - latestBackup.CreatedAtUtc;
        if (backupAge > threshold)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Latest backup '{latestBackup.GenerationId}' is {(int)Math.Floor(backupAge.TotalDays)} day(s) old (> {thresholdDays}d threshold).",
                "Run 'noe backup create' to capture a fresh backup generation.",
                0,
                details);
        }

        if (lastDrill is null || lastDrill.LastDrillAtUtc is null || lastDrill.LastDrillPassed != true)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Latest backup '{latestBackup.GenerationId}' is fresh, but no passing restore drill is recorded.",
                "Run 'noe drill' to execute an isolated empty-node quarantine restore verification.",
                0,
                details);
        }

        var drillAge = now - lastDrill.LastDrillAtUtc.Value;
        if (drillAge > threshold)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Last passing restore drill is {(int)Math.Floor(drillAge.TotalDays)} day(s) old (> {thresholdDays}d threshold).",
                "Run 'noe drill' to verify empty-node restoreability within the 14-day drill policy.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Latest backup '{latestBackup.GenerationId}' and restore drill are verified and within {thresholdDays} days.",
            null,
            0,
            details);
    }
}

/// <summary>Check 11: Fails closed if <c>quarantine.json</c> is present in <c>NOE_HOME</c> (§21.3).</summary>
public sealed class QuarantineStateDoctorProbe : INoeDoctorProbe
{
    public string Id => DoctorCheckIds.QuarantineState;
    public string Category => "recoverability";
    public string Title => "Restore Quarantine State";
    public int Order => 11;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var quarantinePath = Path.Combine(context.Paths.Root, RestoreQuarantineState.QuarantineFileName);
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["quarantineFile"] = quarantinePath,
            ["quarantined"] = "false",
        };

        if (!File.Exists(quarantinePath))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                "Node is not in restore quarantine mode (no quarantine.json present).",
                null,
                0,
                details);
        }

        details["quarantined"] = "true";
        QuarantineFileDocument? state = null;
        try
        {
            var bytes = await File.ReadAllBytesAsync(quarantinePath, ct).ConfigureAwait(false);
            state = JsonSerializer.Deserialize(bytes, DiagnosticsJsonContext.Default.QuarantineFileDocument);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            details["parseError"] = ex.Message;
        }

        if (state is not null)
        {
            var generationId = state.BackupGenerationId ?? "unknown";
            var reason = state.Reason ?? RestoreQuarantineState.RestoredFromBackupReason;
            var newIncarnation = state.NewIncarnation ?? "unknown";
            details["backupGenerationId"] = generationId;
            details["reason"] = reason;
            details["newIncarnation"] = newIncarnation;
            details["quarantinedEffectsCount"] = state.QuarantinedEffectsCount.ToString(CultureInfo.InvariantCulture);
            details["externalEffectsDisabled"] = state.ExternalEffectsDisabled.ToString();
            details["authorityClaimDisabled"] = state.AuthorityClaimDisabled.ToString();

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Node is in restore quarantine mode (generation={generationId}, incarnation={newIncarnation}, reason={reason}). External effects and authority claims are disabled.",
                "Verify restored data, reconcile outcome_unknown effects, and explicitly clear quarantine before returning the node to service.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Fail,
            $"quarantine.json exists at '{quarantinePath}' and cannot be verified as cleared (fail-closed).",
            "Inspect quarantine.json, complete restore verification, and explicitly clear quarantine.",
            0,
            details);
    }
}
