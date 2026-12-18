using System.Collections.Concurrent;
using Noe.Abstractions.Events;
using Noe.Contracts.Events;
using Noe.Events.Filtering;

namespace Noe.GitHub.Ingress;

/// <summary>
/// Decides whether a GitHub user may answer a remote prompt (§7.3, §16.1, Astra B07): repository permission
/// <c>admin</c>, <c>maintain</c> or <c>write</c>, read authoritatively from GitHub, or the project allowlist.
/// Bots and issue openers without write access are refused. Permissions are cached briefly.
/// </summary>
public sealed class GitHubCollaboratorAuthorizer
{
    private const int MaxCacheEntries = 4096;

    private readonly IGitHubAppClient _client;
    private readonly GitHubIngressOptions _options;
    private readonly TimeProvider _time;
    private readonly TimeSpan _ttl;
    private readonly ConcurrentDictionary<(string Repository, string Login), (GitHubCollaboratorPermission Permission, DateTimeOffset Expires)> _cache = new();

    public GitHubCollaboratorAuthorizer(IGitHubAppClient client, GitHubIngressOptions options, TimeProvider? timeProvider = null, TimeSpan? ttl = null)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _time = timeProvider ?? TimeProvider.System;
        _ttl = ttl ?? TimeSpan.FromSeconds(60);
    }

    public async Task<bool> IsAuthorizedAnswererAsync(string repository, string? login, bool isBot, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(repository);
        if (isBot || string.IsNullOrWhiteSpace(login) || login.EndsWith("[bot]", StringComparison.OrdinalIgnoreCase))
            return false;
        if (WebhookPayloadHygiene.IsAuthorizedGitHubAnswerer(login, null, _options.CollaboratorAllowlist))
            return true;
        if (!GitHubSlugs.IsValidSlug(login) || login.Contains('.', StringComparison.Ordinal) || login.Contains('_', StringComparison.Ordinal))
            return false;

        var key = (repository.ToLowerInvariant(), login.ToLowerInvariant());
        var now = _time.GetUtcNow();
        GitHubCollaboratorPermission permission;
        if (_cache.TryGetValue(key, out var cached) && cached.Expires > now)
        {
            permission = cached.Permission;
        }
        else
        {
            permission = await _client.GetCollaboratorPermissionAsync(repository, login, ct).ConfigureAwait(false);
            if (_cache.Count >= MaxCacheEntries)
                _cache.Clear();
            _cache[key] = (permission, now + _ttl);
        }

        var name = permission switch
        {
            GitHubCollaboratorPermission.Admin => "admin",
            GitHubCollaboratorPermission.Maintain => "maintain",
            GitHubCollaboratorPermission.Write => "write",
            GitHubCollaboratorPermission.Triage => "triage",
            GitHubCollaboratorPermission.Read => "read",
            _ => null,
        };
        return WebhookPayloadHygiene.IsAuthorizedGitHubAnswerer(login, name, _options.CollaboratorAllowlist, isBot);
    }
}
