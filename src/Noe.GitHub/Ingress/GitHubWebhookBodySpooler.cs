using System.Buffers;
using System.Security.Cryptography;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

internal enum SpoolOutcome { Completed, TooLarge }

/// <summary>
/// A streamed, hashed webhook body. Small bodies live in a bounded memory buffer; larger ones in a staging file
/// that is deleted on dispose unless <see cref="GitHubPayloadStore"/> promoted it into the content-addressed store.
/// </summary>
internal sealed class SpooledWebhookBody : IAsyncDisposable
{
    private readonly byte[]? _inline;
    private readonly int _inlineLength;
    private readonly byte[][] _macs;

    internal SpooledWebhookBody(byte[]? inline, int inlineLength, string? stagingPath, long length, Sha256Digest digest, byte[][] macs)
    {
        _inline = inline;
        _inlineLength = inlineLength;
        StagingPath = stagingPath;
        Length = length;
        Digest = digest;
        _macs = macs;
    }

    public long Length { get; }

    public Sha256Digest Digest { get; }

    /// <summary>Staging file holding the body, or null when the body is inline.</summary>
    public string? StagingPath { get; private set; }

    public bool IsInline => _inline is not null;

    public ReadOnlyMemory<byte> Inline => _inline is null ? ReadOnlyMemory<byte>.Empty : _inline.AsMemory(0, _inlineLength);

    /// <summary>Constant-time comparison against every candidate secret's MAC. All candidates are always compared.</summary>
    public bool MatchesAny(ReadOnlySpan<byte> expectedMac)
    {
        bool matched = false;
        foreach (var mac in _macs)
            matched |= CryptographicOperations.FixedTimeEquals(mac, expectedMac);
        return matched;
    }

    public Stream OpenRead()
    {
        if (_inline is not null)
            return new MemoryStream(_inline, 0, _inlineLength, writable: false);
        return new FileStream(StagingPath!, FileMode.Open, FileAccess.Read, FileShare.Read, 64 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
    }

    /// <summary>The store took ownership of the staging file (moved it).</summary>
    internal void ReleaseStagingFile() => StagingPath = null;

    public ValueTask DisposeAsync()
    {
        foreach (var mac in _macs)
            CryptographicOperations.ZeroMemory(mac);
        if (StagingPath is { } path)
        {
            StagingPath = null;
            GitHubWebhookBodySpooler.TryDelete(path);
        }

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

        var hmacs = new IncrementalHash[secrets.Count];
        for (int i = 0; i < secrets.Count; i++)
            hmacs[i] = IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, secrets[i]);
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        byte[] buffer = ArrayPool<byte>.Shared.Rent(options.ReadChunkBytes);
        byte[]? inline = null;
        int inlineLength = 0;
        FileStream? spill = null;
        string? spillPath = null;
        long total = 0;
        bool completed = false;
        try
        {
            while (true)
            {
                int read = await body.ReadAsync(buffer.AsMemory(0, options.ReadChunkBytes), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                total += read;
                if (total > options.MaxBodyBytes)
                    return new SpoolResult(SpoolOutcome.TooLarge, null, total);

                var chunk = buffer.AsSpan(0, read);
                sha.AppendData(chunk);
                foreach (var hmac in hmacs)
                    hmac.AppendData(chunk);

                if (spill is null && inlineLength + read <= options.InlineThresholdBytes)
                {
                    inline ??= ArrayPool<byte>.Shared.Rent(Math.Min(options.InlineThresholdBytes, Math.Max(read, 16 * 1024)));
                    if (inline.Length < inlineLength + read)
                    {
                        var grown = ArrayPool<byte>.Shared.Rent(Math.Min(options.InlineThresholdBytes, Math.Max(inline.Length * 2, inlineLength + read)));
                        inline.AsSpan(0, inlineLength).CopyTo(grown);
                        ArrayPool<byte>.Shared.Return(inline, clearArray: true);
                        inline = grown;
                    }

                    chunk.CopyTo(inline.AsSpan(inlineLength));
                    inlineLength += read;
                    continue;
                }

                if (spill is null)
                {
                    (spill, spillPath) = CreateStagingFile(stagingDirectory);
                    if (inline is not null)
                    {
                        await spill.WriteAsync(inline.AsMemory(0, inlineLength), ct).ConfigureAwait(false);
                        ArrayPool<byte>.Shared.Return(inline, clearArray: true);
                        inline = null;
                        inlineLength = 0;
                    }
                }

                await spill.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
            }

            var macs = new byte[hmacs.Length][];
            for (int i = 0; i < hmacs.Length; i++)
                macs[i] = hmacs[i].GetHashAndReset();
            var digest = new Sha256Digest(Convert.ToHexStringLower(sha.GetHashAndReset()));

            SpooledWebhookBody spooled;
            if (spill is not null)
            {
                await spill.FlushAsync(ct).ConfigureAwait(false);
                await spill.DisposeAsync().ConfigureAwait(false);
                spill = null;
                spooled = new SpooledWebhookBody(null, 0, spillPath, total, digest, macs);
            }
            else
            {
                // Copy out of the pooled array so the spooled body owns exactly-sized, unshared memory.
                var exact = inline is null ? [] : inline.AsSpan(0, inlineLength).ToArray();
                spooled = new SpooledWebhookBody(exact, exact.Length, null, total, digest, macs);
            }

            completed = true;
            return new SpoolResult(SpoolOutcome.Completed, spooled, total);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
            if (inline is not null)
                ArrayPool<byte>.Shared.Return(inline, clearArray: true);
            foreach (var hmac in hmacs)
                hmac.Dispose();
            if (spill is not null)
                await spill.DisposeAsync().ConfigureAwait(false);
            if (!completed && spillPath is not null)
                TryDelete(spillPath);
        }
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
