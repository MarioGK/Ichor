namespace Noe.Compaction.Adapters;

/// <summary>
/// The provider may have applied the swap but its outcome could not be confirmed (lost acknowledgement, timeout or
/// disconnect after the consuming command was sent, or a mismatched acknowledgement). Never a cancellation: K01 treats
/// it as an uncertain adoption and resolves it from the native pointer instead of rolling the intent back.
/// </summary>
public sealed class CompactionOutcomeUncertainException : Exception
{
    public CompactionOutcomeUncertainException(string message) : base(message) { }

    public CompactionOutcomeUncertainException(string message, Exception innerException) : base(message, innerException) { }
}
