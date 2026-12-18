using System.Buffers;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using Noe.Contracts.Mesh;
using Noe.Data.Backup;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Result of appending one or more hash-chained frames to a thread journal.
/// </summary>
public sealed record JournalAppendResult(
    IReadOnlyList<StoredJournalFrame> Frames,
    JournalReference Reference);

/// <summary>
/// Result of reading a bounded byte chunk from a thread journal for replication or consistent backup.
/// </summary>
public sealed record JournalChunkReadResult(
    long Offset,
    long NextOffset,
    long CommittedByteEnd,
    bool IsEndOfCommittedRange,
    ReadOnlyMemory<byte> Bytes,
    Sha256Digest ChunkDigest);

/// <summary>
/// Diagnostic report emitted by <see cref="ThreadJournalStore.RecoverAsync"/>.
/// Never silently drops corrupted or torn tail bytes.
/// </summary>
public sealed record JournalRecoveryReport(
    ThreadId ThreadId,
    JournalGeneration Generation,
    long CommittedByteEndBefore,
    long RecoveredByteEnd,
    IReadOnlyList<StoredJournalFrame> OrphanedValid,
    bool OrphanedFramesAdopted,
    bool HadQuarantinedTail,
    long QuarantinedByteCount,
    long QuarantinedFromOffset,
    string? QuarantinePath,
    JournalQuarantineReason QuarantineReason,
    string? QuarantineDetail,
    JournalReference? FinalReference);

/// <summary>
/// Hash-chained JSONL thread journal store implementing §5.9 and Astra H04:
/// fsync-before-reference commits, bounded backup/replication reads, verified chunk appends,
/// and crash recovery with forensic quarantine.
/// </summary>
public sealed class ThreadJournalStore
{
    private const int CopyBufferSize = 81_920;

    private readonly JournalStorageOptions _options;
    private readonly IJournalReferenceStore _referenceStore;
    private readonly string _journalsRoot;
    // All stores in this process serialize mutations to the same physical journal. Unknown
    // thread IDs cannot grow this table, and no individual store owns the semaphores.
    private static readonly SemaphoreSlim[] JournalLocks =
        Enumerable.Range(0, 512).Select(static _ => new SemaphoreSlim(1, 1)).ToArray();

    public ThreadJournalStore(JournalStorageOptions options, IJournalReferenceStore referenceStore)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _referenceStore = referenceStore ?? throw new ArgumentNullException(nameof(referenceStore));
        if (_options.MaxFrameLineBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(options), "MaxFrameLineBytes must be positive.");
        if (_options.DefaultChunkSizeBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(options), "DefaultChunkSizeBytes must be positive.");

