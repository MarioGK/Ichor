using Noe.Abstractions.Queues;
using Noe.Data.Entities;
using Noe.Primitives;

namespace Noe.Sandboxes.Lifecycle;

public sealed record SandboxEvacuationOptions
{
    public PeerId? ExpectedAnchorPeerId { get; init; }
    public TimeSpan RestoreDrillMaxAge { get; init; } = TimeSpan.FromDays(7);
}

/// <summary>Read durable T21 evidence in the same write transaction as deletion authorization.</summary>
public interface IRestoreDrillGate
{
    bool IsVerified(IWriteUnit unit, SandboxId id, JournalGeneration generation, DateTimeOffset now);
}

/// <summary>T21 verifies the evacuation/restore path. Ordinary backup drills cannot authorize deletion.</summary>
public sealed class SqliteRestoreDrillGate(SandboxEvacuationOptions options) : IRestoreDrillGate
{
    public const string TargetKind = "evacuated_sandbox";

    public bool IsVerified(IWriteUnit unit, SandboxId id, JournalGeneration generation, DateTimeOffset now)
    {
        using var db = LifecycleDb.Open(unit);
        var latest = db.Set<RestoreDrillEntity>().Where(d => d.TargetKind == TargetKind)
            .OrderByDescending(d => d.ExecutedAtMs).ThenBy(d => d.Outcome == "passed")
            .FirstOrDefault();
        return latest is { Outcome: "passed", IntegrityOk: true, NewIncarnationMinted: true } &&
            !string.IsNullOrWhiteSpace(latest.BackupManifestId) &&
            latest.ExecutedAtMs <= now.ToUnixTimeMilliseconds() &&
            latest.ExecutedAtMs > now.ToUnixTimeMilliseconds() -
                Math.Min(options.RestoreDrillMaxAge.TotalMilliseconds, TimeSpan.FromDays(7).TotalMilliseconds);
    }
}
