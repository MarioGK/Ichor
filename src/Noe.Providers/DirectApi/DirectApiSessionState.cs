using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Providers.DirectApi;

/// <summary>Role of a message in a Direct API session conversation.</summary>
public enum DirectApiRole
{
    System,
    Developer,
    User,
    Assistant,
    Tool,
}

/// <summary>A tool call issued by the assistant.</summary>
public sealed record DirectApiToolCall(string Id, string Name, string ArgumentsJson);

/// <summary>One message in a Direct API session conversation.</summary>
public sealed record DirectApiMessage(
    DirectApiRole Role,
    string? Content,
    string? ReasoningContent = null,
    string? ToolCallId = null,
    IReadOnlyList<DirectApiToolCall>? ToolCalls = null);

/// <summary>JSON-Schema function tool definition sent on Direct API requests.</summary>
public sealed record DirectApiToolDefinition(
    string Name,
    string? Description,
    string ParametersJson);

/// <summary>A recorded handoff checkpoint applied when switching providers without an LLM call.</summary>
public sealed record DirectApiHandoffCheckpoint(
    string CheckpointId,
    string Summary,
    string? FromProvider,
    DateTimeOffset CreatedAt);

/// <summary>Rate-limit metadata parsed from HTTP response headers.</summary>
public sealed record DirectApiRateLimitInfo(
    TimeSpan? RetryAfter,
    DateTimeOffset? ResetAt,
    int? LimitRequests,
    int? RemainingRequests,
    long? LimitTokens,
    long? RemainingTokens,
    string? RequestId);

/// <summary>Mutable, lock-guarded state of one live Direct API session.</summary>
public sealed class DirectApiSessionState
{
    private readonly Lock _gate = new();
    private readonly List<DirectApiMessage> _messages = [];
    private readonly List<DirectApiToolDefinition> _tools = [];
    private ProviderSession _session;
    private long _cursor;
    private long _lastInputTokens;
    private string? _lastResponseId;
    private bool _telemetryReset;
    private CancellationTokenSource? _activeTurnCts;
    private bool _activeTurnInterrupted;
    private DirectApiHandoffCheckpoint? _activeCheckpoint;

    public DirectApiSessionState(ProviderSession session)
    {
        _session = session ?? throw new ArgumentNullException(nameof(session));
    }

    public ProviderSession Session
    {
        get { lock (_gate) return _session; }
    }

    internal bool TryUpgradeOwnerSession(ProviderSession candidate, out ProviderSession currentSession)
    {
        ArgumentNullException.ThrowIfNull(candidate);
        lock (_gate)
        {
            currentSession = _session;
            if (_session.ThreadId != candidate.ThreadId || candidate.OwnerEpoch < _session.OwnerEpoch)
            {
                return false;
            }

            if (candidate.OwnerEpoch > _session.OwnerEpoch)
            {
                _session = candidate;
                currentSession = candidate;
            }

            return true;
        }
    }

    public long Cursor
    {
        get { lock (_gate) return _cursor; }
    }

    public long LastInputTokens
    {
        get { lock (_gate) return _lastInputTokens; }
    }

    public string? LastResponseId
    {
        get { lock (_gate) return _lastResponseId; }
    }

    public bool TelemetryReset
    {
        get { lock (_gate) return _telemetryReset; }
    }

    public DirectApiHandoffCheckpoint? ActiveCheckpoint
    {
        get { lock (_gate) return _activeCheckpoint; }
    }

    public void AddMessage(DirectApiMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        lock (_gate)
        {
            _messages.Add(message);
            _cursor++;
        }
    }

    public void SetTools(IEnumerable<DirectApiToolDefinition> tools)
    {
        ArgumentNullException.ThrowIfNull(tools);
        lock (_gate)
        {
            _tools.Clear();
            _tools.AddRange(tools);
        }
    }

    public IReadOnlyList<DirectApiMessage> SnapshotMessages()
    {
        lock (_gate) return [.. _messages];
    }

    /// <summary>Atomically snapshots the messages together with the cursor they correspond to.</summary>
    public IReadOnlyList<DirectApiMessage> SnapshotMessages(out long cursor)
    {
        lock (_gate)
        {
            cursor = _cursor;
            return [.. _messages];
        }
    }

    public IReadOnlyList<DirectApiToolDefinition> SnapshotTools()
    {
        lock (_gate) return [.. _tools];
    }

    public void RecordUsage(long inputTokens, string? responseId = null)
    {
        lock (_gate)
        {
            _lastInputTokens = inputTokens;
            _telemetryReset = false;
            if (!string.IsNullOrWhiteSpace(responseId))
            {
                _lastResponseId = responseId;
            }
        }
    }

