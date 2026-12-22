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

/// <summary>One entry in the Settings navigation. <see cref="Icon"/> is the Lucide name shown in the nav, the phone chooser and the section header.</summary>
public sealed record SettingsSection(string Key, string Label, string Icon, string Group, SettingsScope Scope);

/// <summary>The Settings sections in navigation order, grouped as Workspace then Operations.</summary>
public static class SettingsSectionCatalog
{
    public const string WorkspaceGroup = "Workspace";
    public const string OperationsGroup = "Operations";

    public static IReadOnlyList<SettingsSection> All { get; } =
    [
        new("preferences", "Preferences", "sliders-horizontal", WorkspaceGroup, SettingsScope.Personal),
        new("team", "Models", "sparkles", WorkspaceGroup, SettingsScope.Workspace),
        new("voice", "Voice", "audio-lines", WorkspaceGroup, SettingsScope.Device),
        new("repositories", "Repositories", "folder-git-2", WorkspaceGroup, SettingsScope.Project),
        new("reviews", "Reviews", "git-pull-request", WorkspaceGroup, SettingsScope.Project),
        new("vault", "Vault", "key-round", WorkspaceGroup, SettingsScope.Workspace),
        new("skills", "Skills", "wand-sparkles", WorkspaceGroup, SettingsScope.Workspace),
        new("mcp", "MCP", "plug-zap", WorkspaceGroup, SettingsScope.Workspace),
        new("members", "Members & Shares", "users", WorkspaceGroup, SettingsScope.Workspace),
        new("fleet", "Fleet & Spend", "server", OperationsGroup, SettingsScope.Activity),
        new("sandboxes", "Sandboxes", "package", OperationsGroup, SettingsScope.Activity),
        new("events", "Events", "zap", OperationsGroup, SettingsScope.Activity),
        new("analytics", "Analytics", "chart-line", OperationsGroup, SettingsScope.Activity),
        new("audit", "Audit", "scroll-text", OperationsGroup, SettingsScope.Activity),
        new("logs", "Logs", "file-text", OperationsGroup, SettingsScope.Activity),
        new("recoverability", "Recoverability", "life-buoy", OperationsGroup, SettingsScope.Activity),
        new("onboarding", "Onboarding", "rocket", OperationsGroup, SettingsScope.Activity)
    ];

    public const string DefaultKey = "team";

    public static SettingsSection? Find(string? key) =>
        key is null ? null : All.FirstOrDefault(s => string.Equals(s.Key, key, StringComparison.Ordinal));

    /// <summary>The section a route segment names, or the default for <c>/settings</c> and unknown segments.</summary>
    public static SettingsSection Resolve(string? key) => Find(key) ?? Find(DefaultKey)!;
}

/// <summary>Icon conventions shared by every Settings section, so the same concept always shows the same icon.</summary>
public static class SettingsIcons
{
    /// <summary>Role badges: crown owner, shield admin, user member/collaborator, eye viewer.</summary>
    public static string Role(string? role) => role?.Trim().ToLowerInvariant() switch
    {
        "owner" => "crown",
        "admin" or "administrator" => "shield",
        "viewer" or "read-only" or "readonly" => "eye",
        _ => "user"
    };

    /// <summary>Status badges: done circle-check, off circle-pause, failed circle-x, waiting circle-dashed, warning triangle-alert.</summary>
    public static string Status(string tone) => tone switch
    {
        "success" => "circle-check",
        "danger" => "circle-x",
        "warning" => "triangle-alert",
        "pending" => "circle-dashed",
        "off" => "circle-pause",
        _ => "info"
    };
}
