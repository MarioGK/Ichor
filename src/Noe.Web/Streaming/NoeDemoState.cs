using System.Security.Cryptography;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>
/// Small in-process state the seeded projections do not model: human takeovers, queued composer drafts, upload
/// receipts and command idempotency (<c>clientCommandId</c> / <c>Idempotency-Key</c>). Bounded; thread-safe.
/// Upload receipts are also persisted next to the attachment CAS when one is configured, so a restart or an eviction
/// from the in-memory cache never orphans an uploaded blob.
/// </summary>
public sealed class NoeDemoState(TimeProvider? timeProvider = null) : IDisposable
{
    public const int MaxRememberedCommands = 4096;

    /// <summary>Queued drafts older than this are dropped (the composer keeps its own copy and can re-queue).</summary>
    public static readonly TimeSpan QueuedDraftTtl = TimeSpan.FromHours(6);

    /// <summary>Queued drafts one user may hold on one thread.</summary>
    public const int MaxQueuedDraftsPerThread = 32;

    /// <summary>Queued drafts all users may hold in one workspace.</summary>
    public const int MaxQueuedDraftsPerWorkspace = 256;

    /// <summary>Queued drafts across every workspace on this host.</summary>
    public const int MaxQueuedDrafts = 1024;

    /// <summary>Maximum thread takeovers remembered in process (oldest evicted first).</summary>
    public const int MaxTakeovers = 4096;

    /// <summary>Maximum concurrent in-flight demo replies tracked (oldest interrupted &amp; evicted first).</summary>
    public const int MaxActiveReplies = 1024;

    /// <summary>Secret bindings waiting for their Needs-you answer to be retried.</summary>
    public const int MaxPendingSecretAnswers = 256;

    internal const int MaxStoredBytes = 16 * 1024 * 1024;

    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly CommandIdempotencyStore _commands = new();
    private readonly UploadReceiptStore _uploads = new();
    private readonly SemaphoreSlim[] _sandboxGates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly SemaphoreSlim[] _requestGates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    private readonly Lock _takeoversLock = new();
    private readonly Dictionary<ThreadId, (UserId Holder, LinkedListNode<ThreadId> Node)> _takeovers = [];
    private readonly LinkedList<ThreadId> _takeoverOrder = [];

    private readonly Lock _repliesLock = new();
    private readonly Dictionary<(WorkspaceId Workspace, ThreadId Thread), (CancellationTokenSource Cts, LinkedListNode<(WorkspaceId Workspace, ThreadId Thread)> Node)> _replies = [];
    private readonly LinkedList<(WorkspaceId Workspace, ThreadId Thread)> _replyOrder = [];

    private readonly Lock _pendingAnswersLock = new();
    private readonly Dictionary<(WorkspaceId Workspace, UserId User, RequestId Request), PendingSecretAnswer> _pendingAnswers = [];

    private readonly Lock _draftsLock = new();
    private readonly Dictionary<DraftKey, Draft> _drafts = [];

    private int _disposed;

    internal sealed record Attachment(string Digest, string Name, long Size, string ContentType)
    {
        public string Id => "att-" + Digest[..24];
    }

    internal sealed record Draft(string Text, bool Aside, IReadOnlyList<Attachment> Attachments)
    {
        public DateTimeOffset QueuedAt { get; init; }
    }

    internal enum QueueResult { Queued, Duplicate, ThreadQuotaExceeded, WorkspaceQuotaExceeded, HostQuotaExceeded }

    internal enum PendingAnswerMatch { None, Match, Mismatch }

    /// <summary>
    /// The cached outcome of an already-applied command (replayed instead of re-applied). Besides the JSON reply it keeps
    /// what a retry needs to get the same outcome and theme cookie.
    /// </summary>
    public sealed record CommandOutcome(int StatusCode, string? BodyJson)
    {
        /// <summary>Theme the command selected; the <c>noe_theme</c> cookie is re-issued on replay.</summary>
        public string? ThemeCookie { get; init; }
    }

