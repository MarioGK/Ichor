using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>Optional: an <see cref="Noe.Abstractions.Queues.IEventStream"/> that can report its head sequence.</summary>
public interface INoeStreamPosition
{
    /// <summary>The highest committed <c>stream_seq</c> (0 when empty). Pages render it as their <c>rev</c>.</summary>
    long HeadSeq { get; }
}

/// <summary>Resolves the committed head of the registered event stream, or <see langword="null"/> when it is unknown.</summary>
public static class NoeStreamHeads
{
    /// <summary>
    /// The committed head, from (in order) a registered <see cref="INoeStreamPosition"/> adapter, a stream that reports
    /// its own position, or the SQLite stream engine. <see langword="null"/> means "unknown": callers must never
    /// substitute 0, which is a real position that replays everything after it.
    /// </summary>
    public static long? TryGet(Noe.Abstractions.Queues.IEventStream? events, INoeStreamPosition? position = null) =>
        position?.HeadSeq ?? events switch
        {
            INoeStreamPosition own => own.HeadSeq,
            Noe.Queues.Stream.SqliteEventStream sqlite => sqlite.HeadSeq,
            _ => null,
        };

    /// <summary><see cref="TryGet(Noe.Abstractions.Queues.IEventStream?, INoeStreamPosition?)"/> over a service provider.</summary>
    public static long? TryGet(IServiceProvider services)
    {
        ArgumentNullException.ThrowIfNull(services);
        return TryGet(
            services.GetService(typeof(Noe.Abstractions.Queues.IEventStream)) as Noe.Abstractions.Queues.IEventStream,
            services.GetService(typeof(INoeStreamPosition)) as INoeStreamPosition);
    }
}