    /// <summary>Replaces the conversation with a handoff checkpoint summary and invalidates prior provider telemetry.</summary>
    public void ApplyHandoffCheckpoint(DirectApiHandoffCheckpoint checkpoint)
    {
        ArgumentNullException.ThrowIfNull(checkpoint);
        lock (_gate)
        {
            _activeCheckpoint = checkpoint;
            _messages.Clear();
            _messages.Add(new DirectApiMessage(
                DirectApiRole.System,
                $"Handoff checkpoint {checkpoint.CheckpointId}: {checkpoint.Summary}"));
            _lastInputTokens = 0;
            _lastResponseId = null;
            _telemetryReset = true;
            _cursor++;
        }
    }

    /// <summary>Applies a compacted message list and records the resulting cursor.</summary>
    public void ReplaceMessages(IEnumerable<DirectApiMessage> messages, long? newEstimatedTokens = null)
    {
        ArgumentNullException.ThrowIfNull(messages);
        lock (_gate)
        {
            _messages.Clear();
            _messages.AddRange(messages);
            if (newEstimatedTokens is { } tokens)
            {
                _lastInputTokens = tokens;
            }
            _cursor++;
        }
    }

    /// <summary>
    /// Compare-and-swap form of <see cref="ReplaceMessages"/>. Under the state lock, fails (writing nothing) when the
    /// cursor moved past <paramref name="expectedCursor"/> (a steer, user or assistant message landed), when
    /// <paramref name="expectedOwner"/> is given and the owner (thread, epoch, generation) changed, or when
    /// <paramref name="rewrite"/> declines by returning null. Otherwise <paramref name="rewrite"/> receives the exact
    /// messages the cursor names, its result replaces them and the cursor advances. <paramref name="rewrite"/> runs under
    /// the lock: it must be fast and must not call back into this state.
    /// </summary>
    public bool TryReplaceMessages(
        long expectedCursor,
        Func<IReadOnlyList<DirectApiMessage>, IEnumerable<DirectApiMessage>?> rewrite,
        long? newEstimatedTokens = null,
        ProviderSession? expectedOwner = null)
    {
        ArgumentNullException.ThrowIfNull(rewrite);
        lock (_gate)
        {
            if (_cursor != expectedCursor || (expectedOwner is not null && _session != expectedOwner))
            {
                return false;
            }

            if (rewrite([.. _messages]) is not { } replacement)
            {
                return false;
            }

            List<DirectApiMessage> next = [.. replacement];
            if (next.Any(static m => m is null))
            {
                throw new ArgumentException("Rewritten conversation must not contain null messages.", nameof(rewrite));
            }

            _messages.Clear();
            _messages.AddRange(next);
            if (newEstimatedTokens is { } tokens)
            {
                _lastInputTokens = tokens;
            }
            _cursor++;
            return true;
        }
    }

    /// <summary>Clones the session state up to <paramref name="atCursor"/> (inclusive) for <c>ForkAsync</c>.</summary>
    public DirectApiSessionState CloneForFork(ProviderSession forkedSession, long? atCursor)
    {
        var clone = new DirectApiSessionState(forkedSession);
        lock (_gate)
        {
            var take = atCursor is { } c ? (int)Math.Clamp(c, 0, _messages.Count) : _messages.Count;
            clone._messages.AddRange(_messages.Take(take));
            clone._tools.AddRange(_tools);
            clone._cursor = take;
            clone._lastInputTokens = _lastInputTokens;
            clone._activeCheckpoint = _activeCheckpoint;
        }
        return clone;
    }

    internal (CancellationTokenSource LinkedCts, Action Clear) BeginTurn(CancellationToken callerCt)
    {
        lock (_gate)
        {
            _activeTurnInterrupted = false;
            var cts = CancellationTokenSource.CreateLinkedTokenSource(callerCt);
            _activeTurnCts = cts;
            return (cts, () =>
            {
                lock (_gate)
                {
                    if (ReferenceEquals(_activeTurnCts, cts))
                    {
                        _activeTurnCts = null;
                    }
                }
            });
        }
    }

    internal bool WasActiveTurnInterrupted()
    {
        lock (_gate) return _activeTurnInterrupted;
    }

    internal void InterruptActiveTurn()
    {
        CancellationTokenSource? cts;
        lock (_gate)
        {
            _activeTurnInterrupted = true;
            cts = _activeTurnCts;
        }

        if (cts is not null)
        {
            try
            {
                cts.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Turn completed concurrently.
            }
        }
    }
}
