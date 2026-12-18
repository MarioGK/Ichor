using System.Text;
using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

internal static class AuditJsonlFormatter
{
    public static string ToPolicyDbValue(RunAsPolicy policy) => policy switch
    {
        RunAsPolicy.Actor => "actor",
        RunAsPolicy.BotDefault => "bot_default",
        RunAsPolicy.ExplicitGrant => "explicit_grant",
        _ => throw new ArgumentOutOfRangeException(nameof(policy), policy, "Unsupported RunAsPolicy.")
    };

    public static RunAsPolicy ParsePolicyDbValue(string value) => value switch
    {
        "actor" => RunAsPolicy.Actor,
        "bot_default" => RunAsPolicy.BotDefault,
        "explicit_grant" => RunAsPolicy.ExplicitGrant,
        _ => throw new InvalidOperationException($"Unknown run_as_policy value '{value}'.")
    };

    public static string FormatTargetRef(ResourceRef target) =>
        string.Concat(target.Kind, ":", target.Id);

    public static AuditExportEntry ToExportEntry(AuditRecord record)
    {
        AuditLogEntry entry = record.Entry;
        return new AuditExportEntry(
            AuditId: entry.AuditId,
            WorkspaceId: entry.WorkspaceId.Value,
            ProjectId: record.ProjectId?.Value ?? entry.Target.ProjectId?.Value,
            Kind: entry.Action,
            ActorUserId: entry.Attribution.ActorUserId?.Value,
            RunAsUserId: entry.Attribution.RunAsUserId?.Value,
            RunAsPolicy: ToPolicyDbValue(entry.Attribution.RunAsPolicy),
            GrantId: entry.Attribution.GrantId?.Value,
            AuthorityTerm: entry.Attribution.AuthorityTerm.Value,
            TargetRef: FormatTargetRef(entry.Target),
            DetailsDigest: entry.DetailsDigest.Value,
            Summary: record.Summary,
            OccurredAt: entry.At);
    }

    public static string FormatJsonl(IEnumerable<AuditRecord> records)
    {
        var sb = new StringBuilder();
        foreach (AuditRecord record in records)
        {
            AuditExportEntry export = ToExportEntry(record);
            string line = JsonSerializer.Serialize(export, MultiplayerJsonContext.Default.AuditExportEntry);
            sb.Append(line);
            sb.Append('\n');
        }

        return sb.ToString();
    }

    public static bool MatchesFilter(AuditRecord record, AuditQueryFilter filter)
    {
        AuditLogEntry entry = record.Entry;
        if (filter.WorkspaceId is { } ws && entry.WorkspaceId != ws)
        {
            return false;
        }

        if (filter.ActorUserId is { } actor && entry.Attribution.ActorUserId != actor)
        {
            return false;
        }

        if (filter.ProjectId is { } project)
        {
            ProjectId? recordProject = record.ProjectId ?? entry.Target.ProjectId;
            if (recordProject != project)
            {
                return false;
            }
        }

        if (!string.IsNullOrEmpty(filter.Action)
            && !string.Equals(entry.Action, filter.Action, StringComparison.Ordinal))
        {
            return false;
        }

        if (!string.IsNullOrEmpty(filter.TargetKind)
            && !string.Equals(entry.Target.Kind, filter.TargetKind, StringComparison.Ordinal))
        {
            return false;
        }

        return true;
    }
}
