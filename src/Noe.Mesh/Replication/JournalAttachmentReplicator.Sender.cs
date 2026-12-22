using System.Buffers;
using System.Security.Cryptography;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

public sealed partial class JournalAttachmentReplicator
{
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
            ct).ConfigureAwait(false);

        if (expectedTerminalDigest is { } expected && resolvedExpectedDigest != expected)
            return NoeResult<JournalReplicationResult>.Failure(NoeErrorCode.Conflict,
                "Expected terminal digest differs from the local journal at the requested byte end.");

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

        if (tipResponse.Value.Kind != ReplicationMessageKind.QueryTipResponse ||
            tipHeader.Generation != generation || tipHeader.Ownership?.ThreadId != ownership.ThreadId)
            return NoeResult<JournalReplicationResult>.Failure(NoeErrorCode.ValidationFailed,
                "Remote tip does not match the requested thread and generation.");
        if (tipHeader.Ownership != ownership)
            return NoeResult<JournalReplicationResult>.Failure(NoeErrorCode.StaleEpoch, "Remote tip owner or epoch changed.");
        if (tipHeader.HasTip
            ? tipHeader.TipByteEnd <= 0 || tipHeader.TipSeq <= 0 || tipHeader.TipSha256 is null
            : tipHeader.TipByteEnd != 0 || tipHeader.TipSeq != 0 || tipHeader.TipSha256 is not null)
            return NoeResult<JournalReplicationResult>.Failure(NoeErrorCode.Conflict, "Remote journal tip metadata is inconsistent.");

        long startOffset = tipHeader.HasTip ? tipHeader.TipByteEnd : 0;
        if (startOffset > targetBound)
        {
            return NoeResult<JournalReplicationResult>.Failure(
                NoeErrorCode.Conflict,
                $"Remote tip byteEnd {startOffset} exceeds local committed bound {targetBound} for '{ownership.ThreadId.Value}/{generation.Value}'.");
        }

        // The remote query and the subsequent transfer both allow ownership or the
        // local tip to change. Fence each before relying on the remote response.
        async ValueTask<NoeError?> CheckSourceAsync()
        {
            var certified = await ReadCertifiedTipAsync(ownership, generation, ct).ConfigureAwait(false);
            if (!certified.IsSuccess)
                return certified.Error;
            if (certified.Value != localRef || (targetBound == 0 && certified.Value is not null))
                return new NoeError(NoeErrorCode.Conflict, "Local tip changed during replication.");
            if (TryGetExpectedGeneration(ownership.ThreadId, out var pinned) && pinned != generation)
                return new NoeError(NoeErrorCode.Conflict, "Local journal generation changed.");
            return null;
        }

        if (await CheckSourceAsync().ConfigureAwait(false) is { } queryError)
            return NoeResult<JournalReplicationResult>.Failure(queryError);

        if (startOffset == targetBound)
        {
            var remoteTipSha = tipHeader.TipSha256 ?? JournalFrame.GenesisPrevSha256;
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

            if (inHistoricalPrefix && chunk.NextOffset < readBound &&
                respHeader.Ack is null && respHeader.StagedByteEnd == chunk.NextOffset)
            {
                // Progress authorizes the next request only. A retry always queries the durable tip.
                cursor = chunk.NextOffset;
                totalTransferred += chunk.Bytes.Length;
                chunksSent++;
                continue;
            }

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

        if (await CheckSourceAsync().ConfigureAwait(false) is { } transferError)
            return NoeResult<JournalReplicationResult>.Failure(transferError);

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

        if (string.IsNullOrEmpty(manifest.Sha256.Value) || !Sha256Digest.TryParse(manifest.Sha256.Value, out _))
        {
            return NoeResult<AttachmentReplicationResult>.Failure(
                NoeErrorCode.NotFound,
                $"Local attachment '{manifest.Sha256.Value}' is missing or corrupt in CAS.");
        }

        byte[]? encoded;
        long byteLength;
        var correlationId = RequestId.New();
        try
        {
            await using var stream = await _casStore.OpenReadAsync(manifest.Sha256, ct).ConfigureAwait(false);
            byteLength = stream.Length;
            if (byteLength > _options.MaxAttachmentBytes)
            {
                if (!await HasValidAttachmentAsync(manifest.Sha256, ct).ConfigureAwait(false))
                {
                    return NoeResult<AttachmentReplicationResult>.Failure(
                        NoeErrorCode.NotFound,
                        $"Local attachment '{manifest.Sha256.Value}' is missing or corrupt in CAS.");
                }

                return NoeResult<AttachmentReplicationResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Attachment '{manifest.Sha256.Value}' ({byteLength}B) exceeds limit {_options.MaxAttachmentBytes}B.");
            }

            encoded = await JournalReplicationCodec.EncodeFromStreamAsync(
                ReplicationMessageKind.PutAttachmentRequest,
                new ReplicationHeader(correlationId, Attachment: manifest),
                stream,
                byteLength,
                expectedDigest: manifest.Sha256,
                ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return NoeResult<AttachmentReplicationResult>.Failure(
                NoeErrorCode.NotFound,
                $"Local attachment '{manifest.Sha256.Value}' is missing or corrupt in CAS.");
        }

        if (encoded is null)
        {
            return NoeResult<AttachmentReplicationResult>.Failure(
                NoeErrorCode.NotFound,
                $"Local attachment '{manifest.Sha256.Value}' is missing or corrupt in CAS.");
        }

        var response = await SendEncodedRpcAsync(
            transport,
            authorityTerm,
            ReplicationMessageKind.PutAttachmentRequest,
            correlationId,
            encoded,
            ct).ConfigureAwait(false);

        if (!response.IsSuccess)
            return NoeResult<AttachmentReplicationResult>.Failure(response.Error);

        if (response.Value.Header.Error is not null)
            return NoeResult<AttachmentReplicationResult>.Failure(response.Value.Header.Error);

        return NoeResult<AttachmentReplicationResult>.Success(
            new AttachmentReplicationResult(manifest.Sha256, byteLength, SkippedAlreadyPresent: false));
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
            // Empty journals still need the remote identity check and the post-query local
            // ownership/tip fence. An empty manifest must never certify a concurrent first append.
            performedAnchorRpc = true;
            var repResult = await ReplicateThreadAsync(
                ownership, entry.JournalGeneration, transport, authorityTerm,
                upToByteEnd: entry.JournalByteLength, ct: ct,
                expectedTerminalDigest: entry.JournalByteLength == 0 ? null : entry.JournalDigest).ConfigureAwait(false);

            if (!repResult.IsSuccess)
            {
                if (repResult.Error.Code == NoeErrorCode.AuthorityUnavailable)
                    anchorReachable = false;
                threadErrors[entry.ThreadId] = repResult.Error;
                remainingUnackedBytes += Math.Max(0, entry.JournalByteLength);
            }
            else
            {
                // An empty inventory has no terminal frame. Preserve its manifest digest
                // only after both endpoints have certified the absence of a journal.
                var ack = repResult.Value.Ack;
                threadAcks.Add(entry.JournalByteLength == 0 ? ack with { Sha256 = entry.JournalDigest } : ack);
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

                    if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out _))
                    {
                        missingAttachments.Add(digest);
                        continue;
                    }

                    var attachmentOwnership = ownership ?? new ThreadOwnership(
                        new ThreadId($"sandbox-{manifest.SandboxId.Value}"),
                        sandboxPeerId,
                        ownerEpoch);
                    var correlationId = RequestId.New();
                    byte[]? encoded;
                    try
                    {
                        await using var stream = await _casStore.OpenReadAsync(digest, ct).ConfigureAwait(false);
                        long byteLength = stream.Length;
                        var attachmentManifest = new AttachmentManifest(attachmentOwnership, gen, byteLength, digest);
                        encoded = await JournalReplicationCodec.EncodeFromStreamAsync(
                            ReplicationMessageKind.PutAttachmentRequest,
                            new ReplicationHeader(correlationId, Attachment: attachmentManifest),
                            stream,
                            byteLength,
                            expectedDigest: digest,
                            ct).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException or InvalidOperationException)
                    {
                        missingAttachments.Add(digest);
                        continue;
                    }

                    if (encoded is null)
                    {
                        missingAttachments.Add(digest);
                        continue;
                    }

                    var putResp = await SendEncodedRpcAsync(
                        transport,
                        authorityTerm,
                        ReplicationMessageKind.PutAttachmentRequest,
                        correlationId,
                        encoded,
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

        if (ack.Ownership.OwnerPeerId != expectedOwnership.OwnerPeerId)
            return new NoeError(NoeErrorCode.StaleEpoch, "Remote journal acknowledgement has the wrong owner peer.");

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
        CancellationToken ct)
    {
        if (targetBound == 0)
            return JournalFrame.GenesisPrevSha256;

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
        const int bufferSize = 4096;
        var chunk = ArrayPool<byte>.Shared.Rent(bufferSize);
        try
        {
            stream.Seek(targetBound - 1, SeekOrigin.Begin);
            await stream.ReadExactlyAsync(chunk.AsMemory(0, 1), ct).ConfigureAwait(false);
            if (chunk[0] != (byte)'\n')
                return null;

            long contentEnd = targetBound - 1;
            long pos = contentEnd;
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
        finally
        {
            ArrayPool<byte>.Shared.Return(chunk);
        }
    }

    private static async ValueTask<Sha256Digest> HashRangeAsync(
        FileStream stream,
        long startOffset,
        long length,
        CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        stream.Seek(startOffset, SeekOrigin.Begin);
        if (length > 0)
        {
            int rentSize = (int)Math.Min(length, 16 * 1024);
            var buffer = ArrayPool<byte>.Shared.Rent(rentSize);
            try
            {
                long remaining = length;
                while (remaining > 0)
                {
                    int toRead = (int)Math.Min(rentSize, remaining);
                    int read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
                    if (read == 0)
                        throw new EndOfStreamException("Unexpected EOF while hashing journal frame.");
                    hash.AppendData(buffer.AsSpan(0, read));
                    remaining -= read;
                }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
        }

        Span<byte> digestBytes = stackalloc byte[32];
        hash.GetHashAndReset(digestBytes);
        return new Sha256Digest(Convert.ToHexStringLower(digestBytes));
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
                Math.Min(_options.MaxChunkBytes, JournalStorageOptions.DefaultMaxFrameLineBytes),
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
            int readChunkSize = Math.Min(64 * 1024, (int)Math.Max(1, maxFrameBytes));
            var buffer = ArrayPool<byte>.Shared.Rent(readChunkSize);
            long scanned = 0;
            int foundBytes = -1;
            try
            {
                while (scanned < maxFrameBytes)
                {
                    int toRead = (int)Math.Min(readChunkSize, maxFrameBytes - scanned);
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
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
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
}
