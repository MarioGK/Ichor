using System.Collections.Concurrent;
using System.Security.Cryptography;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// Resolves the local peer's authoritative current ownership record for a thread so incoming
/// replication appends are fenced against local truth rather than caller-supplied ownership claims.
/// </summary>
public interface IAuthoritativeThreadOwnershipResolver
{
    ValueTask<ThreadOwnership?> GetAuthoritativeOwnershipAsync(
        ThreadId threadId,
        CancellationToken ct = default);
}

/// <summary>
/// Generation-bound journal and attachment replicator implementing <see cref="IJournalReplicator"/> (§5.9, §9.2, §10.6):
/// <list type="bullet">
/// <item>Streams bounded (default 256 KiB) frame-aligned chunks from <see cref="ThreadJournalStore"/>.</item>
/// <item>Receiver verifies <see cref="JournalGeneration"/>, <see cref="Sha256Digest"/>, and full hash chain via
/// <see cref="ThreadJournalStore.AppendVerifiedFramesAsync(JournalChunkFrame, CancellationToken)"/> (fail-closed).</item>
/// <item>Incrementally skips already-present <see cref="AttachmentCasStore"/> digests and verifies incoming blobs
/// while streaming through <see cref="AttachmentCasStore.StageAsync"/> before publishing or acknowledging.</item>
/// <item>Flushes complete <see cref="EvacuationManifest"/>s for S04b evacuation, producing generation-bound
/// <see cref="EvacuationAck"/>s.</item>
/// </list>
/// </summary>
public sealed class JournalAttachmentReplicator : IJournalReplicator
{
    private readonly PeerId _localPeerId;
    private readonly ThreadJournalStore _journalStore;
    private readonly AttachmentCasStore _casStore;
    private readonly IJournalReferenceStore _referenceStore;
    private readonly JournalReplicationOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly IAuthoritativeThreadOwnershipResolver? _ownershipResolver;

    private readonly ConcurrentDictionary<ThreadId, JournalGeneration> _expectedGenerations = new();
    private readonly ConcurrentDictionary<(ThreadId ThreadId, JournalGeneration Generation), CommittedHistoricalBoundary> _historicalBoundaries = new();
    private readonly ConcurrentDictionary<ThreadId, SemaphoreSlim> _threadGates = new();
    private readonly ConcurrentDictionary<RequestId, TaskCompletionSource<DecodedReplicationMessage>> _pendingRpcs = new();

