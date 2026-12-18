// NOE: C08b. Use the existing owner and its exact-target controls. No second receipt cache or epoch authority.
using CodeAlta.Catalog;
using CodeAlta.Orchestration.Hosting;
using CodeAlta.Orchestration.Runtime;
using static CodeAlta.Orchestration.NoeBridge.NoeSessionCommandStatus;

namespace CodeAlta.Orchestration.NoeBridge;

internal sealed class NoeOwnedSessionBridge(CodeAltaHost host) : INoeSessionActorBridge
{
    private readonly NoeSessionEvents _events = host.RuntimeService.EnableNoeEvents();

    public Task<IReadOnlyList<SessionResumeRecord>> ExportPendingResumesAsync(CancellationToken cancellationToken = default)
        => NoeResumeExport.ReadAsync(host.ApplicationDatabase.DatabasePath, cancellationToken);

    public IAsyncEnumerable<NoeSessionEvent> SubscribeAsync(string sessionId, CancellationToken cancellationToken = default)
        => _events.SubscribeAsync(sessionId, cancellationToken);

    public async Task<NoeSessionState> GetStateAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        var cursor = _events.Cursor;
        var state = await host.RuntimeService.GetCurrentStateAsync(sessionId, cancellationToken).ConfigureAwait(false);
        var entry = state.Entry;
        var target = entry is { IsTerminated: false, IsRetiring: false }
            ? new NoeSessionTarget(state.RuntimeInstanceId, entry.AttachmentGeneration, entry.ActiveRunId) : null;
        return new(sessionId, cursor, target, state.CoordinatorTransitionInProgress || entry?.IsRetiring == true,
            entry?.QueueDrainInProgress == true, entry?.ProviderKey, entry?.ModelId);
    }

    public async Task<NoeSessionCommandResult> SubmitAsync(NoeSessionCommandEnvelope command, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(command);
        cancellationToken.ThrowIfCancellationRequested();
        var id = command.CommandId;
        var session = command.SessionId;
        if (string.IsNullOrWhiteSpace(id) || id != id.Trim() || id.Length > 256 || command.OwnerEpoch < 0
            || string.IsNullOrWhiteSpace(session) || session != session.Trim() || command.Command is null)
            return command.Result(Failed, "invalid_command");

        try
        {
            var owner = host.Commands;
            if (command.Command is NoeSessionCommand.Start or NoeSessionCommand.Open or NoeSessionCommand.Close)
                return await owner.ChangeNoeAttachmentAsync(command).WaitAsync(cancellationToken).ConfigureAwait(false);

            var state = await GetStateAsync(session, cancellationToken).ConfigureAwait(false);
            if (state.Transitioning) return command.Result(Busy, "transition_pending");
            if (state.Target is not { } current) return command.Result(NotFound, "not_attached");

            // The actor checks the same target again at execution, including intervening run/attachment changes.
            var runtime = current.RuntimeInstanceId;
            var generation = current.AttachmentGeneration;
            OwnedSessionCommandAdmission admission;
            switch (command.Command)
            {
                case NoeSessionCommand.Send send:
                    admission = owner.AdmitSend(new(id, session, send.Text), cancellationToken);
                    break;
                case NoeSessionCommand.Steer steer when steer.Target == current && current.RunId is { } run:
                    admission = owner.AdmitSteer(new(id, session, runtime, generation, run, steer.Text), cancellationToken);
                    break;
                case NoeSessionCommand.Interrupt interrupt when interrupt.Target == current && current.RunId is { } run:
                    admission = owner.AdmitAbortRun(new(id, session, runtime, generation, run), cancellationToken);
                    break;
                case NoeSessionCommand.Compact compact when compact.Target == current:
                    if (current.RunId is not null || state.QueueDraining) return command.Result(Busy, "compact_busy");
                    admission = owner.AdmitCompact(new(id, session, runtime, generation), cancellationToken);
                    break;
                default:
                    return command.Result(NotFound, "target_unavailable");
            }

            if (admission.Receipt is not { } receipt)
                return command.Result(admission.Kind switch
                {
                    OwnedSessionCommandAdmissionKind.Busy or OwnedSessionCommandAdmissionKind.Capacity => Busy,
                    OwnedSessionCommandAdmissionKind.UnknownTarget => NotFound,
                    _ => Failed,
                }, admission.Kind.ToString());

            var result = await receipt.Completion.WaitAsync(cancellationToken).ConfigureAwait(false);
            var status = result.Outcome == OwnedSessionCommandOutcome.Completed ? Accepted : result.Code switch
            {
                "compact_busy" or SessionRuntimeService.SessionInUseCode => Busy,
                "abort_run_not_active" or "abort_run_target_unavailable" => NotFound,
                _ => Failed,
            };
            return command.Result(status, result.Code, result.RunId?.Value);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception exception) when (exception is not OutOfMemoryException)
        {
            return Failure(command, exception);
        }
    }

    internal static NoeSessionCommandResult Failure(NoeSessionCommandEnvelope command, Exception exception)
        => exception switch
        {
            SessionInUseException or SessionLeaseUnavailableException => command.Result(Busy, "session_in_use"),
            SessionIdConflictException => command.Result(Failed, "session_exists"),
            KeyNotFoundException => command.Result(NotFound, "not_found"),
            ArgumentException => command.Result(Failed, "invalid_command"),
            ObjectDisposedException => command.Result(Failed, "closed"),
            NotSupportedException => command.Result(Failed, "CapabilityNotSupported"),
            _ => command.Result(Failed, "command_failed"),
        };
}
