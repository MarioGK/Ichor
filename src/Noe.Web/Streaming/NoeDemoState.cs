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
    public const int MaxRememberedCommands = 4096;

    private readonly ConcurrentDictionary<ThreadId, UserId> _takeovers = new();
    private readonly ConcurrentDictionary<string, TaskCompletionSource<CommandOutcome>> _commands = new(StringComparer.Ordinal);
    private readonly Queue<string> _completed = new();
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim[] _sandboxGates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly HashSet<RequestId> _dismissed = [];
    private readonly Dictionary<(WorkspaceId, UserId, ThreadId, string), Draft> _drafts = [];
    private readonly Dictionary<(WorkspaceId, UserId, ThreadId?, string, string), Attachment> _uploads = [];
    private readonly Queue<(WorkspaceId, UserId, ThreadId?, string, string)> _receiptOrder = [];
    private readonly Dictionary<string, byte[]> _demoContent = new(StringComparer.Ordinal);
    private int _storedBytes;

    internal const int MaxStoredBytes = 16 * 1024 * 1024;
    internal sealed record Attachment(string Digest, string Name, long Size, string ContentType)
    {
        public string Id => "att-" + Digest[..24];
    }

    internal sealed record Draft(string Text, bool Aside, IReadOnlyList<Attachment> Attachments);

    // A bounded stripe table prevents untrusted sandbox ids from allocating unbounded semaphores.
    internal SemaphoreSlim SandboxGate(SandboxId id) => _sandboxGates[(uint)id.GetHashCode() % _sandboxGates.Length];

    internal void MarkDismissed(RequestId id)
    {
        lock (_gate)
            _dismissed.Add(id);
    }

    internal bool IsDismissed(RequestId id)
    {
        lock (_gate)
            return _dismissed.Contains(id);
    }

    internal bool TryQueue(WorkspaceId workspace, UserId user, ThreadId thread, string id, Draft draft)
    {
        lock (_gate)
            return _drafts.Count < 256 && _drafts.TryAdd((workspace, user, thread, id), draft);
    }

    internal Draft? TakeQueued(WorkspaceId workspace, UserId user, ThreadId thread, string id)
    {
        lock (_gate)
            return _drafts.Remove((workspace, user, thread, id), out Draft? draft) ? draft : null;
    }

    internal bool StoreUpload(WorkspaceId workspace, UserId user, ThreadId? thread, Attachment upload, byte[]? bytes)
    {
        lock (_gate)
        {
            var key = (workspace, user, thread, upload.Id, upload.Name);
            if (_uploads.TryGetValue(key, out var existing))
                return existing.Digest == upload.Digest;
            if (bytes is not null && !_demoContent.ContainsKey(upload.Digest))
            {
                if (bytes.Length > MaxStoredBytes - _storedBytes || _demoContent.Count >= MaxRememberedCommands)
                    return false;
                _demoContent.Add(upload.Digest, bytes);
                _storedBytes += bytes.Length;
            }

            // Keep only recent upload receipts. Evicting a receipt never deletes referenced CAS data.
            if (_uploads.Count >= MaxRememberedCommands)
                _uploads.Remove(_receiptOrder.Dequeue());
            _uploads.Add(key, upload);
            _receiptOrder.Enqueue(key);
            return true;
        }
    }

    internal bool HasDemoContent(string digest)
    {
        lock (_gate)
            return _demoContent.ContainsKey(digest);
    }

    internal Attachment? FindUpload(WorkspaceId workspace, UserId user, ThreadId thread, string id, string name)
    {
        lock (_gate)
            return _uploads.GetValueOrDefault((workspace, user, thread, id, name))
                ?? _uploads.GetValueOrDefault((workspace, user, null, id, name));
    }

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
        if (!string.IsNullOrEmpty(clientCommandId) && _commands.TryGetValue(clientCommandId, out var entry)
            && entry.Task.IsCompletedSuccessfully)
        {
            outcome = entry.Task.Result;
            return true;
        }

        outcome = null!;
        return false;
    }

    public void RememberCommand(string? clientCommandId, CommandOutcome outcome)
    {
        if (clientCommandId is { Length: > 0 and <= 128 } && Reserve(clientCommandId, out var entry) && entry is not null)
            Complete(clientCommandId, entry, outcome);
    }

    // Reserve and evict under one gate. Only completed commands enter the eviction queue.
    internal bool Reserve(string key, out TaskCompletionSource<CommandOutcome>? entry)
    {
        lock (_gate)
        {
            if (_commands.TryGetValue(key, out entry))
                return false;
            if (_commands.Count >= MaxRememberedCommands)
            {
                if (!_completed.TryDequeue(out string? oldest))
                    return false;
                _commands.TryRemove(oldest, out _);
            }
            entry = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _commands[key] = entry;
            return true;
        }
    }

    internal void Complete(string key, TaskCompletionSource<CommandOutcome> entry, CommandOutcome outcome)
    {
        lock (_gate)
        {
            entry.SetResult(outcome);
            if (outcome.StatusCode is >= 200 and < 300)
                _completed.Enqueue(key);
            else
                _commands.TryRemove(key, out _);
        }
    }
}