/// <summary>
/// Small in-process state the seeded projections do not model: human takeovers, queued composer drafts, upload
/// receipts and command idempotency (<c>clientCommandId</c> / <c>Idempotency-Key</c>). Bounded; thread-safe.
/// Upload receipts are also persisted next to the attachment CAS when one is configured, so a restart or an eviction
/// from the in-memory cache never orphans an uploaded blob.
/// </summary>
public sealed class NoeDemoState(TimeProvider? timeProvider = null)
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

    private const string ReceiptDirectoryName = ".receipts";
    private const UnixFileMode OwnerOnlyFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private const UnixFileMode OwnerOnlyDirectory = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly ConcurrentDictionary<ThreadId, UserId> _takeovers = new();
    private readonly Dictionary<string, CommandEntry> _commands = new(StringComparer.Ordinal);
    private readonly Queue<string> _completed = new();
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim[] _sandboxGates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly SemaphoreSlim[] _requestGates = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private readonly Dictionary<DraftKey, Draft> _drafts = [];
    private readonly Dictionary<ReceiptKey, Attachment> _uploads = [];
    private readonly Queue<ReceiptKey> _receiptOrder = [];
    private readonly Dictionary<string, byte[]> _demoContent = new(StringComparer.Ordinal);
    private int _storedBytes;

    internal const int MaxStoredBytes = 16 * 1024 * 1024;

    internal sealed record Attachment(string Digest, string Name, long Size, string ContentType)
    {
        public string Id => "att-" + Digest[..24];
    }

    internal sealed record Draft(string Text, bool Aside, IReadOnlyList<Attachment> Attachments)
    {
        public DateTimeOffset QueuedAt { get; init; }
    }

    internal enum QueueResult { Queued, Duplicate, ThreadQuotaExceeded, WorkspaceQuotaExceeded, HostQuotaExceeded }

    private readonly record struct DraftKey(WorkspaceId Workspace, UserId User, ThreadId Thread, string Id);

    private readonly record struct ReceiptKey(WorkspaceId Workspace, UserId User, ThreadId? Thread, string Id, string Name);

    private sealed record CommandEntry(TaskCompletionSource<CommandOutcome> Outcome, string? Fingerprint);

    // A bounded stripe table prevents untrusted sandbox ids from allocating unbounded semaphores.
    internal SemaphoreSlim SandboxGate(SandboxId id) => _sandboxGates[(uint)id.GetHashCode() % _sandboxGates.Length];

    /// <summary>Serializes check-then-act transitions of one Needs-you request (striped, bounded).</summary>
    internal SemaphoreSlim RequestGate(RequestId id) => _requestGates[(uint)id.GetHashCode() % _requestGates.Length];

    // ---- in-flight demo replies (interrupt) ----------------------------------------------------------------------

    private readonly Dictionary<(WorkspaceId Workspace, ThreadId Thread), CancellationTokenSource> _replies = [];

    /// <summary>Registers a running demo reply; an earlier one on the same thread is interrupted.</summary>
    internal CancellationTokenSource BeginReply(WorkspaceId workspace, ThreadId thread, CancellationToken shutdown)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        CancellationTokenSource? previous;
        lock (_gate)
        {
            _replies.Remove((workspace, thread), out previous);
            _replies[(workspace, thread)] = cts;
        }

        CancelQuietly(previous);
        return cts;
    }

    /// <summary>Interrupts the running demo reply of a thread; <see langword="false"/> when none was running.</summary>
    internal bool InterruptReply(WorkspaceId workspace, ThreadId thread)
    {
        CancellationTokenSource? running;
        lock (_gate)
            _replies.Remove((workspace, thread), out running);
        return CancelQuietly(running);
    }

    internal void EndReply(WorkspaceId workspace, ThreadId thread, CancellationTokenSource cts)
    {
        lock (_gate)
        {
            if (_replies.TryGetValue((workspace, thread), out var current) && ReferenceEquals(current, cts))
                _replies.Remove((workspace, thread));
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

    /// <summary>Secret bindings waiting for their Needs-you answer to be retried.</summary>
    public const int MaxPendingSecretAnswers = 256;

    internal enum PendingAnswerMatch { None, Match, Mismatch }

    private sealed record PendingSecretAnswer(string Reference, long Version, byte[] Salt, byte[] ValueMac, DateTimeOffset ExpiresAt);

    private readonly Dictionary<(WorkspaceId Workspace, UserId User, RequestId Request), PendingSecretAnswer> _pendingAnswers = [];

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
        lock (_gate)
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
        lock (_gate)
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
        lock (_gate)
            _pendingAnswers.Remove((workspace, user, request));
    }

    // ---- queued drafts ------------------------------------------------------------------------------------------

    internal QueueResult TryQueue(WorkspaceId workspace, UserId user, ThreadId thread, string id, Draft draft)
    {
        DateTimeOffset now = _time.GetUtcNow();
        lock (_gate)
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
        lock (_gate)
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
        lock (_gate)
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

    /// <summary>
    /// Records an upload receipt scoped to (workspace, user, thread). With <paramref name="casRoot"/> the receipt is also
    /// written to <c>&lt;casRoot&gt;/.receipts/</c> (owner-only files, atomic replace); without it, <paramref name="bytes"/>
    /// are kept as bounded demo content.
    /// </summary>
    internal bool StoreUpload(WorkspaceId workspace, UserId user, ThreadId? thread, Attachment upload, byte[]? bytes, string? casRoot = null)
    {
        var key = new ReceiptKey(workspace, user, thread, upload.Id, upload.Name);
        lock (_gate)
        {
            if (_uploads.TryGetValue(key, out var existing))
                return existing.Digest == upload.Digest;
            if (bytes is not null && !_demoContent.ContainsKey(upload.Digest))
            {
                if (bytes.Length > MaxStoredBytes - _storedBytes || _demoContent.Count >= MaxRememberedCommands)
                    return false;
                _demoContent.Add(upload.Digest, bytes);
                _storedBytes += bytes.Length;
            }
        }

        if (casRoot is not null)
        {
            if (ReadReceipt(casRoot, key) is { } persisted)
            {
                if (persisted.Digest != upload.Digest)
                    return false;
            }
            else
            {
                WriteReceipt(casRoot, key, upload);
            }
        }

        lock (_gate)
            RememberReceiptUnsafe(key, upload);
        return true;
    }

    internal bool HasDemoContent(string digest)
    {
        lock (_gate)
            return _demoContent.ContainsKey(digest);
    }

    /// <summary>A receipt for this exact (workspace, user, thread or unthreaded, id, name), from memory or the persisted receipts.</summary>
    internal Attachment? FindUpload(WorkspaceId workspace, UserId user, ThreadId thread, string id, string name, string? casRoot = null)
    {
        ReceiptKey threaded = new(workspace, user, thread, id, name);
        ReceiptKey unthreaded = new(workspace, user, null, id, name);
        lock (_gate)
        {
            if ((_uploads.GetValueOrDefault(threaded) ?? _uploads.GetValueOrDefault(unthreaded)) is { } cached)
                return cached;
        }

        if (casRoot is null)
            return null;

        foreach (ReceiptKey key in (ReadOnlySpan<ReceiptKey>)[threaded, unthreaded])
        {
            if (ReadReceipt(casRoot, key) is { } persisted)
            {
                lock (_gate)
                    RememberReceiptUnsafe(key, persisted);
                return persisted;
            }
        }

        return null;
    }

    // Keep only recent receipts in memory. Evicting a cached receipt never deletes the persisted receipt or CAS data.
    private void RememberReceiptUnsafe(ReceiptKey key, Attachment upload)
    {
        if (_uploads.ContainsKey(key))
            return;
        if (_uploads.Count >= MaxRememberedCommands && _receiptOrder.TryDequeue(out ReceiptKey oldest))
            _uploads.Remove(oldest);
        _uploads.Add(key, upload);
        _receiptOrder.Enqueue(key);
    }

    private static string ReceiptPath(string casRoot, ReceiptKey key)
    {
        // The file name is a digest of the full scope: untrusted ids and names never become path segments.
        string scope = string.Join('\n', key.Workspace.Value, key.User.Value, key.Thread?.Value ?? string.Empty, key.Id, key.Name);
        string name = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(scope))) + ".json";
        return Path.Combine(Path.GetFullPath(casRoot), ReceiptDirectoryName, name);
    }

    private static Attachment? ReadReceipt(string casRoot, ReceiptKey key)
    {
        string path = ReceiptPath(casRoot, key);
        if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            return null;

        try
        {
            byte[] bytes = File.ReadAllBytes(path);
            if (bytes.Length > 4096)
                return null;
            using JsonDocument document = JsonDocument.Parse(bytes);
            JsonElement root = document.RootElement;
            string? Field(string name) => root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty(name, out JsonElement value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

            // The file name is only a lookup key: the stored scope must match exactly.
            string? digest = Field("digest");
            if (Field("workspace") != key.Workspace.Value || Field("user") != key.User.Value
                || Field("thread") != key.Thread?.Value || Field("id") != key.Id || Field("name") != key.Name
                || !Sha256Digest.TryParse(digest, out _)
                || !root.TryGetProperty("size", out JsonElement size) || !size.TryGetInt64(out long length) || length < 0
                || Field("contentType") is not { Length: > 0 } contentType)
                return null;
            var receipt = new Attachment(digest!, key.Name, length, contentType);
            return receipt.Id == key.Id ? receipt : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    private static void WriteReceipt(string casRoot, ReceiptKey key, Attachment upload)
    {
        string path = ReceiptPath(casRoot, key);
        string directory = Path.GetDirectoryName(path)!;
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(directory);
        }
        else
        {
            Directory.CreateDirectory(directory, OwnerOnlyDirectory);
            File.SetUnixFileMode(directory, OwnerOnlyDirectory);
        }

        string temp = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows())
                options.UnixCreateMode = OwnerOnlyFile;
            using (var stream = new FileStream(temp, options))
            {
                using (var writer = new Utf8JsonWriter(stream))
                {
                    writer.WriteStartObject();
                    writer.WriteString("workspace", key.Workspace.Value);
                    writer.WriteString("user", key.User.Value);
                    if (key.Thread is { } thread)
                        writer.WriteString("thread", thread.Value);
                    writer.WriteString("id", key.Id);
                    writer.WriteString("name", key.Name);
                    writer.WriteString("digest", upload.Digest);
                    writer.WriteNumber("size", upload.Size);
                    writer.WriteString("contentType", upload.ContentType);
                    writer.WriteEndObject();
                }

                stream.Flush(flushToDisk: true);
            }

            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp))
                File.Delete(temp);
        }
    }

    // ---- takeovers ----------------------------------------------------------------------------------------------

    public bool IsTakenOver(ThreadId threadId, out UserId holder) => _takeovers.TryGetValue(threadId, out holder);

    public void SetTakeover(ThreadId threadId, UserId user, bool takenOver)
    {
        if (takenOver)
            _takeovers[threadId] = user;
        else
            _takeovers.TryRemove(threadId, out _);
    }

    // ---- command idempotency ------------------------------------------------------------------------------------

    /// <summary>
    /// The cached outcome of an already-applied command (replayed instead of re-applied). Besides the JSON reply it keeps
    /// what a Datastar retry needs to get the same patches (refresh, navigation, signals, script) and the theme cookie.
    /// </summary>
    public sealed record CommandOutcome(int StatusCode, string? BodyJson)
    {
        public bool Refresh { get; init; }

        /// <summary>Canonical path and query of the route a Datastar reply navigates to.</summary>
        public string? NavigatePathAndQuery { get; init; }

        public string? SignalsJson { get; init; }

        public string? Script { get; init; }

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

    public bool TryGetCommand(string? clientCommandId, out CommandOutcome outcome)
    {
        lock (_gate)
        {
            if (!string.IsNullOrEmpty(clientCommandId) && _commands.TryGetValue(clientCommandId, out var entry)
                && entry.Outcome.Task.IsCompletedSuccessfully)
            {
                outcome = entry.Outcome.Task.Result;
                return true;
            }
        }

        outcome = null!;
        return false;
    }

    public void RememberCommand(string? clientCommandId, CommandOutcome outcome)
    {
        if (clientCommandId is { Length: > 0 and <= 128 } && Reserve(clientCommandId, out var entry) && entry is not null)
            Complete(clientCommandId, entry, outcome);
    }

    internal bool Reserve(string key, out TaskCompletionSource<CommandOutcome>? entry) =>
        Reserve(key, fingerprint: null, out entry) == ReserveStatus.Reserved;

    // Reserve and evict under one gate. Only completed commands enter the eviction queue.
    internal ReserveStatus Reserve(string key, string? fingerprint, out TaskCompletionSource<CommandOutcome>? entry)
    {
        lock (_gate)
        {
            if (_commands.TryGetValue(key, out var existing))
            {
                entry = existing.Outcome;
                return fingerprint is not null && existing.Fingerprint is not null
                    && !string.Equals(existing.Fingerprint, fingerprint, StringComparison.Ordinal)
                        ? ReserveStatus.Conflict
                        : ReserveStatus.Existing;
            }

            if (_commands.Count >= MaxRememberedCommands)
            {
                if (!_completed.TryDequeue(out string? oldest))
                {
                    entry = null;
                    return ReserveStatus.Full;
                }

                _commands.Remove(oldest);
            }

            entry = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _commands[key] = new CommandEntry(entry, fingerprint);
            return ReserveStatus.Reserved;
        }
    }

    /// <summary>
    /// Completes a reserved entry. A successful outcome is remembered (retries replay it); a failure releases the key so a
    /// retry runs again. Completing an entry twice keeps the first outcome.
    /// </summary>
    internal void Complete(string key, TaskCompletionSource<CommandOutcome> entry, CommandOutcome outcome)
    {
        lock (_gate)
        {
            if (!entry.TrySetResult(outcome))
                return;
            if (outcome.StatusCode is >= 200 and < 300)
                _completed.Enqueue(key);
            else if (_commands.TryGetValue(key, out var current) && ReferenceEquals(current.Outcome, entry))
                _commands.Remove(key);
        }
    }
}
