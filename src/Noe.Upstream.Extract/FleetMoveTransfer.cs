// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Security.Cryptography;

namespace Noe.Upstream.Extract;

/// <summary>Transfer size and identifier bounds for session moves.</summary>
public static class FleetMoveLimits
{
    /// <summary>Maximum payload bytes in a single archive chunk (512 KiB).</summary>
    public const int ChunkBytes = 512 * 1024;

    /// <summary>Maximum archive size accepted for a move (4 GiB).</summary>
    public const long MaximumArchiveBytes = 4L * 1024 * 1024 * 1024;

    /// <summary>Maximum length of a move identifier.</summary>
    public const int MaxMoveIdLength = 128;

    /// <summary>Maximum length of a repository key.</summary>
    public const int MaxRepositoryKeyLength = 512;

    /// <summary>Maximum length of a relative project folder.</summary>
    public const int MaxRelativeFolderLength = 1024;

    /// <summary>Expected hex character length of a SHA-256 digest.</summary>
    public const int Sha256HexLength = 64;
}

/// <summary>Known state strings for Fleet move transactions.</summary>
public static class FleetMoveStates
{
    public const string Exporting = "exporting";
    public const string Offered = "offered";
    public const string Prepared = "prepared";
    public const string Committed = "committed";
    public const string Finished = "finished";
    public const string Aborted = "aborted";
    public const string Accepted = "accepted";
    public const string Refused = "refused";
    public const string Incomplete = "incomplete";
    public const string BundleInvalid = "bundle_invalid";
    public const string Missing = "missing";
    public const string Preview = "preview";

    /// <summary>Returns whether <paramref name="state"/> is a terminal transaction state.</summary>
    public static bool IsFinal(string? state)
        => state is Finished or Aborted;
}

/// <summary>Offer describing a session move bundle before transfer begins.</summary>
public sealed record FleetMoveOffer(
    string MoveId,
    string SessionId,
    string? Title,
    string? FromMachine,
    string RepositoryKey,
    string RelativeFolder,
    string? Branch,
    string? RemoteUrl,
    string? ProviderKey,
    long ArchiveLength,
    string ArchiveSha256,
    bool Probe = false,
    bool CloneRepository = false,
    string? Via = null);

/// <summary>Target response to a move offer.</summary>
public sealed record FleetMoveOfferResult(
    string Status,
    string? Code,
    string? Message,
    long ReceivedBytes,
    string? ProjectId,
    string? ProjectName,
    string? ProjectPath,
    bool CanClone,
    IReadOnlyList<string> Warnings);

/// <summary>Base64-encoded chunk of a move archive at a specific byte offset.</summary>
public sealed record FleetMoveChunk(string MoveId, long Offset, string Data, string? Via = null);

/// <summary>Target acknowledgement reporting total bytes held after accepting a chunk.</summary>
public sealed record FleetMoveChunkResult(long ReceivedBytes);

/// <summary>Reference to a move step (<c>prepare</c>, <c>commit</c>, <c>complete</c>).</summary>
public sealed record FleetMoveRef(string MoveId, string? Via = null);

/// <summary>Outcome of a single move transition step.</summary>
public sealed record FleetMoveStepResult(
    string Status,
    long Epoch,
    string? WorkFolder,
    string? Branch,
    IReadOnlyList<string> Warnings);

/// <summary>Recorded move transaction state.</summary>
public sealed record FleetMoveRecord(
    string MoveId,
    string Role,
    string State,
    string SessionId,
    string? FromMachine,
    string? ToMachine,
    long Epoch,
    string? WorkFolder,
    string? Branch,
    string? Reason,
    DateTimeOffset UpdatedAt,
    string? ToDeviceId = null,
    string? Via = null);

/// <summary>Arbiter outcome and local records for a move.</summary>
public sealed record FleetMoveStatus(
    string MoveId,
    string? Outcome,
    long Epoch,
    IReadOnlyList<FleetMoveRecord> Records);

/// <summary>Preview of what would move or block a session move.</summary>
public sealed record FleetMovePreview(
    string Status,
    string SessionId,
    string? Title,
    string? Busy,
    string? RepositoryKey,
    string RelativeFolder,
    string? Branch,
    string? RemoteUrl,
    int UnpushedCommits,
    bool Dirty,
    IReadOnlyList<string> Secrets,
    IReadOnlyList<string> Jobs,
    string? ProviderKey,
    string? Message);

