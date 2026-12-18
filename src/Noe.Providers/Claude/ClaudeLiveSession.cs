using Noe.Contracts.Providers;
using Noe.Providers.Claude.Protocol;

namespace Noe.Providers.Claude;

/// <summary>Mutable state of one open Claude session: its connection, turn gate, cursor, cache warmth and observed CLI facts.</summary>
internal sealed class ClaudeLiveSession : IAsyncDisposable
{
    private readonly Lock _lock = new();
    private ClaudeStreamConnection? _connection;
    private string _nativeSessionId;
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

    public ClaudeLiveSession(ProviderSession session, OpenSessionRequest openRequest, bool resumed, ClaudeCachePolicy cache,
        long? contextWindowTokens)
    {
        Session = session;
        OpenRequest = openRequest;
        _nativeSessionId = session.NativeSessionId.Value;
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

    public string NativeSessionId
    {
        get { lock (_lock) return _nativeSessionId; }
    }

    /// <summary>True once the CLI wrote (or was resumed from) a transcript, so a relaunch must use <c>--resume</c>.</summary>
    public bool HasTranscript => Volatile.Read(ref _hasTranscript) != 0;

    public bool IsTurnActive => Volatile.Read(ref _turnActive) != 0;
    public bool IsCompacting => Volatile.Read(ref _compacting) != 0;
    public bool IsRetired => Volatile.Read(ref _retired) != 0;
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

    public void SetConnection(ClaudeStreamConnection? connection)
    {
        lock (_lock)
            _connection = connection;
    }

    public ClaudeStreamConnection? TakeConnection()
    {
        lock (_lock)
        {
            var connection = _connection;
            _connection = null;
            return connection;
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

    public void Retire() => Volatile.Write(ref _retired, 1);

    public void ObserveSessionId(string? sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            return;
        Volatile.Write(ref _hasTranscript, 1);
        lock (_lock)
            _nativeSessionId = sessionId;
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

    public async Task CloseConnectionAsync()
    {
        if (TakeConnection() is { } connection)
            await connection.DisposeAsync().ConfigureAwait(false);
    }

    // The gate is not disposed: a turn that is still unwinding must be able to release it.
    public ValueTask DisposeAsync() => new(CloseConnectionAsync());
}
