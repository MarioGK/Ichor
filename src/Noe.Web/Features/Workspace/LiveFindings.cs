using Noe.Primitives;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

internal static class LiveFindings
{
    internal static bool Has(this Unit db, string table) => db.HasTable(table);

    internal static IReadOnlyList<SeededReviewFinding> Read(Unit db, ProjectId project)
    {
        if (!db.Has("review_findings") || !db.Has("verification_rounds"))
            return [];

        return db.Query("""
            SELECT f.finding_id,f.file_path,f.line,f.severity,coalesce(a.status,f.triage),f.summary,f.suggestion,f.updated_at_ms
            FROM review_findings f JOIN verification_rounds v USING(round_key)
            LEFT JOIN app_diff_triages a ON a.project_id=v.project_id AND a.finding_id=f.finding_id
            WHERE v.project_id=$0 AND v.superseded_at_ms IS NULL LIMIT 500
            """, r => new SeededReviewFinding(new(r.GetString(0)), r.GetString(1), r.GetInt32(2), Enum.Parse<FindingSeverity>(r.GetString(3), true),
                Enum.Parse<FindingTriage>(r.GetString(4), true), r.GetString(5), r.Optional(6) ?? "", "Review", r.Date(7)), project.Value);
    }

    /// <summary>Shows each finding at its file, also when the file did not change.</summary>
    internal static IReadOnlyList<SeededDiffFile> AddTo(IReadOnlyList<SeededDiffFile> changes, IReadOnlyList<SeededReviewFinding> findings)
    {
        if (findings.Count == 0) return changes;
        var files = changes.ToDictionary(f => f.Path, StringComparer.Ordinal);
        foreach (var group in findings.GroupBy(f => f.FilePath))
            files[group.Key] = (files.GetValueOrDefault(group.Key) ?? new(group.Key, 0, 0, [], [])) with { Findings = group.ToArray() };
        return [.. files.Values];
    }
}
