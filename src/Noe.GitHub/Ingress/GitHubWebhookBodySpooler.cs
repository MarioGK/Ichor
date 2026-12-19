using System.Buffers;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Noe.Primitives;

[assembly: InternalsVisibleTo("Noe.Benchmarks")]

namespace Noe.GitHub.Ingress;

internal enum SpoolOutcome { Completed, TooLarge }

/// <summary>
/// A streamed, hashed webhook body. Small bodies live in a bounded pooled memory buffer owned by this instance until
/// disposed; larger ones live in a staging file that is deleted on dispose unless <see cref="GitHubPayloadStore"/>
/// promoted it into the content-addressed store.
/// </summary>
internal sealed class SpooledWebhookBody : IAsyncDisposable, IDisposable
{
    private byte[]? _pooledInline;
    private ReadOnlyMemory<byte> _inline;
    private readonly bool _isInline;
    private readonly byte[][] _macs;
    private bool _disposed;

    internal SpooledWebhookBody(byte[]? pooledInline, int inlineLength, string? stagingPath, long length, Sha256Digest digest, byte[][] macs)
    {
        _pooledInline = pooledInline;
        _isInline = stagingPath is null;
        _inline = pooledInline is not null ? pooledInline.AsMemory(0, inlineLength) : ReadOnlyMemory<byte>.Empty;
        StagingPath = stagingPath;
        Length = length;
        Digest = digest;
        _macs = macs;
    }

    internal SpooledWebhookBody(ReadOnlyMemory<byte> inline, Sha256Digest digest, byte[][] macs)
    {
        _pooledInline = null;
        _isInline = true;
        _inline = inline;
        StagingPath = null;
        Length = inline.Length;
        Digest = digest;
        _macs = macs;
    }

    public long Length { get; }

    public Sha256Digest Digest { get; }

    /// <summary>Staging file holding the body, or null when the body is inline.</summary>
    public string? StagingPath { get; private set; }

    public bool IsInline => _isInline;

    public ReadOnlyMemory<byte> Inline
    {
        get
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            return _inline;
        }
    }

    public ReadOnlyMemory<byte> AsMemory() => Inline;

    /// <summary>Constant-time comparison against every candidate secret's MAC. All candidates are always compared.</summary>
    public bool MatchesAny(ReadOnlySpan<byte> expectedMac)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        bool matched = false;
        foreach (var mac in _macs)
            matched |= CryptographicOperations.FixedTimeEquals(mac, expectedMac);
        return matched;
    }

    public Stream OpenRead()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_isInline)
        {
            if (_inline.IsEmpty)
                return new MemoryStream([], 0, 0, writable: false, publiclyVisible: true);
            if (MemoryMarshal.TryGetArray(_inline, out var segment) && segment.Array is not null)
                return new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false, publiclyVisible: true);
            return new MemoryStream(_inline.ToArray(), 0, _inline.Length, writable: false, publiclyVisible: true);
        }

        return new FileStream(StagingPath!, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
    }

    /// <summary>The store took ownership of the staging file (moved it).</summary>
    internal void ReleaseStagingFile() => StagingPath = null;

    public void Dispose()
    {
        if (_disposed)
            return;
        _disposed = true;
        _inline = ReadOnlyMemory<byte>.Empty;
        if (Interlocked.Exchange(ref _pooledInline, null) is { } pooled)
            ArrayPool<byte>.Shared.Return(pooled, clearArray: false);
        foreach (var mac in _macs)
            CryptographicOperations.ZeroMemory(mac);
        if (StagingPath is { } path)
        {
            StagingPath = null;
            GitHubWebhookBodySpooler.TryDelete(path);
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }
}

internal readonly record struct SpoolResult(SpoolOutcome Outcome, SpooledWebhookBody? Body, long BytesRead);

