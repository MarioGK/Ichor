namespace Noe.Web.Pages.Onboarding;

public sealed record OnboardingStepMeta(int Number, string Title, string ShortTitle);

public sealed record OnboardingAccentSwatch(string Key, string Label, string Hex, string CssToken);

/// <summary>Positive results require a successful check. Unprobed services default to unconfigured.</summary>
public sealed record OnboardingReadiness(
    bool NetBird = false,
    bool Vault = false,
    bool Agent37 = false,
    bool GitHub = false,
    bool Sqlite = false,
    bool GoldenImage = false);

public sealed record OnboardingReadinessItem(
    string Id,
    string Label,
    string Detail,
    string Icon,
    bool Ready,
    string StatusLabel);

public static class OnboardingCatalog
{
    public const int TotalSteps = 6;
    public const decimal DiskAndSnapshotRatePerGbMonth = 0.08m;
    public const int DefaultDiskGb = 40;
    public const decimal DefaultComputeOnlyMonthlyUsd = 14.40m;
    public const decimal DefaultMonthlyBudgetUsd = 60.00m;

    public static IReadOnlyList<OnboardingStepMeta> Steps { get; } =
    [
        new(1, "Node & Authority", "Authority"),
        new(2, "NetBird Mesh", "NetBird"),
        new(3, "Agent 37 & Vault", "Vault"),
        new(4, "GitHub App", "GitHub"),
        new(5, "First Project & Policy", "Policy"),
        new(6, "Setup status", "Status")
    ];

    /// <summary>
    /// The 10 vibrant assignable Project Bot accent swatches matching wwwroot/css/tokens.css.
    /// </summary>
    public static IReadOnlyList<OnboardingAccentSwatch> AccentSwatches { get; } =
    [
        new("blue", "Blue", "#3d9cff", "var(--noe-accent-blue)"),
        new("cobalt", "Cobalt", "#588bff", "var(--noe-accent-cobalt, #588bff)"),
        new("cyan", "Cyan", "#22d3ee", "var(--noe-accent-cyan)"),
        new("mint", "Mint", "#2ee59d", "var(--noe-accent-mint)"),
        new("lime", "Lime", "#a3e635", "var(--noe-accent-lime)"),
        new("yellow", "Yellow", "#ffe14d", "var(--noe-accent-yellow)"),
        new("orange", "Orange", "#ff8a3d", "var(--noe-accent-orange)"),
        new("red", "Red", "#ff4f5e", "var(--noe-accent-red)"),
        new("pink", "Pink", "#ff3ea5", "var(--noe-accent-pink)"),
        new("coral", "Coral", "#ff795f", "var(--noe-accent-coral, #ff795f)")
    ];

    public static IReadOnlyList<string> DefaultProtectedPaths { get; } =
    [
        ".github/workflows/**",
        ".github/actions/**",
        ".github/dependabot.yml",
        "**/CODEOWNERS",
        ".noe/policy.toml",
        ".noe/events/**",
        ".noe/agents/**",
        ".noe/skills/**",
        "deploy/**",
        "infra/**"
    ];

    public static IReadOnlyList<string> DefaultRepositories { get; } =
    [
        "MarioGK/Noe",
        "MarioGK/terrascale-core",
        "MarioGK/edge-proxy"
    ];

    public static string SlugFromRepository(string? repository)
    {
        if (string.IsNullOrWhiteSpace(repository))
        {
            return "noe";
        }

        var parts = repository.Trim().Split('/', StringSplitOptions.RemoveEmptyEntries);
        var raw = parts.Length > 0 ? parts[^1] : repository.Trim();
        var slug = new string(raw
            .ToLowerInvariant()
            .Select(ch => char.IsAsciiLetterOrDigit(ch) || ch == '-' ? ch : '-')
            .ToArray())
            .Trim('-');

        return string.IsNullOrEmpty(slug) ? "noe" : slug;
    }

    public static string BuildPolicyTomlPreview(
        string repository,
        string trustGroup,
        string flashProfile,
        IReadOnlyList<string>? requiredChecks = null)
    {
        var checks = requiredChecks is { Count: > 0 } ? requiredChecks : ["build", "test", "lint"];
        var checkList = string.Join(", ", checks.Select(static c => $"\"{EscapeTomlString(c)}\""));
        var safeTrust = trustGroup is "public" or "sensitive" ? trustGroup : "private";
        var safeProfile = string.Equals(flashProfile, "flash-code", StringComparison.OrdinalIgnoreCase)
            ? "flash-code"
            : "flash-default";

        return $$"""
            # Generated for {{EscapeTomlComment(repository)}} — effective only from trusted base revision
            schema = 2

            [merge]
            auto_merge = true
            method = "squash"
            prefer_merge_queue = true
            require_strict_up_to_date = true
            max_update_attempts = 3
            required_checks = [{{checkList}}]

            [merge.protected_paths]
            paths = [
              ".github/workflows/**", ".github/actions/**", ".github/dependabot.yml", "**/CODEOWNERS",
              ".noe/policy.toml", ".noe/events/**", ".noe/agents/**", ".noe/skills/**",
              "deploy/**", "infra/**",
            ]

            [trust]
            group = "{{safeTrust}}"

            [agents]
            default_flash_profile = "{{safeProfile}}"
            review_angles = ["bugs", "security", "tests"]
            max_returns = { "review->coding" = 2, "gates->coding" = 3 }
            """;
    }

    private static string EscapeTomlString(string value) =>
        value
            .Replace("\\", "\\\\", StringComparison.Ordinal)
            .Replace("\"", "\\\"", StringComparison.Ordinal)
            .Replace("\r", string.Empty, StringComparison.Ordinal)
            .Replace("\n", string.Empty, StringComparison.Ordinal);

    private static string EscapeTomlComment(string value) =>
        value
            .Replace("\r", string.Empty, StringComparison.Ordinal)
            .Replace("\n", " ", StringComparison.Ordinal);
}
