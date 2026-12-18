using System.Buffers;
using System.Collections.Frozen;
using System.Text.Json;

namespace Noe.GitHub.Ingress;

/// <summary>
/// Narrowing for an installation access token (<c>POST /app/installations/{id}/access_tokens</c>): the repositories
/// (by name or ID) and permissions it may use. Without narrowing GitHub issues a token for every repository and
/// permission of the installation, so least-privilege callers should always pass one (T15-L6).
/// </summary>
public sealed class GitHubInstallationTokenScope
{
    private static readonly FrozenSet<string> PermissionLevels = new[] { "read", "write", "admin" }.ToFrozenSet(StringComparer.Ordinal);

    public static GitHubInstallationTokenScope Unrestricted { get; } = new([], [], new Dictionary<string, string>());

    public GitHubInstallationTokenScope(
        IEnumerable<string>? repositories = null,
        IEnumerable<long>? repositoryIds = null,
        IReadOnlyDictionary<string, string>? permissions = null)
    {
        Repositories = [.. (repositories ?? []).Select(r => r?.Trim() ?? string.Empty)
            .Distinct(StringComparer.OrdinalIgnoreCase).Order(StringComparer.OrdinalIgnoreCase)];
        RepositoryIds = [.. (repositoryIds ?? []).Distinct().Order()];
        Permissions = (permissions ?? new Dictionary<string, string>())
            .ToFrozenDictionary(p => p.Key?.Trim() ?? string.Empty, p => p.Value?.Trim() ?? string.Empty, StringComparer.Ordinal);

        foreach (var repository in Repositories)
        {
            if (repository.Length is 0 or > 100 || repository is "." or ".." ||
                !repository.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.'))
                throw new ArgumentException($"'{repository}' is not a repository name (the name only, without its owner).", nameof(repositories));
        }

        if (RepositoryIds.Any(id => id <= 0))
            throw new ArgumentException("Repository IDs must be positive.", nameof(repositoryIds));

        foreach (var (name, level) in Permissions)
        {
            if (name.Length is 0 or > 64 || !name.All(c => c is (>= 'a' and <= 'z') or '_'))
                throw new ArgumentException($"'{name}' is not a GitHub App permission name.", nameof(permissions));
            if (!PermissionLevels.Contains(level))
                throw new ArgumentException($"Permission '{name}' must be read, write or admin.", nameof(permissions));
        }

        CacheKey = string.Join('|',
            "r:" + string.Join(',', Repositories.Select(r => r.ToLowerInvariant())),
            "i:" + string.Join(',', RepositoryIds),
            "p:" + string.Join(',', Permissions.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => p.Key + "=" + p.Value)));
    }

    /// <summary>Repository names (without the owner) the token is limited to; empty means not limited by name.</summary>
    public IReadOnlyList<string> Repositories { get; }

    /// <summary>Repository IDs the token is limited to; empty means not limited by ID.</summary>
    public IReadOnlyList<long> RepositoryIds { get; }

    /// <summary>Permission name to level (<c>read</c>, <c>write</c>, <c>admin</c>); empty means the installation's permissions.</summary>
    public IReadOnlyDictionary<string, string> Permissions { get; }

    public bool IsUnrestricted => Repositories.Count == 0 && RepositoryIds.Count == 0 && Permissions.Count == 0;

    /// <summary>Canonical identity: tokens are cached per installation and scope.</summary>
    internal string CacheKey { get; }

    /// <summary>The JSON request body for the token exchange.</summary>
    internal byte[] ToRequestBody()
    {
        var buffer = new ArrayBufferWriter<byte>(128);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            if (Repositories.Count > 0)
            {
                writer.WriteStartArray("repositories");
                foreach (var repository in Repositories)
                    writer.WriteStringValue(repository);
                writer.WriteEndArray();
            }

            if (RepositoryIds.Count > 0)
            {
                writer.WriteStartArray("repository_ids");
                foreach (var id in RepositoryIds)
                    writer.WriteNumberValue(id);
                writer.WriteEndArray();
            }

            if (Permissions.Count > 0)
            {
                writer.WriteStartObject("permissions");
                foreach (var (name, level) in Permissions.OrderBy(p => p.Key, StringComparer.Ordinal))
                    writer.WriteString(name, level);
                writer.WriteEndObject();
            }

            writer.WriteEndObject();
        }

        return buffer.WrittenSpan.ToArray();
    }

    public override string ToString() => $"{nameof(GitHubInstallationTokenScope)}({CacheKey})";
}
