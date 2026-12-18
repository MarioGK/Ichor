using System.Security.Cryptography;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

/// <summary>
/// Content-addressed store for verified webhook bodies: <c>{root}/sha256/{aa}/{digest}.json</c>. A payload is
/// flushed to disk before the receipt that references it commits (write, fsync, then reference). Staging files
/// for in-flight requests live in <c>{root}/staging</c> on the same volume so promotion is an atomic rename.
/// The root is owner-only (0700 on Unix), and a stored file is re-hashed before it is trusted or served.
/// </summary>
public sealed class GitHubPayloadStore
{
    public const string StagingSuffix = ".spool";
    public const string RefPrefix = "cas:sha256:";

    private readonly string _root;
    private readonly TimeProvider _timeProvider;

    public GitHubPayloadStore(GitHubIngressOptions options)
        : this(options, TimeProvider.System)
    {
    }

    public GitHubPayloadStore(GitHubIngressOptions options, TimeProvider? timeProvider)
    {
        ArgumentNullException.ThrowIfNull(options);
        _root = GitHubIngressOptions.RequirePrivatePayloadDirectory(options.PayloadDirectory);
        _timeProvider = timeProvider ?? TimeProvider.System;
        PayloadRetention = options.PayloadRetention > TimeSpan.Zero ? options.PayloadRetention : TimeSpan.FromDays(7);
        StagingDirectory = Path.Combine(_root, "staging");
        // A symlinked root would have its target chmod-ed below and every payload written through it (R-RET15A L10).
        CreatePrivateDirectory(_root);
        CreatePrivateDirectory(StagingDirectory);
        CreatePrivateDirectory(Path.Combine(_root, "sha256"));
    }

    internal TimeSpan PayloadRetention { get; }

    /// <summary>
    /// Creates <paramref name="path"/> owner-only (0700 on Unix) or tightens an existing directory to that mode. A
    /// symbolic link or reparse point is refused before any mode change, since chmod follows links (R-RET15A L10).
    /// </summary>
    internal static void CreatePrivateDirectory(string path)
    {
        RejectLink(path);
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
            RejectLink(path);
            return;
        }

