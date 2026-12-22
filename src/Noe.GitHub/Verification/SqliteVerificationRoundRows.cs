using System.Collections.Immutable;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Noe.Abstractions.Queues;
using Noe.Contracts.Agents;
using Noe.Data;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.GitHub.Verification;

/// <summary>One instance per writer callback. All EF operations borrow the ledger's transaction.</summary>
public sealed class SqliteVerificationRoundRows(IWriteUnit unit, Func<AuthorityTerm> currentTerm)
    : ISqliteVerificationRoundRows
{
    // The migrated rows have millisecond timestamps and no record order or runner command.
    // Retain exact times and duration so a reloaded execution still hashes to its original receipt.
    private sealed record Execution(EvidenceId Id, DateTimeOffset At, string? Command = null, TimeSpan? Duration = null);
    private sealed record Metadata(Sha256Digest TreeDigest, ImmutableArray<CheckSourceIdentity> ExpectedExternalChecks,
        FindingSeverity BlockingSeverity, ImmutableArray<Execution> Evidence, ImmutableArray<FindingId> Findings,
        ImmutableArray<TriageRecord> Triage, ApprovalRecord? Approval, bool VerifiedEffectPlanned, string? ClosedReason,
        DateTimeOffset UpdatedAtUtc);

    private readonly Dictionary<RoundKey, VerificationRound?> _loaded = [];

    private NoeDbContext Open()
    {
        var db = new NoeDbContext(NoeDbContext.CreateOptions((SqliteConnection)unit.Connection));
        db.Database.UseTransaction(unit.Transaction);
        return db;
    }

    private NoeDbContext OpenReadOnly()
    {
        var db = new NoeDbContext(NoeDbContext.CreateNoTrackingOptions((SqliteConnection)unit.Connection));
        db.Database.UseTransaction(unit.Transaction);
        return db;
    }

    public VerificationRound? Latest(ProjectId projectId, string repositoryId, int prNumber)
    {
        string? key;
        using (var db = OpenReadOnly())
        {
            key = db.VerificationRounds.AsNoTracking()
                .Where(r => r.ProjectId == projectId.Value &&
                    r.RepositoryId == repositoryId && r.PrNumber == prNumber)
                .OrderByDescending(r => r.RoundNumber)
                .Select(r => r.RoundKey)
                .FirstOrDefault();
        }
        return key == null ? null : Get(new(key));
    }

    public VerificationRound? Get(RoundKey key)
    {
        if (_loaded.TryGetValue(key, out var existing)) return existing;
        using var db = OpenReadOnly();
        var row = db.VerificationRounds.AsNoTracking().SingleOrDefault(r => r.RoundKey == key.Value);
        return _loaded[key] = row == null ? null : Read(db, row);
    }

    private static VerificationRound Read(NoeDbContext db, VerificationRoundEntity row)
    {
        var key = new RoundKey(row.RoundKey);
        var json = db.Database.SqlQuery<string>($"""
            SELECT metadata_json AS Value FROM verification_round_metadata WHERE round_key={row.RoundKey}
            """).Single();
        var meta = JsonSerializer.Deserialize<Metadata>(json, NoeJsonConventions.Options)
            ?? throw new InvalidDataException("Missing verification round metadata.");
        var records = db.EvidenceRecords.AsNoTracking().Where(e => e.RoundKey == row.RoundKey).ToDictionary(e => e.EvidenceId);
        var attempts = db.CheckAttempts.AsNoTracking().Where(c => c.RoundKey == row.RoundKey).ToDictionary(c => c.CheckAttemptId);
        var findings = db.ReviewFindings.AsNoTracking().Where(f => f.RoundKey == row.RoundKey).ToDictionary(f => f.FindingId);
        if (meta.Evidence.Length != records.Count || meta.Findings.Length != findings.Count ||
            meta.UpdatedAtUtc.ToUnixTimeMilliseconds() != row.UpdatedAtMs)
            throw new InvalidDataException("Verification round metadata does not match its persisted records.");
        var evidence = new List<EvidenceRecord>();
        var external = new List<ExternalCheckRecord>();
        var checks = ImmutableArray.CreateBuilder<EvidenceCheckResult>();
        foreach (var execution in meta.Evidence)
        {
            if (!records.Remove(execution.Id.Value, out var e))
                throw new InvalidDataException("Missing or duplicate verification evidence.");
            var kind = Parse<EvidenceKind>(e.Kind);
            var verdict = Parse<EvidenceVerdict>(e.Verdict);
            if (kind == EvidenceKind.ExternalCi)
            {
                var attempt = attempts[e.EvidenceId];
                external.Add(new(execution.Id, new(e.SourceName!, e.SourceAppSlug!), e.Attempt,
                    new(e.HeadSha), verdict, attempt.DetailsUrl, execution.At));
                continue;
            }

            var artifacts = JsonSerializer.Deserialize<ImmutableArray<Sha256Digest>>(e.ArtifactDigestsJson);
            var env = e.EnvDigest.Length == 0 ? default : new Sha256Digest(e.EnvDigest);
            evidence.Add(new(execution.Id, key, kind, e.Subject, e.Attempt, new(e.HeadSha), new(e.TreeDigest),
                new(e.PolicyDigest), env, verdict, artifacts, null, execution.At));
            if (kind == EvidenceKind.Check && verdict != EvidenceVerdict.Pending)
            {
                var attempt = attempts[e.EvidenceId];
                checks.Add(new EvidenceCheckResult(execution.Id, e.Subject, execution.Command!, attempt.ExitCode!.Value,
                    execution.Duration!.Value, env, new(attempt.CheckDefinitionDigest!), new(attempt.DependencyInputsDigest!),
                    new(attempt.TreeShaBefore!), new(attempt.TreeShaAfter!), artifacts,
                    e.FaultKind == null ? null : Parse<FaultKind>(e.FaultKind), execution.At) with { ArtifactDigests = artifacts });
            }
        }

        var review = meta.Findings.Select(id =>
        {
            var f = findings[id.Value];
            return new ReviewFinding(id, f.FilePath, f.Line, Parse<FindingSeverity>(f.Severity),
                Parse<FindingTriage>(f.Triage), f.Angle, f.Summary, f.Suggestion);
        }).ToArray();
        var snapshot = new VerificationRoundSnapshot(key, new(row.ProjectId), row.RepositoryId, row.PrNumber,
            row.RoundNumber, new(row.HeadSha), new(row.BaseSha), new(row.PolicyDigest), row.IsMergeGroup,
            Parse<VerificationState>(row.State), JsonSerializer.Deserialize<string[]>(row.ExpectedRequiredChecksJson)!,
            evidence, external, review, row.UpdateAttempts, row.ProtectedPathTriggered, row.ProtectedPathApproved,
            meta.UpdatedAtUtc);
        if (meta.Approval is { } approval)
        {
            var record = db.ApprovalRecords.AsNoTracking().SingleOrDefault(a => a.ApprovalId == row.RoundKey);
            if (record == null || record.RoundKey != row.RoundKey || record.ProjectId != row.ProjectId ||
                record.SubjectKind != "protected_path" || record.Decision != "approved" ||
                record.ApprovedByUserId != approval.Owner.UserId?.Value ||
                record.DecidedAtMs != approval.ApprovedAtUtc.ToUnixTimeMilliseconds())
                throw new InvalidDataException("Protected-path approval does not match its persisted record.");
        }
        return new(snapshot, meta.TreeDigest, meta.ExpectedExternalChecks, meta.BlockingSeverity, checks.ToImmutable(),
            meta.Triage, meta.Approval, meta.VerifiedEffectPlanned, meta.ClosedReason);
    }

    public void Save(VerificationRound round)
    {
        var s = round.Snapshot;
        var previous = Get(s.RoundKey);
        using var db = Open();
        var term = currentTerm().Value;
        long now = s.UpdatedAtUtc.ToUnixTimeMilliseconds();
        var row = db.VerificationRounds.Find(s.RoundKey.Value);
        if (row == null)
        {
            db.Database.ExecuteSqlRaw("""
                CREATE TABLE IF NOT EXISTS verification_round_metadata (
                    round_key TEXT PRIMARY KEY REFERENCES verification_rounds(round_key) ON DELETE CASCADE,
                    metadata_json TEXT NOT NULL
                ) STRICT
                """);
            row = new()
            {
                RoundKey = s.RoundKey.Value, ProjectId = s.ProjectId.Value, RepositoryId = s.RepositoryId,
                PrNumber = s.PrNumber, RoundNumber = s.Round, HeadSha = s.HeadSha.Value, BaseSha = s.BaseSha.Value,
                PolicyDigest = s.PolicyDigest.Value, IsMergeGroup = s.IsMergeGroup, CreatedAtMs = now,
                ExpectedRequiredChecksJson = JsonSerializer.Serialize(s.ExpectedRequiredChecks),
                ProtectedPathTriggered = s.ProtectedPathTriggered
            };
            db.VerificationRounds.Add(row);
        }
        row.State = Name(s.VerificationState);
        row.UpdateAttempts = s.UpdateAttempts;
        row.ProtectedPathApproved = s.ProtectedPathApproved;
        row.AuthorityTerm = term;
        row.UpdatedAtMs = now;
        if (s.VerificationState == VerificationState.Verified) row.VerifiedAtMs ??= now;
        if (s.VerificationState == VerificationState.Superseded) row.SupersededAtMs ??= now;

        var checks = round.CheckResults.ToDictionary(c => c.EvidenceId);
        // Both collections are append-only, independently of their attempt numbers or delivery times.
        foreach (var e in s.Evidence.Skip(previous?.Snapshot.Evidence.Count ?? 0))
            Append(db, e, checks.GetValueOrDefault(e.EvidenceId), null);
        foreach (var c in s.ExternalChecks.Skip(previous?.Snapshot.ExternalChecks.Count ?? 0))
            Append(db, new(c.EvidenceId, s.RoundKey, EvidenceKind.ExternalCi, c.Source.Name, c.Attempt,
                c.HeadSha, round.TreeDigest, s.PolicyDigest, default, c.Verdict, [], c.Source, c.RecordedAtUtc),
                null, c.DetailsUrl);
        SaveFindings(db, round, term, now);
        if (previous?.Approval == null && round.Approval is { } approval)
            db.ApprovalRecords.Add(new()
            {
                ApprovalId = s.RoundKey.Value, RoundKey = s.RoundKey.Value, ProjectId = s.ProjectId.Value,
                SubjectKind = "protected_path", SubjectRef = s.RoundKey.Value, SubjectDigest = s.PolicyDigest.Value,
                Decision = "approved", ApprovedByUserId = approval.Owner.UserId!.Value.Value,
                AuthorityTerm = term, DecidedAtMs = approval.ApprovedAtUtc.ToUnixTimeMilliseconds()
            });

        db.SaveChanges();
        var executions = s.Evidence.Select(e =>
        {
            var check = checks.GetValueOrDefault(e.EvidenceId);
            return new Execution(e.EvidenceId, e.CreatedAtUtc, check?.Command, check?.Duration);
        }).Concat(s.ExternalChecks.Select(c => new Execution(c.EvidenceId, c.RecordedAtUtc)));
        var meta = new Metadata(round.TreeDigest, round.ExpectedExternalChecks, round.BlockingSeverity,
            executions.ToImmutableArray(), s.Findings.Select(f => f.FindingId).ToImmutableArray(), round.Triage,
            round.Approval, round.VerifiedEffectPlanned, round.ClosedReason, s.UpdatedAtUtc);
        var json = JsonSerializer.Serialize(meta, NoeJsonConventions.Options);
        db.Database.ExecuteSql($"""
            INSERT INTO verification_round_metadata(round_key, metadata_json) VALUES ({row.RoundKey}, {json})
            ON CONFLICT(round_key) DO UPDATE SET metadata_json=excluded.metadata_json
            """);
        _loaded[s.RoundKey] = round;
    }

    private static void Append(NoeDbContext db, EvidenceRecord e, EvidenceCheckResult? check, string? detailsUrl)
    {
        var fault = check?.FaultKind is { } kind ? Name(kind) : null;
        var started = e.CreatedAtUtc.ToUnixTimeMilliseconds();
        db.EvidenceRecords.Add(new()
        {
            EvidenceId = e.EvidenceId.Value, RoundKey = e.RoundKey.Value, Kind = Name(e.Kind), Subject = e.Subject,
            Attempt = e.Attempt, HeadSha = e.HeadSha.Value, TreeDigest = e.TreeDigest.Value,
            PolicyDigest = e.PolicyDigest.Value, EnvDigest = e.EnvDigest.Value, Verdict = Name(e.Verdict),
            ArtifactDigestsJson = JsonSerializer.Serialize(e.ArtifactRefs), FaultKind = fault,
            SourceName = e.SourceIdentity?.Name, SourceAppSlug = e.SourceIdentity?.AppSlug, CreatedAtMs = started
        });
        if (e.Kind is not (EvidenceKind.Check or EvidenceKind.ExternalCi)) return;
        db.CheckAttempts.Add(new()
        {
            CheckAttemptId = e.EvidenceId.Value, EvidenceId = e.EvidenceId.Value, RoundKey = e.RoundKey.Value,
            CheckName = e.Subject, AppSlug = e.SourceIdentity?.AppSlug, IsExternal = e.Kind == EvidenceKind.ExternalCi,
            Attempt = e.Attempt, HeadSha = e.HeadSha.Value, Verdict = Name(e.Verdict), DetailsUrl = detailsUrl,
            ExitCode = check?.ExitCode, DurationMs = check?.Duration.Ticks / TimeSpan.TicksPerMillisecond,
            TreeShaBefore = check?.TreeShaBefore.Value, TreeShaAfter = check?.TreeShaAfter.Value,
            EnvDigest = check?.EnvDigest.Value, CheckDefinitionDigest = check?.CheckDefinitionDigest.Value,
            DependencyInputsDigest = check?.DependencyInputsDigest.Value, FaultKind = fault, StartedAtMs = started,
            CompletedAtMs = e.Verdict == EvidenceVerdict.Pending ? null :
                (e.CreatedAtUtc + (check?.Duration ?? TimeSpan.Zero)).ToUnixTimeMilliseconds()
        });
    }

    private static void SaveFindings(NoeDbContext db, VerificationRound round, long term, long now)
    {
        var s = round.Snapshot;
        if (s.Findings.Count == 0) return;
        var records = db.ReviewFindings.Where(f => f.RoundKey == s.RoundKey.Value).ToDictionary(f => f.FindingId);
        foreach (var f in s.Findings)
        {
            if (!records.TryGetValue(f.FindingId.Value, out var row))
            {
                row = new()
                {
                    FindingId = f.FindingId.Value, RoundKey = s.RoundKey.Value, HeadSha = s.HeadSha.Value,
                    Severity = Name(f.Severity), Angle = f.Angle, FilePath = f.FilePath, Line = f.Line,
                    Summary = f.Summary, Suggestion = f.Suggestion, CreatedAtMs = now
                };
                db.ReviewFindings.Add(row);
            }
            else if (row.Triage == Name(f.Triage)) continue;
            var triage = round.Triage.FirstOrDefault(t => t.FindingId == f.FindingId);
            row.Triage = Name(f.Triage);
            row.ResolvedByUserId = triage?.ActorUserId.Value;
            row.AuthorityTerm = term;
            row.UpdatedAtMs = triage?.TriagedAtUtc.ToUnixTimeMilliseconds() ?? now;
        }
    }

    private static string Name<T>(T value) where T : struct, Enum =>
        JsonNamingPolicy.SnakeCaseLower.ConvertName(value.ToString());

    private static T Parse<T>(string value) where T : struct, Enum =>
        Enum.Parse<T>(value.Replace("_", "", StringComparison.Ordinal), ignoreCase: true);
}
