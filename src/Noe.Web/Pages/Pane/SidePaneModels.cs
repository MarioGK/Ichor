using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Pages.Pane;

public sealed record SidePaneTabMeta(string Id, string Label, string Subtitle, string Icon, bool Wide);

public static class SidePaneTabs
{
    public const string Thread = "thread";
    public const string Subagents = "subagents";
    public const string Diffs = "diffs";
    public const string Terminal = "terminal";
    public const string Drive = "drive";
    public const string Library = "library";
    public const string Prs = "prs";
    public const string Preview = "preview";

    public static IReadOnlyList<SidePaneTabMeta> All { get; } =
    [
        new(Thread, "Thread", "Specialist transcript & ownership", "bot", false),
        new(Subagents, "Subagents", "Live swarm execution & control", "zap", true),
        new(Diffs, "Diffs", "Unified patch, triage & checkpoints", "file-code", true),
        new(Terminal, "Terminal", "Authenticated sandbox PTY", "terminal", true),
        new(Drive, "Drive", "Versioned bot & team docs", "folder", false),
        new(Library, "Library", "Saved pages & bot reports", "layers", false),
        new(Prs, "PRs", "Stacked pull requests & verification", "git-pull-request", false),
        new(Preview, "Preview", "QA artifacts & sandboxed previews", "eye", true)
    ];

    public static string Normalize(string? tab)
    {
        if (string.IsNullOrWhiteSpace(tab))
        {
            return Diffs;
        }

        var normalized = tab.Trim().ToLowerInvariant();
        return normalized switch
        {
            Thread => Thread,
            Subagents or "inspect" => Subagents,
            Diffs or "diff" or "pow" => Diffs,
            Terminal or "pty" => Terminal,
            Drive => Drive,
            Library or "pages" => Library,
            Prs or "pr" => Prs,
            Preview or "previews" => Preview,
            _ => Diffs
        };
    }

    public static SidePaneTabMeta GetMeta(string? tab)
    {
        var key = Normalize(tab);
        foreach (var item in All)
        {
            if (string.Equals(item.Id, key, StringComparison.Ordinal))
            {
                return item;
            }
        }

        return All[2];
    }
}

public sealed record PaneThreadContext(
    ThreadId ThreadId,
    string Title,
    NoeBotStatus Status,
    string ModelProfile,
    OwnerEpoch OwnerEpoch,
    NoeSpecialistRole? Specialist = null,
    string? SandboxName = null,
    string? SandboxId = null,
    bool IsTakenOver = false,
    string? TakenOverBy = null,
    decimal CostUsd = 0m,
    long Tokens = 0,
    double? CacheHitPercent = null,
    bool HasMoreHistory = false,
    long? EarliestSeq = null,
    IReadOnlyList<NoeMessageModel>? Messages = null,
    IReadOnlyList<SeededThreadLogEntry>? Logs = null);

public sealed record PaneSubagentRow(
    string SubagentId,
    string Label,
    NoeSpecialistRole Role,
    string Model,
    ThreadStatus Status,
    long Tokens,
    decimal CostUsd,
    string CurrentTask,
    string? BranchOrWorktree = null,
    TimeSpan? Elapsed = null,
    string? ThreadId = null);

public sealed record PaneCheckpointItem(
    string CheckpointId,
    string Label,
    string ShortSha,
    DateTimeOffset CreatedAt,
    bool HasGaps = false,
    string? GapSummary = null);

public sealed record PaneDriveProposalView(
    DriveLearningProposal Proposal,
    string ProposedByLabel,
    DateTimeOffset ProposedAt);

public sealed record PaneLibraryItem(
    string PageId,
    string Title,
    string AuthorLabel,
    DateTimeOffset UpdatedAt,
    string Summary,
    bool IsPinned = false,
    string? Kind = null);

public sealed record PanePrCheckDetail(
    int PrNumber,
    string HeadSha,
    string BaseSha,
    string PolicyDigest,
    bool MergeQueueEnabled,
    bool StrictUpToDate,
    bool ProtectedPathsTouched,
    IReadOnlyList<NoeCheckResult> Checks,
    bool CanRevert = false);

