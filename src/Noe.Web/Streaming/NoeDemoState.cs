using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>Optional: an <see cref="Noe.Abstractions.Queues.IEventStream"/> that can report its head sequence.</summary>
public interface INoeStreamPosition
{
    /// <summary>The highest committed <c>stream_seq</c> (0 when empty). Pages render it as their <c>rev</c>.</summary>
    long HeadSeq { get; }
}

/// <summary>
/// Small in-process state the seeded projections do not model: human takeovers and command idempotency
/// (<c>clientCommandId</c> / <c>Idempotency-Key</c>). Bounded; thread-safe.
/// </summary>
public sealed class NoeDemoState
{
    public const int MaxRememberedCommands = 8192;

    private readonly ConcurrentDictionary<ThreadId, UserId> _takeovers = new();
    private readonly ConcurrentDictionary<string, CommandOutcome> _commands = new(StringComparer.Ordinal);
    private readonly ConcurrentQueue<string> _commandOrder = new();

    /// <summary>The cached outcome of an already-applied command (replayed instead of re-applied).</summary>
    public sealed record CommandOutcome(int StatusCode, string? BodyJson);

    public bool IsTakenOver(ThreadId threadId, out UserId holder) => _takeovers.TryGetValue(threadId, out holder);

    public void SetTakeover(ThreadId threadId, UserId user, bool takenOver)
    {
        if (takenOver)
            _takeovers[threadId] = user;
        else
            _takeovers.TryRemove(threadId, out _);
    }

    public bool TryGetCommand(string? clientCommandId, out CommandOutcome outcome)
    {
        if (!string.IsNullOrEmpty(clientCommandId) && _commands.TryGetValue(clientCommandId, out CommandOutcome? found))
        {
            outcome = found;
            return true;
        }

        outcome = null!;
        return false;
    }

    public void RememberCommand(string? clientCommandId, CommandOutcome outcome)
    {
        if (string.IsNullOrEmpty(clientCommandId) || clientCommandId.Length > 128)
            return;

        if (_commands.TryAdd(clientCommandId, outcome))
        {
            _commandOrder.Enqueue(clientCommandId);
            while (_commandOrder.Count > MaxRememberedCommands && _commandOrder.TryDequeue(out string? oldest))
                _commands.TryRemove(oldest, out _);
        }
    }
}