    public JournalAttachmentReplicator(
        PeerId localPeerId,
        ThreadJournalStore journalStore,
        AttachmentCasStore casStore,
        IJournalReferenceStore referenceStore,
        JournalReplicationOptions? options = null,
        TimeProvider? timeProvider = null,
        IAuthoritativeThreadOwnershipResolver? ownershipResolver = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(localPeerId.Value);
        _localPeerId = localPeerId;
        _journalStore = journalStore ?? throw new ArgumentNullException(nameof(journalStore));
        _casStore = casStore ?? throw new ArgumentNullException(nameof(casStore));
        _referenceStore = referenceStore ?? throw new ArgumentNullException(nameof(referenceStore));
        _options = options ?? new JournalReplicationOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _ownershipResolver = ownershipResolver;

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxChunkBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxAttachmentBytes);
    }

    public PeerId LocalPeerId => _localPeerId;

    /// <summary>
    /// Pins the expected active <see cref="JournalGeneration"/> for a thread on the receiver.
    /// Any chunk arriving for a different generation is rejected fail-closed.
    /// </summary>
    public void RegisterExpectedGeneration(ThreadId threadId, JournalGeneration generation)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId.Value);
        if (generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(generation), generation.Value, "Journal generation must be positive.");

        _expectedGenerations[threadId] = generation;
    }

    /// <summary>
    /// Pins a committed transfer boundary authorizing bounded historical recovery for
    /// <paramref name="threadId"/>/<paramref name="generation"/>. Frames at offsets <c>&lt;= ByteEnd</c>
    /// may carry epochs up to <see cref="CommittedHistoricalBoundary.MaxHistoricalEpoch"/> provided the
    /// terminal frame matches <see cref="CommittedHistoricalBoundary.ExpectedDigest"/>; frames past
    /// <see cref="CommittedHistoricalBoundary.ByteEnd"/> are strictly fenced to the live owner epoch.
    /// </summary>
    public void RegisterHistoricalBoundary(
        ThreadId threadId,
        JournalGeneration generation,
        CommittedHistoricalBoundary boundary)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId.Value);
        ArgumentNullException.ThrowIfNull(boundary);
        if (generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(generation), generation.Value, "Journal generation must be positive.");
        if (boundary.ByteEnd < 0)
            throw new ArgumentOutOfRangeException(nameof(boundary), boundary.ByteEnd, "Historical boundary ByteEnd must be non-negative.");
        if (boundary.MaxHistoricalEpoch.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(boundary), boundary.MaxHistoricalEpoch.Value, "MaxHistoricalEpoch must be positive.");
        if (string.IsNullOrEmpty(boundary.ExpectedDigest.Value) || !Sha256Digest.TryParse(boundary.ExpectedDigest.Value, out _))
            throw new ArgumentException("Historical boundary requires a valid 64-character lowercase SHA-256 digest.", nameof(boundary));

        _historicalBoundaries[(threadId, generation)] = boundary;
    }

    public ValueTask<JournalReference?> GetCommittedReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default) =>
        _referenceStore.GetReferenceAsync(threadId, generation, ct);

    public bool HasAttachment(Sha256Digest digest)
    {
        if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out _))
            return false;

        string path = _casStore.GetObjectPath(digest);
        if (!File.Exists(path))
            return false;

        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            using var stream = new FileStream(
                path,
                new FileStreamOptions
                {
                    Mode = FileMode.Open,
                    Access = FileAccess.Read,
                    Share = FileShare.Read,
                    Options = FileOptions.SequentialScan
                });

            var buffer = new byte[81_920];
            while (true)
            {
                int read = stream.Read(buffer, 0, buffer.Length);
                if (read == 0)
                    break;
                hash.AppendData(buffer.AsSpan(0, read));
            }

            var actual = new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset()));
            return actual == digest;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }

    private async ValueTask<bool> HasValidAttachmentAsync(Sha256Digest digest, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out _))
            return false;

        var integrity = await _casStore.VerifyIntegrityAsync(digest, ct).ConfigureAwait(false);
        return integrity.Exists && integrity.IsValid;
    }

    /// <inheritdoc />
    public ValueTask<NoeResult<JournalAck>> PutChunkAsync(JournalChunkFrame frame, CancellationToken ct) =>
        PutChunkCoreAsync(frame, isHistoricalRecovery: false, boundary: null, ct);

    /// <summary>
    /// Verifies and appends an incoming journal chunk, fencing against the local authoritative
    /// ownership resolver when configured. Pass <paramref name="isHistoricalRecovery"/> = <see langword="true"/>
    /// only for bounded historical catch-up where frames carry epochs older than the current owner epoch.
    /// </summary>
    public ValueTask<NoeResult<JournalAck>> PutChunkAsync(
        JournalChunkFrame frame,
        bool isHistoricalRecovery,
        CancellationToken ct = default) =>
        PutChunkCoreAsync(frame, isHistoricalRecovery, boundary: null, ct);

    private async ValueTask<NoeResult<JournalAck>> PutChunkCoreAsync(
        JournalChunkFrame frame,
        bool isHistoricalRecovery,
        CommittedHistoricalBoundary? boundary,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(frame);
        ArgumentNullException.ThrowIfNull(frame.Ownership);

        var threadId = frame.Ownership.ThreadId;
        if (frame.Generation.Value <= 0)
        {
            return NoeResult<JournalAck>.Failure(
                NoeErrorCode.ValidationFailed,
                "Journal generation must be positive.");
        }

        if (_expectedGenerations.TryGetValue(threadId, out var expectedGen) && frame.Generation != expectedGen)
        {
            return NoeResult<JournalAck>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Journal generation mismatch for thread '{threadId.Value}': expected generation {expectedGen.Value}, received {frame.Generation.Value}.");
        }

        var threadGate = GetThreadGate(threadId);
        await threadGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            // Enforce any registered historical boundary even for direct callers.
            CommittedHistoricalBoundary? effectiveBoundary = boundary;
            if (effectiveBoundary is null &&
                _historicalBoundaries.TryGetValue((threadId, frame.Generation), out var registered))
            {
                long chunkEnd = checked(frame.Offset + frame.Bytes.Length);
                if (frame.Offset < registered.ByteEnd && chunkEnd > registered.ByteEnd)
                {
                    return NoeResult<JournalAck>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Chunk [{frame.Offset}, {chunkEnd}) straddles committed historical boundary {registered.ByteEnd} for '{threadId.Value}/{frame.Generation.Value}'.");
                }

                if (chunkEnd <= registered.ByteEnd)
                    effectiveBoundary = registered;
            }

            if (effectiveBoundary is not null)
            {
                long chunkEnd = checked(frame.Offset + frame.Bytes.Length);
                if (chunkEnd > effectiveBoundary.ByteEnd)
                {
                    return NoeResult<JournalAck>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Historical chunk ending at {chunkEnd} exceeds committed boundary {effectiveBoundary.ByteEnd} for '{threadId.Value}/{frame.Generation.Value}'.");
                }
            }

            var ownershipCheck = await ValidateOwnershipForPutAsync(
                frame.Ownership,
                isHistoricalRecovery,
                effectiveBoundary,
                ct).ConfigureAwait(false);
            if (!ownershipCheck.IsSuccess)
                return NoeResult<JournalAck>.Failure(ownershipCheck.Error);

            var (expectedEpoch, maxAllowedEpoch, ackOwnership) = ownershipCheck.Value;

            if (effectiveBoundary is not null &&
                checked(frame.Offset + frame.Bytes.Length) == effectiveBoundary.ByteEnd)
            {
                if (!TryComputeTerminalLineDigest(frame.Bytes.Span, out var terminalDigest) ||
                    terminalDigest != effectiveBoundary.ExpectedDigest)
                {
                    return NoeResult<JournalAck>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Historical boundary terminal digest mismatch at byteEnd {effectiveBoundary.ByteEnd} for '{threadId.Value}/{frame.Generation.Value}'.");
                }
            }

            // Handle idempotent retransmission of an already-committed prefix after reconnect.
            try
            {
                var existingRef = await _referenceStore.GetReferenceAsync(threadId, frame.Generation, ct).ConfigureAwait(false);
                if (existingRef is not null && frame.Offset < existingRef.ByteEnd)
                {
                    if (frame.Offset + frame.Bytes.Length > existingRef.ByteEnd)
                    {
                        return NoeResult<JournalAck>.Failure(
                            NoeErrorCode.Conflict,
                            $"Chunk at offset {frame.Offset} ({frame.Bytes.Length} bytes) overlaps committed byteEnd {existingRef.ByteEnd}.");
                    }

                    var committedSlice = await _journalStore.ReadChunkAsync(
                        threadId,
                        frame.Generation,
                        frame.Offset,
                        frame.Bytes.Length,
                        upToByteEnd: existingRef.ByteEnd,
                        alignToFrameBoundary: false,
                        ct).ConfigureAwait(false);

                    if (committedSlice.ChunkDigest != frame.FrameDigest)
                    {
                        return NoeResult<JournalAck>.Failure(
                            NoeErrorCode.ValidationFailed,
                            $"Retransmitted chunk digest mismatch at offset {frame.Offset} for '{threadId.Value}/{frame.Generation.Value}'.");
                    }

                    // Re-check ownership before acknowledging.
                    var preAckCheck = await ValidateOwnershipForPutAsync(
                        frame.Ownership,
                        isHistoricalRecovery,
                        effectiveBoundary,
                        ct).ConfigureAwait(false);
                    if (!preAckCheck.IsSuccess)
                        return NoeResult<JournalAck>.Failure(preAckCheck.Error);

                    return NoeResult<JournalAck>.Success(
                        new JournalAck(preAckCheck.Value.AckOwnership, frame.Generation, existingRef.ByteEnd, existingRef.Sha256, _localPeerId));
                }

                // Re-verify ownership immediately before appending in case it changed while reading existingRef.
                var preAppendCheck = await ValidateOwnershipForPutAsync(
                    frame.Ownership,
                    isHistoricalRecovery,
                    effectiveBoundary,
                    ct).ConfigureAwait(false);
                if (!preAppendCheck.IsSuccess)
                    return NoeResult<JournalAck>.Failure(preAppendCheck.Error);

                var appendResult = await _journalStore.AppendVerifiedFramesAsync(
                    threadId,
                    frame.Generation,
                    frame.Offset,
                    frame.Bytes,
                    expectedChunkDigest: frame.FrameDigest,
                    expectedEpoch: preAppendCheck.Value.ExpectedEpoch,
                    maxAllowedEpoch: preAppendCheck.Value.MaxAllowedEpoch,
                    ct: ct).ConfigureAwait(false);

                // Re-verify ownership before emitting the final acknowledgement.
                var postAppendCheck = await ValidateOwnershipForPutAsync(
                    frame.Ownership,
                    isHistoricalRecovery,
                    effectiveBoundary,
                    ct).ConfigureAwait(false);
                if (!postAppendCheck.IsSuccess)
                    return NoeResult<JournalAck>.Failure(postAppendCheck.Error);

                return NoeResult<JournalAck>.Success(
                    new JournalAck(
                        postAppendCheck.Value.AckOwnership,
                        frame.Generation,
                        appendResult.Reference.ByteEnd,
                        appendResult.Reference.Sha256,
                        _localPeerId));
            }
            catch (JournalVerificationException ex)
            {
                var code = ex.Reason == JournalQuarantineReason.EpochMismatch
                    ? NoeErrorCode.StaleEpoch
                    : NoeErrorCode.ValidationFailed;
                return NoeResult<JournalAck>.Failure(code, ex.Message);
            }
            catch (Exception ex) when (ex is ArgumentException or UnauthorizedAccessException)
            {
                return NoeResult<JournalAck>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
            }
            catch (InvalidOperationException ex)
            {
                return NoeResult<JournalAck>.Failure(NoeErrorCode.Conflict, ex.Message);
            }
        }
        finally
        {
            threadGate.Release();
        }
    }

    private SemaphoreSlim GetThreadGate(ThreadId threadId) =>
        _threadGates.GetOrAdd(threadId, static _ => new SemaphoreSlim(1, 1));

    private async ValueTask<NoeResult<(OwnerEpoch? ExpectedEpoch, OwnerEpoch MaxAllowedEpoch, ThreadOwnership AckOwnership)>> ValidateOwnershipForPutAsync(
        ThreadOwnership claimed,
        bool isHistoricalRecovery,
        CommittedHistoricalBoundary? boundary,
        CancellationToken ct)
    {
        if (_ownershipResolver is null)
        {
            if (_options.RequireAuthoritativeOwnership)
            {
                return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                    NoeErrorCode.AuthorityUnavailable,
                    $"Authoritative ownership resolver is not configured for thread '{claimed.ThreadId.Value}'.");
            }

            OwnerEpoch maxEpoch = boundary is not null ? boundary.MaxHistoricalEpoch : claimed.OwnerEpoch;
            OwnerEpoch? expEpoch = isHistoricalRecovery ? null : claimed.OwnerEpoch;
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success((expEpoch, maxEpoch, claimed));
        }

        var authoritative = await _ownershipResolver.GetAuthoritativeOwnershipAsync(claimed.ThreadId, ct).ConfigureAwait(false);
        if (authoritative is null)
        {
            if (_options.RequireAuthoritativeOwnership)
            {
                return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                    NoeErrorCode.AuthorityUnavailable,
                    $"Authoritative ownership is unknown for thread '{claimed.ThreadId.Value}'.");
            }

            OwnerEpoch maxEpoch = boundary is not null ? boundary.MaxHistoricalEpoch : claimed.OwnerEpoch;
            OwnerEpoch? expEpoch = isHistoricalRecovery ? null : claimed.OwnerEpoch;
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success((expEpoch, maxEpoch, claimed));
        }

        if (claimed.OwnerEpoch > authoritative.OwnerEpoch)
        {
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                NoeErrorCode.StaleEpoch,
                $"Incoming owner epoch {claimed.OwnerEpoch.Value} exceeds local authoritative epoch {authoritative.OwnerEpoch.Value} for thread '{claimed.ThreadId.Value}'.");
        }

        if (!isHistoricalRecovery || boundary is not null && claimed.OwnerEpoch == authoritative.OwnerEpoch)
        {
            if (claimed.OwnerEpoch < authoritative.OwnerEpoch)
            {
                return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                    NoeErrorCode.StaleEpoch,
                    $"Stale owner epoch for thread '{claimed.ThreadId.Value}': authoritative epoch is {authoritative.OwnerEpoch.Value}, received {claimed.OwnerEpoch.Value}.");
            }

            if (claimed.OwnerPeerId != authoritative.OwnerPeerId)
            {
                return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                    NoeErrorCode.StaleEpoch,
                    $"Owner peer mismatch for thread '{claimed.ThreadId.Value}' at epoch {authoritative.OwnerEpoch.Value}: authoritative owner is '{authoritative.OwnerPeerId.Value}', received '{claimed.OwnerPeerId.Value}'.");
            }
        }

        if (boundary is not null)
        {
            if (boundary.MaxHistoricalEpoch > authoritative.OwnerEpoch)
            {
                return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                    NoeErrorCode.StaleEpoch,
                    $"Historical boundary epoch {boundary.MaxHistoricalEpoch.Value} exceeds local authoritative epoch {authoritative.OwnerEpoch.Value} for thread '{claimed.ThreadId.Value}'.");
            }

            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success((null, boundary.MaxHistoricalEpoch, authoritative));
        }

        if (isHistoricalRecovery)
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success((null, authoritative.OwnerEpoch, claimed));

        return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success((authoritative.OwnerEpoch, authoritative.OwnerEpoch, authoritative));
    }

    private static bool TryComputeTerminalLineDigest(ReadOnlySpan<byte> chunkBytes, out Sha256Digest digest)
    {
        digest = default;
        if (chunkBytes.IsEmpty || chunkBytes[^1] != (byte)'\n')
            return false;

        var withoutTrailingNewline = chunkBytes[..^1];
        int prevNewline = withoutTrailingNewline.LastIndexOf((byte)'\n');
        var lastLine = prevNewline >= 0 ? withoutTrailingNewline[(prevNewline + 1)..] : withoutTrailingNewline;
        if (lastLine.IsEmpty)
            return false;

        digest = Sha256Digest.Compute(lastLine);
        return true;
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<AttachmentManifest>> PutAttachmentAsync(
        AttachmentManifest manifest,
        Stream content,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        ArgumentNullException.ThrowIfNull(content);

        if (!content.CanRead)
        {
            return NoeResult<AttachmentManifest>.Failure(
                NoeErrorCode.ValidationFailed,
                "Attachment content stream must be readable.");
        }

        if (string.IsNullOrEmpty(manifest.Sha256.Value) || !Sha256Digest.TryParse(manifest.Sha256.Value, out _))
        {
            return NoeResult<AttachmentManifest>.Failure(
                NoeErrorCode.ValidationFailed,
                "Attachment manifest requires a valid 64-character lowercase SHA-256 digest.");
        }

        if (manifest.ByteLength > _options.MaxAttachmentBytes)
        {
            return NoeResult<AttachmentManifest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Attachment size {manifest.ByteLength} exceeds maximum {_options.MaxAttachmentBytes} bytes.");
        }

        try
        {
            var integrity = await _casStore.VerifyIntegrityAsync(manifest.Sha256, ct).ConfigureAwait(false);
            if (integrity.Exists && !integrity.IsValid)
            {
                // Existing CAS blob is truncated or corrupt: stream fresh copy to a temp file in the
                // same directory, verify SHA-256 and exact length, fsync, and atomically replace it.
                var targetPath = _casStore.GetObjectPath(manifest.Sha256);
                var targetDir = Path.GetDirectoryName(targetPath)!;
                Directory.CreateDirectory(targetDir);
                var tempPath = Path.Combine(targetDir, $".{manifest.Sha256.Value}.{Guid.NewGuid():N}.tmp");
                try
                {
                    await using (var verifyingStream = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength))
                    await using (var tempStream = new FileStream(
                        tempPath,
                        new FileStreamOptions
                        {
                            Mode = FileMode.CreateNew,
                            Access = FileAccess.Write,
                            Share = FileShare.None,
                            Options = FileOptions.Asynchronous | FileOptions.SequentialScan
                        }))
                    {
                        await verifyingStream.CopyToAsync(tempStream, ct).ConfigureAwait(false);
                        tempStream.Flush(flushToDisk: true);
                    }

                    File.Move(tempPath, targetPath, overwrite: true);
                }
                finally
                {
                    try
                    {
                        if (File.Exists(tempPath))
                            File.Delete(tempPath);
                    }
                    catch (IOException)
                    {
                    }
                    catch (UnauthorizedAccessException)
                    {
                    }
                }

                return NoeResult<AttachmentManifest>.Success(manifest);
            }

            if (integrity.Exists && integrity.IsValid)
            {
                await using var verifyingStream = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength);
                await verifyingStream.CopyToAsync(Stream.Null, ct).ConfigureAwait(false);
                return NoeResult<AttachmentManifest>.Success(manifest);
            }

            // Wrap incoming content so StageAsync aborts and deletes .tmp/ BEFORE publishing if SHA-256 or length mismatches.
            await using var stageStream = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength);
            var staged = await _casStore.StageAsync(stageStream, _options.MaxAttachmentBytes, ct).ConfigureAwait(false);

            if (staged.Digest != manifest.Sha256 || staged.ByteLength != manifest.ByteLength)
            {
                return NoeResult<AttachmentManifest>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Staged attachment mismatch: expected ({manifest.Sha256.Value}, {manifest.ByteLength}B), got ({staged.Digest.Value}, {staged.ByteLength}B).");
            }

            return NoeResult<AttachmentManifest>.Success(manifest);
        }
        catch (InvalidDataException ex)
        {
            return NoeResult<AttachmentManifest>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }
        catch (AttachmentTooLargeException ex)
        {
            return NoeResult<AttachmentManifest>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }
        catch (Exception ex) when (ex is ArgumentException or UnauthorizedAccessException)
        {
            return NoeResult<AttachmentManifest>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }
    }

    /// <inheritdoc />
    public async ValueTask<Stream> OpenReplicaAsync(JournalAck journal, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(journal);
        ArgumentNullException.ThrowIfNull(journal.Ownership);

        var path = _journalStore.GetJournalPath(journal.Ownership.ThreadId, journal.Generation);
        if (!File.Exists(path))
            throw new FileNotFoundException($"Journal replica missing for '{journal.Ownership.ThreadId.Value}/{journal.Generation.Value}'.", path);

        var fileStream = new FileStream(
            path,
            new FileStreamOptions
            {
                Mode = FileMode.Open,
                Access = FileAccess.Read,
                Share = FileShare.ReadWrite,
                Options = FileOptions.Asynchronous | FileOptions.SequentialScan
            });

        if (fileStream.Length < journal.ByteLength)
        {
            await fileStream.DisposeAsync().ConfigureAwait(false);
            throw new InvalidOperationException(
                $"Journal replica length ({fileStream.Length}B) is smaller than acknowledged byteLength ({journal.ByteLength}B).");
        }

        return new BoundedReadStream(fileStream, journal.ByteLength);
    }

    /// <summary>
    /// Incrementally replicates a local thread journal to a remote replicator over <see cref="IPeerTransport"/>
    /// in bounded frame-aligned chunks (default 256 KiB).
    /// </summary>
    public async ValueTask<NoeResult<JournalReplicationResult>> ReplicateThreadAsync(
        ThreadOwnership ownership,
        JournalGeneration generation,
        IPeerTransport transport,
        AuthorityTerm authorityTerm = default,
        long? upToByteEnd = null,
        CancellationToken ct = default,
        Sha256Digest? expectedTerminalDigest = null,
        CommittedHistoricalBoundary? historicalBoundary = null)
    {
        ArgumentNullException.ThrowIfNull(ownership);
        ArgumentNullException.ThrowIfNull(transport);

        var localRef = await _referenceStore.GetReferenceAsync(ownership.ThreadId, generation, ct).ConfigureAwait(false);
        long committedByteEnd = localRef?.ByteEnd ?? 0;

        if (upToByteEnd.HasValue)
        {
            if (upToByteEnd.Value < 0)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Requested replication bound {upToByteEnd.Value} must be non-negative for '{ownership.ThreadId.Value}/{generation.Value}'.");
            }

            if (upToByteEnd.Value > committedByteEnd)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Requested replication bound {upToByteEnd.Value} exceeds committed reference byteEnd {committedByteEnd} for '{ownership.ThreadId.Value}/{generation.Value}'.");
            }
        }

        long targetBound = upToByteEnd ?? committedByteEnd;
        var resolvedExpectedDigest = await ResolveExpectedTerminalDigestAsync(
            ownership.ThreadId,
            generation,
            targetBound,
            localRef,
            expectedTerminalDigest,
            ct).ConfigureAwait(false);

        if (targetBound > 0 && resolvedExpectedDigest is null)
        {
            return NoeResult<JournalReplicationResult>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Unable to determine expected terminal digest at byteEnd {targetBound} for '{ownership.ThreadId.Value}/{generation.Value}'.");
        }

        var tipResponse = await SendRpcAsync(
            transport,
            authorityTerm,
            ReplicationMessageKind.QueryTipRequest,
            new ReplicationHeader(RequestId.New(), Ownership: ownership, Generation: generation),
            ReadOnlyMemory<byte>.Empty,
            ct).ConfigureAwait(false);

        if (!tipResponse.IsSuccess)
            return NoeResult<JournalReplicationResult>.Failure(tipResponse.Error);

        var tipHeader = tipResponse.Value.Header;
        if (tipHeader.Error is not null)
            return NoeResult<JournalReplicationResult>.Failure(tipHeader.Error);

        if (tipHeader.Ownership is { } tipOwnership)
        {
            if (tipOwnership.ThreadId != ownership.ThreadId)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Remote tip returned mismatched thread '{tipOwnership.ThreadId.Value}' (expected '{ownership.ThreadId.Value}').");
            }

            if (tipOwnership.OwnerEpoch != ownership.OwnerEpoch)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.StaleEpoch,
                    $"Remote tip returned mismatched owner epoch {tipOwnership.OwnerEpoch.Value} (expected {ownership.OwnerEpoch.Value}).");
            }
        }

        if (tipHeader.Generation is { } tipGen && tipGen != generation)
        {
            return NoeResult<JournalReplicationResult>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Remote tip returned mismatched generation {tipGen.Value} (expected {generation.Value}).");
        }

        long startOffset = tipHeader.HasTip ? tipHeader.TipByteEnd : 0;
        if (startOffset > targetBound)
        {
            return NoeResult<JournalReplicationResult>.Failure(
                NoeErrorCode.Conflict,
                $"Remote tip byteEnd {startOffset} exceeds local committed bound {targetBound} for '{ownership.ThreadId.Value}/{generation.Value}'.");
        }

        if (startOffset == targetBound)
        {
            if (targetBound > 0 && (!tipHeader.HasTip || tipHeader.TipSha256 is null))
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Remote tip reported byteEnd {startOffset} without a terminal digest for '{ownership.ThreadId.Value}/{generation.Value}'.");
            }

            var remoteTipSha = tipHeader.HasTip && tipHeader.TipSha256 is { } tipSha
                ? tipSha
                : (resolvedExpectedDigest ?? JournalFrame.GenesisPrevSha256);

            if (resolvedExpectedDigest is { } expectedSha && remoteTipSha != expectedSha)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Equal-length journal divergence detected for '{ownership.ThreadId.Value}/{generation.Value}' at byteEnd {startOffset}: local digest '{expectedSha.Value}', remote digest '{remoteTipSha.Value}'.");
            }

            var ack = new JournalAck(ownership, generation, startOffset, remoteTipSha, transport.Remote.PeerId);
            var tipBindingError = ValidateJournalAckBinding(
                ack,
                ownership,
                generation,
                transport.Remote.PeerId,
                targetBound,
                resolvedExpectedDigest);
            if (tipBindingError is not null)
                return NoeResult<JournalReplicationResult>.Failure(tipBindingError);

            return NoeResult<JournalReplicationResult>.Success(
                new JournalReplicationResult(ack, startOffset, BytesTransferred: 0, ChunksSent: 0, AlreadyUpToDate: true));
        }

        long cursor = startOffset;
        long totalTransferred = 0;
        int chunksSent = 0;
        JournalAck? lastAck = null;

        while (cursor < targetBound)
        {
            bool inHistoricalPrefix = historicalBoundary is not null && cursor < historicalBoundary.ByteEnd;
            long readBound = inHistoricalPrefix
                ? Math.Min(targetBound, historicalBoundary!.ByteEnd)
                : targetBound;

            JournalChunkReadResult chunk;
            try
            {
                chunk = await ReadAlignedChunkWithOversizedFrameFallbackAsync(
                    ownership.ThreadId,
                    generation,
                    cursor,
                    readBound,
                    ct).ConfigureAwait(false);
            }
            catch (InvalidOperationException ex)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    ex.Message);
            }

            if (chunk.Bytes.IsEmpty)
                break;

            var putHeader = new ReplicationHeader(
                RequestId.New(),
                Ownership: ownership,
                Generation: generation,
                Offset: chunk.Offset,
                ByteLength: chunk.Bytes.Length,
                Digest: chunk.ChunkDigest,
                HistoricalBoundary: inHistoricalPrefix ? historicalBoundary : null);

            var putResponse = await SendRpcAsync(
                transport,
                authorityTerm,
                ReplicationMessageKind.PutChunkRequest,
                putHeader,
                chunk.Bytes,
                ct).ConfigureAwait(false);

            if (!putResponse.IsSuccess)
                return NoeResult<JournalReplicationResult>.Failure(putResponse.Error);

            var respHeader = putResponse.Value.Header;
            if (respHeader.Error is not null)
                return NoeResult<JournalReplicationResult>.Failure(respHeader.Error);

            if (respHeader.Ack is null)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Remote peer returned PutChunkResponse without a JournalAck.");
            }

            bool isFinalChunk = chunk.NextOffset == targetBound;
            var chunkBindingError = ValidateJournalAckBinding(
                respHeader.Ack,
                ownership,
                generation,
                transport.Remote.PeerId,
                isFinalChunk ? targetBound : null,
                isFinalChunk ? resolvedExpectedDigest : null);
            if (chunkBindingError is not null)
                return NoeResult<JournalReplicationResult>.Failure(chunkBindingError);

            if (respHeader.Ack.ByteLength < chunk.NextOffset || respHeader.Ack.ByteLength > targetBound)
            {
                return NoeResult<JournalReplicationResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Remote peer acked unexpected byteEnd {respHeader.Ack.ByteLength} for chunk ending at {chunk.NextOffset} (bound {targetBound}).");
            }

            lastAck = respHeader.Ack;
            cursor = chunk.NextOffset;
            totalTransferred += chunk.Bytes.Length;
            chunksSent++;
        }

        if (lastAck is null)
        {
            return NoeResult<JournalReplicationResult>.Failure(
                NoeErrorCode.Conflict,
                $"Journal replication for '{ownership.ThreadId.Value}/{generation.Value}' ended at offset {cursor}/{targetBound} without a durable JournalAck.");
        }

        var finalBindingError = ValidateJournalAckBinding(
            lastAck,
            ownership,
            generation,
            transport.Remote.PeerId,
            targetBound,
            resolvedExpectedDigest);
        if (finalBindingError is not null)
            return NoeResult<JournalReplicationResult>.Failure(finalBindingError);

        return NoeResult<JournalReplicationResult>.Success(
            new JournalReplicationResult(lastAck, startOffset, totalTransferred, chunksSent, AlreadyUpToDate: chunksSent == 0));
    }

    /// <summary>
    /// Queries the remote peer for which digests are already present in its CAS store.
    /// </summary>
    public async ValueTask<NoeResult<IReadOnlyList<Sha256Digest>>> GetMissingAttachmentsAsync(
        IReadOnlyList<Sha256Digest> digests,
        IPeerTransport transport,
        AuthorityTerm authorityTerm = default,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(digests);
        ArgumentNullException.ThrowIfNull(transport);

        if (digests.Count == 0)
            return NoeResult<IReadOnlyList<Sha256Digest>>.Success([]);

        var response = await SendRpcAsync(
            transport,
            authorityTerm,
            ReplicationMessageKind.CheckAttachmentsRequest,
            new ReplicationHeader(RequestId.New(), Digests: digests),
            ReadOnlyMemory<byte>.Empty,
            ct).ConfigureAwait(false);

        if (!response.IsSuccess)
            return NoeResult<IReadOnlyList<Sha256Digest>>.Failure(response.Error);

        if (response.Value.Header.Error is not null)
            return NoeResult<IReadOnlyList<Sha256Digest>>.Failure(response.Value.Header.Error);

        return NoeResult<IReadOnlyList<Sha256Digest>>.Success(response.Value.Header.Digests ?? []);
    }

    /// <summary>
    /// Incrementally replicates a content-addressed attachment over <see cref="IPeerTransport"/>.
    /// Skips transferring bytes if the remote CAS store already contains <paramref name="manifest"/>'s digest.
    /// </summary>
    public async ValueTask<NoeResult<AttachmentReplicationResult>> ReplicateAttachmentAsync(
        AttachmentManifest manifest,
        IPeerTransport transport,
        AuthorityTerm authorityTerm = default,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        ArgumentNullException.ThrowIfNull(transport);

        var missingResult = await GetMissingAttachmentsAsync([manifest.Sha256], transport, authorityTerm, ct).ConfigureAwait(false);
        if (!missingResult.IsSuccess)
            return NoeResult<AttachmentReplicationResult>.Failure(missingResult.Error);

        if (missingResult.Value.Count == 0)
        {
            return NoeResult<AttachmentReplicationResult>.Success(
                new AttachmentReplicationResult(manifest.Sha256, manifest.ByteLength, SkippedAlreadyPresent: true));
        }

        if (!await HasValidAttachmentAsync(manifest.Sha256, ct).ConfigureAwait(false))
        {
            return NoeResult<AttachmentReplicationResult>.Failure(
                NoeErrorCode.NotFound,
                $"Local attachment '{manifest.Sha256.Value}' is missing or corrupt in CAS.");
        }

        byte[] bytes;
        await using (var stream = await _casStore.OpenReadAsync(manifest.Sha256, ct).ConfigureAwait(false))
        {
            if (stream.Length > _options.MaxAttachmentBytes)
            {
                return NoeResult<AttachmentReplicationResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Attachment '{manifest.Sha256.Value}' ({stream.Length}B) exceeds limit {_options.MaxAttachmentBytes}B.");
            }

            bytes = new byte[stream.Length];
            await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
        }

        var response = await SendRpcAsync(
            transport,
            authorityTerm,
            ReplicationMessageKind.PutAttachmentRequest,
            new ReplicationHeader(RequestId.New(), Attachment: manifest),
            bytes,
            ct).ConfigureAwait(false);

        if (!response.IsSuccess)
            return NoeResult<AttachmentReplicationResult>.Failure(response.Error);

        if (response.Value.Header.Error is not null)
            return NoeResult<AttachmentReplicationResult>.Failure(response.Value.Header.Error);

        return NoeResult<AttachmentReplicationResult>.Success(
            new AttachmentReplicationResult(manifest.Sha256, bytes.Length, SkippedAlreadyPresent: false));
    }

    /// <summary>
    /// Flushes all mandatory threads and attachments in an <see cref="EvacuationManifest"/>
    /// to the target anchor/archive peer for S04b evacuation (§10.6), returning per-thread
    /// <see cref="JournalAck"/>s, any missing/unacked items, and a generation-bound <see cref="EvacuationAck"/>.
    /// </summary>
    public async ValueTask<EvacuationReplicationResult> FlushAllForEvacuationAsync(
        PeerId sandboxPeerId,
        EvacuationManifest manifest,
        IPeerTransport transport,
        AuthorityTerm authorityTerm = default,
        OwnerEpoch? ownerEpochOverride = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(sandboxPeerId.Value);
        ArgumentNullException.ThrowIfNull(manifest);
        ArgumentNullException.ThrowIfNull(transport);

        var threadAcks = new List<JournalAck>();
        var threadErrors = new Dictionary<ThreadId, NoeError>();
        var ackedThreadIds = new List<ThreadId>();
        var replicatedAttachments = new List<Sha256Digest>();
        var skippedAttachments = new List<Sha256Digest>();
        var missingAttachments = new List<Sha256Digest>();
        long remainingUnackedBytes = 0;
        bool anchorReachable = true;

        var ownerEpoch = ownerEpochOverride ?? manifest.OwnerEpoch;
        var seenAttachments = new HashSet<Sha256Digest>();
        var allRequiredAttachments = new List<(ThreadOwnership? Ownership, JournalGeneration Gen, Sha256Digest Digest)>();

        int requiredThreadCount = 0;
        bool performedAnchorRpc = false;

        foreach (var entry in manifest.Threads)
        {
            if (entry.Status == EvacuationItemStatus.ExcludedByUser)
                continue;

            requiredThreadCount++;
            var ownership = new ThreadOwnership(entry.ThreadId, sandboxPeerId, ownerEpoch);
            var localRef = await _referenceStore.GetReferenceAsync(entry.ThreadId, entry.JournalGeneration, ct).ConfigureAwait(false);
            long expectedBytes = entry.JournalByteLength > 0 ? entry.JournalByteLength : (localRef?.ByteEnd ?? 0);
            var expectedDigest = entry.JournalByteLength > 0
                ? entry.JournalDigest
                : (localRef?.Sha256 ?? entry.JournalDigest);

            if (expectedBytes > 0)
            {
                if (localRef is not null &&
                    localRef.ByteEnd == expectedBytes &&
                    localRef.Sha256 != expectedDigest)
                {
                    threadErrors[entry.ThreadId] = new NoeError(
                        NoeErrorCode.Conflict,
                        $"Local journal digest '{localRef.Sha256.Value}' diverges from manifest digest '{expectedDigest.Value}' for '{entry.ThreadId.Value}/{entry.JournalGeneration.Value}'.");
                    remainingUnackedBytes += expectedBytes;
                }
                else
                {
                    performedAnchorRpc = true;
                    var repResult = await ReplicateThreadAsync(
                        ownership,
                        entry.JournalGeneration,
                        transport,
                        authorityTerm,
                        upToByteEnd: expectedBytes,
                        ct: ct,
                        expectedTerminalDigest: expectedDigest).ConfigureAwait(false);

                    if (!repResult.IsSuccess)
                    {
                        if (repResult.Error.Code == NoeErrorCode.AuthorityUnavailable)
                            anchorReachable = false;

                        threadErrors[entry.ThreadId] = repResult.Error;
                        remainingUnackedBytes += expectedBytes;
                    }
                    else
                    {
                        var ack = repResult.Value.Ack;
                        var bindingError = ValidateJournalAckBinding(
                            ack,
                            ownership,
                            entry.JournalGeneration,
                            transport.Remote.PeerId,
                            expectedBytes,
                            expectedDigest);

                        if (bindingError is not null)
                        {
                            long unacked = ack.ByteLength < expectedBytes
                                ? expectedBytes - ack.ByteLength
                                : expectedBytes;
                            remainingUnackedBytes += unacked;
                            threadErrors[entry.ThreadId] = bindingError;
                        }
                        else
                        {
                            threadAcks.Add(ack);
                            ackedThreadIds.Add(entry.ThreadId);
                        }
                    }
                }
            }
            else
            {
                performedAnchorRpc = true;
                var tipResp = await SendRpcAsync(
                    transport,
                    authorityTerm,
                    ReplicationMessageKind.QueryTipRequest,
                    new ReplicationHeader(RequestId.New(), Ownership: ownership, Generation: entry.JournalGeneration),
                    ReadOnlyMemory<byte>.Empty,
                    ct).ConfigureAwait(false);

                if (!tipResp.IsSuccess)
                {
                    if (tipResp.Error.Code == NoeErrorCode.AuthorityUnavailable)
                        anchorReachable = false;
                    threadErrors[entry.ThreadId] = tipResp.Error;
                }
                else if (tipResp.Value.Header.Error is { } tipError)
                {
                    if (tipError.Code == NoeErrorCode.AuthorityUnavailable)
                        anchorReachable = false;
                    threadErrors[entry.ThreadId] = tipError;
                }
                else if (tipResp.Value.Header.HasTip && tipResp.Value.Header.TipByteEnd != 0)
                {
                    threadErrors[entry.ThreadId] = new NoeError(
                        NoeErrorCode.Conflict,
                        $"Remote tip reported non-empty byteEnd {tipResp.Value.Header.TipByteEnd} for empty manifest entry '{entry.ThreadId.Value}/{entry.JournalGeneration.Value}'.");
                }
                else
                {
                    var emptyAck = new JournalAck(ownership, entry.JournalGeneration, 0, expectedDigest, transport.Remote.PeerId);
                    threadAcks.Add(emptyAck);
                    ackedThreadIds.Add(entry.ThreadId);
                }
            }

            foreach (var digest in entry.AttachmentDigests)
            {
                if (seenAttachments.Add(digest))
                    allRequiredAttachments.Add((ownership, entry.JournalGeneration, digest));
            }
        }

        foreach (var retained in manifest.RetainedArtifactDigests)
        {
            if (seenAttachments.Add(retained))
                allRequiredAttachments.Add((null, manifest.SandboxGeneration, retained));
        }

        if (allRequiredAttachments.Count > 0)
        {
            performedAnchorRpc = true;
            var requestedDigests = allRequiredAttachments.Select(a => a.Digest).ToArray();
            var missingCheck = await GetMissingAttachmentsAsync(requestedDigests, transport, authorityTerm, ct).ConfigureAwait(false);
            if (!missingCheck.IsSuccess)
            {
                anchorReachable = missingCheck.Error.Code != NoeErrorCode.AuthorityUnavailable && anchorReachable;
                missingAttachments.AddRange(requestedDigests);
            }
            else
            {
                var missingSet = new HashSet<Sha256Digest>(missingCheck.Value);
                foreach (var (ownership, gen, digest) in allRequiredAttachments)
                {
                    if (!missingSet.Contains(digest))
                    {
                        skippedAttachments.Add(digest);
                        continue;
                    }

                    if (!await HasValidAttachmentAsync(digest, ct).ConfigureAwait(false))
                    {
                        missingAttachments.Add(digest);
                        continue;
                    }

                    byte[] bytes;
                    await using (var stream = await _casStore.OpenReadAsync(digest, ct).ConfigureAwait(false))
                    {
                        bytes = new byte[stream.Length];
                        await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
                    }

                    var attachmentOwnership = ownership ?? new ThreadOwnership(
                        new ThreadId($"sandbox-{manifest.SandboxId.Value}"),
                        sandboxPeerId,
                        ownerEpoch);
                    var attachmentManifest = new AttachmentManifest(attachmentOwnership, gen, bytes.Length, digest);

                    var putResp = await SendRpcAsync(
                        transport,
                        authorityTerm,
                        ReplicationMessageKind.PutAttachmentRequest,
                        new ReplicationHeader(RequestId.New(), Attachment: attachmentManifest),
                        bytes,
                        ct).ConfigureAwait(false);

                    if (!putResp.IsSuccess || putResp.Value.Header.Error is not null)
                        missingAttachments.Add(digest);
                    else
                        replicatedAttachments.Add(digest);
                }
            }
        }

        if (!performedAnchorRpc)
        {
            var pingResp = await SendRpcAsync(
                transport,
                authorityTerm,
                ReplicationMessageKind.CheckAttachmentsRequest,
                new ReplicationHeader(RequestId.New(), Digests: []),
                ReadOnlyMemory<byte>.Empty,
                ct).ConfigureAwait(false);

            if (!pingResp.IsSuccess || pingResp.Value.Header.Error is not null)
                anchorReachable = false;
        }

        bool allTransfersCertain =
            anchorReachable &&
            threadErrors.Count == 0 &&
            missingAttachments.Count == 0 &&
            remainingUnackedBytes == 0 &&
            ackedThreadIds.Count == requiredThreadCount &&
            threadAcks.Count == requiredThreadCount &&
            !manifest.HasUnresolvedCheckpointGaps;

        var evacuationAck = new EvacuationAck(
            manifest.SandboxId,
            manifest.SandboxGeneration,
            manifest.ManifestDigest,
            transport.Remote.PeerId,
            authorityTerm,
            AnchorReachable: anchorReachable,
            AllTransfersCertain: allTransfersCertain,
            AcknowledgedThreads: ackedThreadIds,
            AcknowledgedAtUtc: _timeProvider.GetUtcNow());

        return new EvacuationReplicationResult(
            evacuationAck,
            threadAcks,
            threadErrors,
            replicatedAttachments,
            skippedAttachments,
            missingAttachments,
            remainingUnackedBytes);
    }

    /// <summary>
    /// Handles a single incoming <see cref="PeerStream.Journals"/> envelope (both RPC requests and responses).
    /// </summary>
    public async ValueTask HandleEnvelopeAsync(
        PeerEnvelope envelope,
        IPeerTransport replyTransport,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        ArgumentNullException.ThrowIfNull(replyTransport);

        if (envelope.Stream != PeerStream.Journals)
            return;

        if (!JournalReplicationCodec.TryDecode(envelope.Payload, out var decoded, out _) || decoded is null)
            return;

        // If this is a response matching a pending outbound RPC, resolve it immediately.
        if (decoded.Kind is
            ReplicationMessageKind.QueryTipResponse or
            ReplicationMessageKind.PutChunkResponse or
            ReplicationMessageKind.CheckAttachmentsResponse or
            ReplicationMessageKind.PutAttachmentResponse)
        {
            if (_pendingRpcs.TryRemove(decoded.Header.CorrelationId, out var tcs))
                tcs.TrySetResult(decoded);
            return;
        }

        // Otherwise handle inbound request and send back the correlated response.
        var (respKind, respHeader) = await HandleRequestAsync(decoded, ct).ConfigureAwait(false);
        var payload = JournalReplicationCodec.Encode(respKind, respHeader);
        var replyEnvelope = new PeerEnvelope(
            Sender: replyTransport.Remote,
            AuthorityTerm: envelope.AuthorityTerm,
            ConnectionGeneration: Math.Max(1, replyTransport.ConnectionGeneration),
            Stream: PeerStream.Journals,
            Seq: 1,
            Ack: 0,
            DedupeKey: RequestId.New(),
            Payload: payload);

        await replyTransport.SendAsync(replyEnvelope, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Pumps <see cref="PeerStream.Journals"/> envelopes from <paramref name="transport"/>
    /// into <see cref="HandleEnvelopeAsync"/> until cancelled or the transport closes.
    /// </summary>
    public async Task RunPumpAsync(IPeerTransport transport, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(transport);
        if (transport is LogicalPeerTransport logicalTransport)
        {
            await foreach (var envelope in logicalTransport.ReceiveStreamAsync(PeerStream.Journals, ct).ConfigureAwait(false))
                await HandleEnvelopeAsync(envelope, transport, ct).ConfigureAwait(false);
            return;
        }

        await foreach (var envelope in transport.ReceiveAsync(ct).ConfigureAwait(false))
        {
            if (envelope.Stream == PeerStream.Journals)
                await HandleEnvelopeAsync(envelope, transport, ct).ConfigureAwait(false);
        }
    }

    private static NoeError? ValidateJournalAckBinding(
        JournalAck ack,
        ThreadOwnership expectedOwnership,
        JournalGeneration expectedGeneration,
        PeerId expectedDestinationPeerId,
        long? expectedExactByteEnd,
        Sha256Digest? expectedTerminalDigest)
    {
        if (ack.Ownership is null)
            return new NoeError(NoeErrorCode.ValidationFailed, "Remote peer returned JournalAck without ownership.");

        if (ack.Ownership.ThreadId != expectedOwnership.ThreadId)
        {
            return new NoeError(
                NoeErrorCode.Conflict,
                $"Remote peer acked mismatched thread '{ack.Ownership.ThreadId.Value}' (expected '{expectedOwnership.ThreadId.Value}').");
        }

        if (ack.Ownership.OwnerEpoch != expectedOwnership.OwnerEpoch)
        {
            return new NoeError(
                NoeErrorCode.StaleEpoch,
                $"Remote peer acked mismatched owner epoch {ack.Ownership.OwnerEpoch.Value} (expected {expectedOwnership.OwnerEpoch.Value}).");
        }

        if (ack.Generation != expectedGeneration)
        {
            return new NoeError(
                NoeErrorCode.ValidationFailed,
                $"Remote peer acked mismatched generation {ack.Generation.Value} (expected {expectedGeneration.Value}).");
        }

        if (ack.Replica != expectedDestinationPeerId)
        {
            return new NoeError(
                NoeErrorCode.ValidationFailed,
                $"Remote peer acked mismatched replica peer '{ack.Replica.Value}' (expected '{expectedDestinationPeerId.Value}').");
        }

        if (expectedExactByteEnd is { } exactBound && ack.ByteLength != exactBound)
        {
            return new NoeError(
                NoeErrorCode.Conflict,
                $"Remote peer acked byteEnd {ack.ByteLength} for '{expectedOwnership.ThreadId.Value}/{expectedGeneration.Value}' (expected exact byteEnd {exactBound}).");
        }

        if (expectedTerminalDigest is { } expectedDigest && ack.Sha256 != expectedDigest)
        {
            return new NoeError(
                NoeErrorCode.Conflict,
                $"Equal-length or terminal digest mismatch for '{expectedOwnership.ThreadId.Value}/{expectedGeneration.Value}': expected '{expectedDigest.Value}', remote acked '{ack.Sha256.Value}'.");
        }

        return null;
    }

    private async ValueTask<Sha256Digest?> ResolveExpectedTerminalDigestAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long targetBound,
        JournalReference? localRef,
        Sha256Digest? explicitDigest,
        CancellationToken ct)
    {
        if (explicitDigest is { } digest)
            return digest;

        if (targetBound == 0)
            return localRef?.Sha256 ?? JournalFrame.GenesisPrevSha256;

        if (localRef is not null && localRef.ByteEnd == targetBound)
            return localRef.Sha256;

        var path = _journalStore.GetJournalPath(threadId, generation);
        if (!File.Exists(path))
            return null;

        await using var stream = new FileStream(
            path,
            new FileStreamOptions
            {
                Mode = FileMode.Open,
                Access = FileAccess.Read,
                Share = FileShare.ReadWrite,
                Options = FileOptions.Asynchronous
            });

        if (stream.Length < targetBound)
            return null;

        // Verify the byte right before targetBound is a newline frame delimiter.
        var lastByte = new byte[1];
        stream.Seek(targetBound - 1, SeekOrigin.Begin);
        await stream.ReadExactlyAsync(lastByte, ct).ConfigureAwait(false);
        if (lastByte[0] != (byte)'\n')
            return null;

        long contentEnd = targetBound - 1;
        long pos = contentEnd;
        const int bufferSize = 4096;
        var chunk = new byte[bufferSize];
        while (pos > 0)
        {
            int toRead = (int)Math.Min(bufferSize, pos);
            pos -= toRead;
            stream.Seek(pos, SeekOrigin.Begin);
            await stream.ReadExactlyAsync(chunk.AsMemory(0, toRead), ct).ConfigureAwait(false);
            int newlineIdx = chunk.AsSpan(0, toRead).LastIndexOf((byte)'\n');
            if (newlineIdx >= 0)
            {
                long lineStart = pos + newlineIdx + 1;
                return await HashRangeAsync(stream, lineStart, contentEnd - lineStart, ct).ConfigureAwait(false);
            }
        }

        return await HashRangeAsync(stream, 0, contentEnd, ct).ConfigureAwait(false);
    }

    private static async ValueTask<Sha256Digest> HashRangeAsync(
        FileStream stream,
        long startOffset,
        long length,
        CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        stream.Seek(startOffset, SeekOrigin.Begin);
        var buffer = new byte[(int)Math.Min(length, 16 * 1024)];
        long remaining = length;
        while (remaining > 0)
        {
            int toRead = (int)Math.Min(buffer.Length, remaining);
            int read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
            if (read == 0)
                throw new EndOfStreamException("Unexpected EOF while hashing journal frame.");
            hash.AppendData(buffer.AsSpan(0, read));
            remaining -= read;
        }

        return new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset()));
    }

    private async ValueTask<JournalChunkReadResult> ReadAlignedChunkWithOversizedFrameFallbackAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long cursor,
        long targetBound,
        CancellationToken ct)
    {
        try
        {
            return await _journalStore.ReadChunkAsync(
                threadId,
                generation,
                cursor,
                _options.MaxChunkBytes,
                upToByteEnd: targetBound,
                alignToFrameBoundary: true,
                ct).ConfigureAwait(false);
        }
        catch (InvalidOperationException) when (_options.MaxChunkBytes < JournalStorageOptions.DefaultMaxFrameLineBytes)
        {
            // Soft chunk target exceeded by a single valid frame; allow a single aligned frame up to
            // the 16 MiB journal cap, and reject anything larger.
            var path = _journalStore.GetJournalPath(threadId, generation);
            if (!File.Exists(path))
                throw;

            await using var stream = new FileStream(
                path,
                new FileStreamOptions
                {
                    Mode = FileMode.Open,
                    Access = FileAccess.Read,
                    Share = FileShare.ReadWrite,
                    Options = FileOptions.Asynchronous | FileOptions.SequentialScan
                });

            if (stream.Length < targetBound)
                throw new InvalidOperationException($"Journal file length ({stream.Length}B) is smaller than committed bound ({targetBound}B).");

            long maxFrameBytes = Math.Min(targetBound - cursor, JournalStorageOptions.DefaultMaxFrameLineBytes);
            stream.Seek(cursor, SeekOrigin.Begin);

            using var frameMs = new MemoryStream();
            var buffer = new byte[Math.Min(64 * 1024, (int)Math.Max(1, maxFrameBytes))];
            long scanned = 0;
            int foundBytes = -1;

            while (scanned < maxFrameBytes)
            {
                int toRead = (int)Math.Min(buffer.Length, maxFrameBytes - scanned);
                int read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                int nlIdx = buffer.AsSpan(0, read).IndexOf((byte)'\n');
                if (nlIdx >= 0)
                {
                    frameMs.Write(buffer, 0, nlIdx + 1);
                    foundBytes = (int)scanned + nlIdx + 1;
                    break;
                }

                frameMs.Write(buffer, 0, read);
                scanned += read;
            }

            if (foundBytes <= 0)
            {
                throw new InvalidOperationException(
                    $"Journal frame starting at offset {cursor} exceeds maximum frame size ({JournalStorageOptions.DefaultMaxFrameLineBytes} bytes).");
            }

            var frameBytes = frameMs.ToArray();
            long nextOffset = cursor + frameBytes.Length;
            return new JournalChunkReadResult(
                cursor,
                nextOffset,
                targetBound,
                IsEndOfCommittedRange: nextOffset == targetBound,
                frameBytes,
                Sha256Digest.Compute(frameBytes));
        }
    }

    private async ValueTask<(ReplicationMessageKind Kind, ReplicationHeader Header)> HandleRequestAsync(
        DecodedReplicationMessage message,
        CancellationToken ct)
    {
        var corr = message.Header.CorrelationId;
        switch (message.Kind)
        {
            case ReplicationMessageKind.QueryTipRequest:
            {
                if (message.Header.Ownership is not { } ownership || message.Header.Generation is not { } gen)
                {
                    return (
                        ReplicationMessageKind.QueryTipResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Missing ownership or generation.")));
                }

                if (_expectedGenerations.TryGetValue(ownership.ThreadId, out var pinned) && gen != pinned)
                {
                    return (
                        ReplicationMessageKind.QueryTipResponse,
                        new ReplicationHeader(
                            corr,
                            Error: new NoeError(
                                NoeErrorCode.ValidationFailed,
                                $"Journal generation mismatch for '{ownership.ThreadId.Value}': expected {pinned.Value}, got {gen.Value}.")));
                }

                var threadGate = GetThreadGate(ownership.ThreadId);
                await threadGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    var ownershipCheck = await ValidateOwnershipForPutAsync(
                        ownership,
                        isHistoricalRecovery: false,
                        boundary: null,
                        ct).ConfigureAwait(false);
                    if (!ownershipCheck.IsSuccess)
                    {
                        return (
                            ReplicationMessageKind.QueryTipResponse,
                            new ReplicationHeader(corr, Error: ownershipCheck.Error));
                    }

                    var validatedOwnership = ownershipCheck.Value.AckOwnership;
                    var reference = await _referenceStore.GetReferenceAsync(ownership.ThreadId, gen, ct).ConfigureAwait(false);
                    return (
                        ReplicationMessageKind.QueryTipResponse,
                        new ReplicationHeader(
                            corr,
                            Ownership: validatedOwnership,
                            Generation: gen,
                            HasTip: reference is not null,
                            TipSeq: reference?.Seq ?? 0,
                            TipByteEnd: reference?.ByteEnd ?? 0,
                            TipSha256: reference?.Sha256));
                }
                finally
                {
                    threadGate.Release();
                }
            }

            case ReplicationMessageKind.PutChunkRequest:
            {
                if (message.Header.Ownership is not { } ownership ||
                    message.Header.Generation is not { } gen ||
                    message.Header.Digest is not { } digest)
                {
                    return (
                        ReplicationMessageKind.PutChunkResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Malformed PutChunkRequest header.")));
                }

                bool useHistoricalRecovery = false;
                CommittedHistoricalBoundary? boundaryToUse = null;

                if (_historicalBoundaries.TryGetValue((ownership.ThreadId, gen), out var registeredBoundary))
                {
                    if (message.Header.HistoricalBoundary is { } requestedBoundary &&
                        requestedBoundary != registeredBoundary)
                    {
                        return (
                            ReplicationMessageKind.PutChunkResponse,
                            new ReplicationHeader(
                                corr,
                                Error: new NoeError(
                                    NoeErrorCode.ValidationFailed,
                                    $"Requested historical boundary does not match registered transfer boundary for '{ownership.ThreadId.Value}/{gen.Value}'.")));
                    }

                    long chunkEnd = checked(message.Header.Offset + message.Payload.Length);
                    if (message.Header.Offset < registeredBoundary.ByteEnd && chunkEnd > registeredBoundary.ByteEnd)
                    {
                        return (
                            ReplicationMessageKind.PutChunkResponse,
                            new ReplicationHeader(
                                corr,
                                Error: new NoeError(
                                    NoeErrorCode.ValidationFailed,
                                    $"Chunk [{message.Header.Offset}, {chunkEnd}) straddles committed historical boundary {registeredBoundary.ByteEnd} for '{ownership.ThreadId.Value}/{gen.Value}'.")));
                    }

                    if (chunkEnd <= registeredBoundary.ByteEnd)
                    {
                        useHistoricalRecovery = true;
                        boundaryToUse = registeredBoundary;
                    }
                }
                else if (message.Header.HistoricalBoundary is not null)
                {
                    return (
                        ReplicationMessageKind.PutChunkResponse,
                        new ReplicationHeader(
                            corr,
                            Error: new NoeError(
                                NoeErrorCode.ValidationFailed,
                                $"No committed historical boundary is registered on this replica for '{ownership.ThreadId.Value}/{gen.Value}'.")));
                }

                var frame = new JournalChunkFrame(ownership, gen, message.Header.Offset, message.Payload, digest);
                var result = await PutChunkCoreAsync(frame, useHistoricalRecovery, boundaryToUse, ct).ConfigureAwait(false);
                return result.IsSuccess
                    ? (ReplicationMessageKind.PutChunkResponse, new ReplicationHeader(corr, Ack: result.Value))
                    : (ReplicationMessageKind.PutChunkResponse, new ReplicationHeader(corr, Error: result.Error));
            }

            case ReplicationMessageKind.CheckAttachmentsRequest:
            {
                var requested = message.Header.Digests ?? [];
                var missing = new List<Sha256Digest>();
                foreach (var digest in requested)
                {
                    if (!await HasValidAttachmentAsync(digest, ct).ConfigureAwait(false))
                        missing.Add(digest);
                }

                return (
                    ReplicationMessageKind.CheckAttachmentsResponse,
                    new ReplicationHeader(corr, Digests: missing));
            }

            case ReplicationMessageKind.PutAttachmentRequest:
            {
                if (message.Header.Attachment is not { } manifest)
                {
                    return (
                        ReplicationMessageKind.PutAttachmentResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Missing attachment manifest.")));
                }

                using var stream = new MemoryStream(message.Payload.ToArray(), writable: false);
                var result = await PutAttachmentAsync(manifest, stream, ct).ConfigureAwait(false);
                return result.IsSuccess
                    ? (ReplicationMessageKind.PutAttachmentResponse, new ReplicationHeader(corr, Attachment: result.Value))
                    : (ReplicationMessageKind.PutAttachmentResponse, new ReplicationHeader(corr, Error: result.Error));
            }

            default:
                return (
                    ReplicationMessageKind.PutChunkResponse,
                    new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, $"Unsupported message kind '{message.Kind}'.")));
        }
    }

    private async ValueTask<NoeResult<DecodedReplicationMessage>> SendRpcAsync(
        IPeerTransport transport,
        AuthorityTerm authorityTerm,
        ReplicationMessageKind kind,
        ReplicationHeader header,
        ReadOnlyMemory<byte> payload,
        CancellationToken ct)
    {
        var tcs = new TaskCompletionSource<DecodedReplicationMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pendingRpcs[header.CorrelationId] = tcs;

        try
        {
            var encoded = JournalReplicationCodec.Encode(kind, header, payload.Span);
            var envelope = new PeerEnvelope(
                Sender: transport.Remote,
                AuthorityTerm: authorityTerm,
                ConnectionGeneration: Math.Max(1, transport.ConnectionGeneration),
                Stream: PeerStream.Journals,
                Seq: 1,
                Ack: 0,
                DedupeKey: header.CorrelationId,
                Payload: encoded);

            using var timeoutCts = new CancellationTokenSource(_options.RequestTimeout, _timeProvider);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

            await transport.SendAsync(envelope, linkedCts.Token).ConfigureAwait(false);

            var response = await tcs.Task.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            return NoeResult<DecodedReplicationMessage>.Success(response);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return NoeResult<DecodedReplicationMessage>.Failure(
                NoeErrorCode.AuthorityUnavailable,
                $"Replication RPC '{kind}' timed out after {_options.RequestTimeout}.");
        }
        catch (IOException ex)
        {
            return NoeResult<DecodedReplicationMessage>.Failure(
                NoeErrorCode.AuthorityUnavailable,
                ex.Message);
        }
        finally
        {
            _pendingRpcs.TryRemove(header.CorrelationId, out _);
        }
    }

    /// <summary>
    /// Verifies streaming SHA-256 digest and exact byte length while <see cref="AttachmentCasStore.StageAsync"/>
    /// reads content. Throws <see cref="InvalidDataException"/> BEFORE returning EOF so tampered blobs are
    /// never renamed into the CAS directory and <c>.tmp/</c> files are cleaned up automatically.
    /// </summary>
    private sealed class DigestVerifyingReadStream : Stream
    {
        private readonly Stream _inner;
        private readonly Sha256Digest _expectedDigest;
        private readonly long _expectedLength;
        private readonly IncrementalHash _hash;
        private long _bytesRead;

        public DigestVerifyingReadStream(Stream inner, Sha256Digest expectedDigest, long expectedLength)
        {
            _inner = inner;
            _expectedDigest = expectedDigest;
            _expectedLength = expectedLength;
            _hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        }

        public override bool CanRead => _inner.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _inner.CanSeek ? _inner.Length : _expectedLength;
        public override long Position
        {
            get => _bytesRead;
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            int read = _inner.Read(buffer, offset, count);
            ProcessRead(buffer.AsSpan(offset, read), read);
            return read;
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            int read = await _inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
            ProcessRead(buffer.Span[..read], read);
            return read;
        }

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            int read = await _inner.ReadAsync(buffer.AsMemory(offset, count), cancellationToken).ConfigureAwait(false);
            ProcessRead(buffer.AsSpan(offset, read), read);
            return read;
        }

        private void ProcessRead(ReadOnlySpan<byte> chunk, int read)
        {
            if (read > 0)
            {
                _hash.AppendData(chunk);
                _bytesRead += read;
                return;
            }

            if (_bytesRead != _expectedLength)
            {
                throw new InvalidDataException(
                    $"Attachment length mismatch: expected {_expectedLength} bytes, received {_bytesRead} bytes.");
            }

            var actual = new Sha256Digest(Convert.ToHexStringLower(_hash.GetHashAndReset()));
            if (actual != _expectedDigest)
            {
                throw new InvalidDataException(
                    $"Attachment SHA-256 mismatch: expected '{_expectedDigest.Value}', computed '{actual.Value}'.");
            }
        }

        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
                _hash.Dispose();
            base.Dispose(disposing);
        }
    }

    private sealed class BoundedReadStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _limit;
        private long _position;

        public BoundedReadStream(Stream inner, long limit)
        {
            _inner = inner;
            _limit = limit;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _limit;
        public override long Position
        {
            get => _position;
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long remaining = _limit - _position;
            if (remaining <= 0)
                return 0;
            int toRead = (int)Math.Min(count, remaining);
            int read = _inner.Read(buffer, offset, toRead);
            _position += read;
            return read;
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            long remaining = _limit - _position;
            if (remaining <= 0)
                return 0;
            int toRead = (int)Math.Min(buffer.Length, remaining);
            int read = await _inner.ReadAsync(buffer[..toRead], cancellationToken).ConfigureAwait(false);
            _position += read;
            return read;
        }

        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
                _inner.Dispose();
            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            await _inner.DisposeAsync().ConfigureAwait(false);
            await base.DisposeAsync().ConfigureAwait(false);
        }
    }
}