public sealed record PanePreviewScreenshot(
    string Id,
    string Caption,
    string ImageUrl,
    string? Alt = null,
    string? Viewport = null);

public sealed record PaneDiffTotals(
    int FileCount,
    int Additions,
    int Deletions,
    int OpenFindings,
    int ResolvedFindings,
    int IrrelevantFindings);

public static partial class SidePaneFormatting
{
    public static string BuildUnifiedDiff(IReadOnlyList<SeededDiffFile>? files)
    {
        if (files is null || files.Count == 0)
        {
            return string.Empty;
        }

        var sb = new StringBuilder();
        foreach (var file in files)
        {
            var normalizedPath = file.Path.TrimStart('/');
            if (sb.Length > 0)
            {
                sb.Append('\n');
            }

            sb.Append("diff --git a/").Append(normalizedPath).Append(" b/").Append(normalizedPath).Append('\n');
            sb.Append("--- a/").Append(normalizedPath).Append('\n');
            sb.Append("+++ b/").Append(normalizedPath).Append('\n');

            foreach (var hunk in file.Hunks)
            {
                sb.Append(hunk.Header).Append('\n');
                foreach (var line in hunk.Lines)
                {
                    sb.Append(line.Kind).Append(line.Text).Append('\n');
                }
            }
        }

        return sb.ToString();
    }

    public static PaneDiffTotals ComputeDiffTotals(
        IReadOnlyList<SeededDiffFile>? files,
        IReadOnlyList<SeededReviewFinding>? extraFindings = null)
    {
        var fileCount = files?.Count ?? 0;
        var additions = 0;
        var deletions = 0;
        var open = 0;
        var resolved = 0;
        var irrelevant = 0;
        var seen = new HashSet<string>(StringComparer.Ordinal);

        if (files is not null)
        {
            foreach (var file in files)
            {
                additions += file.Additions;
                deletions += file.Deletions;
                foreach (var finding in file.Findings)
                {
                    if (!seen.Add(finding.FindingId.Value))
                    {
                        continue;
                    }

                    CountFinding(finding.Triage, ref open, ref resolved, ref irrelevant);
                }
            }
        }

        if (extraFindings is not null)
        {
            foreach (var finding in extraFindings)
            {
                if (!seen.Add(finding.FindingId.Value))
                {
                    continue;
                }

                CountFinding(finding.Triage, ref open, ref resolved, ref irrelevant);
            }
        }

        return new PaneDiffTotals(fileCount, additions, deletions, open, resolved, irrelevant);
    }

    public static IReadOnlyList<SeededReviewFinding> CollectFindings(
        IReadOnlyList<SeededDiffFile>? files,
        IReadOnlyList<SeededReviewFinding>? extraFindings = null)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var list = new List<SeededReviewFinding>();

        if (files is not null)
        {
            foreach (var file in files)
            {
                foreach (var finding in file.Findings)
                {
                    if (seen.Add(finding.FindingId.Value))
                    {
                        list.Add(finding);
                    }
                }
            }
        }

        if (extraFindings is not null)
        {
            foreach (var finding in extraFindings)
            {
                if (seen.Add(finding.FindingId.Value))
                {
                    list.Add(finding);
                }
            }
        }

