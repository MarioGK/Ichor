namespace Noe.Web.Streaming;

/// <summary>
/// Bounded, thread-safe command idempotency store (<c>clientCommandId</c> / <c>Idempotency-Key</c>) with its own lock
/// so idempotency lookups never contend with drafts, uploads, or demo replies.
/// </summary>
internal sealed class CommandIdempotencyStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, CommandEntry> _commands = new(StringComparer.Ordinal);
    private readonly Queue<string> _completed = new();

    private sealed record CommandEntry(TaskCompletionSource<NoeDemoState.CommandOutcome> Outcome, string? Fingerprint);

    public bool TryGetCommand(string? clientCommandId, out NoeDemoState.CommandOutcome outcome)
    {
        lock (_gate)
        {
            if (!string.IsNullOrEmpty(clientCommandId) && _commands.TryGetValue(clientCommandId, out CommandEntry? entry)
                && entry.Outcome.Task.IsCompletedSuccessfully)
            {
                outcome = entry.Outcome.Task.Result;
                return true;
            }
        }

        outcome = null!;
        return false;
    }

    public void RememberCommand(string? clientCommandId, NoeDemoState.CommandOutcome outcome)
    {
        if (clientCommandId is { Length: > 0 and <= 128 } && Reserve(clientCommandId, out var entry) && entry is not null)
            Complete(clientCommandId, entry, outcome);
    }

    public bool Reserve(string key, out TaskCompletionSource<NoeDemoState.CommandOutcome>? entry) =>
        Reserve(key, fingerprint: null, out entry) == NoeDemoState.ReserveStatus.Reserved;

    // Reserve and evict under one gate. Only completed commands enter the eviction queue.
    public NoeDemoState.ReserveStatus Reserve(
        string key,
        string? fingerprint,
        out TaskCompletionSource<NoeDemoState.CommandOutcome>? entry)
    {
        lock (_gate)
        {
            if (_commands.TryGetValue(key, out CommandEntry? existing))
            {
                entry = existing.Outcome;
                return fingerprint is not null && existing.Fingerprint is not null
                    && !string.Equals(existing.Fingerprint, fingerprint, StringComparison.Ordinal)
                        ? NoeDemoState.ReserveStatus.Conflict
                        : NoeDemoState.ReserveStatus.Existing;
            }

            if (_commands.Count >= NoeDemoState.MaxRememberedCommands)
            {
                if (!_completed.TryDequeue(out string? oldest))
                {
                    entry = null;
                    return NoeDemoState.ReserveStatus.Full;
                }

                _commands.Remove(oldest);
            }

            entry = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _commands[key] = new CommandEntry(entry, fingerprint);
            return NoeDemoState.ReserveStatus.Reserved;
        }
    }

    /// <summary>
    /// Completes a reserved entry. A successful outcome is remembered (retries replay it); a failure releases the key so a
    /// retry runs again. Completing an entry twice keeps the first outcome.
    /// </summary>
    public void Complete(string key, TaskCompletionSource<NoeDemoState.CommandOutcome> entry, NoeDemoState.CommandOutcome outcome)
    {
        lock (_gate)
        {
            if (!entry.TrySetResult(outcome))
                return;
            if (outcome.StatusCode is >= 200 and < 300)
                _completed.Enqueue(key);
            else if (_commands.TryGetValue(key, out CommandEntry? current) && ReferenceEquals(current.Outcome, entry))
                _commands.Remove(key);
        }
    }
}
