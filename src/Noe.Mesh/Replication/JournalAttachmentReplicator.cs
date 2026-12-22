using System.Buffers;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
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
public sealed partial class JournalAttachmentReplicator : IJournalReplicator, IDisposable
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
    private int _disposed;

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

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        _history.Dispose();
    }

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
            SetExpectedGeneration(threadId, generation);
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Removes a previously pinned expected <see cref="JournalGeneration"/> and any idle historical pin for <paramref name="threadId"/>.
    /// </summary>
    public bool UnregisterExpectedGeneration(ThreadId threadId)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId.Value);

        var gate = GetThreadGate(threadId);
        gate.Wait();
        try
        {
            if (_history.Take(threadId) is { } pin)
                _history.Release(pin, keepPrefix: false, keepPin: false);

            return _expectedGenerations.TryRemove(threadId, out _);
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

    private SemaphoreSlim GetThreadGate(ThreadId threadId) =>
        _threadGates[(uint)threadId.GetHashCode() % (uint)_threadGates.Length];

    private bool TryGetExpectedGeneration(ThreadId threadId, out JournalGeneration generation) =>
        _expectedGenerations.TryGetValue(threadId, out generation);

    private void SetExpectedGeneration(ThreadId threadId, JournalGeneration generation) =>
        _expectedGenerations[threadId] = generation;
}
