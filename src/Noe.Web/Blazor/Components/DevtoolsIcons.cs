using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor.Components;

/// <summary>
/// One icon vocabulary for the devtools surfaces (Git panel, Reviews, terminals, Monaco chrome), so a concept keeps the
/// same Lucide icon wherever it appears. Every name here renders through <c>NoeIcon</c>.
/// </summary>
public static class DevtoolsIcons
{
    /// <summary>File status icon for a working-tree change (shown in the diff colours through <c>data-kind</c>).</summary>
    public static string ForChange(NoeGitChangeKind kind) => kind switch
    {
        NoeGitChangeKind.Added or NoeGitChangeKind.Untracked => "file-plus",
        NoeGitChangeKind.Deleted => "file-minus",
        NoeGitChangeKind.Renamed or NoeGitChangeKind.Copied => "file-symlink",
        NoeGitChangeKind.Conflicted => "file-warning",
        NoeGitChangeKind.TypeChanged => "file-cog",
        _ => "file-pen",
    };

    /// <summary>Human label for a change kind (tooltips and screen readers).</summary>
    public static string ChangeLabel(NoeGitChangeKind kind) => kind switch
    {
        NoeGitChangeKind.TypeChanged => "Type changed",
        _ => kind.ToString(),
    };

    /// <summary>File status icon for a GitHub pull request file (<c>added</c>, <c>removed</c>, <c>renamed</c>, …).</summary>
    public static string ForReviewFile(string status) => status switch
    {
        "added" => "file-plus",
        "removed" => "file-minus",
        "renamed" or "copied" => "file-symlink",
        _ => "file-pen",
    };

    /// <summary>File-type icon for a path, by extension.</summary>
    public static string ForPath(string? path) => Extension(path) switch
    {
        "md" or "markdown" or "txt" or "rst" or "adoc" => "file-text",
        "json" or "jsonc" => "file-json",
        "yaml" or "yml" or "toml" or "ini" or "csproj" or "props" or "targets" or "sln" or "slnx" or "config" or "editorconfig" or "env" => "file-cog",
        "sh" or "bash" or "zsh" or "fish" or "ps1" => "file-terminal",
        "png" or "jpg" or "jpeg" or "gif" or "webp" or "svg" or "ico" or "avif" => "file-image",
        "" => "file",
        _ => "file-code",
    };

    /// <summary>Lower-case extension (no dot) used for <c>data-ext</c> colour hooks; empty when there is none.</summary>
    public static string Extension(string? path)
    {
        if (path is not { Length: > 0 })
            return string.Empty;
        var name = path[(path.LastIndexOf('/') + 1)..];
        var dot = name.LastIndexOf('.');
        return dot < 0 || dot == name.Length - 1 ? string.Empty : name[(dot + 1)..].ToLowerInvariant();
    }

    /// <summary>Pull request state icon: draft, merged, closed or open.</summary>
    public static string ForPull(string state, bool draft) => draft && state == "open" ? "git-pull-request-draft" : state switch
    {
        "merged" => "git-merge",
        "closed" => "git-pull-request-closed",
        _ => "git-pull-request",
    };

    /// <summary>Issue state icon: closed issues read as done.</summary>
    public static string ForIssue(string state) => state == "closed" ? "circle-check" : "circle-dot";

    /// <summary>Check-run outcome icon (pending spins; see <see cref="Spins(NoeReviewCheckOutcome)"/>).</summary>
    public static string ForOutcome(NoeReviewCheckOutcome outcome) => outcome switch
    {
        NoeReviewCheckOutcome.Passed => "circle-check",
        NoeReviewCheckOutcome.Failed => "circle-x",
        NoeReviewCheckOutcome.Pending => "loader-circle",
        NoeReviewCheckOutcome.Neutral => "circle-slash",
        _ => "circle-dashed",
    };

    public static bool Spins(NoeReviewCheckOutcome outcome) => outcome == NoeReviewCheckOutcome.Pending;

    /// <summary>Review verdict icon (GitHub review states, plus <c>requested</c> for pending reviewers).</summary>
    public static string ForReview(string state) => state.ToUpperInvariant() switch
    {
        "APPROVED" => "circle-check",
        "CHANGES_REQUESTED" => "file-diff",
        "COMMENTED" => "message-square",
        "DISMISSED" => "circle-slash",
        "REQUESTED" => "clock",
        _ => "circle-dashed",
    };

    /// <summary>Terminal connection status icon (connecting spins).</summary>
    public static string ForTerminal(string status) => status switch
    {
        "open" => "circle-check",
        "connecting" => "loader-circle",
        "closed" => "unplug",
        "error" => "circle-x",
        _ => "circle-pause",
    };
}
