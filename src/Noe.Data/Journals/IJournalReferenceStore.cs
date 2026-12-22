using System.Collections.Concurrent;
using System.Globalization;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Durable committed tip reference for a thread journal generation (§5.9).
/// </summary>
public sealed record JournalReference(
    ThreadId ThreadId,
    JournalGeneration Generation,
    long Seq,
    long ByteEnd,
    Sha256Digest Sha256);

/// <summary>
/// Per-frame metadata committed alongside a journal reference: one <c>journal_refs</c> row per frame in the migrated
/// schema (PK <c>(thread_id, generation, seq)</c>, unique <c>frame_id</c>).
/// </summary>
/// <param name="Seq">Frame sequence number (positive).</param>
/// <param name="FrameId">Frame identifier (<c>frameId</c> in the JSONL frame); unique across all journals.</param>
/// <param name="OwnerEpoch">Owner epoch that wrote the frame; <c>0</c> when unknown (tip-only commits).</param>
/// <param name="ByteEnd">Byte offset just past the frame's newline.</param>
/// <param name="FrameSha256">Chain line digest of the frame (the next frame's <c>prevSha256</c>).</param>
/// <param name="PrevSha256">The frame's <c>prevSha256</c>; null when unknown (tip-only commits).</param>
/// <param name="RecoveredOrphan">The frame was durable on disk but uncommitted, and crash recovery adopted it.</param>
public sealed record JournalFrameReference(
    long Seq,
    string FrameId,
    OwnerEpoch OwnerEpoch,
    long ByteEnd,
    Sha256Digest FrameSha256,
    Sha256Digest? PrevSha256 = null,
    bool RecoveredOrphan = false)
{
    /// <summary>Metadata of a frame that <see cref="ThreadJournalStore"/> has written and flushed to disk.</summary>
    public static JournalFrameReference FromStoredFrame(StoredJournalFrame frame, bool recoveredOrphan = false)
    {
        ArgumentNullException.ThrowIfNull(frame);
        return new JournalFrameReference(
            frame.Frame.Seq,
            frame.Frame.FrameId,
            frame.Frame.Epoch,
            frame.ByteEnd,
            frame.LineDigest,
            frame.Frame.PrevSha256,
            recoveredOrphan);
    }

    /// <summary>
    /// Deterministic <c>frame_id</c> for a reference committed without frame metadata
    /// (<see cref="IJournalReferenceStore.CommitReferenceAsync"/>): unique per <c>(thread_id, generation, seq)</c>.
    /// </summary>
    public static string TipOnlyFrameId(ThreadId threadId, JournalGeneration generation, long seq) =>
        string.Create(CultureInfo.InvariantCulture, $"journal-ref:{threadId.Value}/{generation.Value}/{seq}");

    /// <summary>Frame metadata for a tip committed without it: deterministic frame id, epoch 0, no <c>prev_sha256</c>.</summary>
    public static JournalFrameReference TipOnly(ThreadId threadId, JournalGeneration generation, long seq, long byteEnd, Sha256Digest sha256) =>
        new(seq, TipOnlyFrameId(threadId, generation, seq), new OwnerEpoch(0), byteEnd, sha256);

    /// <summary>
    /// Validates a batch: non-empty, every frame well formed, <c>seq</c> and <c>byteEnd</c> strictly increasing.
    /// Returns the batch with normalized digests.
    /// </summary>
    public static IReadOnlyList<JournalFrameReference> ValidateBatch(IReadOnlyList<JournalFrameReference> frames, string paramName = "frames")
    {
        ArgumentNullException.ThrowIfNull(frames, paramName);
        if (frames.Count == 0)
            throw new ArgumentException("At least one frame reference is required.", paramName);

        var validated = new JournalFrameReference[frames.Count];
        for (int i = 0; i < frames.Count; i++)
        {
            var frame = frames[i] ?? throw new ArgumentException($"Frame reference {i} is null.", paramName);
            if (frame.Seq <= 0)
                throw new ArgumentOutOfRangeException(paramName, frame.Seq, "Committed sequence must be positive.");
            if (frame.ByteEnd <= 0)
                throw new ArgumentOutOfRangeException(paramName, frame.ByteEnd, "Committed byteEnd must be positive.");
            if (string.IsNullOrWhiteSpace(frame.FrameId))
                throw new ArgumentException($"Frame reference {i} has no frame id.", paramName);
            if (i > 0 && (frame.Seq <= validated[i - 1].Seq || frame.ByteEnd <= validated[i - 1].ByteEnd))
                throw new ArgumentException("Frame references must have strictly increasing seq and byteEnd.", paramName);

            validated[i] = frame with
            {
                FrameSha256 = JournalPathGuard.ValidateDigest(frame.FrameSha256, paramName),
                PrevSha256 = frame.PrevSha256 is { } prev ? JournalPathGuard.ValidateDigest(prev, paramName) : null,
            };
        }

        return validated;
    }
}

/// <summary>
/// Persists durable journal references only after the underlying JSONL frames have been fsynced to disk (Astra H04).
/// </summary>
public interface IJournalReferenceStore
{
    ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default);

    /// <summary>Commits a tip without per-frame metadata.</summary>
    ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default);

    /// <summary>
    /// Commits a batch of flushed frames with their metadata; the last frame becomes the tip. Stores that keep only
    /// the tip (the default implementation) commit <c>frames[^1]</c> through <see cref="CommitReferenceAsync"/>.
    /// </summary>
    ValueTask CommitFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        CancellationToken ct = default)
    {
        var validated = JournalFrameReference.ValidateBatch(frames, nameof(frames));
        var tip = validated[^1];
        return CommitReferenceAsync(threadId, generation, tip.Seq, tip.ByteEnd, tip.FrameSha256, ct);
    }
}

/// <summary>
/// Thread-safe in-memory default <see cref="IJournalReferenceStore"/> suitable for tests and standalone wiring.
/// </summary>
public sealed class InMemoryJournalReferenceStore : IJournalReferenceStore
{
    private readonly ConcurrentDictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> _refs = new();
    private readonly Lock _gate = new();

    public ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);

        return ValueTask.FromResult(_refs.TryGetValue((threadId, generation), out var reference) ? reference : null);
    }

    public ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);
        var validatedSha = JournalPathGuard.ValidateDigest(sha256);
        if (seq <= 0)
            throw new ArgumentOutOfRangeException(nameof(seq), seq, "Committed sequence must be positive.");
        if (byteEnd <= 0)
            throw new ArgumentOutOfRangeException(nameof(byteEnd), byteEnd, "Committed byteEnd must be positive.");

        var key = (threadId, generation);
        var next = new JournalReference(threadId, generation, seq, byteEnd, validatedSha);

        lock (_gate)
        {
            if (_refs.TryGetValue(key, out var existing))
            {
                if (existing == next)
                    return ValueTask.CompletedTask;

                if (seq < existing.Seq || byteEnd < existing.ByteEnd ||
                    (seq == existing.Seq && (byteEnd != existing.ByteEnd || validatedSha != existing.Sha256)))
                {
                    throw new InvalidOperationException(
                        $"Cannot regress or conflict journal reference for {threadId.Value}/{generation.Value}: " +
                        $"existing (seq={existing.Seq}, byteEnd={existing.ByteEnd}) vs new (seq={seq}, byteEnd={byteEnd}).");
                }
            }

            _refs[key] = next;
        }

        return ValueTask.CompletedTask;
    }
}
