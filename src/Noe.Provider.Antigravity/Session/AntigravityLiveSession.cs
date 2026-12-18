using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Threading.Channels;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Antigravity.Mcp;
using Noe.Provider.Antigravity.Protocol;

namespace Noe.Provider.Antigravity.Session;

/// <summary>Items a running turn consumes, in wire order.</summary>
internal abstract record TurnItem
{
    public sealed record Update(JsonElement Payload) : TurnItem;

    public sealed record PromptDone(long RequestId, AcpResponse Response) : TurnItem;

    public sealed record ConnectionLost(Exception? Fault) : TurnItem;

    /// <summary>Wakes the turn loop so it re-evaluates completion (for example after a failed steer send).</summary>
    public sealed record Recheck : TurnItem;
}

/// <summary>
/// One running turn. Owns the channel the read loop routes updates into, the initial <c>session/prompt</c> id and the
/// number of prompts (initial plus 1.5+ steers) still awaiting their response.
/// </summary>
internal sealed class AntigravityActiveTurn(RunId runId, OwnerEpoch ownerEpoch)
{
    private readonly Channel<TurnItem> _channel = Channel.CreateUnbounded<TurnItem>(new UnboundedChannelOptions { SingleReader = true });
    private int _outstandingPrompts;

    public RunId RunId { get; } = runId;

    public OwnerEpoch OwnerEpoch { get; } = ownerEpoch;

    public long InitialPromptId { get; set; } = -1;

    public ChannelReader<TurnItem> Reader => _channel.Reader;

    public int OutstandingPrompts => Volatile.Read(ref _outstandingPrompts);

    public void ReservePrompt() => Interlocked.Increment(ref _outstandingPrompts);

    public void ReleaseReservation()
    {
        Interlocked.Decrement(ref _outstandingPrompts);
        _channel.Writer.TryWrite(new TurnItem.Recheck());
    }

    public void MarkPromptAnswered() => Interlocked.Decrement(ref _outstandingPrompts);

    public void OnPromptResponse(long requestId, AcpResponse response) =>
        _channel.Writer.TryWrite(new TurnItem.PromptDone(requestId, response));

    public bool TryWrite(TurnItem item) => _channel.Writer.TryWrite(item);

    public void Complete() => _channel.Writer.TryComplete();
}

/// <summary>A native ACP session multiplexed over the instance connection, fenced by <c>(ThreadId, OwnerEpoch)</c>.</summary>
internal sealed class AntigravityLiveSession
{
    private readonly Lock _gate = new();
    private AntigravityActiveTurn? _active;
    private ProviderSession _session;
    private CancellationTokenSource _elicitationCts = new();

    public AntigravityLiveSession(ProviderSession session, string workspaceRoot, AntigravityAcpConnection connection)
    {
        _session = session;
        WorkspaceRoot = workspaceRoot;
        Connection = connection;
    }

    public string NativeId => _session.NativeSessionId.Value;

    public string WorkspaceRoot { get; }

    public AntigravityAcpConnection Connection { get; }

    public AntigravityChildWorkTracker ChildWork { get; } = new();

    public AntigravityMcpReadinessResult? McpReadiness { get; set; }

    public ProviderSession Session
    {
        get
        {
            lock (_gate)
                return _session;
        }
    }

    public AntigravityActiveTurn? ActiveTurn
    {
        get
        {
            lock (_gate)
                return _active;
        }
    }

    public CancellationToken ElicitationToken
    {
        get
        {
            lock (_gate)
                return _elicitationCts.Token;
        }
    }

    /// <summary>Fails unless <paramref name="candidate"/> is the current owner of this session.</summary>
    public bool IsOwnedBy(ProviderSession candidate, [NotNullWhen(false)] out NoeError? error)
    {
        var current = Session;
        if (candidate.ThreadId != current.ThreadId || candidate.OwnerEpoch != current.OwnerEpoch)
        {
            error = new NoeError(
                NoeErrorCode.StaleEpoch,
                $"OwnerEpochMismatch: Antigravity session '{NativeId}' is owned by ({current.ThreadId}, epoch {current.OwnerEpoch}), not ({candidate.ThreadId}, epoch {candidate.OwnerEpoch}).");
            return false;
        }

        error = null;
        return true;
    }

    /// <summary>Moves ownership to a newer epoch; the previous handle (and any turn it runs) is fenced from then on.</summary>
    public ProviderSession AdvanceOwnerEpoch(ProviderSession current, OwnerEpoch newEpoch)
    {
        lock (_gate)
        {
            if (current.ThreadId != _session.ThreadId || current.OwnerEpoch != _session.OwnerEpoch)
                throw new AntigravityAdapterException(new NoeError(NoeErrorCode.StaleEpoch, $"OwnerEpochMismatch: cannot advance session '{NativeId}' from a stale handle."));
            if (newEpoch <= _session.OwnerEpoch)
                throw new AntigravityAdapterException(new NoeError(NoeErrorCode.StaleEpoch, $"Owner epoch must increase (current {_session.OwnerEpoch}, requested {newEpoch})."));
            _session = _session with { OwnerEpoch = newEpoch };
            return _session;
        }
    }

    public OwnerEpoch CurrentOwnerEpoch
    {
        get
        {
            lock (_gate)
                return _session.OwnerEpoch;
        }
    }

    public bool TryBeginTurn(RunId runId, OwnerEpoch epoch, out AntigravityActiveTurn turn)
    {
        lock (_gate)
        {
            if (_active is not null)
            {
                turn = _active;
                return false;
            }

            turn = new AntigravityActiveTurn(runId, epoch);
            _active = turn;
            return true;
        }
    }

    public void EndTurn(AntigravityActiveTurn turn)
    {
        lock (_gate)
        {
            if (ReferenceEquals(_active, turn))
                _active = null;
        }

        turn.Complete();
    }

    /// <summary>Routes a <c>session/update</c>: into the running turn, or (between turns) into child-work tracking only.</summary>
    public void Route(JsonElement update)
    {
        lock (_gate)
        {
            if (_active is not null && _active.TryWrite(new TurnItem.Update(update)))
                return;
        }

        if (update.TryGetProperty("sessionUpdate", out var kind) && kind.ValueEquals("tool_call_update")
            && update.TryGetProperty("toolCallId", out var id) && id.ValueKind == JsonValueKind.String)
        {
            var rawOutput = update.TryGetProperty("rawOutput", out var ro) ? ro : (JsonElement?)null;
            var status = update.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String ? st.GetString() : null;
            ChildWork.ObserveUpdate(id.GetString()!, status, rawOutput);
        }
    }

    public void OnConnectionLost(Exception? fault)
    {
        lock (_gate)
            _active?.TryWrite(new TurnItem.ConnectionLost(fault));
        CancelPendingElicitations();
    }

    /// <summary>Cancels in-flight elicitation handlers (interrupt, close, connection loss).</summary>
    public void CancelPendingElicitations()
    {
        CancellationTokenSource previous;
        lock (_gate)
        {
            previous = _elicitationCts;
            _elicitationCts = new CancellationTokenSource();
        }

        // Not disposed: a handler may still observe the token after cancellation.
        previous.Cancel();
    }
}
