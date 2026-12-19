using System.Buffers;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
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
public sealed class JournalAttachmentReplicator : IJournalReplicator, IDisposable
{
    private readonly PeerId _localPeerId;
    private readonly ThreadJournalStore _journalStore;
    private readonly AttachmentCasStore _casStore;
    private readonly IJournalReferenceStore _referenceStore;
    private readonly JournalReplicationOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly IAuthoritativeThreadOwnershipResolver? _ownershipResolver;
    private readonly Func<ISqliteWriteExecutor?> _journalWriter;

    private readonly HistoricalStaging _history;
    private readonly ConcurrentDictionary<ThreadId, JournalGeneration> _expectedGenerations = new();
    private readonly SemaphoreSlim[] _threadGates = Enumerable.Range(0, 256).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly ConcurrentDictionary<RequestId, TaskCompletionSource<DecodedReplicationMessage>> _pendingRpcs = new();

    public JournalAttachmentReplicator(
        PeerId localPeerId,
        ThreadJournalStore journalStore,
        AttachmentCasStore casStore,
        IJournalReferenceStore referenceStore,
        JournalReplicationOptions? options = null,
        TimeProvider? timeProvider = null,
        IAuthoritativeThreadOwnershipResolver? ownershipResolver = null,
        ISqliteWriteExecutor? journalWriter = null)
        : this(localPeerId, journalStore, casStore, referenceStore, options, timeProvider, ownershipResolver, () => journalWriter)
    {
    }