/// <summary>
/// Streams a webhook body through one HMAC-SHA256 per candidate secret and one SHA-256 digest at the same time,
/// in pooled fixed-size chunks. The whole body never sits in a single large array: past the inline threshold the
/// bytes spill to a staging file. The size cap is enforced per chunk, so an oversized body stops being read at once.
/// </summary>
internal static class GitHubWebhookBodySpooler
{
    public static async ValueTask<SpoolResult> SpoolAsync(
        Stream body,
        IReadOnlyList<byte[]> secrets,
        GitHubIngressOptions options,
        string stagingDirectory,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(body);
        ArgumentNullException.ThrowIfNull(secrets);
        if (secrets.Count == 0)
            throw new ArgumentException("At least one webhook secret is required.", nameof(secrets));

        int readChunk = options.ReadChunkBytes;
        int inlineThreshold = options.InlineThresholdBytes;

        IncrementalHash? sha = null;
        IncrementalHash[]? hmacs = null;
        byte[]? inline = ArrayPool<byte>.Shared.Rent(readChunk);
        int inlineLength = 0;
        byte[]? readBuffer = null;
        FileStream? spill = null;
        string? spillPath = null;
        long total = 0;
        bool completed = false;
        try
        {
            while (true)
            {
                byte[] targetBuffer;
                int targetOffset;
                int targetCount;

                if (spill is not null)
                {
                    targetBuffer = readBuffer!;
                    targetOffset = 0;
                    targetCount = readChunk;
                }
                else if (inline is not null && inlineLength < inline.Length && inlineLength < inlineThreshold)
                {
                    targetBuffer = inline;
                    targetOffset = inlineLength;
                    targetCount = Math.Min(readChunk, inline.Length - inlineLength);
                }
                else
                {
                    readBuffer ??= ArrayPool<byte>.Shared.Rent(readChunk);
                    targetBuffer = readBuffer;
                    targetOffset = 0;
                    targetCount = readChunk;
                }

                int read = await body.ReadAsync(targetBuffer.AsMemory(targetOffset, targetCount), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                total += read;
                if (total > options.MaxBodyBytes)
                    return new SpoolResult(SpoolOutcome.TooLarge, null, total);

                if (spill is not null)
                {
                    AppendHashes(sha!, hmacs!, targetBuffer, 0, read);
                    await spill.WriteAsync(targetBuffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    continue;
                }

                if (ReferenceEquals(targetBuffer, inline))
                {
                    inlineLength += read;
                    if (inlineLength <= inlineThreshold)
                        continue;

                    (spill, spillPath) = CreateStagingFile(stagingDirectory);
                    InitHashes(secrets, inline, 0, inlineLength, out sha, out hmacs);
                    await spill.WriteAsync(inline.AsMemory(0, inlineLength), ct).ConfigureAwait(false);

                    if (readBuffer is null && inline.Length >= readChunk && inline.Length <= readChunk * 2)
                    {
                        readBuffer = inline;
                    }
                    else
                    {
                        ArrayPool<byte>.Shared.Return(inline, clearArray: false);
                        readBuffer ??= ArrayPool<byte>.Shared.Rent(readChunk);
                    }

                    inline = null;
                    inlineLength = 0;
                    continue;
                }

                if (inlineLength + read <= inlineThreshold)
                {
                    int desired = Math.Min(inlineThreshold, Math.Max(inline!.Length * 2, inlineLength + read));
                    var grown = ArrayPool<byte>.Shared.Rent(desired);
                    inline.AsSpan(0, inlineLength).CopyTo(grown);
                    ArrayPool<byte>.Shared.Return(inline, clearArray: false);
                    inline = grown;
                    readBuffer.AsSpan(0, read).CopyTo(inline.AsSpan(inlineLength));
                    inlineLength += read;
                    continue;
                }

                (spill, spillPath) = CreateStagingFile(stagingDirectory);
                InitHashes(secrets, inline, 0, inlineLength, out sha, out hmacs);
                AppendHashes(sha, hmacs, readBuffer!, 0, read);
                if (inline is not null)
                {
                    if (inlineLength > 0)
                        await spill.WriteAsync(inline.AsMemory(0, inlineLength), ct).ConfigureAwait(false);
                    ArrayPool<byte>.Shared.Return(inline, clearArray: false);
                    inline = null;
                    inlineLength = 0;
                }

                await spill.WriteAsync(readBuffer!.AsMemory(0, read), ct).ConfigureAwait(false);
            }

            SpooledWebhookBody spooled;
            if (spill is not null)
            {
                var macs = FinishMacs(hmacs!);
                var digest = FinishDigest(sha!);
                await spill.FlushAsync(ct).ConfigureAwait(false);
                await spill.DisposeAsync().ConfigureAwait(false);
                spill = null;
                spooled = new SpooledWebhookBody(null, 0, spillPath, total, digest, macs);
            }
            else
            {
                ComputeInlineHashes(secrets, inline, inlineLength, out var digest, out var macs);
                if (inlineLength == 0)
                {
                    spooled = new SpooledWebhookBody(ReadOnlyMemory<byte>.Empty, digest, macs);
                }
                else
                {
                    var ownedInline = inline!;
                    spooled = new SpooledWebhookBody(ownedInline, inlineLength, null, total, digest, macs);
                    inline = null;
                }
            }

            completed = true;
            return new SpoolResult(SpoolOutcome.Completed, spooled, total);
        }
        finally
        {
            if (readBuffer is not null)
                ArrayPool<byte>.Shared.Return(readBuffer, clearArray: false);
            if (inline is not null)
                ArrayPool<byte>.Shared.Return(inline, clearArray: false);
            sha?.Dispose();
            if (hmacs is not null)
            {
                foreach (var hmac in hmacs)
                    hmac?.Dispose();
            }

            if (spill is not null)
                await spill.DisposeAsync().ConfigureAwait(false);
            if (!completed && spillPath is not null)
                TryDelete(spillPath);
        }
    }

    private static void InitHashes(
        IReadOnlyList<byte[]> secrets,
        byte[]? initialBuffer,
        int initialOffset,
        int initialLength,
        out IncrementalHash sha,
        out IncrementalHash[] hmacs)
    {
        sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hmacs = new IncrementalHash[secrets.Count];
        for (int i = 0; i < secrets.Count; i++)
            hmacs[i] = IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, secrets[i]);
        if (initialBuffer is not null && initialLength > 0)
            AppendHashes(sha, hmacs, initialBuffer, initialOffset, initialLength);
    }

    private static void AppendHashes(IncrementalHash sha, IncrementalHash[] hmacs, byte[] buffer, int offset, int count)
    {
        var chunk = buffer.AsSpan(offset, count);
        sha.AppendData(chunk);
        foreach (var hmac in hmacs)
            hmac.AppendData(chunk);
    }

    private static void ComputeInlineHashes(
        IReadOnlyList<byte[]> secrets,
        byte[]? inline,
        int inlineLength,
        out Sha256Digest digest,
        out byte[][] macs)
    {
        var data = inline is not null && inlineLength > 0 ? inline.AsSpan(0, inlineLength) : ReadOnlySpan<byte>.Empty;
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(data, hash);
        digest = new Sha256Digest(Convert.ToHexStringLower(hash));

        macs = new byte[secrets.Count][];
        for (int i = 0; i < secrets.Count; i++)
        {
            var mac = new byte[HMACSHA256.HashSizeInBytes];
            HMACSHA256.HashData(secrets[i], data, mac);
            macs[i] = mac;
        }
    }

    private static Sha256Digest FinishDigest(IncrementalHash sha)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        if (!sha.TryGetHashAndReset(hash, out int written) || written != SHA256.HashSizeInBytes)
            throw new CryptographicException("Unexpected SHA-256 hash size.");
        return new Sha256Digest(Convert.ToHexStringLower(hash));
    }

    private static byte[][] FinishMacs(IncrementalHash[] hmacs)
    {
        var macs = new byte[hmacs.Length][];
        for (int i = 0; i < hmacs.Length; i++)
        {
            var mac = new byte[HMACSHA256.HashSizeInBytes];
            if (!hmacs[i].TryGetHashAndReset(mac, out int written) || written != HMACSHA256.HashSizeInBytes)
                throw new CryptographicException("Unexpected HMAC-SHA256 size.");
            macs[i] = mac;
        }

        return macs;
    }

    internal static (FileStream Stream, string Path) CreateStagingFile(string stagingDirectory)
    {
        // Owner-only and never a symlink, like the payload root it lives in (R-RET15A L10).
        GitHubPayloadStore.CreatePrivateDirectory(stagingDirectory);
        var path = Path.Combine(stagingDirectory, $"{Guid.NewGuid():N}{GitHubPayloadStore.StagingSuffix}");
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.None,
            BufferSize = 64 * 1024,
            Options = FileOptions.Asynchronous | FileOptions.SequentialScan,
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return (new FileStream(path, options), path);
    }

    internal static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
            // A leftover staging file is swept on the next start.
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
