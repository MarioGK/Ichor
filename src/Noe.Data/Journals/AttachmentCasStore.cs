using System.Buffers;
using System.Security.Cryptography;
using Noe.Data.Backup;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Result of staging an immutable attachment in the content-addressed store.
/// </summary>
public sealed record StagedAttachment(Sha256Digest Digest, long ByteLength, bool Deduplicated)
{
    public void Deconstruct(out Sha256Digest digest, out long byteLength)
    {
        digest = Digest;
        byteLength = ByteLength;
    }
}

/// <summary>
/// Result of re-hashing an attachment in CAS to detect bit-rot or tampering.
/// </summary>
public sealed record AttachmentIntegrityResult(
    Sha256Digest ExpectedDigest,
    bool Exists,
    bool IsValid,
    Sha256Digest? ActualDigest,
    long ByteLength);

/// <summary>
/// Raised when an incoming attachment stream exceeds the configured <c>maxBytes</c> limit.
/// </summary>
public sealed class AttachmentTooLargeException : InvalidOperationException
{
    public AttachmentTooLargeException(long maxBytes)
        : base($"Attachment stream exceeded maximum allowed size of {maxBytes} bytes.")
    {
        MaxBytes = maxBytes;
    }

    public long MaxBytes { get; }
}

/// <summary>
/// Content-addressed attachment store (§5.9):
/// layout <c>&lt;dataDir&gt;/attachments/cas/sha256/&lt;ab&gt;/&lt;cd&gt;/&lt;fullHex&gt;</c>
/// with streaming SHA-256 staging inside <c>.tmp/</c>, fsync before atomic rename, silent deduplication,
/// integrity verification, and strict traversal/symlink rejection.
/// </summary>
public sealed class AttachmentCasStore
{
    private const int StreamBufferSize = 81_920;

    private readonly JournalStorageOptions _options;
    private readonly string _casRoot;
    private readonly string _tmpDir;

    public AttachmentCasStore(JournalStorageOptions options)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        if (_options.DefaultMaxAttachmentBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(options), "DefaultMaxAttachmentBytes must be positive.");