        const UnixFileMode OwnerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        Directory.CreateDirectory(path, OwnerOnly);
        // A link swapped in after the first check must not redirect the chmod.
        RejectLink(path);
        // CreateDirectory leaves an existing directory's mode alone; tighten it too.
        if (File.GetUnixFileMode(path) != OwnerOnly)
            File.SetUnixFileMode(path, OwnerOnly);
    }

    private static void RejectLink(string path)
    {
        var info = new DirectoryInfo(path);
        if (info.LinkTarget is not null || (info.Exists && (info.Attributes & FileAttributes.ReparsePoint) != 0))
            throw new InvalidOperationException($"GitHub payload directory '{path}' must not be a symbolic link or reparse point.");
    }

    public string StagingDirectory { get; }

    public static string FormatRef(Sha256Digest digest) => RefPrefix + digest.Value;

    public static bool TryParseRef(string? storageRef, out Sha256Digest digest)
    {
        digest = default;
        return storageRef is not null
            && storageRef.StartsWith(RefPrefix, StringComparison.Ordinal)
            && Sha256Digest.TryParse(storageRef[RefPrefix.Length..], out digest)
            && digest.Value.Length == 64;
    }

    public string PathFor(Sha256Digest digest)
    {
        if (digest.Value.Length != 64)
            throw new ArgumentException("A SHA-256 digest is required.", nameof(digest));
        return Path.Combine(_root, "sha256", digest.Value[..2], digest.Value + ".json");
    }

    public bool Exists(Sha256Digest digest) => File.Exists(PathFor(digest));

    /// <summary>
    /// Opens a stored payload for reading, or null when it is not present. The bytes are re-hashed first; a file
    /// that no longer matches its content address throws <see cref="InvalidDataException"/> rather than being served.
    /// </summary>
    public Stream? OpenRead(Sha256Digest digest)
    {
        var path = PathFor(digest);
        FileStream stream;
        try
        {
            // FileShare.Read keeps writers out between the integrity check and the caller's read.
            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }

        try
        {
            if (!Matches(stream, digest))
                throw new InvalidDataException($"Stored GitHub payload {digest.Value} failed its integrity check.");
            stream.Position = 0;
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    /// <summary>Whether the stored file for <paramref name="digest"/> exists and still hashes to it.</summary>
    public bool Verify(Sha256Digest digest)
    {
        try
        {
            using var stream = new FileStream(PathFor(digest), FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024,
                FileOptions.SequentialScan);
            return Matches(stream, digest);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return false;
        }
    }

    private static bool Matches(Stream stream, Sha256Digest digest)
    {
        Span<byte> actual = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(stream, actual);
        return string.Equals(Convert.ToHexStringLower(actual), digest.Value, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Durably stores a verified body and returns its storage reference.</summary>
    internal async ValueTask<string> PersistAsync(SpooledWebhookBody body, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(body);
        var target = PathFor(body.Digest);
        CreatePrivateDirectory(Path.Combine(_root, "sha256"));
        CreatePrivateDirectory(Path.GetDirectoryName(target)!);
        // An existing file is trusted only if it still hashes to its address; a tampered one is replaced.
        bool replaceTampered = false;
        if (File.Exists(target))
        {
            if (Verify(body.Digest))
            {
                if (TryTouchLastWriteTimeUtc(target))
                    return FormatRef(body.Digest);

                // A concurrent purge deleted the file (and possibly its empty shard directory) after Verify.
                CreatePrivateDirectory(Path.Combine(_root, "sha256"));
                CreatePrivateDirectory(Path.GetDirectoryName(target)!);
            }
            else
            {
                replaceTampered = true;
            }
        }

        string staged;
        if (body.IsInline)
        {
            var (stream, path) = GitHubWebhookBodySpooler.CreateStagingFile(StagingDirectory);
            try
            {
                await using (stream.ConfigureAwait(false))
                {
                    await stream.WriteAsync(body.Inline, ct).ConfigureAwait(false);
                    await stream.FlushAsync(ct).ConfigureAwait(false);
                    stream.Flush(flushToDisk: true);
                }
            }
            catch
            {
                GitHubWebhookBodySpooler.TryDelete(path);
                throw;
            }

            staged = path;
        }
        else
        {
            staged = body.StagingPath ?? throw new InvalidOperationException("The spooled body has no staging file.");
            FlushToDisk(staged);
            body.ReleaseStagingFile();
        }

        try
        {
            File.Move(staged, target, overwrite: replaceTampered);
        }
        catch (IOException) when (!replaceTampered && File.Exists(target))
        {
            // A concurrent delivery of identical bytes won the rename. Content addressing makes them equal.
            GitHubWebhookBodySpooler.TryDelete(staged);
        }
        catch
        {
            GitHubWebhookBodySpooler.TryDelete(staged);
            throw;
        }

        return FormatRef(body.Digest);
    }

    /// <summary>Stores bytes fetched through the authenticated App API (reconciliation fallback).</summary>
    internal async ValueTask<(string Ref, Sha256Digest Digest)> PersistAsync(ReadOnlyMemory<byte> payload, CancellationToken ct)
    {
        var digest = Sha256Digest.Compute(payload.Span);
        await using var body = new SpooledWebhookBody(payload.ToArray(), payload.Length, null, payload.Length, digest, []);
        return (await PersistAsync(body, ct).ConfigureAwait(false), digest);
    }

    /// <summary>Deletes staging files left behind by a crash. Call once at startup.</summary>
    public int SweepStagingDirectory(TimeSpan olderThan, DateTimeOffset now)
    {
        if (!Directory.Exists(StagingDirectory))
            return 0;
        int deleted = 0;
        foreach (var file in Directory.EnumerateFiles(StagingDirectory, "*" + StagingSuffix))
        {
            if (now - File.GetLastWriteTimeUtc(file) < olderThan)
                continue;
            GitHubWebhookBodySpooler.TryDelete(file);
            deleted++;
        }

        return deleted;
    }

    /// <summary>
    /// Deletes regular stored payload files strictly older than <paramref name="now"/> - <paramref name="retention"/>
    /// whose digest is not in <paramref name="protectedDigests"/>. Never follows symlinks or touches the staging
    /// directory. Empty two-character fanout subdirectories are removed safely after purging.
    /// </summary>
    public int PurgeExpiredPayloads(TimeSpan retention, DateTimeOffset now, IReadOnlySet<string>? protectedDigests = null)
    {
        if (retention <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(retention), retention, "Payload retention must be positive.");

        var shaRoot = Path.Combine(_root, "sha256");
        if (!Directory.Exists(shaRoot) || IsLinkOrReparsePoint(new DirectoryInfo(_root)) || IsLinkOrReparsePoint(new DirectoryInfo(shaRoot)))
            return 0;

        var fullShaRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(shaRoot)) + Path.DirectorySeparatorChar;
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var cutoffUtc = (now - retention).UtcDateTime;
        HashSet<string>? protectedLookup = protectedDigests is { Count: > 0 }
            ? protectedDigests is HashSet<string> hs && hs.Comparer.Equals(StringComparer.OrdinalIgnoreCase)
                ? hs
                : new HashSet<string>(protectedDigests, StringComparer.OrdinalIgnoreCase)
            : null;

        int deleted = 0;
        IEnumerable<string> subdirPaths;
        try
        {
            subdirPaths = Directory.EnumerateDirectories(shaRoot).ToArray();
        }
        catch (DirectoryNotFoundException)
        {
            return 0;
        }

        foreach (var subdirPath in subdirPaths)
        {
            var subdir = new DirectoryInfo(subdirPath);
            if (IsLinkOrReparsePoint(subdir) || subdir.Name.Length != 2 || !IsLowerHex(subdir.Name))
                continue;

            var fullSubdir = Path.GetFullPath(subdir.FullName);
            if (!fullSubdir.StartsWith(fullShaRoot, comparison))
                continue;

            try
            {
                foreach (var entryPath in Directory.EnumerateFileSystemEntries(subdir.FullName))
                {
                    var file = new FileInfo(entryPath);
                    if (IsLinkOrReparsePoint(file) || !file.Exists || (file.Attributes & FileAttributes.Directory) != 0)
                        continue;
                    if (!file.Name.EndsWith(".json", StringComparison.Ordinal))
                        continue;

                    var digest = file.Name[..^5];
                    if (digest.Length != 64 || !IsLowerHex(digest) || !digest.StartsWith(subdir.Name, StringComparison.Ordinal))
                        continue;
                    if (protectedLookup is not null && protectedLookup.Contains(digest))
                        continue;

                    var fullFile = Path.GetFullPath(file.FullName);
                    if (!fullFile.StartsWith(fullShaRoot, comparison))
                        continue;

                    try
                    {
                        if (file.LastWriteTimeUtc >= cutoffUtc)
                            continue;

                        File.Delete(file.FullName);
                        deleted++;
                    }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                    {
                        // Removed concurrently (FileNotFound/DirectoryNotFound), locked, or inaccessible; skip without aborting.
                    }
                }
            }
            catch (DirectoryNotFoundException)
            {
                continue;
            }

            try
            {
                if (!Directory.EnumerateFileSystemEntries(subdir.FullName).Any())
                    Directory.Delete(subdir.FullName, recursive: false);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Keep directory if a concurrent write raced with cleanup or it was already removed.
            }
        }

        return deleted;
    }

    private bool TryTouchLastWriteTimeUtc(string path)
    {
        try
        {
            File.SetLastWriteTimeUtc(path, _timeProvider.GetUtcNow().UtcDateTime);
            return true;
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return false;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Preserve existing reuse behavior if metadata cannot be updated transiently.
            return true;
        }
    }

    private static bool IsLinkOrReparsePoint(FileSystemInfo info)
    {
        try
        {
            return info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return true;
        }
    }

    private static bool IsLowerHex(ReadOnlySpan<char> value)
    {
        foreach (var ch in value)
        {
            if (!char.IsAsciiHexDigitLower(ch))
                return false;
        }

        return true;
    }

    private static void FlushToDisk(string path)
    {
        using var handle = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        handle.Flush(flushToDisk: true);
    }
}
