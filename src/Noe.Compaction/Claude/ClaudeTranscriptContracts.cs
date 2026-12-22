namespace Noe.Compaction.Claude;

public enum FallbackReason
{
    None,
    UnverifiedCliVersion,
    InvalidTranscript,
    NoCut,
    CutNotOnActiveChain,
    ForeignSessionInTail,
    UnplaceableOffChainEntry,
    UnansweredToolUseInTail,
    ToolResultWithoutCall,
    SettledCursorNotFound,
    NotAnUnusedCompaction,
    WriterNotExited,
    FileChanged,
    UnsafePath,
    AdoptionConflict,
    StorageFailure
}

public sealed record ClaudeResult<T>(T? Value, FallbackReason Reason)
{
    public bool IsSuccess => Reason == FallbackReason.None;
}

internal sealed class TranscriptFailure(FallbackReason reason) : Exception
{
    public FallbackReason Reason { get; } = reason;

    public static void Require(bool condition, FallbackReason reason = FallbackReason.InvalidTranscript)
    {
        if (!condition)
            throw new TranscriptFailure(reason);
    }
}

internal enum UserContentKind : byte
{
    Other,
    CompactCommandLocal,
    CompactCommandNonLocal,
    LocalCommandCaveat,
    LocalCommandStdout
}
