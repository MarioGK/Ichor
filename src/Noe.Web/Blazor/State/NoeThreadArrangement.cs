using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State.Persistence;

namespace Noe.Web.Blazor.State;

/// <summary>One sidebar thread row: an authorized thread plus this viewer's personal preferences for it.</summary>
public sealed record NoeThreadRow(ProjectThreadTreeNode Thread, NoeThreadPreference Preference, string Href, bool IsUnread, bool IsHidden)
{
    public string Title => Preference.Alias ?? Thread.Title;

    public bool IsPinned => Preference.IsPinned;

    public bool IsArchived => Preference.IsArchived;
}

/// <summary>The rows to show, plus how many are hidden (archived or snoozed) for the "Hidden" toggle.</summary>
public sealed record NoeThreadArrangementResult(IReadOnlyList<NoeThreadRow> Rows, int HiddenCount, int MatchCount);

/// <summary>Snooze choices offered in the row menu.</summary>
public enum NoeThreadSnooze
{
    OneHour,
    Tomorrow,
    NextWeek
}

/// <summary>
/// Pure ordering and filtering for a project's sidebar threads. Only threads from the viewer's authorized tree become
/// rows; stored preferences for any other thread id are ignored, so a preference can never surface a link.
/// </summary>
public static class NoeThreadArrangement
{
    public static string ThreadHref(string projectSlug, ThreadId threadId) =>
        $"/p/{Uri.EscapeDataString(projectSlug)}/t/{Uri.EscapeDataString(threadId.Value)}";

    public static DateTimeOffset SnoozeUntil(NoeThreadSnooze snooze, DateTimeOffset now) => snooze switch
    {
        NoeThreadSnooze.OneHour => now.AddHours(1),
        NoeThreadSnooze.Tomorrow => now.AddDays(1),
        NoeThreadSnooze.NextWeek => now.AddDays(7),
        _ => throw new ArgumentOutOfRangeException(nameof(snooze), snooze, null)
    };

    /// <summary>
    /// Unread when explicitly marked, when the thread changed after the viewer last opened it, or when a snooze ended
    /// and the viewer has not opened it since. Threads the viewer never opened are not flagged (no first-run noise).
    /// </summary>
    public static bool IsUnread(ProjectThreadTreeNode thread, NoeThreadPreference preference, DateTimeOffset now)
    {
        if (preference.MarkedUnread)
            return true;
        if (preference.SeenAt is { } seen && thread.UpdatedAt > seen)
            return true;
        return preference.SnoozedUntil is { } until && until <= now && (preference.SeenAt is null || preference.SeenAt < until);
    }

    public static bool Matches(NoeThreadRow row, string? filter)
    {
        if (string.IsNullOrWhiteSpace(filter))
            return true;
        var terms = filter.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return terms.All(term =>
            row.Title.Contains(term, StringComparison.OrdinalIgnoreCase)
            || row.Thread.Title.Contains(term, StringComparison.OrdinalIgnoreCase)
            || (row.Thread.LiveStatusLine?.Contains(term, StringComparison.OrdinalIgnoreCase) ?? false)
            || row.Thread.TargetRepoAliases.Any(a => a.Contains(term, StringComparison.OrdinalIgnoreCase))
            || (term.StartsWith("is:", StringComparison.OrdinalIgnoreCase) && MatchesFlag(row, term[3..])));
    }

    private static bool MatchesFlag(NoeThreadRow row, string flag) => flag.ToLowerInvariant() switch
    {
        "pinned" => row.IsPinned,
        "unread" => row.IsUnread,
        "archived" => row.IsArchived,
        "snoozed" => row.IsHidden && !row.IsArchived,
        "working" => row.Thread.Status == ThreadStatus.Working,
        _ => false
    };

    public static NoeThreadArrangementResult Arrange(
        string projectSlug,
        IEnumerable<ProjectThreadTreeNode> threads,
        IReadOnlyDictionary<string, NoeThreadPreference> preferences,
        DateTimeOffset now,
        string? filter = null,
        bool showHidden = false)
    {
        var all = new List<NoeThreadRow>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var thread in threads)
        {
            if (!seen.Add(thread.ThreadId.Value))
                continue;
            var preference = preferences.TryGetValue(thread.ThreadId.Value, out var stored) ? stored : new NoeThreadPreference(thread.ThreadId.Value);
            all.Add(new NoeThreadRow(
                thread,
                preference,
                ThreadHref(projectSlug, thread.ThreadId),
                IsUnread(thread, preference, now),
                preference.IsArchived || preference.IsSnoozed(now)));
        }

        var hidden = all.Count(r => r.IsHidden);
        var filtering = !string.IsNullOrWhiteSpace(filter);
        // Searching reaches archived and snoozed threads too, so "restore" is always one search away.
        var rows = all
            .Where(r => (showHidden || filtering) ? true : !r.IsHidden)
            .Where(r => Matches(r, filter))
            .OrderBy(r => r.IsHidden)
            .ThenByDescending(r => r.IsPinned)
            .ThenByDescending(r => r.Preference.PinnedAt)
            .ThenByDescending(r => r.Thread.Status == ThreadStatus.Working)
            .ThenByDescending(r => r.Thread.UpdatedAt)
            .ToList();
        return new NoeThreadArrangementResult(rows, hidden, rows.Count);
    }
}
