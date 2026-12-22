using System.Globalization;

namespace Noe.Web.Blazor.State;

/// <summary>Direction a terminal group lays out its panes: side by side (right) or stacked (down).</summary>
public enum NoeTerminalSplit
{
    Right,
    Down
}

/// <summary>One terminal pane: a separate PTY attach (its own single-use ticket and shell) inside a group.</summary>
/// <param name="Name">The number of the tab and of the pane, such as <c>2-3</c>. The server keeps the terminal under this name.</param>
public sealed record NoeTerminalPaneSlot(string Id, int Number, string Name);

/// <summary>One terminal tab: one or more split panes sharing a direction.</summary>
public sealed record NoeTerminalGroup(string Id, NoeTerminalSplit Split, IReadOnlyList<NoeTerminalPaneSlot> Panes);

/// <summary>
/// Pure, UI-independent state for T3-style terminal tabs and splits (<c>terminal.new</c>, <c>terminal.split</c>,
/// <c>terminal.close</c>, <c>terminal.next</c>/<c>previous</c>). Every pane is its own PTY attach, so the totals are
/// capped and the per-tab splits stay legible on a side pane.
/// </summary>
public sealed class NoeTerminalLayout
{
    /// <summary>Most terminals one side pane may hold at once.</summary>
    public const int MaxTerminals = 8;

    /// <summary>Most split panes inside one tab.</summary>
    public const int MaxPanesPerGroup = 4;

    private readonly List<NoeTerminalGroup> _groups = [];
    private int _nextPane;
    private int _nextGroup;

    /// <param name="open">Names of terminals that are already open. They come back in their tabs.</param>
    /// <param name="start">Open a first terminal when there is none.</param>
    public NoeTerminalLayout(IEnumerable<string>? open = null, bool start = true)
    {
        var panes = (open ?? []).Select(static name => (Name: name, Parts: name.Split('-')))
            .Where(static t => t.Parts.Length == 2).Select(static t => (t.Name, Group: int.Parse(t.Parts[0], CultureInfo.InvariantCulture),
                Pane: int.Parse(t.Parts[1], CultureInfo.InvariantCulture))).OrderBy(static t => t.Pane).ToArray();
        foreach (var group in panes.GroupBy(static t => t.Group).OrderBy(static g => g.Key))
            _groups.Add(new($"tg-{group.Key}", NoeTerminalSplit.Right, [.. group.Select(static t => new NoeTerminalPaneSlot($"tp-{t.Pane}", t.Pane, t.Name))]));
        (_nextGroup, _nextPane) = (panes.Select(static t => t.Group).DefaultIfEmpty().Max(), panes.Select(static t => t.Pane).DefaultIfEmpty().Max());
        if (_groups.Count > 0) ActivateGroup(_groups[0].Id);
        else if (start) NewTerminal();
    }

    public IReadOnlyList<NoeTerminalGroup> Groups => _groups;

    public string? ActiveGroupId { get; private set; }

    public string? ActivePaneId { get; private set; }

    public NoeTerminalGroup? ActiveGroup => _groups.FirstOrDefault(g => g.Id == ActiveGroupId);

    public int TerminalCount => _groups.Sum(static g => g.Panes.Count);

    public bool CanAddTerminal => TerminalCount < MaxTerminals;

    public bool CanSplit => CanAddTerminal && ActiveGroup is { Panes.Count: < MaxPanesPerGroup };

    /// <summary>Opens a new tab with one terminal and focuses it. Returns <c>false</c> at <see cref="MaxTerminals"/>.</summary>
    public bool NewTerminal()
    {
        if (!CanAddTerminal)
            return false;

        var pane = NextPane(++_nextGroup);
        var group = new NoeTerminalGroup($"tg-{_nextGroup}", NoeTerminalSplit.Right, [pane]);
        _groups.Add(group);
        ActiveGroupId = group.Id;
        ActivePaneId = pane.Id;
        return true;
    }

