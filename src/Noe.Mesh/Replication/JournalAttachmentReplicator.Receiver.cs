using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

public sealed partial class JournalAttachmentReplicator
{
    /// <inheritdoc />
    public ValueTask<NoeResult<JournalAck>> PutChunkAsync(JournalChunkFrame frame, CancellationToken ct) =>
        PutChunkAsync(frame, isHistoricalRecovery: false, ct);

    /// <summary>
    /// Verifies and appends an incoming journal chunk, fencing against the local authoritative
    /// ownership resolver when configured. Pass <paramref name="isHistoricalRecovery"/> = <see langword="true"/>
    /// only for bounded historical catch-up where frames carry epochs older than the current owner epoch.
    /// An incomplete historical prefix returns Conflict without a durable ACK. Continue from
    /// the next offset until the registered boundary can be verified and published as a unit.
    /// </summary>
    public async ValueTask<NoeResult<JournalAck>> PutChunkAsync(
        JournalChunkFrame frame,
        bool isHistoricalRecovery,
        CancellationToken ct = default)
    {
        var result = await PutChunkCoreAsync(frame, isHistoricalRecovery, requestedBoundary: null, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeResult<JournalAck>.Failure(result.Error);

        return result.Value is { } ack
            ? NoeResult<JournalAck>.Success(ack)
            : NoeResult<JournalAck>.Failure(NoeErrorCode.Conflict, "Historical prefix staged pending its terminal digest.");
    }

    // A null result is staging progress only. It must never be exposed as a durable JournalAck.
    private async ValueTask<NoeResult<JournalAck?>> PutChunkCoreAsync(
        JournalChunkFrame frame,
        bool isHistoricalRecovery,
        CommittedHistoricalBoundary? requestedBoundary,
        CancellationToken ct,
        object? stagingAttempt = null)
    {
        ArgumentNullException.ThrowIfNull(frame);
        ArgumentNullException.ThrowIfNull(frame.Ownership);

        var threadId = frame.Ownership.ThreadId;
        var threadGate = GetThreadGate(threadId);
        try
        {
            await threadGate.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            _history.DiscardIdlePrefix(threadId);
            throw;
        }
        HistoricalStaging.Pin? pin = null;
        bool keepPrefix = false;
        try
        {
            pin = _history.Take(threadId);
            if (frame.Generation.Value <= 0 || frame.Bytes.IsEmpty || frame.Offset < 0 || frame.Offset > long.MaxValue - frame.Bytes.Length)
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Invalid journal generation or byte range.");

            if (TryGetExpectedGeneration(threadId, out var expectedGen) && frame.Generation != expectedGen)
            {
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed,
                    $"Journal generation mismatch for thread '{threadId.Value}': expected generation {expectedGen.Value}, received {frame.Generation.Value}.");
            }

            long chunkEnd = frame.Offset + frame.Bytes.Length;
            if (HasOversizedLine(frame.Bytes.Span))
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Incoming journal line exceeds the 16 MiB frame limit.");

            var registered = pin?.Generation == frame.Generation ? pin.Boundary : null;
            if (requestedBoundary is not null && requestedBoundary != registered)
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Historical boundary does not match the registered boundary.");

            if (registered is not null && frame.Offset < registered.ByteEnd && chunkEnd > registered.ByteEnd)
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Chunk straddles the committed historical boundary.");

            var boundary = registered is not null && chunkEnd <= registered.ByteEnd ? registered : null;
            if (isHistoricalRecovery && boundary is null)
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Historical recovery requires a registered covering boundary.");

            var ownership = await ValidateOwnershipForPutAsync(frame.Ownership, isHistoricalRecovery, boundary, ct).ConfigureAwait(false);
            if (!ownership.IsSuccess)
                return NoeResult<JournalAck?>.Failure(ownership.Error);

            var existing = await _referenceStore.GetReferenceAsync(threadId, frame.Generation, ct).ConfigureAwait(false);
            long committedEnd = existing?.ByteEnd ?? 0;
            if (existing is not null && frame.Offset < committedEnd)
            {
                if (chunkEnd > committedEnd)
                    return NoeResult<JournalAck?>.Failure(NoeErrorCode.Conflict, "Chunk overlaps the committed journal tip.");

                var committed = await _journalStore.ReadChunkAsync(threadId, frame.Generation, frame.Offset,
                    frame.Bytes.Length, committedEnd, alignToFrameBoundary: false, ct).ConfigureAwait(false);
                if (committed.ChunkDigest != frame.FrameDigest || !frame.Bytes.Span.SequenceEqual(committed.Bytes.Span))
                    return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Retransmitted chunk differs from the committed journal.");

                if (boundary is not null && chunkEnd == boundary.ByteEnd &&
                    (!TryComputeTerminalLineDigest(committed.Bytes.Span, out var digest) || digest != boundary.ExpectedDigest))
                    return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Committed prefix differs from the registered boundary.");

                var preAck = await ValidateOwnershipForPutAsync(frame.Ownership, isHistoricalRecovery, boundary, ct).ConfigureAwait(false);
                if (!preAck.IsSuccess)
                    return NoeResult<JournalAck?>.Failure(preAck.Error);
                if (RequiresSqliteFence)
                {
                    var certified = await ReadCertifiedTipAsync(preAck.Value.AckOwnership, frame.Generation, ct).ConfigureAwait(false);
                    if (!certified.IsSuccess)
                        return NoeResult<JournalAck?>.Failure(certified.Error);
                    if (certified.Value != existing)
                        return NoeResult<JournalAck?>.Failure(NoeErrorCode.Conflict, "Committed tip changed during retransmission.");
                }
                keepPrefix = true;
                return NoeResult<JournalAck?>.Success(
                    new JournalAck(preAck.Value.AckOwnership, frame.Generation, existing.ByteEnd, existing.Sha256, _localPeerId));
            }

            var bytes = frame.Bytes;
            if (boundary is not null)
            {
                var staged = _history.Append(pin!, committedEnd, frame.Offset, bytes);
                if (!staged.IsSuccess)
                    return NoeResult<JournalAck?>.Failure(staged.Error);
                var stagedChunk = staged.Value[^bytes.Length..];
                if (Sha256Digest.Compute(stagedChunk.Span) != frame.FrameDigest ||
                    !TryComputeTerminalLineDigest(stagedChunk.Span, out var terminalDigest))
                    return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Invalid historical chunk digest or frame delimiter.");

                if (chunkEnd < boundary.ByteEnd)
                {
                    ct.ThrowIfCancellationRequested();
                    pin!.Attempt = stagingAttempt;
                    keepPrefix = true;
                    return NoeResult<JournalAck?>.Success(null);
                }

                if (terminalDigest != boundary.ExpectedDigest)
                    return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Historical boundary terminal digest mismatch.");

                // The store verifies every frame, including the link to the existing tip, before
                // writing any bytes. No part of the staged chain is independently recoverable.
                bytes = staged.Value;
            }

            var preAppend = await ValidateOwnershipForPutAsync(frame.Ownership, isHistoricalRecovery, boundary, ct).ConfigureAwait(false);
            if (!preAppend.IsSuccess)
                return NoeResult<JournalAck?>.Failure(preAppend.Error);
            var (expectedEpoch, maxAllowedEpoch, owner) = preAppend.Value;

            var writer = _referenceStore is SqliteJournalReferenceStore ? _journalWriter() : null;
            async ValueTask<bool> TryCommitAsync(IReadOnlyList<JournalFrameReference> frames, CancellationToken token)
            {
                var current = await ValidateOwnershipForPutAsync(frame.Ownership, isHistoricalRecovery, boundary, token).ConfigureAwait(false);
                if (!current.IsSuccess || current.Value.AckOwnership != owner)
                    return false;

                if (writer is not null)
                    return await SqliteOwnershipFence.TryCommitAsync(writer, owner, frame.Generation, frames,
                        _options.RequireAuthoritativeOwnership, _timeProvider, token).ConfigureAwait(false);

                await _referenceStore.CommitFramesAsync(threadId, frame.Generation, frames, token).ConfigureAwait(false);
                return true;
            }

            if (_referenceStore is SqliteJournalReferenceStore && writer is null)
                return NoeResult<JournalAck?>.Failure(NoeErrorCode.AuthorityUnavailable, "SQLite journal replication requires its write executor.");

            var appendResult = await _journalStore.AppendVerifiedFramesAsync(
                threadId, frame.Generation, boundary is null ? frame.Offset : committedEnd, bytes,
                expectedChunkDigest: boundary is null ? frame.FrameDigest : null,
                expectedEpoch, maxAllowedEpoch, TryCommitAsync, ct).ConfigureAwait(false);

            return NoeResult<JournalAck?>.Success(new JournalAck(
                owner, frame.Generation, appendResult.Reference.ByteEnd, appendResult.Reference.Sha256, _localPeerId));
        }
        catch (JournalVerificationException ex)
        {
            var code = ex.Reason == JournalQuarantineReason.EpochMismatch
                ? NoeErrorCode.StaleEpoch
                : NoeErrorCode.ValidationFailed;
            return NoeResult<JournalAck?>.Failure(code, ex.Message);
        }
        catch (InvalidDataException)
        {
            return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, "Journal recovery metadata is invalid.");
        }
        catch (Exception ex) when (ex is ArgumentException or UnauthorizedAccessException)
        {
            return NoeResult<JournalAck?>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }
        catch (InvalidOperationException ex)
        {
            return NoeResult<JournalAck?>.Failure(NoeErrorCode.Conflict, ex.Message);
        }
        finally
        {
            if (pin is not null)
                _history.Release(pin, keepPrefix);
            threadGate.Release();
        }
    }

    private static bool HasOversizedLine(ReadOnlySpan<byte> bytes)
    {
        const int limit = JournalStorageOptions.DefaultMaxFrameLineBytes;
        while (bytes.Length > limit)
        {
            int newline = bytes[..limit].IndexOf((byte)'\n');
            if (newline < 0)
                return true;
            bytes = bytes[(newline + 1)..];
        }
        return false;
    }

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

        if (claimed.ThreadId != authoritative.ThreadId)
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                NoeErrorCode.AuthorityUnavailable, "Ownership resolver returned a different thread.");

        if (claimed.OwnerEpoch > authoritative.OwnerEpoch)
        {
            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Failure(
                NoeErrorCode.StaleEpoch,
                $"Incoming owner epoch {claimed.OwnerEpoch.Value} exceeds local authoritative epoch {authoritative.OwnerEpoch.Value} for thread '{claimed.ThreadId.Value}'.");
        }

        if (!isHistoricalRecovery || claimed.OwnerEpoch == authoritative.OwnerEpoch)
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

            return NoeResult<(OwnerEpoch?, OwnerEpoch, ThreadOwnership)>.Success(
                (isHistoricalRecovery ? null : authoritative.OwnerEpoch, boundary.MaxHistoricalEpoch, authoritative));
        }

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

        long maxBytes = Math.Min(_options.MaxAttachmentBytes, JournalStorageOptions.DefaultAttachmentMaxBytes);
        if (manifest.ByteLength > maxBytes)
        {
            return NoeResult<AttachmentManifest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Attachment size {manifest.ByteLength} exceeds maximum {maxBytes} bytes.");
        }

        try
        {
            var integrity = await _casStore.VerifyIntegrityAsync(manifest.Sha256, ct).ConfigureAwait(false);
            if (integrity.IsValid)
            {
                await using var verifying = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength);
                await verifying.CopyToAsync(Stream.Null, ct).ConfigureAwait(false);
            }
            else if (!integrity.Exists && content.CanSeek)
            {
                // Seekable inputs can be replayed if StageAsync discarded its copy in a race.
                long start = content.Position;
                await using var verifying = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength);
                var staged = await _casStore.StageAsync(verifying, maxBytes, ct).ConfigureAwait(false);
                if (!staged.Deduplicated || await HasValidAttachmentAsync(manifest.Sha256, ct).ConfigureAwait(false))
                    return NoeResult<AttachmentManifest>.Success(manifest);

                content.Position = start;
                await PublishVerifiedCopyAsync(manifest, content, stage: false, ct).ConfigureAwait(false);
            }
            else
            {
                // A non-seekable input needs a private replay copy until the CAS winner is known.
                await PublishVerifiedCopyAsync(manifest, content, stage: !integrity.Exists, ct).ConfigureAwait(false);
            }

            if (!await HasValidAttachmentAsync(manifest.Sha256, ct).ConfigureAwait(false))
                return NoeResult<AttachmentManifest>.Failure(NoeErrorCode.ValidationFailed, "Published attachment failed verification.");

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

    private async ValueTask PublishVerifiedCopyAsync(AttachmentManifest manifest, Stream content, bool stage, CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(_casStore.GetObjectPath(manifest.Sha256))!;
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.None,
            Options = FileOptions.Asynchronous | FileOptions.SequentialScan
        };
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(directory);
        }
        else
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }

        var tempPath = Path.Combine(directory, $".{manifest.Sha256.Value}.{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var verifying = new DigestVerifyingReadStream(content, manifest.Sha256, manifest.ByteLength))
            await using (var temp = new FileStream(tempPath, options))
            {
                await verifying.CopyToAsync(temp, ct).ConfigureAwait(false);
                temp.Flush(flushToDisk: true);
            }

            if (stage)
            {
                await using var replay = File.OpenRead(tempPath);
                var staged = await _casStore.StageAsync(replay, _options.MaxAttachmentBytes, ct).ConfigureAwait(false);
                if (!staged.Deduplicated || await HasValidAttachmentAsync(manifest.Sha256, ct).ConfigureAwait(false))
                    return;
            }

            File.Move(tempPath, _casStore.GetObjectPath(manifest.Sha256), overwrite: true);
        }
        finally
        {
            File.Delete(tempPath);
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
}