    /// <summary>The result of reserving an idempotency key.</summary>
    internal enum ReserveStatus
    {
        /// <summary>New: run the command, then <see cref="Complete"/> the entry.</summary>
        Reserved,

        /// <summary>The same request was (or is being) applied: await the entry and replay its outcome.</summary>
        Existing,

        /// <summary>The key was used for a different request (method, path, query or body): reject with 409.</summary>
        Conflict,

        /// <summary>Too many commands in flight to remember another.</summary>
        Full,
    }

    private readonly record struct DraftKey(WorkspaceId Workspace, UserId User, ThreadId Thread, string Id);

    private sealed record PendingSecretAnswer(string Reference, long Version, byte[] Salt, byte[] ValueMac, DateTimeOffset ExpiresAt);

    // A bounded stripe table prevents untrusted sandbox ids from allocating unbounded semaphores.
    internal SemaphoreSlim SandboxGate(SandboxId id) => _sandboxGates[(uint)id.GetHashCode() % _sandboxGates.Length];

    /// <summary>Serializes check-then-act transitions of one Needs-you request (striped, bounded).</summary>
    internal SemaphoreSlim RequestGate(RequestId id) => _requestGates[(uint)id.GetHashCode() % _requestGates.Length];

    // ---- in-flight demo replies (interrupt) ----------------------------------------------------------------------

    /// <summary>Registers a running demo reply; an earlier one on the same thread is interrupted.</summary>
    internal CancellationTokenSource BeginReply(WorkspaceId workspace, ThreadId thread, CancellationToken shutdown)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        CancellationTokenSource? previous = null;
        CancellationTokenSource? evicted = null;
        var key = (workspace, thread);
        lock (_repliesLock)
        {
            if (_replies.Remove(key, out var existing))
            {
                previous = existing.Cts;
                _replyOrder.Remove(existing.Node);
            }
            else if (_replies.Count >= MaxActiveReplies && _replyOrder.First is { } oldest)
            {
                _replyOrder.RemoveFirst();
                if (_replies.Remove(oldest.Value, out var dropped))
                    evicted = dropped.Cts;
            }

            LinkedListNode<(WorkspaceId Workspace, ThreadId Thread)> node = _replyOrder.AddLast(key);
            _replies[key] = (cts, node);
        }

