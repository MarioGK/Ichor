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

    public ValueTask<JournalReference?> GetCommittedReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default) =>
        _referenceStore.GetReferenceAsync(threadId, generation, ct);

    public bool HasAttachment(Sha256Digest digest)
    {
        if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out _))
            return false;

        return _casStore.Exists(digest);
    }

    /// <inheritdoc />
    public ValueTask<NoeResult<JournalAck>> PutChunkAsync(JournalChunkFrame frame, CancellationToken ct) =>
        PutChunkAsync(frame, isHistoricalRecovery: false, ct);

    /// <summary>
    /// Verifies and appends an incoming journal chunk, fencing against the local authoritative
    /// ownership resolver when configured. Pass <paramref name="isHistoricalRecovery"/> = <see langword="true"/>
    /// only for bounded historical catch-up where frames carry epochs older than the current owner epoch.
    /// </summary>
    public async ValueTask<NoeResult<JournalAck>> PutChunkAsync(
        JournalChunkFrame frame,
        bool isHistoricalRecovery,
        CancellationToken ct = default)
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

        OwnerEpoch? expectedEpoch = null;
        OwnerEpoch maxAllowedEpoch = frame.Ownership.OwnerEpoch;

        if (_ownershipResolver is not null)
        {
            var authoritative = await _ownershipResolver.GetAuthoritativeOwnershipAsync(threadId, ct).ConfigureAwait(false);
            if (authoritative is not null)
            {
                if (frame.Ownership.OwnerEpoch > authoritative.OwnerEpoch)
                {
                    return NoeResult<JournalAck>.Failure(
                        NoeErrorCode.StaleEpoch,
                        $"Incoming owner epoch {frame.Ownership.OwnerEpoch.Value} exceeds local authoritative epoch {authoritative.OwnerEpoch.Value} for thread '{threadId.Value}'.");
                }

                if (!isHistoricalRecovery)
                {
                    if (frame.Ownership.OwnerEpoch < authoritative.OwnerEpoch)
                    {
                        return NoeResult<JournalAck>.Failure(
                            NoeErrorCode.StaleEpoch,
                            $"Stale owner epoch for thread '{threadId.Value}': authoritative epoch is {authoritative.OwnerEpoch.Value}, received {frame.Ownership.OwnerEpoch.Value}.");
                    }

                    if (frame.Ownership.OwnerPeerId != authoritative.OwnerPeerId)
                    {
                        return NoeResult<JournalAck>.Failure(
                            NoeErrorCode.StaleEpoch,
                            $"Owner peer mismatch for thread '{threadId.Value}' at epoch {authoritative.OwnerEpoch.Value}: authoritative owner is '{authoritative.OwnerPeerId.Value}', received '{frame.Ownership.OwnerPeerId.Value}'.");
                    }

                    expectedEpoch = authoritative.OwnerEpoch;
                }

                maxAllowedEpoch = authoritative.OwnerEpoch;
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

                return NoeResult<JournalAck>.Success(
                    new JournalAck(frame.Ownership, frame.Generation, existingRef.ByteEnd, existingRef.Sha256, _localPeerId));
            }

            var appendResult = await _journalStore.AppendVerifiedFramesAsync(
                threadId,
                frame.Generation,
                frame.Offset,
                frame.Bytes,
                expectedChunkDigest: frame.FrameDigest,
                expectedEpoch: expectedEpoch,
                maxAllowedEpoch: maxAllowedEpoch,
                ct: ct).ConfigureAwait(false);

            return NoeResult<JournalAck>.Success(
                new JournalAck(
                    frame.Ownership,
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
            // Wrap incoming content so StageAsync aborts and deletes .tmp/ BEFORE publishing if SHA-256 or length mismatches.
            await using var verifyingStream = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength);
            var staged = await _casStore.StageAsync(verifyingStream, _options.MaxAttachmentBytes, ct).ConfigureAwait(false);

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
        Sha256Digest? expectedTerminalDigest = null)
    {
        ArgumentNullException.ThrowIfNull(ownership);
        ArgumentNullException.ThrowIfNull(transport);

        var localRef = await _referenceStore.GetReferenceAsync(ownership.ThreadId, generation, ct).ConfigureAwait(false);
        long targetBound = upToByteEnd ?? localRef?.ByteEnd ?? 0;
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
            var chunk = await _journalStore.ReadChunkAsync(
                ownership.ThreadId,
                generation,
                cursor,
                _options.MaxChunkBytes,
                upToByteEnd: targetBound,
                alignToFrameBoundary: true,
                ct).ConfigureAwait(false);

            if (chunk.Bytes.IsEmpty)
                break;

            var putHeader = new ReplicationHeader(
                RequestId.New(),
                Ownership: ownership,
                Generation: generation,
                Offset: chunk.Offset,
                ByteLength: chunk.Bytes.Length,
                Digest: chunk.ChunkDigest);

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

        if (!_casStore.Exists(manifest.Sha256))
        {
            return NoeResult<AttachmentReplicationResult>.Failure(
                NoeErrorCode.NotFound,
                $"Local attachment '{manifest.Sha256.Value}' is missing from CAS.");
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
                var emptyAck = new JournalAck(ownership, entry.JournalGeneration, 0, expectedDigest, transport.Remote.PeerId);
                threadAcks.Add(emptyAck);
                ackedThreadIds.Add(entry.ThreadId);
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

                    if (!_casStore.Exists(digest))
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

                var reference = await _referenceStore.GetReferenceAsync(ownership.ThreadId, gen, ct).ConfigureAwait(false);
                return (
                    ReplicationMessageKind.QueryTipResponse,
                    new ReplicationHeader(
                        corr,
                        Ownership: ownership,
                        Generation: gen,
                        HasTip: reference is not null,
                        TipSeq: reference?.Seq ?? 0,
                        TipByteEnd: reference?.ByteEnd ?? 0,
                        TipSha256: reference?.Sha256));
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

                var frame = new JournalChunkFrame(ownership, gen, message.Header.Offset, message.Payload, digest);
                var result = await PutChunkAsync(frame, ct).ConfigureAwait(false);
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
                    if (!HasAttachment(digest))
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
