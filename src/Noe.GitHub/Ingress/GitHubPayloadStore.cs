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

    public GitHubPayloadStore(GitHubIngressOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _root = GitHubIngressOptions.RequirePrivatePayloadDirectory(options.PayloadDirectory);
        StagingDirectory = Path.Combine(_root, "staging");
        CreatePrivateDirectory(_root);
    }

    private static void CreatePrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
            return;
        }

        const UnixFileMode OwnerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        Directory.CreateDirectory(path, OwnerOnly);
        // CreateDirectory leaves an existing directory's mode alone; tighten it too.
        if (File.GetUnixFileMode(path) != OwnerOnly)
            File.SetUnixFileMode(path, OwnerOnly);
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
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        // An existing file is trusted only if it still hashes to its address; a tampered one is replaced.
        bool replaceTampered = false;
        if (File.Exists(target))
        {
            if (Verify(body.Digest))
                return FormatRef(body.Digest);
            replaceTampered = true;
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

    private static void FlushToDisk(string path)
    {
        using var handle = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        handle.Flush(flushToDisk: true);
    }
}
