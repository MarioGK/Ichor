using System.Buffers;
using Noe.Data.Internal;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Crash-recovery engine scanning forward from a journal's last committed <c>byteEnd</c> (§5.9):
/// collects valid orphaned frames for optional adoption and forensically quarantines any truncated,
/// corrupt, or broken-chain tail before truncating the main journal.
/// </summary>
internal static class JournalRecoveryEngine
{
    private const int CopyBufferSize = StorageFileSystem.DefaultCopyBufferSize;

    public static async ValueTask<JournalRecoveryReport> RecoverAsync(
        string journalsRoot,
        JournalStorageOptions options,
        IJournalReferenceStore referenceStore,
        string journalPath,
        string quarantinePath,
        ThreadId threadId,
        JournalGeneration generation,
        bool adoptOrphanedValidFrames,
        CancellationToken ct)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, journalPath);
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, quarantinePath);

        var lastRef = await referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
        long committedByteEnd = lastRef?.ByteEnd ?? 0;
        await JournalPendingMarkerStore.RecoverPendingAppendAsync(
            journalsRoot,
            referenceStore,
            journalPath,
            threadId,
            generation,
            lastRef,
            ct).ConfigureAwait(false);
        long expectedSeq = (lastRef?.Seq ?? 0) + 1;
        var expectedPrev = lastRef?.Sha256 ?? JournalFrame.GenesisPrevSha256;

        if (!File.Exists(journalPath))
        {
            if (committedByteEnd > 0)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Journal file '{journalPath}' is missing while committed reference expects {committedByteEnd} bytes.");
            }

            return new JournalRecoveryReport(
                threadId,
                generation,
                CommittedByteEndBefore: 0,
                RecoveredByteEnd: 0,
                OrphanedValid: [],
                OrphanedFramesAdopted: false,
                HadQuarantinedTail: false,
                QuarantinedByteCount: 0,
                QuarantinedFromOffset: 0,
                QuarantinePath: null,
                QuarantineReason: JournalQuarantineReason.None,
                QuarantineDetail: null,
                FinalReference: null);
        }

        long fileLength = new FileInfo(journalPath).Length;
        if (fileLength < committedByteEnd)
        {
            throw new JournalVerificationException(
                JournalQuarantineReason.TruncatedLine,
                $"Journal file length ({fileLength} bytes) is smaller than committed reference byteEnd ({committedByteEnd} bytes).");
        }

        if (fileLength == committedByteEnd)
        {
            return new JournalRecoveryReport(
                threadId,
                generation,
                CommittedByteEndBefore: committedByteEnd,
                RecoveredByteEnd: committedByteEnd,
                OrphanedValid: [],
                OrphanedFramesAdopted: false,
                HadQuarantinedTail: false,
                QuarantinedByteCount: 0,
                QuarantinedFromOffset: 0,
                QuarantinePath: null,
                QuarantineReason: JournalQuarantineReason.None,
                QuarantineDetail: null,
                FinalReference: lastRef);
        }

        var orphanedValid = new List<StoredJournalFrame>();
        long lastValidByteEnd = committedByteEnd;
        var quarantineReason = JournalQuarantineReason.None;
        string? quarantineDetail = null;

        var readOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        await using (var readStream = new FileStream(journalPath, readOptions))
        using (var scanner = new BufferedJournalLineScanner(readStream, committedByteEnd, fileLength, options.MaxFrameLineBytes))
        {
            long cursor = committedByteEnd;
            while (cursor < fileLength)
            {
                var lineRead = await scanner.ReadNextLineAsync(ct).ConfigureAwait(false);
                if (lineRead.ExceededMaxLength)
                {
                    quarantineReason = JournalQuarantineReason.InvalidSchema;
                    quarantineDetail = $"Uncommitted frame at offset {cursor} exceeds max line size {options.MaxFrameLineBytes}.";
                    break;
                }

                if (!lineRead.HasNewline)
                {
                    quarantineReason = JournalQuarantineReason.TruncatedLine;
                    quarantineDetail = $"Truncated trailing frame without newline delimiter at offset {cursor}.";
                    break;
                }

                var parsed = JournalFrameCodec.TryParseAndVerifyLine(
                    lineRead.LineBytesWithoutNewline,
                    generation,
                    expectedSeq,
                    expectedPrev);

                if (!parsed.IsValid)
                {
                    quarantineReason = parsed.FailureReason;
                    quarantineDetail = parsed.FailureDetail;
                    break;
                }

                long frameEnd = checked(cursor + lineRead.TotalConsumedBytes);
                orphanedValid.Add(new StoredJournalFrame(parsed.Frame!, cursor, frameEnd, parsed.LineDigest));
                lastValidByteEnd = frameEnd;
                cursor = frameEnd;
                expectedSeq++;
                expectedPrev = parsed.LineDigest;
            }
        }

        bool hadQuarantine = quarantineReason != JournalQuarantineReason.None;
        long quarantinedBytes = 0;
        string? writtenQuarantinePath = null;

        if (hadQuarantine)
        {
            quarantinedBytes = fileLength - lastValidByteEnd;
            writtenQuarantinePath = quarantinePath;

            // Step 1: Copy corrupt/partial tail verbatim to .quarantine and fsync BEFORE truncating main file.
            await CopyTailToQuarantineAsync(journalsRoot, journalPath, quarantinePath, lastValidByteEnd, quarantinedBytes, ct).ConfigureAwait(false);

            // The quarantine shares the journal's directory. Persist its entry even
            // on retry, when an earlier attempt may have failed at this barrier.
            StorageFileSystem.FlushParentDirectory(quarantinePath);
            if (committedByteEnd == 0)
                ThreadJournalStore.SyncJournalAncestors(journalsRoot, quarantinePath);

            // Step 2: Truncate main journal file back to lastValidByteEnd and fsync.
            JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, journalPath);
            var truncateOptions = JournalPathGuard.CreateFileStreamOptions(
                FileMode.Open,
                FileAccess.ReadWrite,
                FileShare.None);

            await using var truncateStream = new FileStream(journalPath, truncateOptions);
            await JournalPendingMarkerStore.RequireUnchangedTipAsync(referenceStore, threadId, generation, lastRef, ct).ConfigureAwait(false);
            JournalPendingMarkerStore.RequireUnchangedMarker(journalsRoot, journalPath, threadId, generation, null);
            truncateStream.SetLength(lastValidByteEnd);
            truncateStream.Flush(flushToDisk: true);
        }

        // Step 3: Optionally adopt valid orphaned frames into the reference store.
        bool adopted = false;
        var finalRef = lastRef;
        if (adoptOrphanedValidFrames && orphanedValid.Count > 0)
        {
            // H04: an orphan was written by a writer that crashed before its own fsync + reference commit, so its
            // bytes may still sit only in the page cache. Flush the journal to stable storage BEFORE the reference
            // commits, on the clean-tail path too (the quarantine path's truncate flush covers only that branch).
            if (!hadQuarantine)
                FlushJournalToDisk(journalsRoot, journalPath);

            if (!hadQuarantine && committedByteEnd == 0)
            {
                StorageFileSystem.FlushParentDirectory(journalPath);
                ThreadJournalStore.SyncJournalAncestors(journalsRoot, journalPath);
            }

            var tip = orphanedValid[^1];
            await referenceStore.CommitFramesAsync(
                threadId,
                generation,
                ThreadJournalStore.ToFrameReferences(orphanedValid, recoveredOrphan: true),
                ct).ConfigureAwait(false);

            adopted = true;
            finalRef = new JournalReference(threadId, generation, tip.Frame.Seq, tip.ByteEnd, tip.LineDigest);
        }

        return new JournalRecoveryReport(
            threadId,
            generation,
            CommittedByteEndBefore: committedByteEnd,
            RecoveredByteEnd: lastValidByteEnd,
            OrphanedValid: orphanedValid,
            OrphanedFramesAdopted: adopted,
            HadQuarantinedTail: hadQuarantine,
            QuarantinedByteCount: quarantinedBytes,
            QuarantinedFromOffset: hadQuarantine ? lastValidByteEnd : 0,
            QuarantinePath: writtenQuarantinePath,
            QuarantineReason: quarantineReason,
            QuarantineDetail: quarantineDetail,
            FinalReference: finalRef);
    }

    private static void FlushJournalToDisk(string journalsRoot, string journalPath)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, journalPath);
        // Write access is required for FileStream.Flush(flushToDisk: true) to fsync; Open never truncates.
        StorageFileSystem.FlushFile(journalPath, FileShare.Read);
    }

    private static async Task CopyTailToQuarantineAsync(
        string journalsRoot,
        string journalPath,
        string quarantinePath,
        long fromOffset,
        long byteCount,
        CancellationToken ct)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, journalPath);
        JournalPathGuard.EnsureNoEscapingSymlinks(journalsRoot, quarantinePath);

        var sourceOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        var targetOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Append,
            FileAccess.Write,
            FileShare.None);

        var rented = ArrayPool<byte>.Shared.Rent(CopyBufferSize);
        try
        {
            await using var source = new FileStream(journalPath, sourceOptions);
            await using var target = new FileStream(quarantinePath, targetOptions);

            source.Seek(fromOffset, SeekOrigin.Begin);
            long remaining = byteCount;
            while (remaining > 0)
            {
                int toRead = (int)Math.Min(rented.Length, remaining);
                int read = await source.ReadAsync(rented.AsMemory(0, toRead), ct).ConfigureAwait(false);
                if (read == 0)
                {
                    throw new EndOfStreamException(
                        $"Unexpected EOF while copying {byteCount} quarantined bytes from '{journalPath}' at offset {fromOffset}.");
                }

                await target.WriteAsync(rented.AsMemory(0, read), ct).ConfigureAwait(false);
                remaining -= read;
            }

            target.Flush(flushToDisk: true);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }
}
