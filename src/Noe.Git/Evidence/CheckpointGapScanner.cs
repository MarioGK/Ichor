using Noe.Git.Runner;

namespace Noe.Git.Evidence;

public enum CheckpointGapKind
{
    Oversized,
    Confidential,
    NestedRepository,
    DirtySubmodule,
    LfsPointer,
    SymbolicLink
}

public sealed record CheckpointGap(string Path, CheckpointGapKind Kind);
public sealed record CheckpointScan(IReadOnlyList<string> IncludedPaths, IReadOnlyList<CheckpointGap> Gaps);

public sealed class CheckpointGapScanner(GitProcessRunner runner)
{
    private const long SizeLimit = 50L * 1024 * 1024;
    private static ReadOnlySpan<byte> LfsHeader => "version https://git-lfs.github.com/spec/v1"u8;
    private static readonly HashSet<string> ConfidentialNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".env", ".npmrc", ".netrc", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"
    };
    private static readonly string[] ConfidentialSuffixes = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];

    public async Task<CheckpointScan> ScanAsync(string repo, CancellationToken cancellationToken = default)
    {
        var rootResult = await runner.RunAsync(repo, ["rev-parse", "--show-toplevel"], cancellationToken: cancellationToken);
        var root = rootResult.RequireOutput().TrimEnd('\r', '\n');
        var status = await runner.RunAsync(root, ["--no-optional-locks", "-c", "core.fsmonitor=false",
            "status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"],
            cancellationToken: cancellationToken);

        var included = new List<string>();
        var gaps = new HashSet<CheckpointGap>();
        foreach (var entry in status.RequireOutput().Split('\0', StringSplitOptions.RemoveEmptyEntries))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (entry[0] is '1' or 'u')
            {
                // Porcelain v2: ordinary and unmerged records have different numbers of metadata fields.
                var fields = entry.Split(' ', entry[0] == '1' ? 9 : 11);
                if (fields[2].StartsWith('S') && fields[2] != "S...")
                    gaps.Add(new(fields[^1], CheckpointGapKind.DirtySubmodule));
                continue;
            }
            if (!entry.StartsWith("? ", StringComparison.Ordinal))
                continue;

            var path = entry[2..];
            var file = new FileInfo(Path.Combine(root, path));
            if (FindNestedRepository(root, path) is { } nested)
                gaps.Add(new(nested, CheckpointGapKind.NestedRepository));
            else if (IsConfidential(file.Name))
                gaps.Add(new(path, CheckpointGapKind.Confidential));
            else if (file.LinkTarget != null)
                gaps.Add(new(path, CheckpointGapKind.SymbolicLink));
            else if (file.Length > SizeLimit)
                gaps.Add(new(path, CheckpointGapKind.Oversized));
            else if (file.Length >= LfsHeader.Length && await IsPointerAsync(file.FullName, cancellationToken))
                gaps.Add(new(path, CheckpointGapKind.LfsPointer));
            else
                included.Add(path);
        }
        return new(included, gaps.ToArray());
    }

    private static string? FindNestedRepository(string root, string path)
    {
        // Git reports embedded repositories as a directory. Also handle incomplete .git directories.
        var slash = -1;
        while ((slash = path.IndexOf('/', slash + 1)) >= 0)
        {
            var parent = path[..slash];
            if (Path.Exists(Path.Combine(root, parent, ".git")))
                return parent;
        }
        return null;
    }

    private static bool IsConfidential(string name) =>
        ConfidentialNames.Contains(name) || name.StartsWith(".env.", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("credentials", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("secrets", StringComparison.OrdinalIgnoreCase) ||
        ConfidentialSuffixes.Any(suffix => name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase));

    private static async Task<bool> IsPointerAsync(string path, CancellationToken token)
    {
        await using var file = File.OpenRead(path);
        var header = new byte[LfsHeader.Length];
        return await file.ReadAtLeastAsync(header, header.Length, throwOnEndOfStream: false, token) == header.Length
            && header.AsSpan().SequenceEqual(LfsHeader);
    }
}
