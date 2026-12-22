using System.Text.RegularExpressions;
using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor.Components;

public partial class BotStream
{
    // Generate the matcher at build time so cold compilation cannot consume the match budget. The budget is
    // wall-clock time over at most 2 KB, so it leaves room for a busy server; a miss drops the file count.
    [GeneratedRegex(
        @"(?<![\w/.-])(?:[\w.-]+/)*[\w.-]+\.(?:cs|razor|cshtml|ts|tsx|js|jsx|mjs|css|html|json|yml|yaml|md|sql|sh|csproj|slnx|py|go|rs|toml|xml|txt)(?![\w.-])",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, 250)]
    internal static partial Regex FileRefRegex();

    // The bot reads the same text, so it names the thread; people get a title and a link instead.
    [GeneratedRegex(@"\AWorker (.+) \(([^\s()]+)\) ([a-z ]+)\.\n\n", RegexOptions.CultureInvariant, 250)]
    private static partial Regex WorkerReportRegex();

    // The stored message names each attachment with its digest for the model; people only need the file name.
    [GeneratedRegex(@"^(Attachment: .+) \(sha256:[0-9a-f]{64}\)$", RegexOptions.CultureInvariant | RegexOptions.Multiline, 250)]
    private static partial Regex AttachmentDigestRegex();

    internal static string WithoutDigests(string markdown) =>
        markdown.Contains("(sha256:", StringComparison.Ordinal) ? AttachmentDigestRegex().Replace(markdown, "$1") : markdown;

    /// <summary>A worker's result as LiveWorkerHandoff writes it into the parent chat.</summary>
    internal sealed record WorkerReport(string Title, string ThreadId, string State, string Body);

    internal static WorkerReport? ReadWorkerReport(NoeStreamEntry entry)
    {
        if (entry.IsUser || !entry.EntryId.StartsWith("blk-worker-", StringComparison.Ordinal))
            return null;
        var match = WorkerReportRegex().Match(entry.ContentMarkdown);
        return match.Success
            ? new(match.Groups[1].Value, match.Groups[2].Value, match.Groups[3].Value, entry.ContentMarkdown[match.Length..])
            : null;
    }
}

/// <summary>
/// One icon vocabulary for the conversation (Project Bot header, Bot Stream rows, tool groups, worker pulses and
/// queued drafts), so the same concept always draws the same Lucide glyph.
/// </summary>
internal static class NoeChatIcons
{
    /// <summary>Who wrote a stream row: the header tile shows <see cref="Icon"/>; people have none.</summary>
    internal readonly record struct Author(string Kind, string? Icon, string? RoleLabel);

    public static Author AuthorOf(NoeStreamEntry entry, bool isError)
    {
        if (isError)
            return new("error", "circle-x", null);
        if (entry.Kind == NoeStreamEntryKind.WorkerPulse)
            return new("worker", "cpu", "Worker");
        if (entry.IsUser)
            return new("user", null, null);

        return entry.AuthorRole.ToLowerInvariant() switch
        {
            "worker" or "subagent" => new("worker", "cpu", "Worker"),
            "reviewer" or "review" => new("reviewer", "scan-eye", "Reviewer"),
            "peer" => new("peer", "arrow-right-left", "Bot to bot"),
            "system" or "activity" => new("system", "server-cog", "System"),
            "shell" or "command" or "exec" => new("tool", "terminal", null),
            "file_read" or "file-read" => new("tool", "file-text", null),
            "file_edit" or "file-edit" or "file_write" or "file-write" or "file" => new("tool", "file-pen", null),
            "search" => new("tool", "search", null),
            "git" => new("tool", "git-branch", null),
            "tool" or "tool_call" or "tool-call" or "tool_result" or "tool-result" => new("tool", "wrench", null),
            _ => new("bot", "bot", null)
        };
    }

    /// <summary>Glyph for a normalized tool badge (BotStream.NormalizeToolBadge).</summary>
    public static string Tool(string badge) => badge switch
    {
        "read" => "file-text",
        "edit" => "file-pen",
        "shell" => "terminal",
        "search" => "search",
        "git" => "git-branch",
        "worker" => "cpu",
        "system" => "server-cog",
        _ => "wrench"
    };

    /// <summary>Glyph for a status token (NoeMissionChecklist.StateToken and verification states).</summary>
    public static string Status(string token) => token switch
    {
        "done" or "verified" or "passed" => "circle-check",
        "running" or "pending" => "loader-circle",
        "needs-you" => "circle-alert",
        "failed" or "invalidated" or "blocked" => "circle-x",
        "archived" or "superseded" => "circle-pause",
        _ => "circle-dashed"
    };

    /// <summary>Running states spin their loader.</summary>
    public static string? SpinClass(string token) => token is "running" or "pending" ? "noe-spin" : null;
}
