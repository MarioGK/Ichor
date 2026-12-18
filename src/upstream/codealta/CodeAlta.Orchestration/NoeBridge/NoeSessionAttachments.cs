// NOE: C08b. Reuse the existing owner's catalog reservation, attachment policy and actor-side idle check.
using CodeAlta.Agent;
using CodeAlta.Orchestration.NoeBridge;
using static CodeAlta.Orchestration.NoeBridge.NoeSessionCommandStatus;

namespace CodeAlta.Orchestration.Runtime;

public sealed partial class OwnedSessionCommandService
{
    internal Task<NoeSessionCommandResult> ChangeNoeAttachmentAsync(NoeSessionCommandEnvelope command)
    {
        lock (_gate)
        {
            if (_closed || _retained) return Task.FromResult(command.Result(Failed, "closed"));
            if (IsSessionHeld(command.SessionId) || Asks.List(command.SessionId).Head is not null)
                return Task.FromResult(command.Result(Busy, "session_busy"));

            // Shutdown drains this reservation. Sends and controls of other sessions can proceed.
            return ReserveCatalogWork(ChangeAsync, exception => NoeOwnedSessionBridge.Failure(command, exception),
                static result => result.Status.ToString(), retiringSessionId: command.SessionId);
        }

        async Task<NoeSessionCommandResult> ChangeAsync()
        {
            await Task.Yield(); // Leave the command gate before catalog or provider work.
            var id = command.SessionId;
            if (command.Command is NoeSessionCommand.Start start)
            {
                if (!SessionRuntimeService.TryNormalizeSessionId(id, out _)) return command.Result(Failed, "invalid_session_id");
                if (SelectionProvider?.Invoke(new ModelProviderId(start.ProviderKey)) is not { IsEnabled: true } provider)
                    return command.Result(NotFound, "provider_unavailable");
                var project = start.ProjectId is null ? null : await _projects.GetByIdAsync(start.ProjectId).ConfigureAwait(false);
                if (start.ProjectId is not null && project is not { Archived: false }) return command.Result(NotFound, "project_unavailable");
                await CreateDraftSessionAsync(project, provider, start.Title, createdBy: null, worktreeDirectory: null,
                    spaceId: null, permissionMode: null, sessionId: id).ConfigureAwait(false);
                return command.Result(Accepted);
            }

            var state = await _runtime.GetCurrentStateAsync(id).ConfigureAwait(false);
            if (state.CoordinatorTransitionInProgress || state.Entry?.IsRetiring == true)
                return command.Result(Busy, "transition_pending");
            if (command.Command is NoeSessionCommand.Close)
            {
                if (state.Entry is null) return command.Result(NotFound, "not_attached");
                return await _runtime.CloseNoeSessionAsync(id).ConfigureAwait(false)
                    ? command.Result(Accepted) : command.Result(Busy, "session_busy");
            }

            if (state.Entry is not { IsTerminated: false })
            {
                var session = await _runtime.ResolveOwnedSessionAsync(id, CancellationToken.None).ConfigureAwait(false);
                if (session is null) return command.Result(NotFound, "session_missing");
                await AttachResolvedAsync(session).ConfigureAwait(false);
            }
            return command.Result(Accepted);
        }
    }
}

public sealed partial class SessionRuntimeService
{
    internal NoeSessionEvents EnableNoeEvents() => _events.NoeEvents = new(_runtimeInstanceId);

    internal async Task<bool> CloseNoeSessionAsync(string sessionId)
    {
        if (!await AdmitAsync(() => DetachOwnedBodyAsync(sessionId, onlyIfIdle: true), CancellationToken.None).ConfigureAwait(false))
            return false;
        _events.NoeEvents?.Complete(sessionId);
        return true;
    }
}