    internal JournalAttachmentReplicator(
        PeerId localPeerId,
        ThreadJournalStore journalStore,
        AttachmentCasStore casStore,
        IJournalReferenceStore referenceStore,
        JournalReplicationOptions? options,
        TimeProvider? timeProvider,
        IAuthoritativeThreadOwnershipResolver? ownershipResolver,
        Func<ISqliteWriteExecutor?> journalWriter)
    {
        ArgumentException.ThrowIfNullOrEmpty(localPeerId.Value);
        _localPeerId = localPeerId;
        _journalStore = journalStore ?? throw new ArgumentNullException(nameof(journalStore));
        _casStore = casStore ?? throw new ArgumentNullException(nameof(casStore));
        _referenceStore = referenceStore ?? throw new ArgumentNullException(nameof(referenceStore));
        _options = options ?? new JournalReplicationOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _ownershipResolver = ownershipResolver;
        _journalWriter = journalWriter;

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxChunkBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxAttachmentBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxHistoricalTransferBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxHistoricalStagedBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxConcurrentHistoricalTransfers);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(_options.HistoricalStagingTtl, TimeSpan.Zero);
        _history = new HistoricalStaging(_options, _timeProvider);
    }

    public PeerId LocalPeerId => _localPeerId;

    public void Dispose() => _history.Dispose();

    /// <summary>
    /// Pins the expected active <see cref="JournalGeneration"/> for a thread on the receiver.
    /// Any chunk arriving for a different generation is rejected fail-closed.
    /// </summary>
    public void RegisterExpectedGeneration(ThreadId threadId, JournalGeneration generation)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId.Value);
        if (generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(generation), generation.Value, "Journal generation must be positive.");

        var gate = GetThreadGate(threadId);
        gate.Wait();
        try
        {
            if (_history.Take(threadId) is { } pin)
            {
                bool current = pin.Generation == generation;
                _history.Release(pin, keepPrefix: current, keepPin: current);
            }
            _expectedGenerations[threadId] = generation;
        }
        finally
        {
            gate.Release();
        }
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

        var gate = GetThreadGate(threadId);
        gate.Wait();
        try
        {
            var pin = _history.Take(threadId);
            if (pin is not null && (pin.Generation != generation || pin.Boundary != boundary))
            {
                _history.Release(pin, keepPrefix: false, keepPin: false);
                pin = null;
            }
            _history.Release(pin ?? new HistoricalStaging.Pin(threadId, generation, boundary), keepPrefix: true);
        }
        finally
        {
            gate.Release();
        }
    }

    public async ValueTask<JournalReference?> GetCommittedReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default)
    {
        if (!RequiresSqliteFence)
            return await _referenceStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);

        if (_ownershipResolver is null)
            return null;
        var owner = await _ownershipResolver.GetAuthoritativeOwnershipAsync(threadId, ct).ConfigureAwait(false);
        if (owner is null || owner.ThreadId != threadId)
            return null;
        var tip = await ReadCertifiedTipAsync(owner, generation, ct).ConfigureAwait(false);
        return tip.IsSuccess ? tip.Value : null;
    }

    private bool RequiresSqliteFence =>
        _options.RequireAuthoritativeOwnership && _referenceStore is SqliteJournalReferenceStore;

    private async ValueTask<NoeResult<JournalReference?>> ReadCertifiedTipAsync(
        ThreadOwnership owner, JournalGeneration generation, CancellationToken ct)
    {
        JournalReference? tip;
        if (RequiresSqliteFence)
        {
            if (_journalWriter() is not { } writer)
                return NoeResult<JournalReference?>.Failure(NoeErrorCode.AuthorityUnavailable, "SQLite journal replication requires its write executor.");
            var certified = await SqliteOwnershipFence.ReadTipAsync(writer, owner, generation, ct).ConfigureAwait(false);
            if (!certified.IsSuccess)
                return certified;
            tip = certified.Value;
        }
        else
        {
            tip = await _referenceStore.GetReferenceAsync(owner.ThreadId, generation, ct).ConfigureAwait(false);
        }

        // A committed reference can outlive its JSONL. Never advertise an unavailable
        // prefix as durable or as an empty journal that can be overwritten from zero.
        if (tip is { ByteEnd: > 0 } && !HasJournalPrefix(owner.ThreadId, generation, tip.ByteEnd))
            return NoeResult<JournalReference?>.Failure(NoeErrorCode.Conflict, "Committed journal bytes are unavailable.");
        return NoeResult<JournalReference?>.Success(tip);
    }

    private bool HasJournalPrefix(ThreadId threadId, JournalGeneration generation, long byteEnd)
    {
        try
        {
            var path = _journalStore.GetJournalPath(threadId, generation);
            using var handle = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            return RandomAccess.GetLength(handle) >= byteEnd;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            return false;
        }
    }

    public bool HasAttachment(Sha256Digest digest)
    {
        if (string.IsNullOrEmpty(digest.Value) || !Sha256Digest.TryParse(digest.Value, out _))
            return false;

        string path = _casStore.GetObjectPath(digest);
        if (!File.Exists(path))
            return false;

        var buffer = ArrayPool<byte>.Shared.Rent(81_920);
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

            while (true)
            {
                int read = stream.Read(buffer, 0, buffer.Length);
                if (read == 0)
                    break;
                hash.AppendData(buffer.AsSpan(0, read));
            }

            Span<byte> digestBytes = stackalloc byte[32];
            hash.GetHashAndReset(digestBytes);
            var actual = new Sha256Digest(Convert.ToHexStringLower(digestBytes));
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
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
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

            if (_expectedGenerations.TryGetValue(threadId, out var expectedGen) && frame.Generation != expectedGen)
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

    private SemaphoreSlim GetThreadGate(ThreadId threadId) =>
        _threadGates[(uint)threadId.GetHashCode() % (uint)_threadGates.Length];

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
            if (_expectedGenerations.TryGetValue(ownership.ThreadId, out var pinned) && pinned != generation)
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
        object? attempt = decoded.Kind == ReplicationMessageKind.PutChunkRequest ? new object() : null;
        ReplicationMessageKind respKind;
        ReplicationHeader respHeader;
        try
        {
            (respKind, respHeader) = await HandleRequestAsync(decoded, attempt, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (
            decoded.Kind is ReplicationMessageKind.QueryTipRequest or ReplicationMessageKind.PutChunkRequest &&
            ex is IOException or InvalidDataException or UnauthorizedAccessException or System.Data.Common.DbException
                or ArgumentException or InvalidOperationException or FormatException or OverflowException)
        {
            // Isolate storage failures to this RPC. Do not expose local paths to the peer.
            respKind = decoded.Kind == ReplicationMessageKind.QueryTipRequest
                ? ReplicationMessageKind.QueryTipResponse : ReplicationMessageKind.PutChunkResponse;
            respHeader = new ReplicationHeader(decoded.Header.CorrelationId,
                Error: new NoeError(NoeErrorCode.Conflict, "Unable to recover or access the requested journal."));
        }

        try
        {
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
        catch when (attempt is not null && respHeader.StagedByteEnd is not null)
        {
            var thread = decoded.Header.Ownership!.ThreadId;
            var gate = GetThreadGate(thread);
            await gate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            try
            {
                _history.DiscardIdlePrefix(thread, attempt);
            }
            finally
            {
                gate.Release();
            }
            throw;
        }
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

    private async ValueTask<(ReplicationMessageKind Kind, ReplicationHeader Header)> HandleRequestAsync(
        DecodedReplicationMessage message,
        object? stagingAttempt,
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

                var threadGate = GetThreadGate(ownership.ThreadId);
                await threadGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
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
                    var certified = await ReadCertifiedTipAsync(validatedOwnership, gen, ct).ConfigureAwait(false);
                    if (!certified.IsSuccess)
                        return (ReplicationMessageKind.QueryTipResponse, new ReplicationHeader(corr, Error: certified.Error));
                    var reference = certified.Value;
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
                    if (message.Header.Ownership is { } malformed)
                        _history.DiscardIdlePrefix(malformed.ThreadId);
                    return (
                        ReplicationMessageKind.PutChunkResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Malformed PutChunkRequest header.")));
                }

                var frame = new JournalChunkFrame(ownership, gen, message.Header.Offset, message.Payload, digest);
                var requested = message.Header.HistoricalBoundary;
                var result = await PutChunkCoreAsync(frame, requested is not null, requested, ct, stagingAttempt).ConfigureAwait(false);
                var response = !result.IsSuccess
                    ? new ReplicationHeader(corr, Error: result.Error)
                    : result.Value is { } ack
                        ? new ReplicationHeader(corr, Ack: ack)
                        : new ReplicationHeader(corr, StagedByteEnd: frame.Offset + frame.Bytes.Length);
                return (ReplicationMessageKind.PutChunkResponse, response);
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

                using Stream stream = MemoryMarshal.TryGetArray(message.Payload, out var segment) && segment.Array is not null
                    ? new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false)
                    : new ReadOnlyMemoryStream(message.Payload);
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

    private ValueTask<NoeResult<DecodedReplicationMessage>> SendRpcAsync(
        IPeerTransport transport,
        AuthorityTerm authorityTerm,
        ReplicationMessageKind kind,
        ReplicationHeader header,
        ReadOnlyMemory<byte> payload,
        CancellationToken ct)
    {
        var encoded = JournalReplicationCodec.Encode(kind, header, payload.Span);
        return SendEncodedRpcAsync(transport, authorityTerm, kind, header.CorrelationId, encoded, ct);
    }

    private async ValueTask<NoeResult<DecodedReplicationMessage>> SendEncodedRpcAsync(
        IPeerTransport transport,
        AuthorityTerm authorityTerm,
        ReplicationMessageKind kind,
        RequestId correlationId,
        ReadOnlyMemory<byte> encodedPayload,
        CancellationToken ct)
    {
        var tcs = new TaskCompletionSource<DecodedReplicationMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pendingRpcs[correlationId] = tcs;

        try
        {
            var envelope = new PeerEnvelope(
                Sender: transport.Remote,
                AuthorityTerm: authorityTerm,
                ConnectionGeneration: Math.Max(1, transport.ConnectionGeneration),
                Stream: PeerStream.Journals,
                Seq: 1,
                Ack: 0,
                DedupeKey: correlationId,
                Payload: encodedPayload);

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
            _pendingRpcs.TryRemove(correlationId, out _);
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

        // Probe one byte past the declared end so an oversized stream fails immediately.
        private int LimitRead(int count) => (int)Math.Min(count, _expectedLength - _bytesRead + 1);

        public override int Read(byte[] buffer, int offset, int count)
        {
            int read = _inner.Read(buffer, offset, LimitRead(count));
            ProcessRead(buffer.AsSpan(offset, read), read);
            return read;
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            int read = await _inner.ReadAsync(buffer[..LimitRead(buffer.Length)], cancellationToken).ConfigureAwait(false);
            ProcessRead(buffer.Span[..read], read);
            return read;
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        private void ProcessRead(ReadOnlySpan<byte> chunk, int read)
        {
            if (read > 0)
            {
                // The declared length is already capped by both the configured and hard limits.
                // Reject the first excess read before CopyToAsync can write it to disk.
                if (read > _expectedLength - _bytesRead)
                    throw new InvalidDataException($"Attachment exceeds declared length of {_expectedLength} bytes.");
                _hash.AppendData(chunk);
                _bytesRead += read;
                return;
            }

            if (_bytesRead != _expectedLength)
            {
                throw new InvalidDataException(
                    $"Attachment length mismatch: expected {_expectedLength} bytes, received {_bytesRead} bytes.");
            }

            Span<byte> digestBytes = stackalloc byte[32];
            _hash.GetHashAndReset(digestBytes);
            var actual = new Sha256Digest(Convert.ToHexStringLower(digestBytes));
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

    private sealed class ReadOnlyMemoryStream(ReadOnlyMemory<byte> memory) : Stream
    {
        private int _position;

        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => memory.Length;
        public override long Position
        {
            get => _position;
            set
            {
                if (value < 0 || value > memory.Length)
                    throw new ArgumentOutOfRangeException(nameof(value));
                _position = (int)value;
            }
        }

        public override int Read(byte[] buffer, int offset, int count) =>
            Read(buffer.AsSpan(offset, count));

        public override int Read(Span<byte> buffer)
        {
            int available = memory.Length - _position;
            if (available <= 0 || buffer.IsEmpty)
                return 0;

            int toCopy = Math.Min(available, buffer.Length);
            memory.Span.Slice(_position, toCopy).CopyTo(buffer);
            _position += toCopy;
            return toCopy;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            cancellationToken.IsCancellationRequested
                ? ValueTask.FromCanceled<int>(cancellationToken)
                : ValueTask.FromResult(Read(buffer.Span));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            cancellationToken.IsCancellationRequested
                ? Task.FromCanceled<int>(cancellationToken)
                : Task.FromResult(Read(buffer.AsSpan(offset, count)));

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target = origin switch
            {
                SeekOrigin.Begin => offset,
                SeekOrigin.Current => _position + offset,
                SeekOrigin.End => memory.Length + offset,
                _ => throw new ArgumentOutOfRangeException(nameof(origin))
            };
            if (target < 0 || target > memory.Length)
                throw new IOException("Attempted to seek outside the memory stream bounds.");
            _position = (int)target;
            return _position;
        }

        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
