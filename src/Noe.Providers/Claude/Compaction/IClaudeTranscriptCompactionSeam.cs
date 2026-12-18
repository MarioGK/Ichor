using Noe.Primitives;

namespace Noe.Providers.Claude.Compaction;

/// <summary>Result of a seam operation. A failed result carries the bridge's fallback reason and must never be adopted.</summary>
public sealed record ClaudeSeamResult<T>(T? Value, string? FailureReason) where T : class
{
    public bool IsSuccess => FailureReason is null && Value is not null;

    public static ClaudeSeamResult<T> Ok(T value) => new(value ?? throw new ArgumentNullException(nameof(value)), null);

    public static ClaudeSeamResult<T> Fail(string reason)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        return new(null, reason);
    }
}

/// <summary>A zero-LLM fork of the source transcript up to its cut point (mirrors <c>ClaudeFork</c>).</summary>
public sealed record ClaudeTranscriptFork(
    Guid CopySessionId,
    Guid SourceSessionId,
    string CliVersion,
    Guid CutPoint,
    Sha256Digest SourceDigest,
    Sha256Digest ForkDigest);

/// <summary>The rows that will be spliced after the compacted copy's head (mirrors <c>ClaudeTail</c>).</summary>
public sealed record ClaudeTranscriptTail(IReadOnlyList<Guid> TailSourceUuids, Guid CopyHeadUuid);

/// <summary>
/// A staged, not yet committed, splice (mirrors <c>ClaudeStagedCopy</c> / <c>ClaudeAdoptionIntent</c>).
/// <see cref="IntentId"/> equals the fork's <see cref="ClaudeTranscriptFork.CopySessionId"/>: one copy, one adoption attempt.
/// </summary>
public sealed record ClaudeTranscriptStaged(
    Guid IntentId,
    string SplicedPath,
    Guid SettledCursor,
    Sha256Digest SourceDigest,
    Sha256Digest CopyDigest,
    Sha256Digest SplicedDigest,
    ClaudeTranscriptTail Tail);

/// <summary>
/// A committed splice: the thread's native transcript pointer durably names the spliced transcript.
/// <see cref="IntentId"/> equals the staged intent's ID, which is the copy session ID.
/// </summary>
public sealed record ClaudeTranscriptCommitted(Guid IntentId, string CommittedPath);

/// <summary>
/// Narrow seam onto <c>Noe.Compaction.Claude.ClaudeCompactionBridge</c>, which lives in a project that references this
/// one. Transcript operations only: the provider runs <c>/compact</c> on the fork and owns process shutdown.
/// <para>
/// Contract: <see cref="VerifiedCliVersions"/> is the bridge's exact-version allowlist (plan §14.2 R0). Every operation
/// fails closed for a version outside it, for any unknown transcript schema and for any file that changed underneath
/// it. Implementations must not throw for those cases; they return <see cref="ClaudeSeamResult{T}.Fail"/>.
/// </para>
/// </summary>
public interface IClaudeTranscriptCompactionSeam
{
    /// <summary>Exact CLI versions whose transcripts the bridge has verified. Empty means no version is spliced.</summary>
    IReadOnlyCollection<string> VerifiedCliVersions { get; }

    /// <summary>Writes the fork (copy) of <paramref name="sourceSessionId"/> up to its cut point.</summary>
    ClaudeSeamResult<ClaudeTranscriptFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
        Guid sourceSessionId, Guid? copySessionId);

    /// <summary>Read-only dry run of the splice against the live source.</summary>
    ClaudeSeamResult<ClaudeTranscriptTail> Preview(Guid copySessionId);

    /// <summary>
    /// Confirms both writers exited (via <paramref name="closeAndConfirmExit"/>, called with the copy then the source
    /// session ID), re-reads the settled source and stages the spliced transcript.
    /// </summary>
    Task<ClaudeSeamResult<ClaudeTranscriptStaged>> StageAsync(Guid copySessionId, Guid settledCursor,
        Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken ct);

    /// <summary>
    /// Commits a staged splice: swaps the thread's native transcript pointer from the source to the spliced transcript
    /// through the bridge's recovery for <c>IntentId == CopySessionId</c> (<paramref name="staged"/>'s
    /// <see cref="ClaudeTranscriptStaged.IntentId"/>). Success means the pointer swap is durable. A failure, a thrown
    /// exception or a cancellation leaves the commit <em>uncertain</em>: the caller must neither report the compaction
    /// as done, nor resume the source, nor assume a rollback; only the bridge's recovery for that intent decides.
    /// </summary>
    Task<ClaudeSeamResult<ClaudeTranscriptCommitted>> CommitAsync(ClaudeTranscriptStaged staged, CancellationToken ct);
}
