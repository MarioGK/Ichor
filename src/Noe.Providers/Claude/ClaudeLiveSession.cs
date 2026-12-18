using Noe.Contracts.Providers;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude;

/// <summary>Mutable state of one open Claude session: its connection, turn gate, cursor, cache warmth and observed CLI facts.</summary>
internal sealed class ClaudeLiveSession : IAsyncDisposable
{
    private readonly Lock _lock = new();
    private ClaudeStreamConnection? _connection;
    private IClaudeStreamTransport? _lastTakenTransport;
    private Task _shutdownTask = Task.CompletedTask;
    private string? _lastTranscriptUuid;
    private string? _observedCliVersion;
    private string? _observedModel;
    private long? _contextWindowTokens;
    private long _cursor;
    private long _compactionEpoch;
    private int _turnActive;
    private int _interruptRequested;
    private int _compacting;
    private int _hasTranscript;
    private int _retired;
    private int _closed;

    public ClaudeLiveSession(ProviderSession session, OpenSessionRequest openRequest, bool resumed, ClaudeCachePolicy cache,
        long? contextWindowTokens)
    {
        Session = session;
        OpenRequest = openRequest;
        _hasTranscript = resumed ? 1 : 0;
        Cache = cache;
        _contextWindowTokens = contextWindowTokens;
    }

    public ProviderSession Session { get; }
    public OpenSessionRequest OpenRequest { get; }
    public ClaudeCachePolicy Cache { get; }

    /// <summary>Serializes turns and compactions: exactly one user message is in flight at a time.</summary>
    public SemaphoreSlim TurnGate { get; } = new(1, 1);

    /// <summary>Turns abandoned before their <c>result</c>; that many results are drained before the next turn.</summary>
    public int UnsettledTurns { get; set; }

    public ClaudeStreamConnection? Connection
    {
        get { lock (_lock) return _connection; }
    }

    /// <summary>
    /// The native session ID bound at open. It never changes afterwards: the adapter's session map, the
    /// <see cref="ProviderSession"/>, the resume token and every adoption check all key on it.
    /// </summary>
    public string NativeSessionId => Session.NativeSessionId.Value;

    /// <summary>True once the CLI wrote (or was resumed from) a transcript, so a relaunch must use <c>--resume</c>.</summary>
    public bool HasTranscript => Volatile.Read(ref _hasTranscript) != 0;

    public bool IsTurnActive => Volatile.Read(ref _turnActive) != 0;
    public bool IsCompacting => Volatile.Read(ref _compacting) != 0;

    /// <summary>Set once the session was handed over (transcript adoption or a newer owner); it never takes turns again.</summary>
    public bool IsRetired => Volatile.Read(ref _retired) != 0;

    /// <summary>Set once the session was closed or disposed; no CLI process is ever attached to it again.</summary>
    public bool IsClosed => Volatile.Read(ref _closed) != 0;

    public long Cursor => Interlocked.Read(ref _cursor);
    public long CompactionEpoch => Interlocked.Read(ref _compactionEpoch);

    public string? LastTranscriptUuid
    {
        get { lock (_lock) return _lastTranscriptUuid; }
    }

    public string? ObservedCliVersion
    {
        get { lock (_lock) return _observedCliVersion; }
    }

    public string? ObservedModel
    {
        get { lock (_lock) return _observedModel; }
    }

    public long? ContextWindowTokens
    {
        get { lock (_lock) return _contextWindowTokens; }
    }

    /// <summary>
    /// Attaches a freshly started connection. Refused (false) once the session is closed or retired: the caller must
    /// dispose the connection, so no CLI process outlives the session that launched it.
    /// </summary>
    public bool TrySetConnection(ClaudeStreamConnection connection)
    {
        ArgumentNullException.ThrowIfNull(connection);
        lock (_lock)
        {
            if (_closed != 0 || _retired != 0)
                return false;
            _connection = connection;
            return true;
        }
    }

    /// <summary>
    /// Atomically removes the current connection for shutdown and records an in-flight shutdown task so concurrent
    /// callers (such as compaction adoption) wait for the shutdown to finish before reporting the source writer exited.
    /// </summary>
    public (ClaudeStreamConnection? Connection, IClaudeStreamTransport? LastTransport, Task Shutdown, TaskCompletionSource? Completion)
        TakeConnectionForShutdown()
    {
        lock (_lock)
        {
            var connection = _connection;
            if (connection is not null)
            {
                _connection = null;
                _lastTakenTransport = connection.Transport;
                var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                _shutdownTask = _shutdownTask.IsCompleted ? completion.Task : Task.WhenAll(_shutdownTask, completion.Task);
                return (connection, connection.Transport, completion.Task, completion);
            }
            return (null, _lastTakenTransport, _shutdownTask, null);
        }
    }

