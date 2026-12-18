using Microsoft.AspNetCore.Components;

namespace Noe.Web.Components.Models;

public sealed record NoeTabItem(
    string Id,
    string Label,
    string? Href = null,
    string? FragUrl = null,
    string? PanelId = null,
    string? Icon = null,
    int? Count = null,
    bool Active = false,
    bool Disabled = false);

public sealed record NoeTableColumn<TItem>(
    string Header,
    Func<TItem, object?>? Value = null,
    RenderFragment<TItem>? Template = null,
    bool IsNumeric = false,
    bool IsMono = false,
    string? HeaderClass = null,
    string? CellClass = null);

public sealed record NoeAvatarItem(
    string Label,
    string? Initials = null,
    string? ImageUrl = null,
    NoePresenceState Presence = NoePresenceState.None,
    bool IsBot = false,
    string? Title = null,
    string? AccentHex = null);

public sealed record NoeProjectRailItem(
    string Slug,
    string Name,
    string Monogram,
    string AccentHex,
    string Href,
    string? FragUrl = null,
    NoeBotStatus Status = NoeBotStatus.Idle,
    string? StatusDetail = null,
    int NeedsYouCount = 0,
    bool IsActive = false);

public sealed record NoeProjectBotRowModel(
    string Slug,
    string Name,
    string Monogram,
    string AccentHex,
    string Href,
    string? FragUrl = null,
    NoeBotStatus Status = NoeBotStatus.Idle,
    string? StatusDetail = null,
    int NeedsYouCount = 0,
    int ActiveSwarmCount = 0,
    bool IsActive = false,
    string? Subtitle = null);

public sealed record NoeThreadNavItem(
    string Id,
    string Title,
    string Href,
    string? FragUrl = null,
    NoeBotStatus Status = NoeBotStatus.Idle,
    bool IsActive = false,
    int UnreadCount = 0,
    bool NeedsYou = false,
    string? Group = null);

public sealed record NoeSidebarNavLink(
    string Label,
    string Href,
    string? FragUrl = null,
    string? Icon = null,
    int? Count = null,
    bool IsActive = false);

public sealed record NoeSidebarModel(
    string Title,
    IReadOnlyList<NoeProjectRailItem> Projects,
    IReadOnlyList<NoeProjectBotRowModel>? Bots = null,
    IReadOnlyList<NoeThreadNavItem>? Threads = null,
    IReadOnlyList<NoeSidebarNavLink>? OperationsLinks = null,
    int GlobalNeedsYouCount = 0,
    string NeedsYouHref = "/needs-you",
    string? NeedsYouFragUrl = "/frag/needs-you",
    string BrandHref = "/",
    string? BrandFragUrl = "/frag/home",
    string? AddProjectHref = null,
    string? AddProjectFragUrl = null,
    string? SettingsHref = "/settings",
    string? SettingsFragUrl = "/frag/settings",
    string? ActiveProjectSlug = null,
    string? FooterLabel = null,
    string? FooterMeta = null);

public sealed record NoePaletteItem(
    string Id,
    string Title,
    string? Href = null,
    string? FragUrl = null,
    string? ActionUrl = null,
    string? Icon = null,
    string? Hint = null,
    IReadOnlyList<string>? ShortcutKeys = null,
    bool IsActive = false);

public sealed record NoePaletteGroup(
    string Title,
    IReadOnlyList<NoePaletteItem> Items);
