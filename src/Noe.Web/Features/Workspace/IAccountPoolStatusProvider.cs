using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Canonical pool identity for grouping multiple accounts into one load-balanced pool.
/// Accounts in the same workspace with the same <see cref="Kind"/>, normalized <see cref="ProviderType"/>,
/// and normalized <see cref="ApiBaseUrl"/> load-balance and fail over across each other.
/// </summary>
public readonly record struct AccountPoolKey(TeamSubscriptionKind Kind, string ProviderType, string? ApiBaseUrl)
{
    public static AccountPoolKey From(TeamSubscriptionKind kind, string providerType, string? apiBaseUrl) =>
        new(kind, NormalizeType(kind, providerType), NormalizeBaseUrl(apiBaseUrl));

    public static AccountPoolKey From(TeamSubscriptionSummaryDto subscription) =>
        From(subscription.Kind, subscription.ProviderType, subscription.ApiBaseUrl);

    private static string NormalizeType(TeamSubscriptionKind kind, string providerType) =>
        kind switch
        {
            TeamSubscriptionKind.CodexCli => "codex-cli",
            TeamSubscriptionKind.ClaudeCodeCli => "claude-code",
            TeamSubscriptionKind.AntigravityCli => "antigravity-acp",
            TeamSubscriptionKind.OpenCodeCli => "opencode-cli",
            _ => (providerType ?? string.Empty).Trim().ToLowerInvariant()
        };

    private static string? NormalizeBaseUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        var trimmed = url.Trim().TrimEnd('/');
        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            var host = uri.Host.ToLowerInvariant();
            var port = uri.IsDefaultPort ? "" : $":{uri.Port}";
            var path = uri.AbsolutePath.TrimEnd('/');
            return $"{uri.Scheme.ToLowerInvariant()}://{host}{port}{path}";
        }
        return trimmed.ToLowerInvariant();
    }
}

/// <summary>Read-only runtime health snapshot for a workspace's load-balanced accounts.</summary>
public interface IAccountPoolStatusProvider
{
    IReadOnlyList<TeamAccountHealthDto> GetStatus(WorkspaceId workspace);
}
