// NOE: C08b. All mutations enter through the same already-admitted command boundary.
using CodeAlta.Agent;
using CodeAlta.Catalog;

namespace CodeAlta.Orchestration.NoeBridge;

/// <summary>Borrowed from the host. E02b owns durable admission, replay, payload checks and epoch fencing.</summary>
public interface INoeSessionActorBridge
{
    /// <summary>
    /// Dispatch one admitted command. Cancellation after dispatch only stops the caller's wait.
    /// Accepted describes command execution. Observe run completion separately on the event stream.
    /// </summary>
    Task<NoeSessionCommandResult> SubmitAsync(NoeSessionCommandEnvelope command, CancellationToken cancellationToken = default);

    /// <summary>Read the live actor without opening a session. A detached session has no target.</summary>
    Task<NoeSessionState> GetStateAsync(string sessionId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Observe one session from first enumeration until close, host shutdown or cancellation.
    /// A slow reader that exhausts its buffer receives an exception and must resynchronize.
    /// </summary>
    IAsyncEnumerable<NoeSessionEvent> SubscribeAsync(string sessionId, CancellationToken cancellationToken = default);

    /// <summary>Read all stored resumes, including overdue rows, without restoring, claiming or removing them.</summary>
    Task<IReadOnlyList<SessionResumeRecord>> ExportPendingResumesAsync(CancellationToken cancellationToken = default);
}

/// <summary>The owner epoch is correlation data here. Only Noe can authorize it.</summary>
public sealed record NoeSessionCommandEnvelope(string CommandId, string SessionId, long OwnerEpoch, NoeSessionCommand Command)
{
    internal NoeSessionCommandResult Result(NoeSessionCommandStatus status, string? code = null, string? runId = null)
        => new(CommandId, SessionId, OwnerEpoch, status, code, runId);
}

/// <summary>Start creates the specified session. Open reattaches an existing journal. Close releases an idle attachment.</summary>
public abstract record NoeSessionCommand
{
    private NoeSessionCommand() { }

    public sealed record Start(string ProviderKey, string? ProjectId = null, string? Title = null) : NoeSessionCommand;
    public sealed record Open : NoeSessionCommand;
    public sealed record Send(string Text) : NoeSessionCommand;
    public sealed record Steer(NoeSessionTarget Target, string Text) : NoeSessionCommand;
    public sealed record Interrupt(NoeSessionTarget Target) : NoeSessionCommand;
    public sealed record Compact(NoeSessionTarget Target) : NoeSessionCommand;
    public sealed record Close : NoeSessionCommand;
}

public enum NoeSessionCommandStatus { Accepted, Busy, NotFound, Failed }

public sealed record NoeSessionCommandResult(string CommandId, string SessionId, long OwnerEpoch,
    NoeSessionCommandStatus Status, string? Code = null, string? RunId = null);

/// <summary>Use the observed attachment and run for control commands. A stale target never follows a new run.</summary>
public sealed record NoeSessionTarget(Guid RuntimeInstanceId, long AttachmentGeneration, string? RunId);

/// <summary>Live publication order across this runtime. Other sessions can advance it. No durable replay is implied.</summary>
public readonly record struct NoeSessionCursor(Guid RuntimeInstanceId, long Position);

/// <summary>The cursor is a lower bound sampled before the actor read. Subscribe first to cover concurrent publications.</summary>
public sealed record NoeSessionState(string SessionId, NoeSessionCursor Cursor, NoeSessionTarget? Target,
    bool Transitioning, bool QueueDraining, string? ProviderKey, string? ModelId);

/// <summary>Normalized live events omit raw provider payloads, callbacks, exception graphs and catalog objects.</summary>
public sealed record NoeSessionEvent(NoeSessionCursor Cursor, string SessionId, DateTimeOffset Timestamp,
    string Kind, string? RunId = null, string? Text = null, string? ItemId = null, string? Detail = null,
    AgentOperationUsageSnapshot? Usage = null);
