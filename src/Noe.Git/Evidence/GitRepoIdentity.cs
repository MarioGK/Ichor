namespace Noe.Git.Evidence;

public static class GitRepoIdentity
{
    public static string CanonicalKey(string remote)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(remote);
        remote = remote.Trim();
        var colon = remote.IndexOf(':');
        if (remote.StartsWith("git@", StringComparison.OrdinalIgnoreCase) && colon > 4)
            remote = $"ssh://{remote[..colon]}/{remote[(colon + 1)..]}";
        if (!Uri.TryCreate(remote, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("https" or "ssh") || uri.Host.Length == 0)
            throw new ArgumentException("Expected an HTTPS or SSH Git remote.", nameof(remote));

        var path = uri.AbsolutePath.Trim('/');
        if (path.EndsWith(".git", StringComparison.OrdinalIgnoreCase))
            path = path[..^4];
        if (!path.Contains('/') || path.EndsWith('/') || path.Contains("//", StringComparison.Ordinal))
            throw new ArgumentException("Expected a repository owner and name.", nameof(remote));
        return $"{uri.IdnHost}/{path}".ToLowerInvariant();
    }
}