        _casRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(_options.AttachmentCasRootPath));
        _tmpDir = Path.Combine(_casRoot, ".tmp");
    }

    public string CasRootPath => _casRoot;

    public string TempDirectoryPath => _tmpDir;

    /// <summary>
    /// Resolves and validates <c>&lt;casRoot&gt;/&lt;ab&gt;/&lt;cd&gt;/&lt;fullHex&gt;</c> for a typed digest.
    /// </summary>
    public string GetObjectPath(Sha256Digest digest)
    {
        var validated = JournalPathGuard.ValidateDigest(digest);
        return ResolveObjectPathCore(validated);
    }

    /// <summary>
    /// Resolves and validates <c>&lt;casRoot&gt;/&lt;ab&gt;/&lt;cd&gt;/&lt;fullHex&gt;</c> from a raw digest string,
    /// rejecting invalid hex, path traversal, and escaping symlinks.
    /// </summary>
    public string GetObjectPath(string rawDigest)
    {
        var validated = JournalPathGuard.ParseDigest(rawDigest, nameof(rawDigest));
        return ResolveObjectPathCore(validated);
    }

    /// <summary>
    /// Streams <paramref name="content"/> into <c>.tmp/</c> while computing SHA-256 on the fly, enforces
    /// <paramref name="maxBytes"/> (deleting the temp file immediately if exceeded), fsyncs to disk,
    /// and atomically renames into <c>&lt;ab&gt;/&lt;cd&gt;/&lt;fullHex&gt;</c> (silently deduplicating existing blobs).
    /// </summary>
    public async ValueTask<StagedAttachment> StageAsync(
        Stream content,
        long? maxBytes = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(content);
        if (!content.CanRead)
            throw new ArgumentException("Attachment content stream must be readable.", nameof(content));

        long effectiveMaxBytes = maxBytes ?? _options.DefaultMaxAttachmentBytes;
        if (effectiveMaxBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(maxBytes), effectiveMaxBytes, "maxBytes must be positive.");

        JournalPathGuard.EnsurePrivateDirectory(_casRoot, _tmpDir);

        var tempPath = Path.Combine(_tmpDir, $"{Guid.NewGuid():N}.tmp");
        JournalPathGuard.EnsureNoEscapingSymlinks(_casRoot, tempPath);

        var buffer = ArrayPool<byte>.Shared.Rent(StreamBufferSize);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long totalBytes = 0;

            var createOptions = JournalPathGuard.CreateFileStreamOptions(
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                FileOptions.Asynchronous | FileOptions.SequentialScan);

            await using (var tempStream = new FileStream(tempPath, createOptions))
            {
                while (true)
                {
                    int read = await content.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
                    if (read == 0)
                        break;

                    if (totalBytes > effectiveMaxBytes - read)
                    {
                        throw new AttachmentTooLargeException(effectiveMaxBytes);
                    }

                    hash.AppendData(buffer.AsSpan(0, read));
                    await tempStream.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    totalBytes += read;
                }

                // H04 invariant: flush staged blob to durable storage BEFORE atomic publish.
                tempStream.Flush(flushToDisk: true);
            }

            var digest = new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset()));
            var targetPath = ResolveObjectPathCore(digest);
            var targetDir = Path.GetDirectoryName(targetPath)!;
            var shardParentDir = Path.GetDirectoryName(targetDir)!;
            bool targetDirExisted = Directory.Exists(targetDir);
            bool shardParentExisted = Directory.Exists(shardParentDir);

            JournalPathGuard.EnsurePrivateDirectory(_casRoot, targetDir);
            JournalPathGuard.EnsureNoEscapingSymlinks(_casRoot, targetPath);

            bool deduplicated = false;
            if (File.Exists(targetPath))
            {
                deduplicated = true;
            }
            else
            {
                try
                {
                    File.Move(tempPath, targetPath, overwrite: false);
                }
                catch (IOException) when (File.Exists(targetPath))
                {
                    JournalPathGuard.EnsureNoEscapingSymlinks(_casRoot, targetPath);
                    deduplicated = true;
                }

                // Flush outside the File.Move catch so directory fsync errors are never
                // swallowed or misreported as deduplication; also fences losing racers.
                BackupPathGuard.FlushDirectory(targetDir);
                if (!targetDirExisted)
                {
                    BackupPathGuard.FlushDirectory(shardParentDir);
                }

                if (!shardParentExisted)
                {
                    BackupPathGuard.FlushDirectory(_casRoot);
                }
            }

            return new StagedAttachment(digest, totalBytes, deduplicated);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
            TryDeleteTempFile(tempPath);
        }
    }

    /// <summary>
    /// Returns <see langword="true"/> if the content-addressed blob exists under the CAS root.
    /// Rejects invalid digests and escaping symlinks.
    /// </summary>
    public bool Exists(Sha256Digest digest)
    {
        var path = GetObjectPath(digest);
        return File.Exists(path);
    }

    /// <summary>
    /// Returns <see langword="true"/> if the content-addressed blob exists under the CAS root.
    /// Rejects traversal strings, invalid hex, and escaping symlinks.
    /// </summary>
    public bool Exists(string rawDigest)
    {
        var path = GetObjectPath(rawDigest);
        return File.Exists(path);
    }

    /// <summary>
    /// Opens a read-only stream to the content-addressed attachment, refusing traversal and escaping symlinks.
    /// </summary>
    public ValueTask<Stream> OpenReadAsync(Sha256Digest digest, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var path = GetObjectPath(digest);
        return ValueTask.FromResult(OpenReadCore(path));
    }

    /// <summary>
    /// Opens a read-only stream from a raw digest string, rejecting traversal, invalid hex, and escaping symlinks.
    /// </summary>
    public ValueTask<Stream> OpenReadAsync(string rawDigest, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var path = GetObjectPath(rawDigest);
        return ValueTask.FromResult(OpenReadCore(path));
    }

    /// <summary>
    /// Re-hashes the stored blob on disk to detect bit-rot or unauthorized tampering.
    /// </summary>
    public async ValueTask<AttachmentIntegrityResult> VerifyIntegrityAsync(Sha256Digest digest, CancellationToken ct = default)
    {
        var validated = JournalPathGuard.ValidateDigest(digest);
        var path = ResolveObjectPathCore(validated);

        if (!File.Exists(path))
            return new AttachmentIntegrityResult(validated, Exists: false, IsValid: false, ActualDigest: null, ByteLength: 0);

        var buffer = ArrayPool<byte>.Shared.Rent(StreamBufferSize);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long totalBytes = 0;

            await using var stream = OpenReadCore(path);
            while (true)
            {
                int read = await stream.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                hash.AppendData(buffer.AsSpan(0, read));
                totalBytes += read;
            }

            var actual = new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset()));
            return new AttachmentIntegrityResult(
                validated,
                Exists: true,
                IsValid: actual == validated,
                ActualDigest: actual,
                ByteLength: totalBytes);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private string ResolveObjectPathCore(Sha256Digest digest)
    {
        var hex = digest.Value;
        var ab = hex[..2];
        var cd = hex[2..4];
        return JournalPathGuard.ResolveSafeChildPath(_casRoot, ab, cd, hex);
    }

    private Stream OpenReadCore(string path)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(_casRoot, path);
        if (!File.Exists(path))
            throw new FileNotFoundException("Content-addressed attachment not found.", path);

        var readOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        return new FileStream(path, readOptions);
    }

    private static void TryDeleteTempFile(string tempPath)
    {
        try
        {
            if (File.Exists(tempPath))
                File.Delete(tempPath);
        }
        catch (IOException)
        {
            // Best-effort cleanup of temp staging file.
        }
        catch (UnauthorizedAccessException)
        {
            // Best-effort cleanup of temp staging file.
        }
    }
}