        _journalsRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(_options.JournalsRootPath));
    }

    public string JournalsRootPath => _journalsRoot;

    /// <summary>
    /// Resolves and validates the journal file path <c>&lt;dataDir&gt;/journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c>.
    /// </summary>
    public string GetJournalPath(ThreadId threadId, JournalGeneration generation)
    {
        var threadSegment = JournalPathGuard.ValidateThreadId(threadId);
        var genSegment = JournalPathGuard.ValidateGeneration(generation);
        var path = JournalPathGuard.ResolveSafeChildPath(_journalsRoot, threadSegment, $"{genSegment}.jsonl");
        JournalPathGuard.EnsureThreadDirectoryIdentity(_journalsRoot, threadSegment);
        return path;
    }

    /// <summary>
    /// Resolves and validates a journal path from raw string segments, rejecting traversal and escaping symlinks.
    /// </summary>
    public string GetJournalPath(string rawThreadId, string rawGeneration)
    {
        var threadSegment = JournalPathGuard.ValidateThreadId(rawThreadId, nameof(rawThreadId));
        var generation = JournalPathGuard.ParseGenerationSegment(rawGeneration, nameof(rawGeneration));
        return GetJournalPath(new ThreadId(threadSegment), generation);
    }

    /// <summary>
    /// Resolves and validates the forensic quarantine path <c>&lt;dataDir&gt;/journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl.quarantine</c>.
    /// </summary>
    public string GetQuarantinePath(ThreadId threadId, JournalGeneration generation)
    {
        var threadSegment = JournalPathGuard.ValidateThreadId(threadId);
        var genSegment = JournalPathGuard.ValidateGeneration(generation);
        return JournalPathGuard.ResolveSafeChildPath(_journalsRoot, threadSegment, $"{genSegment}.jsonl.quarantine");
    }

    /// <summary>
    /// Appends a single frame using fsync-before-reference ordering.
    /// </summary>
    public ValueTask<JournalAppendResult> AppendAsync(
        ThreadId threadId,
        JournalGeneration generation,
        OwnerEpoch epoch,
        string bodyJson,
        string? frameId = null,
        CancellationToken ct = default)
        => AppendBatchAsync(threadId, generation, epoch, [new JournalFrameInput(bodyJson, frameId)], ct);

    /// <summary>
    /// Appends a batch of frames to disk, calls <see cref="FileStream.Flush(bool)"/> with <c>flushToDisk: true</c>,
    /// and only then commits the durable tip reference via <see cref="IJournalReferenceStore"/>.
    /// </summary>
    public async ValueTask<JournalAppendResult> AppendBatchAsync(
        ThreadId threadId,
        JournalGeneration generation,
        OwnerEpoch epoch,
        IReadOnlyList<JournalFrameInput> frames,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(frames);
        if (frames.Count == 0)
            throw new ArgumentException("At least one frame is required to append.", nameof(frames));
        if (epoch.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(epoch), epoch.Value, "Owner epoch must be positive.");

        var journalPath = GetJournalPath(threadId, generation);
        var gate = GetLock(journalPath);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);

            var lastRef = await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
            long committedByteEnd = lastRef?.ByteEnd ?? 0;
            await RecoverPendingAppendAsync(journalPath, threadId, generation, lastRef, ct).ConfigureAwait(false);
            long prevSeq = lastRef?.Seq ?? 0;
            var prevSha256 = lastRef?.Sha256 ?? JournalFrame.GenesisPrevSha256;

            long existingLength = File.Exists(journalPath) ? new FileInfo(journalPath).Length : 0;
            if (existingLength != committedByteEnd)
            {
                throw new InvalidOperationException(
                    $"Journal '{threadId.Value}/{generation.Value}' has file length {existingLength} bytes while committed reference is {committedByteEnd} bytes. Run RecoverAsync before appending.");
            }

            var storedFrames = new List<StoredJournalFrame>(frames.Count);
            var batchBuffer = new ArrayBufferWriter<byte>();
            long cursor = committedByteEnd;

            foreach (var input in frames)
            {
                ArgumentNullException.ThrowIfNull(input);
                long nextSeq = checked(prevSeq + 1);
                var encoded = JournalFrameCodec.Encode(
                    input.BodyJson,
                    input.FrameId,
                    nextSeq,
                    epoch,
                    generation,
                    prevSha256,
                    _options.MaxFrameLineBytes);

                long byteStart = cursor;
                long byteEnd = checked(cursor + encoded.LineBytesWithNewline.Length);
                batchBuffer.Write(encoded.LineBytesWithNewline);

                storedFrames.Add(new StoredJournalFrame(encoded.Frame, byteStart, byteEnd, encoded.LineDigest));

                prevSeq = nextSeq;
                prevSha256 = encoded.LineDigest;
                cursor = byteEnd;
            }

            PrepareJournalDirectory(journalPath, threadId, committedByteEnd);

            var streamOptions = JournalPathGuard.CreateFileStreamOptions(
                FileMode.OpenOrCreate,
                FileAccess.Write,
                FileShare.Read);

            await using (var stream = new FileStream(journalPath, streamOptions))
            {
                if (stream.Length != committedByteEnd)
                {
                    throw new InvalidOperationException(
                        $"Concurrent file modification detected on journal '{threadId.Value}/{generation.Value}': expected {committedByteEnd} bytes, found {stream.Length}.");
                }

                stream.Seek(committedByteEnd, SeekOrigin.Begin);
                await stream.WriteAsync(batchBuffer.WrittenMemory, ct).ConfigureAwait(false);
                // H04 invariant: flush to durable storage BEFORE committing reference metadata.
                stream.Flush(flushToDisk: true);
            }

            if (committedByteEnd == 0)
                SyncParentDirectory(journalPath);
            var tip = storedFrames[^1];
            await _referenceStore.CommitFramesAsync(
                threadId,
                generation,
                ToFrameReferences(storedFrames, recoveredOrphan: false),
                ct).ConfigureAwait(false);

            var committedRef = new JournalReference(threadId, generation, tip.Frame.Seq, tip.ByteEnd, tip.LineDigest);
            return new JournalAppendResult(storedFrames, committedRef);
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Verifies and appends a replicated <see cref="JournalChunkFrame"/>, validating chunk digest, offset,
    /// generation, version, sequence continuity, hash chain, body length, and SHA-256 before writing.
    /// </summary>
    public ValueTask<JournalAppendResult> AppendVerifiedFramesAsync(
        JournalChunkFrame chunk,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(chunk);
        return AppendVerifiedFramesAsync(
            chunk.Ownership.ThreadId,
            chunk.Generation,
            chunk.Offset,
            chunk.Bytes,
            expectedChunkDigest: chunk.FrameDigest,
            expectedEpoch: null,
            maxAllowedEpoch: chunk.Ownership.OwnerEpoch,
            ct: ct);
    }

    /// <summary>
    /// Verifies raw JSONL frame chunk bytes against <c>v</c>, <c>seq</c>, <c>prevSha256</c>, <c>len</c>, <c>sha256</c>,
    /// and <c>gen</c>, then appends atomically using fsync-before-reference.
    /// </summary>
    public ValueTask<JournalAppendResult> AppendVerifiedFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long expectedOffset,
        ReadOnlyMemory<byte> chunkBytes,
        Sha256Digest? expectedChunkDigest = null,
        OwnerEpoch? expectedEpoch = null,
        OwnerEpoch? maxAllowedEpoch = null,
        CancellationToken ct = default)
        => AppendVerifiedFramesAsync(threadId, generation, expectedOffset, chunkBytes, expectedChunkDigest,
            expectedEpoch, maxAllowedEpoch, tryCommitUnderFence: null, ct);

    /// <summary>
    /// Optionally fence reference publication inside the journal lock after fsync. The callback must
    /// commit the batch under the ownership fence or return false without publishing any references.
    /// </summary>
    public async ValueTask<JournalAppendResult> AppendVerifiedFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long expectedOffset,
        ReadOnlyMemory<byte> chunkBytes,
        Sha256Digest? expectedChunkDigest,
        OwnerEpoch? expectedEpoch,
        OwnerEpoch? maxAllowedEpoch,
        Func<IReadOnlyList<JournalFrameReference>, CancellationToken, ValueTask<bool>>? tryCommitUnderFence,
        CancellationToken ct)
    {
        if (expectedOffset < 0)
            throw new ArgumentOutOfRangeException(nameof(expectedOffset), expectedOffset, "Offset must be non-negative.");
        if (chunkBytes.IsEmpty)
            throw new JournalVerificationException(JournalQuarantineReason.TruncatedLine, "Journal chunk must not be empty.");

        if (expectedChunkDigest is { } digest)
        {
            var validatedDigest = JournalPathGuard.ValidateDigest(digest, nameof(expectedChunkDigest));
            var computedChunkDigest = Sha256Digest.Compute(chunkBytes.Span);
            if (computedChunkDigest != validatedDigest)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.BodySha256Mismatch,
                    $"Chunk digest mismatch: expected '{validatedDigest.Value}', computed '{computedChunkDigest.Value}'.");
            }
        }

        if (chunkBytes.Span[^1] != (byte)'\n')
        {
            throw new JournalVerificationException(
                JournalQuarantineReason.TruncatedLine,
                "Journal chunk must end with a newline ('\\n') frame delimiter.");
        }

        var journalPath = GetJournalPath(threadId, generation);
        var gate = GetLock(journalPath);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);

            var lastRef = await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
            long committedByteEnd = lastRef?.ByteEnd ?? 0;
            await RecoverPendingAppendAsync(journalPath, threadId, generation, lastRef, ct).ConfigureAwait(false);
            long prevSeq = lastRef?.Seq ?? 0;
            var prevSha256 = lastRef?.Sha256 ?? JournalFrame.GenesisPrevSha256;

            long existingLength = File.Exists(journalPath) ? new FileInfo(journalPath).Length : 0;
            if (existingLength != committedByteEnd)
            {
                throw new InvalidOperationException(
                    $"Journal '{threadId.Value}/{generation.Value}' has unrecovered tail ({existingLength} vs committed {committedByteEnd}). Run RecoverAsync first.");
            }

            if (expectedOffset != committedByteEnd)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.SequenceMismatch,
                    $"Chunk offset {expectedOffset} does not match current journal byteEnd {committedByteEnd}.");
            }

            var storedFrames = ParseAndVerifyBuffer(
                chunkBytes.Span,
                generation,
                startByteOffset: committedByteEnd,
                expectedFirstSeq: checked(prevSeq + 1),
                expectedFirstPrevSha256: prevSha256,
                expectedEpoch: expectedEpoch,
                maxAllowedEpoch: maxAllowedEpoch,
                maxFrameLineBytes: Math.Min(_options.MaxFrameLineBytes, JournalStorageOptions.DefaultMaxFrameLineBytes));

            PrepareJournalDirectory(journalPath, threadId, committedByteEnd);

            var streamOptions = JournalPathGuard.CreateFileStreamOptions(
                FileMode.OpenOrCreate,
                FileAccess.Write,
                FileShare.Read);

            await using (var stream = new FileStream(journalPath, streamOptions))
            {
                if (stream.Length != committedByteEnd)
                {
                    throw new InvalidOperationException(
                        $"Concurrent file modification detected on journal '{threadId.Value}/{generation.Value}'.");
                }

                stream.Seek(committedByteEnd, SeekOrigin.Begin);
                var pending = tryCommitUnderFence is null ? null :
                    WritePendingMarker(journalPath, threadId, generation, committedByteEnd);
                try
                {
                    await stream.WriteAsync(chunkBytes, ct).ConfigureAwait(false);
                    stream.Flush(flushToDisk: true);

                    if (tryCommitUnderFence is not null &&
                        !await tryCommitUnderFence(ToFrameReferences(storedFrames, recoveredOrphan: false), ct).ConfigureAwait(false))
                    {
                        throw new JournalVerificationException(JournalQuarantineReason.EpochMismatch,
                            $"Ownership changed before committing journal '{threadId.Value}/{generation.Value}'.");
                    }
                }
                catch when (tryCommitUnderFence is not null)
                {
                    // Never let recovery adopt a rejected or cancelled tail. Check the reference
                    // first in case the commit succeeded before a store reported an error.
                    if (await _referenceStore.GetReferenceAsync(threadId, generation, CancellationToken.None).ConfigureAwait(false) == lastRef)
                    {
                        RequireUnchangedMarker(journalPath, threadId, generation, pending);
                        stream.SetLength(committedByteEnd);
                        stream.Flush(flushToDisk: true);
                        DeletePendingMarker(journalPath);
                    }
                    throw;
                }

                if (tryCommitUnderFence is not null)
                {
                    RequireUnchangedMarker(journalPath, threadId, generation, pending);
                    DeletePendingMarker(journalPath);
                }
            }

            var tip = storedFrames[^1];
            if (tryCommitUnderFence is null)
            {
                if (committedByteEnd == 0)
                    SyncParentDirectory(journalPath);
                await _referenceStore.CommitFramesAsync(
                    threadId,
                    generation,
                    ToFrameReferences(storedFrames, recoveredOrphan: false),
                    ct).ConfigureAwait(false);
            }

            var committedRef = new JournalReference(threadId, generation, tip.Frame.Seq, tip.ByteEnd, tip.LineDigest);
            return new JournalAppendResult(storedFrames, committedRef);
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Reads a bounded chunk from <paramref name="offset"/> up to <paramref name="upToByteEnd"/>
    /// (defaulting to the committed <c>byteEnd</c> in <see cref="IJournalReferenceStore"/> for consistent backups and replication).
    /// </summary>
    public async ValueTask<JournalChunkReadResult> ReadChunkAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long offset,
        int maxBytes,
        long? upToByteEnd = null,
        bool alignToFrameBoundary = false,
        CancellationToken ct = default)
    {
        if (offset < 0)
            throw new ArgumentOutOfRangeException(nameof(offset), offset, "Offset must be non-negative.");
        if (maxBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(maxBytes), maxBytes, "maxBytes must be positive.");
        if (upToByteEnd is < 0)
            throw new ArgumentOutOfRangeException(nameof(upToByteEnd), upToByteEnd, "upToByteEnd must be non-negative.");

        var journalPath = GetJournalPath(threadId, generation);
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);

        long effectiveBound;
        if (upToByteEnd.HasValue)
        {
            effectiveBound = upToByteEnd.Value;
        }
        else
        {
            var lastRef = await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
            effectiveBound = lastRef?.ByteEnd ?? 0;
        }

        if (offset > effectiveBound)
        {
            throw new ArgumentOutOfRangeException(
                nameof(offset),
                offset,
                $"Read offset {offset} exceeds bounded committedByteEnd {effectiveBound}.");
        }

        if (effectiveBound == 0 || offset == effectiveBound)
        {
            if (effectiveBound > 0 && !File.Exists(journalPath))
                throw new FileNotFoundException($"Journal file missing for '{threadId.Value}/{generation.Value}'.", journalPath);

            return new JournalChunkReadResult(
                offset,
                offset,
                effectiveBound,
                IsEndOfCommittedRange: true,
                ReadOnlyMemory<byte>.Empty,
                Sha256Digest.Compute(ReadOnlySpan<byte>.Empty));
        }

        if (!File.Exists(journalPath))
            throw new FileNotFoundException($"Journal file missing for '{threadId.Value}/{generation.Value}'.", journalPath);

        var streamOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        await using var stream = new FileStream(journalPath, streamOptions);
        if (stream.Length < effectiveBound)
        {
            throw new JournalVerificationException(
                JournalQuarantineReason.TruncatedLine,
                $"Journal file length ({stream.Length} bytes) is smaller than requested bound ({effectiveBound} bytes).");
        }

        long remaining = effectiveBound - offset;
        int toRead = (int)Math.Min(maxBytes, remaining);
        var buffer = new byte[toRead];

        stream.Seek(offset, SeekOrigin.Begin);
        await ReadExactlyBytesAsync(stream, buffer, ct).ConfigureAwait(false);

        int sliceLength = toRead;
        if (offset + toRead < effectiveBound)
        {
            int lastNewline = buffer.AsSpan().LastIndexOf((byte)'\n');
            if (lastNewline >= 0)
            {
                sliceLength = lastNewline + 1;
            }
            else if (alignToFrameBoundary)
            {
                throw new InvalidOperationException(
                    $"Journal frame starting at offset {offset} exceeds maxBytes ({maxBytes}) with frame-boundary alignment enabled.");
            }
        }

        var resultMemory = sliceLength == buffer.Length ? buffer.AsMemory() : buffer.AsMemory(0, sliceLength);
        long nextOffset = offset + sliceLength;
        return new JournalChunkReadResult(
            offset,
            nextOffset,
            effectiveBound,
            IsEndOfCommittedRange: nextOffset == effectiveBound,
            resultMemory,
            Sha256Digest.Compute(resultMemory.Span));
    }

    /// <summary>
    /// Reads and cryptographically verifies all frames from byte 0 up to <paramref name="upToByteEnd"/>
    /// (defaulting to the committed <c>byteEnd</c>).
    /// </summary>
    public async ValueTask<IReadOnlyList<StoredJournalFrame>> ReadFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long? upToByteEnd = null,
        CancellationToken ct = default)
    {
        if (upToByteEnd is < 0)
            throw new ArgumentOutOfRangeException(nameof(upToByteEnd), upToByteEnd, "upToByteEnd must be non-negative.");

        var journalPath = GetJournalPath(threadId, generation);
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);

        long effectiveBound;
        if (upToByteEnd.HasValue)
        {
            effectiveBound = upToByteEnd.Value;
        }
        else
        {
            var lastRef = await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
            effectiveBound = lastRef?.ByteEnd ?? 0;
        }

        if (effectiveBound == 0)
            return [];

        if (!File.Exists(journalPath))
            throw new FileNotFoundException($"Journal file missing for '{threadId.Value}/{generation.Value}'.", journalPath);

        var streamOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            FileOptions.Asynchronous | FileOptions.SequentialScan);

        await using var stream = new FileStream(journalPath, streamOptions);
        if (stream.Length < effectiveBound)
        {
            throw new JournalVerificationException(
                JournalQuarantineReason.TruncatedLine,
                $"Journal file length ({stream.Length} bytes) is smaller than committed bound ({effectiveBound} bytes).");
        }

        var frames = new List<StoredJournalFrame>();
        long cursor = 0;
        long expectedSeq = 1;
        var expectedPrev = JournalFrame.GenesisPrevSha256;

        while (cursor < effectiveBound)
        {
            var lineRead = await ReadNextLineAsync(stream, cursor, effectiveBound, _options.MaxFrameLineBytes, ct).ConfigureAwait(false);
            if (!lineRead.HasNewline)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Unterminated frame at offset {cursor} before bound {effectiveBound}.");
            }

            if (lineRead.ExceededMaxLength)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.InvalidSchema,
                    $"Frame line at offset {cursor} exceeds maximum length {_options.MaxFrameLineBytes}.");
            }

            var parsed = JournalFrameCodec.TryParseAndVerifyLine(
                lineRead.LineBytesWithoutNewline,
                generation,
                expectedSeq,
                expectedPrev);

            if (!parsed.IsValid)
            {
                throw new JournalVerificationException(
                    parsed.FailureReason,
                    parsed.FailureDetail ?? $"Frame verification failed at offset {cursor}.");
            }

            long byteEnd = checked(cursor + lineRead.TotalConsumedBytes);
            frames.Add(new StoredJournalFrame(parsed.Frame!, cursor, byteEnd, parsed.LineDigest));
            cursor = byteEnd;
            expectedSeq++;
            expectedPrev = parsed.LineDigest;
        }

        return frames;
    }

    /// <summary>
    /// Crash recovery scanning forward from the last committed <c>byteEnd</c> (§5.9):
    /// <list type="bullet">
    /// <item>Complete, hash-valid frames beyond <c>byteEnd</c> are returned in <see cref="JournalRecoveryReport.OrphanedValid"/> and optionally adopted into <see cref="IJournalReferenceStore"/>.</item>
    /// <item>Any truncated, corrupt, bad-hash, or broken-chain tail is copied verbatim to <c>&lt;gen&gt;.jsonl.quarantine</c>, fsynced, truncated cleanly from the main journal, fsynced, and reported.</item>
    /// </list>
    /// </summary>
    public async ValueTask<JournalRecoveryReport> RecoverAsync(
        ThreadId threadId,
        JournalGeneration generation,
        bool adoptOrphanedValidFrames = true,
        CancellationToken ct = default)
    {
        var journalPath = GetJournalPath(threadId, generation);
        var quarantinePath = GetQuarantinePath(threadId, generation);

        var gate = GetLock(journalPath);
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);
            JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, quarantinePath);

            var lastRef = await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
            long committedByteEnd = lastRef?.ByteEnd ?? 0;
            await RecoverPendingAppendAsync(journalPath, threadId, generation, lastRef, ct).ConfigureAwait(false);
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
            {
                long cursor = committedByteEnd;
                while (cursor < fileLength)
                {
                    var lineRead = await ReadNextLineAsync(readStream, cursor, fileLength, _options.MaxFrameLineBytes, ct).ConfigureAwait(false);
                    if (lineRead.ExceededMaxLength)
                    {
                        quarantineReason = JournalQuarantineReason.InvalidSchema;
                        quarantineDetail = $"Uncommitted frame at offset {cursor} exceeds max line size {_options.MaxFrameLineBytes}.";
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
                await CopyTailToQuarantineAsync(journalPath, quarantinePath, lastValidByteEnd, quarantinedBytes, ct).ConfigureAwait(false);

                // The quarantine shares the journal's directory. Persist its entry even
                // on retry, when an earlier attempt may have failed at this barrier.
                if (OperatingSystem.IsWindows())
                    SyncParentDirectory(quarantinePath);
                else
                    BackupPathGuard.FlushDirectory(Path.GetDirectoryName(quarantinePath)!);
                if (committedByteEnd == 0)
                    SyncJournalAncestors(quarantinePath);

                // Step 2: Truncate main journal file back to lastValidByteEnd and fsync.
                JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);
                var truncateOptions = JournalPathGuard.CreateFileStreamOptions(
                    FileMode.Open,
                    FileAccess.ReadWrite,
                    FileShare.None);

                await using var truncateStream = new FileStream(journalPath, truncateOptions);
                await RequireUnchangedTipAsync(threadId, generation, lastRef, ct).ConfigureAwait(false);
                RequireUnchangedMarker(journalPath, threadId, generation, null);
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
                    FlushJournalToDisk(journalPath);

                if (!hadQuarantine && committedByteEnd == 0)
                {
                    SyncParentDirectory(journalPath);
                    SyncJournalAncestors(journalPath);
                }

                var tip = orphanedValid[^1];
                await _referenceStore.CommitFramesAsync(
                    threadId,
                    generation,
                    ToFrameReferences(orphanedValid, recoveredOrphan: true),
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
        finally
        {
            gate.Release();
        }
    }

    private void PrepareJournalDirectory(string journalPath, ThreadId threadId, long committedEnd)
    {
        var dataDirectory = Path.GetDirectoryName(_journalsRoot)!;
        bool creatingDataDirectory = committedEnd == 0 && !Directory.Exists(dataDirectory);
        JournalPathGuard.EnsurePrivateDirectory(_journalsRoot, Path.GetDirectoryName(journalPath)!);
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);
        JournalPathGuard.EnsureThreadDirectoryIdentity(_journalsRoot, threadId.Value);
        if (committedEnd == 0)
        {
            // Sync both parents even if another generation just created the same directories
            // or a prior creator stopped before its sync. The file entry is synced separately.
            SyncJournalAncestors(journalPath);
            if (creatingDataDirectory)
                SyncParentDirectory(dataDirectory);
        }
    }

    private void SyncJournalAncestors(string journalPath)
    {
        SyncParentDirectory(Path.GetDirectoryName(journalPath)!);
        SyncParentDirectory(_journalsRoot);
    }

    // Publish intent before writing any fenced bytes. A fresh nonce distinguishes two
    // successive attempts at the same offset. All fields are bounded ASCII.
    private static string WritePendingMarker(string journalPath, ThreadId threadId, JournalGeneration generation, long committedOffset)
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
        SyncParentDirectory(journalPath);
        return intent;
    }

    private static void DeletePendingMarker(string journalPath)
    {
        File.Delete(journalPath + ".pending");
        SyncParentDirectory(journalPath);
    }

    private string? ReadPendingMarker(string journalPath, ThreadId threadId, JournalGeneration generation, out long start)
    {
        start = 0;
        string marker = journalPath + ".pending";
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, marker);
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
                throw new InvalidDataException($"Invalid pending append marker for '{journalPath}'.");
            return intent;
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    private void RequireUnchangedMarker(string path, ThreadId threadId, JournalGeneration generation, string? expected)
    {
        if (ReadPendingMarker(path, threadId, generation, out _) != expected)
            throw new InvalidDataException($"Pending append changed for '{path}'.");
    }

    private async ValueTask RequireUnchangedTipAsync(
        ThreadId threadId, JournalGeneration generation, JournalReference? expected, CancellationToken ct)
    {
        if (await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false) != expected)
            throw new InvalidOperationException("Journal reference changed during recovery.");
    }

    private async ValueTask RecoverPendingAppendAsync(
        string journalPath, ThreadId threadId, JournalGeneration generation, JournalReference? lastRef, CancellationToken ct)
    {
        JournalPathGuard.EnsureThreadDirectoryIdentity(_journalsRoot, threadId.Value);
        string temp = journalPath + ".pending.tmp";
        if (File.Exists(temp))
            File.Delete(temp); // Publication never started before the rename.

        var intent = ReadPendingMarker(journalPath, threadId, generation, out long start);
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
                throw new JournalVerificationException(JournalQuarantineReason.TruncatedLine,
                    $"Committed journal '{journalPath}' is missing.", ex);
            journal = null;
        }

        using (journal)
        {
            await RequireUnchangedTipAsync(threadId, generation, lastRef, ct).ConfigureAwait(false);
            RequireUnchangedMarker(journalPath, threadId, generation, intent);
            if (journal?.Length < durableEnd)
                throw new JournalVerificationException(JournalQuarantineReason.TruncatedLine,
                    $"Journal '{journalPath}' is shorter than its committed reference.");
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

    private static void SyncParentDirectory(string journalPath)
    {
        string directory = Path.GetDirectoryName(journalPath)!;
        // File.OpenHandle disallows directories. Open a directory handle for the rename barrier.
        using var handle = OperatingSystem.IsWindows()
            ? CreateFileW(directory, 0x40000000 /* GENERIC_WRITE */, FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero, FileMode.Open, 0x02000000 /* FILE_FLAG_BACKUP_SEMANTICS */, IntPtr.Zero)
            : new SafeFileHandle(OpenDirectory(directory, 0 /* O_RDONLY */), ownsHandle: true);
        if (handle.IsInvalid)
            throw new IOException($"Cannot open directory '{directory}' for sync.", new Win32Exception(Marshal.GetLastPInvokeError()));
        RandomAccess.FlushToDisk(handle);
    }

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int OpenDirectory([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint desiredAccess, FileShare shareMode,
        IntPtr securityAttributes, FileMode creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    private static SemaphoreSlim GetLock(string journalPath)
    {
        // GetJournalPath already returns an absolute normalized path. Fold case even
        // on case-sensitive volumes so aliases never acquire different stripes.
        uint hash = 2166136261;
        foreach (char ch in journalPath)
            hash = unchecked((hash ^ char.ToUpperInvariant(ch)) * 16777619);
        return JournalLocks[hash % (uint)JournalLocks.Length];
    }

    private static JournalFrameReference[] ToFrameReferences(IReadOnlyList<StoredJournalFrame> frames, bool recoveredOrphan)
    {
        var references = new JournalFrameReference[frames.Count];
        for (int i = 0; i < frames.Count; i++)
            references[i] = JournalFrameReference.FromStoredFrame(frames[i], recoveredOrphan);
        return references;
    }

    private void FlushJournalToDisk(string journalPath)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);
        // Write access is required for FileStream.Flush(flushToDisk: true) to fsync; Open never truncates.
        var flushOptions = JournalPathGuard.CreateFileStreamOptions(
            FileMode.Open,
            FileAccess.Write,
            FileShare.Read);

        using var stream = new FileStream(journalPath, flushOptions);
        stream.Flush(flushToDisk: true);
    }

    private async Task CopyTailToQuarantineAsync(
        string journalPath,
        string quarantinePath,
        long fromOffset,
        long byteCount,
        CancellationToken ct)
    {
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, journalPath);
        JournalPathGuard.EnsureNoEscapingSymlinks(_journalsRoot, quarantinePath);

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

    private static List<StoredJournalFrame> ParseAndVerifyBuffer(
        ReadOnlySpan<byte> chunkBytes,
        JournalGeneration expectedGeneration,
        long startByteOffset,
        long expectedFirstSeq,
        Sha256Digest expectedFirstPrevSha256,
        OwnerEpoch? expectedEpoch,
        OwnerEpoch? maxAllowedEpoch,
        int maxFrameLineBytes)
    {
        var results = new List<StoredJournalFrame>();
        int pos = 0;
        long cursor = startByteOffset;
        long expectedSeq = expectedFirstSeq;
        var expectedPrev = expectedFirstPrevSha256;

        while (pos < chunkBytes.Length)
        {
            int newlineRel = chunkBytes[pos..].IndexOf((byte)'\n');
            if (newlineRel < 0)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Unterminated frame in chunk at byte offset {cursor}.");
            }

            if (newlineRel + 1 > maxFrameLineBytes)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.InvalidSchema,
                    $"Frame line length ({newlineRel + 1} bytes) exceeds maximum ({maxFrameLineBytes} bytes).");
            }

            var lineWithoutNewline = chunkBytes.Slice(pos, newlineRel);
            var parsed = JournalFrameCodec.TryParseAndVerifyLine(
                lineWithoutNewline,
                expectedGeneration,
                expectedSeq,
                expectedPrev,
                expectedEpoch,
                maxAllowedEpoch);

            if (!parsed.IsValid)
            {
                throw new JournalVerificationException(
                    parsed.FailureReason,
                    parsed.FailureDetail ?? $"Frame verification failed at seq {expectedSeq}.");
            }

            long byteEnd = checked(cursor + newlineRel + 1);
            results.Add(new StoredJournalFrame(parsed.Frame!, cursor, byteEnd, parsed.LineDigest));

            pos += newlineRel + 1;
            cursor = byteEnd;
            expectedSeq++;
            expectedPrev = parsed.LineDigest;
        }

        return results;
    }

    private static async ValueTask ReadExactlyBytesAsync(FileStream stream, byte[] destination, CancellationToken ct)
    {
        int totalRead = 0;
        while (totalRead < destination.Length)
        {
            int read = await stream.ReadAsync(destination.AsMemory(totalRead), ct).ConfigureAwait(false);
            if (read == 0)
                throw new EndOfStreamException($"Unexpected EOF after reading {totalRead} of {destination.Length} bytes.");
            totalRead += read;
        }
    }

    private readonly record struct LineReadResult(
        byte[] LineBytesWithoutNewline,
        int TotalConsumedBytes,
        bool HasNewline,
        bool ExceededMaxLength);

    private static async ValueTask<LineReadResult> ReadNextLineAsync(
        FileStream stream,
        long startOffset,
        long limitOffset,
        int maxLineBytes,
        CancellationToken ct)
    {
        stream.Seek(startOffset, SeekOrigin.Begin);
        long maxAvailable = limitOffset - startOffset;
        int scanCap = (int)Math.Min(maxAvailable, maxLineBytes);

        using var ms = new MemoryStream(Math.Min(scanCap, 4096));
        var rented = ArrayPool<byte>.Shared.Rent(Math.Min(Math.Max(scanCap, 256), 16_384));
        try
        {
            int consumed = 0;
            while (consumed < scanCap)
            {
                int toRead = Math.Min(rented.Length, scanCap - consumed);
                int read = await stream.ReadAsync(rented.AsMemory(0, toRead), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                int nl = rented.AsSpan(0, read).IndexOf((byte)'\n');
                if (nl >= 0)
                {
                    if (nl > 0)
                        ms.Write(rented, 0, nl);
                    int total = consumed + nl + 1;
                    return new LineReadResult(ms.ToArray(), total, HasNewline: true, ExceededMaxLength: false);
                }

                ms.Write(rented, 0, read);
                consumed += read;
            }

            bool exceeded = consumed == maxLineBytes && maxAvailable > maxLineBytes;
            return new LineReadResult(ms.ToArray(), consumed, HasNewline: false, ExceededMaxLength: exceeded);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }
}