        CancelQuietly(previous);
        CancelQuietly(evicted);
        return cts;
    }

    /// <summary>Interrupts the running demo reply of a thread; <see langword="false"/> when none was running.</summary>
    internal bool InterruptReply(WorkspaceId workspace, ThreadId thread)
    {
        CancellationTokenSource? running = null;
        lock (_repliesLock)
        {
            if (_replies.Remove((workspace, thread), out var existing))
            {
                running = existing.Cts;
                _replyOrder.Remove(existing.Node);
            }
        }

        return CancelQuietly(running);
    }

    internal void EndReply(WorkspaceId workspace, ThreadId thread, CancellationTokenSource cts)
    {
        lock (_repliesLock)
        {
            var key = (workspace, thread);
            if (_replies.TryGetValue(key, out var current) && ReferenceEquals(current.Cts, cts))
            {
                _replies.Remove(key);
                _replyOrder.Remove(current.Node);
            }
        }

        cts.Dispose();
    }

    private static bool CancelQuietly(CancellationTokenSource? cts)
    {
        if (cts is null)
            return false;
        try
        {
            cts.Cancel();
            return true;
        }
        catch (ObjectDisposedException)
        {
            return false; // the reply finished meanwhile
        }
    }

    // ---- bound but unanswered secret requests ----------------------------------------------------------------------

    /// <summary>
    /// Keeps the one-use reference of a secret that was bound to a request whose answer then failed, so a retry with the
    /// same value answers with it instead of failing on the vault's single-binding rule. The value itself is not kept:
    /// only a salted MAC to recognise the same submission.
    /// </summary>
    internal void RememberPendingAnswer(WorkspaceId workspace, UserId user, RequestId request, long version, string reference,
        ReadOnlySpan<byte> value, DateTimeOffset expiresAt)
    {
        byte[] salt = RandomNumberGenerator.GetBytes(32);
        var pending = new PendingSecretAnswer(reference, version, salt, HMACSHA256.HashData(salt, value), expiresAt);
        DateTimeOffset now = _time.GetUtcNow();
        lock (_pendingAnswersLock)
        {
            foreach (var key in _pendingAnswers.Where(p => p.Value.ExpiresAt <= now).Select(p => p.Key).ToArray())
                _pendingAnswers.Remove(key);
            if (_pendingAnswers.Count >= MaxPendingSecretAnswers)
                _pendingAnswers.Remove(_pendingAnswers.MinBy(p => p.Value.ExpiresAt).Key);
            _pendingAnswers[(workspace, user, request)] = pending;
        }
    }

    internal PendingAnswerMatch FindPendingAnswer(WorkspaceId workspace, UserId user, RequestId request, long version,
        ReadOnlySpan<byte> value, out string? reference)
    {
        reference = null;
        PendingSecretAnswer? pending;
        lock (_pendingAnswersLock)
        {
            if (!_pendingAnswers.TryGetValue((workspace, user, request), out pending))
                return PendingAnswerMatch.None;
            if (pending.ExpiresAt <= _time.GetUtcNow())
            {
                _pendingAnswers.Remove((workspace, user, request));
                return PendingAnswerMatch.None;
            }
        }

        if (pending.Version != version
            || !CryptographicOperations.FixedTimeEquals(HMACSHA256.HashData(pending.Salt, value), pending.ValueMac))
            return PendingAnswerMatch.Mismatch;
        reference = pending.Reference;
        return PendingAnswerMatch.Match;
    }

    internal void ForgetPendingAnswer(WorkspaceId workspace, UserId user, RequestId request)
    {
        lock (_pendingAnswersLock)
            _pendingAnswers.Remove((workspace, user, request));
    }

    // ---- queued drafts ------------------------------------------------------------------------------------------

    internal QueueResult TryQueue(WorkspaceId workspace, UserId user, ThreadId thread, string id, Draft draft)
    {
        DateTimeOffset now = _time.GetUtcNow();
        lock (_draftsLock)
        {
            PurgeExpiredDraftsUnsafe(now);
            var key = new DraftKey(workspace, user, thread, id);
            if (_drafts.ContainsKey(key))
                return QueueResult.Duplicate;
            if (_drafts.Count >= MaxQueuedDrafts)
                return QueueResult.HostQuotaExceeded;

            int inThread = 0, inWorkspace = 0;
            foreach (DraftKey existing in _drafts.Keys)
            {
                if (existing.Workspace != workspace)
                    continue;
                inWorkspace++;
                if (existing.User == user && existing.Thread == thread)
                    inThread++;
            }

            if (inThread >= MaxQueuedDraftsPerThread)
                return QueueResult.ThreadQuotaExceeded;
            if (inWorkspace >= MaxQueuedDraftsPerWorkspace)
                return QueueResult.WorkspaceQuotaExceeded;

            _drafts.Add(key, draft with { QueuedAt = now });
            return QueueResult.Queued;
        }
    }

    /// <summary>Removes and returns a live queued draft (an expired one is dropped and reported as missing).</summary>
    internal Draft? TakeQueued(WorkspaceId workspace, UserId user, ThreadId thread, string id)
    {
        DateTimeOffset now = _time.GetUtcNow();
        lock (_draftsLock)
        {
            if (!_drafts.Remove(new DraftKey(workspace, user, thread, id), out Draft? draft))
                return null;
            return IsExpired(draft, now) ? null : draft;
        }
    }

    /// <summary>Explicitly discards a queued draft; <see langword="false"/> when there was no live one.</summary>
    internal bool CancelQueued(WorkspaceId workspace, UserId user, ThreadId thread, string id) =>
        TakeQueued(workspace, user, thread, id) is not null;

    internal int QueuedCount(WorkspaceId workspace, UserId user, ThreadId thread)
    {
        DateTimeOffset now = _time.GetUtcNow();
        lock (_draftsLock)
        {
            PurgeExpiredDraftsUnsafe(now);
            return _drafts.Keys.Count(k => k.Workspace == workspace && k.User == user && k.Thread == thread);
        }
    }

    private static bool IsExpired(Draft draft, DateTimeOffset now) => now - draft.QueuedAt >= QueuedDraftTtl;

    private void PurgeExpiredDraftsUnsafe(DateTimeOffset now)
    {
        List<DraftKey>? expired = null;
        foreach (var (key, draft) in _drafts)
        {
            if (IsExpired(draft, now))
                (expired ??= []).Add(key);
        }

        if (expired is null)
            return;
        foreach (DraftKey key in expired)
            _drafts.Remove(key);
    }

    // ---- upload receipts ----------------------------------------------------------------------------------------

    internal bool StoreUpload(WorkspaceId workspace, UserId user, ThreadId? thread, Attachment upload, byte[]? bytes, string? casRoot = null) =>
        _uploads.StoreUpload(workspace, user, thread, upload, bytes, casRoot);

    internal bool HasDemoContent(string digest) => _uploads.HasDemoContent(digest);

    internal Attachment? FindUpload(WorkspaceId workspace, UserId user, ThreadId thread, string id, string name, string? casRoot = null) =>
        _uploads.FindUpload(workspace, user, thread, id, name, casRoot);

    // ---- takeovers ----------------------------------------------------------------------------------------------

    public bool IsTakenOver(ThreadId threadId, out UserId holder)
    {
        lock (_takeoversLock)
        {
            if (_takeovers.TryGetValue(threadId, out var entry))
            {
                holder = entry.Holder;
                return true;
            }
        }

        holder = default;
        return false;
    }

    public void SetTakeover(ThreadId threadId, UserId user, bool takenOver)
    {
        lock (_takeoversLock)
        {
            if (takenOver)
            {
                if (_takeovers.TryGetValue(threadId, out var existing))
                {
                    _takeoverOrder.Remove(existing.Node);
                    _takeoverOrder.AddLast(existing.Node);
                    _takeovers[threadId] = (user, existing.Node);
                    return;
                }

                if (_takeovers.Count >= MaxTakeovers && _takeoverOrder.First is { } oldest)
                {
                    _takeoverOrder.RemoveFirst();
                    _takeovers.Remove(oldest.Value);
                }

                LinkedListNode<ThreadId> node = _takeoverOrder.AddLast(threadId);
                _takeovers[threadId] = (user, node);
            }
            else if (_takeovers.Remove(threadId, out var removed))
            {
                _takeoverOrder.Remove(removed.Node);
            }
        }
    }

    // ---- command idempotency ------------------------------------------------------------------------------------

    public bool TryGetCommand(string? clientCommandId, out CommandOutcome outcome) =>
        _commands.TryGetCommand(clientCommandId, out outcome);

    public void RememberCommand(string? clientCommandId, CommandOutcome outcome) =>
        _commands.RememberCommand(clientCommandId, outcome);

    internal bool Reserve(string key, out TaskCompletionSource<CommandOutcome>? entry) =>
        _commands.Reserve(key, out entry);

    internal ReserveStatus Reserve(string key, string? fingerprint, out TaskCompletionSource<CommandOutcome>? entry) =>
        _commands.Reserve(key, fingerprint, out entry);

    internal void Complete(string key, TaskCompletionSource<CommandOutcome> entry, CommandOutcome outcome) =>
        _commands.Complete(key, entry, outcome);

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        CancellationTokenSource[] activeReplies;
        lock (_repliesLock)
        {
            activeReplies = [.. _replies.Values.Select(static v => v.Cts)];
            _replies.Clear();
            _replyOrder.Clear();
        }

        foreach (CancellationTokenSource cts in activeReplies)
            CancelQuietly(cts);

        foreach (SemaphoreSlim gate in _sandboxGates)
            gate.Dispose();

        foreach (SemaphoreSlim gate in _requestGates)
            gate.Dispose();
    }
}