/// <summary>Final or resumable outcome of driving a session move.</summary>
public sealed record FleetMoveResult(
    string Status,
    string? Code,
    string? Message,
    string MoveId,
    string SessionId,
    long Epoch,
    string? WorkFolder,
    IReadOnlyList<string> Warnings,
    FleetMovePreview? Preview = null);

/// <summary>Staged archive metadata produced by <see cref="FleetMoveTransfer.PackStagedAsync"/>.</summary>
public sealed record FleetMoveStagedArchive(string Path, long Length, string Sha256Hex);

/// <summary>
/// Standalone validation, hashing, resume-offset, and staged archive helpers extracted from
/// CodeAlta's Fleet move sender and receiver.
/// </summary>
public static class FleetMoveTransfer
{
    /// <summary>
    /// Returns whether <paramref name="moveId"/> contains 1 to <see cref="FleetMoveLimits.MaxMoveIdLength"/>
    /// ASCII letters, digits, <c>-</c>, or <c>_</c>.
    /// </summary>
    public static bool IsValidMoveId(string? moveId)
        => moveId is { Length: > 0 and <= FleetMoveLimits.MaxMoveIdLength }
            && moveId.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_');

    /// <summary>Validates <paramref name="moveId"/> and throws <see cref="ArgumentException"/> when invalid.</summary>
    public static string ValidateMoveId(string? moveId)
    {
        if (!IsValidMoveId(moveId))
        {
            throw new ArgumentException(
                $"A move id must have 1 to {FleetMoveLimits.MaxMoveIdLength} ASCII letters, digits, '-' or '_'.",
                nameof(moveId));
        }

        return moveId!;
    }

    /// <summary>Returns whether <paramref name="hash"/> is a 64-character ASCII hexadecimal SHA-256 digest.</summary>
    public static bool IsValidSha256Hex(string? hash)
        => hash is { Length: FleetMoveLimits.Sha256HexLength } && hash.All(char.IsAsciiHexDigit);