    public void BeginTurn()
    {
        Volatile.Write(ref _interruptRequested, 0);
        Volatile.Write(ref _turnActive, 1);
    }

    public void EndTurn()
    {
        Volatile.Write(ref _turnActive, 0);
        Volatile.Write(ref _interruptRequested, 0);
    }

    public void RequestInterrupt() => Volatile.Write(ref _interruptRequested, 1);

    public bool InterruptRequested => Volatile.Read(ref _interruptRequested) != 0;

    public void SetCompacting(bool compacting) => Volatile.Write(ref _compacting, compacting ? 1 : 0);

    /// <summary>Retires the session atomically with respect to <see cref="TrySetConnection"/>.</summary>
    public void Retire()
    {
        lock (_lock)
            Volatile.Write(ref _retired, 1);
    }

    /// <summary>
    /// Records a main-chain <c>session_id</c>. Returns false on drift (a different ID): the bound ID is kept, never
    /// overwritten, so the session map, resume token and adoption checks stay in sync. Missing IDs are ignored.
    /// </summary>
    public bool ObserveSessionId(string? sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            return true;
        if (!string.Equals(sessionId, NativeSessionId, StringComparison.Ordinal))
            return false;
        Volatile.Write(ref _hasTranscript, 1);
        return true;
    }

    public void ObserveInit(string? cliVersion, string? model)
    {
        lock (_lock)
        {
            if (!string.IsNullOrWhiteSpace(cliVersion))
                _observedCliVersion = cliVersion;
            if (!string.IsNullOrWhiteSpace(model))
                _observedModel = model;
        }
    }

    public void ObserveContextWindow(long tokens)
    {
        if (tokens <= 0)
            return;
        lock (_lock)
            _contextWindowTokens = tokens;
    }

    /// <summary>Records a main-chain transcript row; its UUID is the settled cursor used by the compaction bridge.</summary>
    public void ObserveTranscriptRow(string uuid)
    {
        Interlocked.Increment(ref _cursor);
        Volatile.Write(ref _hasTranscript, 1);
        lock (_lock)
            _lastTranscriptUuid = uuid;
    }

    /// <summary>A compaction boundary rewrote the prompt prefix: the prompt cache is cold.</summary>
    public long ObserveCompaction()
    {
        Cache.Invalidate();
        SetCompacting(false);
        return Interlocked.Increment(ref _compactionEpoch);
    }

    /// <summary>Tears down the current CLI process (or awaits an in-flight shutdown). The session stays usable: the next turn relaunches it.</summary>
    public async Task CloseConnectionAsync()
    {
        var (connection, _, shutdown, completion) = TakeConnectionForShutdown();
        if (connection is not null)
        {
            try
            {
                await connection.DisposeAsync().ConfigureAwait(false);
            }
            finally
            {
                completion!.TrySetResult();
            }
        }
        else if (!shutdown.IsCompleted)
        {
            await shutdown.ConfigureAwait(false);
        }
    }

    /// <summary>Marks the session closed without waiting for a concurrent in-flight shutdown owned by another caller.</summary>
    public void MarkClosed()
    {
        lock (_lock)
            Volatile.Write(ref _closed, 1);
    }

    /// <summary>Closes the session for good: marks it closed and tears down its CLI process in one atomic step.</summary>
    public async ValueTask DisposeAsync()
    {
        // The gate is not disposed: a turn that is still unwinding must be able to release it.
        ClaudeStreamConnection? connection;
        Task priorShutdown;
        TaskCompletionSource? completion = null;
        lock (_lock)
        {
            Volatile.Write(ref _closed, 1);
            connection = _connection;
            priorShutdown = _shutdownTask;
            if (connection is not null)
            {
                _connection = null;
                _lastTakenTransport = connection.Transport;
                completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                _shutdownTask = _shutdownTask.IsCompleted ? completion.Task : Task.WhenAll(_shutdownTask, completion.Task);
            }
        }
        if (connection is not null)
        {
            try
            {
                await connection.DisposeAsync().ConfigureAwait(false);
            }
            finally
            {
                completion!.TrySetResult();
            }
        }
        else if (!priorShutdown.IsCompleted)
        {
            await priorShutdown.ConfigureAwait(false);
        }
    }
}
