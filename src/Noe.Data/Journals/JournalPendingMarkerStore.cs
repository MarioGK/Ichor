using System.Globalization;
using System.Text;
using Noe.Data.Internal;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Manages durable <c>*.pending</c> intent markers for fenced journal appends so crash recovery can cleanly
/// roll back an uncommitted fenced write without mistaking it for an adoptable orphan frame.
/// </summary>
internal static class JournalPendingMarkerStore
{
    // Publish intent before writing any fenced bytes. A fresh nonce distinguishes two
    // successive attempts at the same offset. All fields are bounded ASCII.
    public static string WritePendingMarker(
        string journalPath,
        ThreadId threadId,
        JournalGeneration generation,
        long committedOffset)
    {
        string marker = journalPath + ".pending";
        string temp = marker + ".tmp";
        string intent = string.Create(CultureInfo.InvariantCulture,
            $"{committedOffset}\n{threadId.Value}\n{generation.Value}\n{Guid.NewGuid():N}");
        using (var stream = new FileStream(temp, JournalPathGuard.CreateFileStreamOptions(
            FileMode.CreateNew, FileAccess.Write, FileShare.None)))
        {
            stream.Write(Encoding.ASCII.GetBytes(intent));
            stream.Flush(flushToDisk: true);
        }

        File.Move(temp, marker);
        StorageFileSystem.FlushParentDirectory(journalPath);
        return intent;
    }

    public static void DeletePendingMarker(string journalPath)
    {
        File.Delete(journalPath + ".pending");
        StorageFileSystem.FlushParentDirectory(journalPath);
    }

    public static string? ReadPendingMarker(
        string journalsRoot,
        string journalPath,
        ThreadId threadId,
        JournalGeneration generation,
        out long start)
    {
        start = 0;
        string marker = journalPath + ".pending";
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, marker);
        try
        {
            using var input = File.OpenRead(marker);
            Span<byte> bytes = stackalloc byte[256];
            int count = input.ReadAtLeast(bytes, bytes.Length, throwOnEndOfStream: false);
            string intent = Encoding.ASCII.GetString(bytes[..count]);
            var fields = intent.Split('\n');
            // Legacy offset-only markers cannot identify their logical owner. Never use
            // an ambiguous or malformed marker to truncate or adopt journal bytes.
            if (count == bytes.Length || fields.Length != 4 ||
                !long.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out start) ||
                fields[0] != start.ToString(CultureInfo.InvariantCulture) || fields[1] != threadId.Value ||
                fields[2] != generation.Value.ToString(CultureInfo.InvariantCulture) ||
                fields[3].Length != 32 || !Guid.TryParseExact(fields[3], "N", out _))
            {
                throw new InvalidDataException($"Invalid pending append marker for '{journalPath}'.");
            }

            return intent;
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    public static void RequireUnchangedMarker(
        string journalsRoot,
        string path,
        ThreadId threadId,
        JournalGeneration generation,
        string? expected)
    {
        if (ReadPendingMarker(journalsRoot, path, threadId, generation, out _) != expected)
            throw new InvalidDataException($"Pending append changed for '{path}'.");
    }

    public static async ValueTask RecoverPendingAppendAsync(
        string journalsRoot,
        IJournalReferenceStore referenceStore,
        string journalPath,
        ThreadId threadId,
        JournalGeneration generation,
        JournalReference? lastRef,
        CancellationToken ct)
    {
        JournalPathGuard.EnsureThreadDirectoryIdentity(journalsRoot, threadId.Value);
        string temp = journalPath + ".pending.tmp";
        if (File.Exists(temp))
            File.Delete(temp); // Publication never started before the rename.

        var intent = ReadPendingMarker(journalsRoot, journalPath, threadId, generation, out long start);
        if (intent is null)
            return;

        long durableEnd = lastRef?.ByteEnd ?? 0;
        if (start > durableEnd)
            throw new InvalidDataException($"Invalid pending append offset for '{journalPath}'.");

        // A crash after commit can leave a stale marker. Only the same attempt at the
        // still-current start offset authorizes truncation.
        FileStream? journal;
        try
        {
            journal = new FileStream(journalPath, FileMode.Open, FileAccess.Write, FileShare.Read);
        }
        catch (FileNotFoundException ex)
        {
            if (durableEnd != 0)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Committed journal '{journalPath}' is missing.",
                    ex);
            }

            journal = null;
        }

        using (journal)
        {
            await RequireUnchangedTipAsync(referenceStore, threadId, generation, lastRef, ct).ConfigureAwait(false);
            RequireUnchangedMarker(journalsRoot, journalPath, threadId, generation, intent);
            if (journal?.Length < durableEnd)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Journal '{journalPath}' is shorter than its committed reference.");
            }

            if (journal?.Length > durableEnd)
            {
                if (start != durableEnd)
                    throw new InvalidDataException("Unexpected trailing bytes after a committed pending append.");
                journal.SetLength(durableEnd);
            }

            journal?.Flush(flushToDisk: true);
        }

        DeletePendingMarker(journalPath);
    }

    public static async ValueTask RequireUnchangedTipAsync(
        IJournalReferenceStore referenceStore,
        ThreadId threadId,
        JournalGeneration generation,
        JournalReference? expected,
        CancellationToken ct)
    {
        if (await referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false) != expected)
            throw new InvalidOperationException("Journal reference changed during recovery.");
    }
}