    /// <summary>Splits the active tab in <paramref name="direction"/> with a new terminal and focuses it.</summary>
    public bool Split(NoeTerminalSplit direction)
    {
        if (!CanSplit || ActiveGroup is not { } group)
            return false;

        var pane = NextPane(int.Parse(group.Id.AsSpan(3), CultureInfo.InvariantCulture));
        int index = group.Panes.ToList().FindIndex(p => p.Id == ActivePaneId);
        var panes = group.Panes.ToList();
        panes.Insert(index < 0 ? panes.Count : index + 1, pane);
        Replace(group, group with { Split = direction, Panes = panes });
        ActivePaneId = pane.Id;
        return true;
    }

    /// <summary>Closes one pane; an emptied tab is removed and focus moves to its neighbour. Unknown ids are ignored.</summary>
    public bool Close(string paneId)
    {
        var group = _groups.FirstOrDefault(g => g.Panes.Any(p => p.Id == paneId));
        if (group is null)
            return false;

        var panes = group.Panes.Where(p => p.Id != paneId).ToList();
        int closedAt = group.Panes.ToList().FindIndex(p => p.Id == paneId);
        if (panes.Count > 0)
        {
            Replace(group, group with { Panes = panes });
            if (ActivePaneId == paneId)
            {
                ActiveGroupId = group.Id;
                ActivePaneId = panes[Math.Min(closedAt, panes.Count - 1)].Id;
            }

            return true;
        }

        int groupAt = _groups.IndexOf(group);
        _groups.RemoveAt(groupAt);
        if (ActiveGroupId == group.Id || _groups.Count == 0)
        {
            var next = _groups.Count == 0 ? null : _groups[Math.Min(groupAt, _groups.Count - 1)];
            ActiveGroupId = next?.Id;
            ActivePaneId = next?.Panes[0].Id;
        }

        return true;
    }

    /// <summary>Closes every pane of one tab.</summary>
    public bool CloseGroup(string groupId)
    {
        if (_groups.FirstOrDefault(g => g.Id == groupId) is not { } group)
            return false;

        foreach (var pane in group.Panes.ToList())
            Close(pane.Id);
        return true;
    }

    public void ActivateGroup(string groupId)
    {
        if (_groups.FirstOrDefault(g => g.Id == groupId) is not { } group)
            return;

        ActiveGroupId = group.Id;
        if (!group.Panes.Any(p => p.Id == ActivePaneId))
            ActivePaneId = group.Panes[0].Id;
    }

    public void FocusPane(string paneId)
    {
        if (_groups.FirstOrDefault(g => g.Panes.Any(p => p.Id == paneId)) is not { } group)
            return;

        ActiveGroupId = group.Id;
        ActivePaneId = paneId;
    }

    /// <summary>Cycles tabs (<paramref name="delta"/> = 1 next, -1 previous), wrapping around.</summary>
    public void Cycle(int delta)
    {
        if (_groups.Count < 2)
            return;

        int at = _groups.FindIndex(g => g.Id == ActiveGroupId);
        int next = ((at < 0 ? 0 : at) + delta % _groups.Count + _groups.Count) % _groups.Count;
        ActivateGroup(_groups[next].Id);
    }

    /// <summary>Tab label: "Terminal 3", or "Terminal 3 +1" when the tab is split.</summary>
    public static string Label(NoeTerminalGroup group) =>
        group.Panes.Count == 1
            ? $"Terminal {group.Panes[0].Number}"
            : $"Terminal {group.Panes[0].Number} +{group.Panes.Count - 1}";

    private NoeTerminalPaneSlot NextPane(int group)
    {
        int number = ++_nextPane;
        return new NoeTerminalPaneSlot($"tp-{number}", number, $"{group}-{number}");
    }

    private void Replace(NoeTerminalGroup old, NoeTerminalGroup updated) => _groups[_groups.IndexOf(old)] = updated;
}
