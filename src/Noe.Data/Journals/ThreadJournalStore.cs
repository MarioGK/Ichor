using System.Buffers;
using Noe.Contracts.Mesh;
using Noe.Data.Internal;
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
            await JournalPendingMarkerStore.RecoverPendingAppendAsync(
                _journalsRoot,
                _referenceStore,
                journalPath,
                threadId,
                generation,
                lastRef,
                ct).ConfigureAwait(false);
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
                StorageFileSystem.FlushParentDirectory(journalPath);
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
            await JournalPendingMarkerStore.RecoverPendingAppendAsync(
                _journalsRoot,
                _referenceStore,
                journalPath,
                threadId,
                generation,
                lastRef,
                ct).ConfigureAwait(false);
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

            var storedFrames = JournalFrameScanner.ParseAndVerifyBuffer(
                chunkBytes,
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
                var pending = tryCommitUnderFence is null
                    ? null
                    : JournalPendingMarkerStore.WritePendingMarker(journalPath, threadId, generation, committedByteEnd);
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
                        JournalPendingMarkerStore.RequireUnchangedMarker(_journalsRoot, journalPath, threadId, generation, pending);
                        stream.SetLength(committedByteEnd);
                        stream.Flush(flushToDisk: true);
                        JournalPendingMarkerStore.DeletePendingMarker(journalPath);
                    }

                    throw;
                }

                if (tryCommitUnderFence is not null)
                {
                    JournalPendingMarkerStore.RequireUnchangedMarker(_journalsRoot, journalPath, threadId, generation, pending);
                    JournalPendingMarkerStore.DeletePendingMarker(journalPath);
                }
            }

            var tip = storedFrames[^1];
            if (tryCommitUnderFence is null)
            {
                if (committedByteEnd == 0)
                    StorageFileSystem.FlushParentDirectory(journalPath);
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
        await JournalFrameScanner.ReadExactlyBytesAsync(stream, buffer, ct).ConfigureAwait(false);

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

        using var scanner = new BufferedJournalLineScanner(stream, startOffset: 0, limitOffset: effectiveBound, _options.MaxFrameLineBytes);
        while (cursor < effectiveBound)
        {
            var lineRead = await scanner.ReadNextLineAsync(ct).ConfigureAwait(false);
            if (lineRead.ExceededMaxLength)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.InvalidSchema,
                    $"Frame line at offset {cursor} exceeds maximum length {_options.MaxFrameLineBytes}.");
            }

            if (!lineRead.HasNewline)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Unterminated frame at offset {cursor} before bound {effectiveBound}.");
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
            return await JournalRecoveryEngine.RecoverAsync(
                _journalsRoot,
                _options,
                _referenceStore,
                journalPath,
                quarantinePath,
                threadId,
                generation,
                adoptOrphanedValidFrames,
                ct).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    internal static void SyncJournalAncestors(string journalsRoot, string journalPath)
    {
        StorageFileSystem.FlushParentDirectory(Path.GetDirectoryName(journalPath)!);
        StorageFileSystem.FlushParentDirectory(journalsRoot);
    }

    internal static JournalFrameReference[] ToFrameReferences(IReadOnlyList<StoredJournalFrame> frames, bool recoveredOrphan)
    {
        var references = new JournalFrameReference[frames.Count];
        for (int i = 0; i < frames.Count; i++)
            references[i] = JournalFrameReference.FromStoredFrame(frames[i], recoveredOrphan);
        return references;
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
            SyncJournalAncestors(_journalsRoot, journalPath);
            if (creatingDataDirectory)
                StorageFileSystem.FlushParentDirectory(dataDirectory);
        }
    }

    private static SemaphoreSlim GetLock(string journalPath)
    {
        // GetJournalPath already returns an absolute normalized path. Fold case even
        // on case-sensitive volumes so aliases never acquire different stripes.
        uint hash = 2166136261;
        foreach (char ch in journalPath)
            hash = unchecked((hash ^ char.ToUpperInvariant(ch)) * 16777619);
        return JournalLocks[hash % (uint)JournalLocks.Length];
    }
}