    /// <summary>Validates an incoming <see cref="FleetMoveOffer"/> before accepting or probing it.</summary>
    public static bool TryValidateOffer(FleetMoveOffer? offer, out string? error)
    {
        if (offer is null)
        {
            error = "Offer is required.";
            return false;
        }

        if (!IsValidMoveId(offer.MoveId))
        {
            error = $"A move id must have 1 to {FleetMoveLimits.MaxMoveIdLength} ASCII letters, digits, '-' or '_'.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(offer.SessionId))
        {
            error = "A non-empty session id is required.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(offer.RepositoryKey) || offer.RepositoryKey.Length > FleetMoveLimits.MaxRepositoryKeyLength)
        {
            error = $"Repository key must be 1 to {FleetMoveLimits.MaxRepositoryKeyLength} characters.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(offer.RelativeFolder) || offer.RelativeFolder.Length > FleetMoveLimits.MaxRelativeFolderLength)
        {
            error = $"Relative folder must be 1 to {FleetMoveLimits.MaxRelativeFolderLength} characters.";
            return false;
        }

        if (!offer.Probe)
        {
            if (offer.ArchiveLength <= 0 || offer.ArchiveLength > FleetMoveLimits.MaximumArchiveBytes)
            {
                error = $"Archive length must be between 1 and {FleetMoveLimits.MaximumArchiveBytes} bytes.";
                return false;
            }

            if (!IsValidSha256Hex(offer.ArchiveSha256))
            {
                error = "Archive SHA-256 must be 64 ASCII hexadecimal characters.";
                return false;
            }
        }

        error = null;
        return true;
    }

    /// <summary>
    /// Decodes and bounds-checks a <see cref="FleetMoveChunk"/> against the expected archive length
    /// and the number of bytes currently persisted by the receiver.
    /// </summary>
    public static bool TryDecodeChunk(
        FleetMoveChunk? chunk,
        long expectedArchiveLength,
        long currentReceivedBytes,
        out byte[] bytes,
        out string? error)
    {
        bytes = [];
        if (chunk is null)
        {
            error = "Chunk is required.";
            return false;
        }

        if (!IsValidMoveId(chunk.MoveId))
        {
            error = $"A move id must have 1 to {FleetMoveLimits.MaxMoveIdLength} ASCII letters, digits, '-' or '_'.";
            return false;
        }

        if (string.IsNullOrEmpty(chunk.Data))
        {
            error = "Chunk data cannot be empty.";
            return false;
        }

        try
        {
            bytes = Convert.FromBase64String(chunk.Data);
        }
        catch (FormatException)
        {
            error = "Chunk data must be valid base64.";
            return false;
        }

        if (bytes.Length is 0 or > FleetMoveLimits.ChunkBytes)
        {
            bytes = [];
            error = $"A chunk must contain 1 to {FleetMoveLimits.ChunkBytes} bytes.";
            return false;
        }

        if (chunk.Offset < 0 || chunk.Offset > currentReceivedBytes)
        {
            bytes = [];
            error = $"Chunk offset {chunk.Offset} must be between 0 and {currentReceivedBytes}.";
            return false;
        }

        if (chunk.Offset + bytes.Length > expectedArchiveLength)
        {
            bytes = [];
            error = "Chunk extends past the offered archive length.";
            return false;
        }

        error = null;
        return true;
    }

    /// <summary>
    /// Clamps a target-reported resume offset to a valid starting offset in <c>[0, archiveLength]</c>,
    /// resetting out-of-range values to <c>0</c>.
    /// </summary>
    public static long ResolveResumeOffset(long targetReceivedBytes, long archiveLength)
        => targetReceivedBytes < 0 || targetReceivedBytes > archiveLength ? 0 : targetReceivedBytes;

    /// <summary>Computes a lower-case hexadecimal SHA-256 digest for <paramref name="data"/>.</summary>
    public static string ComputeSha256Hex(ReadOnlySpan<byte> data)
    {
        Span<byte> hash = stackalloc byte[32];
        SHA256.HashData(data, hash);
        return Convert.ToHexStringLower(hash);
    }

    /// <summary>Computes the lower-case hexadecimal SHA-256 digest of a file on disk.</summary>
    public static async Task<string> ComputeArchiveSha256Async(string archivePath, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(archivePath);
        await using var stream = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false));
    }

    /// <summary>
    /// Packs a bundle archive once into a sibling temporary file, moves it into <paramref name="destinationPath"/>,
    /// and returns its path, byte length, and lower-case SHA-256 digest. Reuses the file if it already exists.
    /// </summary>
    public static async Task<FleetMoveStagedArchive> PackStagedAsync(
        string destinationPath,
        Func<Stream, CancellationToken, Task> packAsync,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(destinationPath);
        ArgumentNullException.ThrowIfNull(packAsync);

        var fullPath = Path.GetFullPath(destinationPath);
        if (!File.Exists(fullPath))
        {
            var directory = Path.GetDirectoryName(fullPath)
                ?? throw new ArgumentException("Archive destination must have a parent directory.", nameof(destinationPath));
            FleetAtomicFiles.EnsurePrivateDirectory(directory);
            var staging = $"{fullPath}.{Guid.NewGuid():N}.tmp";
            try
            {
                await using (var stream = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    await packAsync(stream, cancellationToken).ConfigureAwait(false);
                    await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
                }

                try
                {
                    File.Move(staging, fullPath, overwrite: false);
                }
                catch (IOException) when (File.Exists(fullPath))
                {
                    // Another concurrent pack created the immutable archive first; reuse it.
                }
            }
            finally
            {
                if (File.Exists(staging))
                {
                    File.Delete(staging);
                }
            }
        }

        await using var read = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var hash = Convert.ToHexStringLower(await SHA256.HashDataAsync(read, cancellationToken).ConfigureAwait(false));
        return new FleetMoveStagedArchive(fullPath, read.Length, hash);
    }

    /// <summary>Deletes a temporary move directory recursively, suppressing transient I/O and access errors.</summary>
    public static void DeleteDirectoryQuietly(string folder)
    {
        if (string.IsNullOrWhiteSpace(folder))
        {
            return;
        }

        try
        {
            if (Directory.Exists(folder))
            {
                Directory.Delete(folder, recursive: true);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            // A leftover copy holds nothing a subsequent move reads; cleanup retries later.
        }
    }
}
