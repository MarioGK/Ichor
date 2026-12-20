namespace Noe.Web.Blazor.Components.Settings;

/// <summary>Who a settings section applies to. Shown above each section so its reach is never ambiguous.</summary>
public enum SettingsScope
{
    /// <summary>Shared by everyone in the current workspace.</summary>
    Workspace,

    /// <summary>Applies to one project, chosen inside the section.</summary>
    Project,

    /// <summary>Read-only operational data for the current workspace.</summary>
    Activity,

    /// <summary>Combines this browser's capabilities with workspace voice settings.</summary>
    Device,

    /// <summary>Personal preferences saved in this browser.</summary>
    Personal
}

/// <summary>One entry in the Settings navigation.</summary>
public sealed record SettingsSection(string Key, string Label, string Icon, string Group, SettingsScope Scope);

/// <summary>The Settings sections in navigation order, grouped as Workspace then Operations.</summary>
public static class SettingsSectionCatalog
{
    public const string WorkspaceGroup = "Workspace";
    public const string OperationsGroup = "Operations";

    public static IReadOnlyList<SettingsSection> All { get; } =
    [
        new("preferences", "Preferences", "settings", WorkspaceGroup, SettingsScope.Personal),
        new("team", "Models", "bot", WorkspaceGroup, SettingsScope.Workspace),
        new("voice", "Voice", "activity", WorkspaceGroup, SettingsScope.Device),
        new("repositories", "Repositories", "git-branch", WorkspaceGroup, SettingsScope.Project),
        new("reviews", "Reviews", "git-pull-request", WorkspaceGroup, SettingsScope.Project),
        new("vault", "Vault", "key", WorkspaceGroup, SettingsScope.Workspace),
        new("skills", "Skills", "sparkles", WorkspaceGroup, SettingsScope.Workspace),
        new("mcp", "MCP", "plug", WorkspaceGroup, SettingsScope.Workspace),
        new("members", "Members & Shares", "users", WorkspaceGroup, SettingsScope.Workspace),
        new("fleet", "Fleet & Spend", "cpu", OperationsGroup, SettingsScope.Activity),
        new("sandboxes", "Sandboxes", "server", OperationsGroup, SettingsScope.Activity),
        new("events", "Events", "zap", OperationsGroup, SettingsScope.Activity),
        new("analytics", "Analytics", "eye", OperationsGroup, SettingsScope.Activity),
        new("audit", "Audit", "file-code", OperationsGroup, SettingsScope.Activity),
        new("recoverability", "Recoverability", "undo-2", OperationsGroup, SettingsScope.Activity),
        new("onboarding", "Onboarding", "check-circle", OperationsGroup, SettingsScope.Activity)
    ];

    public const string DefaultKey = "team";

    public static SettingsSection? Find(string? key) =>
        key is null ? null : All.FirstOrDefault(s => string.Equals(s.Key, key, StringComparison.Ordinal));

    /// <summary>The section a route segment names, or the default for <c>/settings</c> and unknown segments.</summary>
    public static SettingsSection Resolve(string? key) => Find(key) ?? Find(DefaultKey)!;
}