        return list;
    }

    /// <summary>
    /// Neutralizes HTML5 script-data breakout sequences inside &lt;script type="text/plain"&gt;
    /// without HTML-entity encoding ordinary diff characters (&lt;, &gt;, &amp;).
    /// </summary>
    public static string EscapeInlineScriptText(string? raw)
    {
        if (string.IsNullOrEmpty(raw))
        {
            return string.Empty;
        }

        var escaped = ScriptCloseRegex().Replace(raw, static match => "<\\/" + match.Value[2..]);
        return escaped.Replace("<!--", "<\\!--", StringComparison.Ordinal);
    }

    /// <summary>
    /// Reflection-free JSON serialization matching <c>noe-diff.js</c> <c>normalizeFinding</c>.
    /// Uses <see cref="JavaScriptEncoder.Default"/> so &lt;, &gt;, &amp;, ', and " cannot break out of &lt;script&gt;.
    /// </summary>
    public static string SerializeFindingsJson(IReadOnlyList<SeededReviewFinding> findings)
    {
        if (findings.Count == 0)
        {
            return "[]";
        }

        using var buffer = new MemoryStream();
        var options = new JsonWriterOptions { Encoder = JavaScriptEncoder.Default };
        using (var writer = new Utf8JsonWriter(buffer, options))
        {
            writer.WriteStartArray();
            foreach (var f in findings)
            {
                writer.WriteStartObject();
                writer.WriteString("id", f.FindingId.Value);
                writer.WriteString("path", f.FilePath);
                writer.WriteString("side", "new");
                writer.WriteNumber("newLine", f.LineNumber);
                writer.WriteString("severity", f.Severity.ToString().ToLowerInvariant());
                writer.WriteString("title", f.Title);
                writer.WriteString("body", f.Body);
                writer.WriteString("role", f.AuthorLabel);
                writer.WriteString("status", f.Triage switch
                {
                    FindingTriage.Resolved => "resolved",
                    FindingTriage.Irrelevant => "irrelevant",
                    _ => "open"
                });
                writer.WriteEndObject();
            }

            writer.WriteEndArray();
        }

        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    public static string? SanitizeAllowlistedPreviewUrl(
        string? url,
        IReadOnlyCollection<string>? allowlistedHosts)
    {
        var safe = NoeDisplayHelpers.SanitizeUrl(url);
        if (safe is null || allowlistedHosts is null || allowlistedHosts.Count == 0)
        {
            return null;
        }

        if (!Uri.TryCreate(safe, UriKind.Absolute, out var uri))
        {
            return null;
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            return null;
        }

        var host = uri.Host;
        foreach (var entry in allowlistedHosts)
        {
            if (string.IsNullOrWhiteSpace(entry))
            {
                continue;
            }

            var pattern = entry.Trim();
            if (pattern.StartsWith('.'))
            {
                if (host.EndsWith(pattern, StringComparison.OrdinalIgnoreCase))
                {
                    return safe;
                }
            }
            else if (string.Equals(host, pattern, StringComparison.OrdinalIgnoreCase))
            {
                return safe;
            }
        }

        return null;
    }

    public static string? SanitizeImageUrl(string? url)
    {
        var safe = NoeDisplayHelpers.SanitizeUrl(url);
        if (safe is null)
        {
            return null;
        }

        if (safe.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return safe;
    }

    public static string SafeDomId(string? value, string fallback = "item")
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return fallback;
        }

        var sb = new StringBuilder(value.Length);
        foreach (var ch in value)
        {
            if (char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_')
            {
                sb.Append(char.ToLowerInvariant(ch));
            }
            else
            {
                sb.Append('-');
            }
        }

        return sb.Length > 0 ? sb.ToString() : fallback;
    }

    public static string FormatTimestamp(DateTimeOffset value) =>
        value == default ? string.Empty : value.ToString("HH:mm", CultureInfo.InvariantCulture);

    public static string EscapeSegment(string? value) =>
        Uri.EscapeDataString(string.IsNullOrWhiteSpace(value) ? string.Empty : value.Trim());

    public static string ShortDigest(string? digest, int length = 12) =>
        NoeDisplayHelpers.ShortSha(digest, length);

    private static void CountFinding(FindingTriage triage, ref int open, ref int resolved, ref int irrelevant)
    {
        switch (triage)
        {
            case FindingTriage.Resolved:
                resolved++;
                break;
            case FindingTriage.Irrelevant:
                irrelevant++;
                break;
            default:
                open++;
                break;
        }
    }

    [GeneratedRegex("</script", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ScriptCloseRegex();
}
