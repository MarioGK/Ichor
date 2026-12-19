using System.Collections.Concurrent;
using System.Text.Json;
using CodeAlta.CodexAppServer;
using CodeAlta.Orchestration.Hosting;
using CodeAlta.Orchestration.NoeBridge;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using static CodeAlta.Orchestration.NoeBridge.NoeSessionCommandStatus;

namespace Noe.CodeAlta.Bridge;

public sealed record CodeAltaPromptRequest(ThreadId ThreadId, OwnerEpoch OwnerEpoch, string Prompt,
    string? ProviderId = null, string? ModelId = null, CommandId? CommandId = null, bool Foreground = true);

/// <summary>Wire payload for admitted commands. Controls carry the target returned by GetStateAsync.</summary>
public sealed record CodeAltaCommandPayload(string? Text = null, string? Prompt = null, string? Message = null,
    string? ProviderId = null, string? ModelId = null, NoeSessionTarget? Target = null);

/// <summary>Resolve the host-owned workspace at dispatch, without accepting paths in command payloads.</summary>
public interface ICodeAltaWorkspaceResolver
{
    string? GetWorkingDirectory(ThreadId thread);
}

public sealed class CodeAltaSessionDispatcher(CodeAltaBridgeOptions options, CodeAltaRuntimeHostedService runtime,
    CodeAltaThreadSessionStore store, CodeAltaSessionEventPump pump, CodeAltaCompactionSessionSource compaction,
    ICommandAdmissionService? admission = null, ICodeAltaWorkspaceResolver? workspaces = null) : ISessionBridgeDispatcher
{
    private readonly ConcurrentDictionary<ThreadId, CommandId> _inFlight = new();
    private readonly SemaphoreSlim _projects = new(1);

    /// <summary>Admission enqueues the turn. The outbox owns dispatch and completion of the receipt.</summary>
    public async Task<AdmissionDecision> RunPromptAsync(CodeAltaPromptRequest request, CancellationToken ct = default)
    {
        if (admission is null) throw new InvalidOperationException("Register Noe command admission to submit prompts.");
        ArgumentException.ThrowIfNullOrWhiteSpace(request.Prompt);
        var payload = new CodeAltaCommandPayload(Prompt: request.Prompt, ProviderId: request.ProviderId, ModelId: request.ModelId);
        var command = ThreadCommand.Create(request.CommandId ?? CommandId.New(), request.ThreadId, request.OwnerEpoch,
            ThreadCommandKind.Turn, DeliveryMode.Queue, request.Foreground,
            JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        return await admission.AdmitAsync(command, ct);
    }

    public async Task<NoeSessionState?> GetStateAsync(ThreadId threadId, CancellationToken ct = default)
    {
        if (runtime.Current?.NoeBridge is not { } bridge || await store.GetAsync(threadId, ct) is not { } row) return null;
        return await bridge.GetStateAsync(row.SessionId, ct);
    }

    public async Task<IReadOnlyList<UpstreamResumeRecord>> ExportPendingResumesAsync(CancellationToken ct)
    {
        var host = await runtime.GetHostAsync(ct);
        var resumes = await host.NoeBridge!.ExportPendingResumesAsync(ct);
        // The importer uses SessionId as the Noe ownership/ordering key. Never admit a journal under another thread.
        var mapped = new List<UpstreamResumeRecord>();
        foreach (var resume in resumes)
        {
            if (!Guid.TryParse(resume.SessionId, out var id) || await store.FindNoeThreadIdBySessionId(id, ct) is not { } thread)
                throw new InvalidOperationException("Pending CodeAlta resume has no Noe thread mapping.");
            mapped.Add(new(thread.Value, resume.ResumeId, resume.ResumeAt, resume.ProviderKey, resume.Attempt, resume.From, resume.Reason));
        }
        return mapped;
    }

    public async Task<SessionBridgeResult> SubmitAsync(AdmittedCommand command, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var input = command.Command;
        SessionBridgeResult Reject(string code) => new(input.CommandId.Value, input.ThreadId.Value, command.OwnerEpoch.Value,
            SessionBridgeStatus.Failed, code);
        if (command.OwnerEpoch != input.ExpectedOwnerEpoch) return Reject("stale_epoch");
        CodeAltaCommandPayload? payload;
        try { payload = JsonSerializer.Deserialize<CodeAltaCommandPayload>(input.PayloadJson, NoeJsonConventions.Options); }
        catch (JsonException) { return Reject("invalid_payload"); }
        if (payload is null) return Reject("invalid_payload");

        var kind = input.Kind == ThreadCommandKind.Turn ? input.Delivery switch
        {
            DeliveryMode.Steer => ThreadCommandKind.Steer,
            DeliveryMode.Interrupt => ThreadCommandKind.Interrupt,
            _ => input.Kind
        } : input.Kind;
        var text = payload.Text ?? payload.Prompt ?? payload.Message;
        if (kind == ThreadCommandKind.Turn && string.IsNullOrWhiteSpace(text))
        {
            UpstreamResumeRecord? resume;
            try { resume = JsonSerializer.Deserialize<UpstreamResumeRecord>(input.PayloadJson, NoeJsonConventions.Options); }
            catch (JsonException) { return Reject("invalid_payload"); }
            if (string.IsNullOrWhiteSpace(resume?.ResumeId)) return Reject("prompt_required");
            var mapped = await store.GetAsync(input.ThreadId, ct);
            if (mapped is null || (resume.SessionId != mapped.SessionId && resume.SessionId != input.ThreadId.Value))
                return Reject("resume_session_mismatch") with { Status = SessionBridgeStatus.NotFound };
            if (CodeAltaProviderConfiguration.Canonical(resume.ProviderKey) != mapped.ProviderId)
                return Reject("thread_provider_mismatch");
            // C08b has no resume command. Like CodeAlta's timer, continue in the existing journal with a new send.
            text = "[CodeAlta resume] Continue the interrupted task from the last completed step. Check prior results before repeating any work.";
            payload = new(ProviderId: mapped.ProviderId);
        }
        if (kind == ThreadCommandKind.Steer && string.IsNullOrWhiteSpace(text)) return Reject("prompt_required");
        if (kind == ThreadCommandKind.Turn)
        {
            var result = await SendAsync(new(input.ThreadId, command.OwnerEpoch, text!, payload.ProviderId, payload.ModelId,
                input.CommandId, input.Foreground), command.AuthorityTerm, null, ct);
            return Convert(result.Receipt);
        }

        if (kind is not (ThreadCommandKind.Detach or ThreadCommandKind.Steer or ThreadCommandKind.Interrupt
            or ThreadCommandKind.Cancel or ThreadCommandKind.Compact)) return Reject("unsupported_command");
        var target = payload.Target;
        if (target is null && kind != ThreadCommandKind.Detach) return Reject("exact_target_required");
        var row = await store.GetAsync(input.ThreadId, ct);
        if (row is null) return Reject("session_missing") with { Status = SessionBridgeStatus.NotFound };
        var host = await runtime.GetHostAsync(ct);
        var bridge = host.NoeBridge!;
        NoeSessionCommand action = kind switch
        {
            ThreadCommandKind.Steer => new NoeSessionCommand.Steer(target!, text!),
            ThreadCommandKind.Interrupt or ThreadCommandKind.Cancel => new NoeSessionCommand.Interrupt(target!),
            ThreadCommandKind.Compact => new NoeSessionCommand.Compact(target!),
            _ => new NoeSessionCommand.Close()
        };
        var envelope = new NoeSessionCommandEnvelope(input.CommandId.Value, row.SessionId, command.OwnerEpoch.Value, action);
        if (action is NoeSessionCommand.Steer or NoeSessionCommand.Interrupt)
        {
            var control = await bridge.SubmitAsync(envelope, ct);
            if (action is NoeSessionCommand.Interrupt && control.Status == Accepted)
                await host.RuntimeService.WhenSettledAsync(row.SessionId, ct);
            return Convert(control) with { RunId = control.RunId ?? target!.RunId };
        }

        if (!_inFlight.TryAdd(input.ThreadId, input.CommandId))
            return new(input.CommandId.Value, row.SessionId, command.OwnerEpoch.Value, SessionBridgeStatus.Busy, "session_busy");
        try
        {
            var state = await bridge.GetStateAsync(row.SessionId, ct);
            if (state.Target is null || target is not null && state.Target != target)
                return new(input.CommandId.Value, row.SessionId, command.OwnerEpoch.Value, SessionBridgeStatus.NotFound, "target_unavailable");
            var session = Session(row.ThreadId, row.ProviderId!, row.SessionId, command.OwnerEpoch);
            var result = await pump.RunAsync(bridge, session, input.CommandId, token => bridge.SubmitAsync(envelope, token), ct);
            if (result.Receipt.Status == Accepted && action is NoeSessionCommand.Close) compaction.Detach(input.ThreadId);
            return Convert(result.Receipt);
        }
        finally { _inFlight.TryRemove(input.ThreadId, out _); }
    }

    internal async Task<PumpResult> SendAsync(CodeAltaPromptRequest request, AuthorityTerm term, string? branchFolder,
        CancellationToken ct, TurnBudget? budget = null, bool isolated = false)
    {
        ct.ThrowIfCancellationRequested();
        var id = request.CommandId ?? CommandId.New();
        var thread = request.ThreadId;
        var epoch = request.OwnerEpoch.Value;
        var sessionId = thread.Value;
        PumpResult Reject(string code, NoeSessionCommandStatus status = Failed) =>
            new(new(id.Value, sessionId, epoch, status, code), "", default);

        CodeAltaHost? branchHost = null;
        if (!_inFlight.TryAdd(thread, id)) return Reject("session_busy", Busy);
        try
        {
            var host = await runtime.GetHostAsync(ct);
            var bridge = host.NoeBridge!;
            var stored = await store.GetAsync(thread, ct);
            sessionId = stored?.SessionId ?? Guid.CreateVersion7().ToString("D");
            var key = CodeAltaProviderConfiguration.Canonical(request.ProviderId) ?? stored?.ProviderId ??
                options.DefaultProvider ?? runtime.GetReadiness().DefaultProvider;
            var session = Session(thread, key ?? "unconfigured", sessionId, request.OwnerEpoch);
            async Task<PumpResult> FailAsync(string code)
            {
                await pump.ReportFailureAsync(session, id, code, ct);
                return Reject(code);
            }
            if (key is null || !host.ModelProviderRegistry.TryGetProvider(new(key), out var provider) || !provider.IsEnabled)
                return await FailAsync(CodeAltaProviderConfiguration.Missing(key));
            if (stored is not null && stored.ProviderId != key) return await FailAsync("thread_provider_mismatch");
            if (runtime.NeedsCodexLogin(key))
                return await FailAsync("Sign in to Codex CLI using the Noe-managed codealta/codex home.");
            var model = request.ModelId?.Trim() is { Length: > 0 } requested ? requested :
                stored?.ModelId ?? await runtime.ResolveModelAsync(host, provider, ct);
            if (string.IsNullOrWhiteSpace(model)) return await FailAsync("Configure a default model or supply modelId.");
            var directory = branchFolder ?? workspaces?.GetWorkingDirectory(thread) ?? stored?.WorkingDirectory ?? options.Workspace;
            if (stored is not null && stored.WorkingDirectory != directory) return await FailAsync("thread_workspace_mismatch");
            if (!Directory.Exists(directory)) return await FailAsync("workspace_missing");
            var row = new CodeAltaThreadSession(thread, sessionId, directory, key, model, stored?.LastRunId, DateTimeOffset.UtcNow);

            async Task<NoeSessionCommandResult> ExecuteAsync(CancellationToken operation)
            {
                var state = await bridge.GetStateAsync(sessionId, ct);
                if (state.Target is null)
                {
                    NoeSessionCommand attach;
                    if (stored is null)
                    {
                        // ProjectCatalog assigns a new id after a read. Serialize concurrent first use of a workspace.
                        await _projects.WaitAsync(operation);
                        try
                        {
                            var project = await host.ProjectCatalog.UpsertFromPathAsync(directory, operation);
                            attach = new NoeSessionCommand.Start(key, project.Id);
                        }
                        finally { _projects.Release(); }
                    }
                    else attach = new NoeSessionCommand.Open();

                    var opened = await bridge.SubmitAsync(new(Guid.NewGuid().ToString("D"), sessionId, epoch, attach));
                    if (opened.Status != Accepted) return opened with { CommandId = id.Value };
                    if (isolated) branchHost = host;
                    if (stored is null) await store.SaveAsync(row);
                    state = await bridge.GetStateAsync(sessionId, ct);
                }
                if (state.Target is null || state.ProviderKey != key) return Reject("attachment_mismatch").Receipt;
                if (state.Target.RunId is not null || state.Transitioning || state.QueueDraining)
                    return Reject("session_busy", Busy).Receipt;
                if (isolated) branchHost = host;
                if (state.ModelId != model)
                {
                    // Owned sends read the persisted selection. SetActiveSessionModelAsync only affects queue drains.
                    var descriptor = await host.RuntimeService.TryGetActiveSessionDescriptorAsync(sessionId, ct);
                    if (descriptor is null) return Reject("attachment_lost").Receipt;
                    descriptor.ModelId = model;
                    await host.RuntimeService.PersistSessionLocalStateAsync(descriptor, ct);
                }
                compaction.Attach(session, state.Target, term);
                operation.ThrowIfCancellationRequested();
                var send = bridge.SubmitAsync(new(id.Value, sessionId, epoch, new NoeSessionCommand.Send(request.Prompt)));
                try
                {
                    var result = await send.WaitAsync(operation);
                    if (result.Status != Busy)
                    {
                        await host.RuntimeService.WhenSettledAsync(sessionId, operation);
                        // A model change can reattach the session during send.
                        var settled = await bridge.GetStateAsync(sessionId, ct);
                        if (settled.Target is { } target) compaction.Attach(session, target, term);
                    }
                    return result;
                }
                catch (OperationCanceledException) when (operation.IsCancellationRequested)
                {
                    // Cancelling SubmitAsync alone would abandon the wait and leave the specialist running.
                    await host.RuntimeService.AbortTreeAsync(sessionId, "cancelled", CancellationToken.None);
                    var interrupted = await send;
                    ct.ThrowIfCancellationRequested();
                    return interrupted;
                }
            }

            var pumped = await pump.RunAsync(bridge, session, id, ExecuteAsync, ct, model, request.Foreground, budget);
            if (pumped.Receipt.RunId is { } run)
                await store.SaveAsync(row with { LastRunId = run, UpdatedAt = DateTimeOffset.UtcNow });
            return pumped;
        }
        finally
        {
            try
            {
                // Release the isolated attachment before another command can claim the thread. Keep its journal mapping.
                if (branchHost is not null)
                {
                    compaction.Detach(thread);
                    await branchHost.RuntimeService.WhenSettledAsync(sessionId, CancellationToken.None);
                    var closed = await branchHost.NoeBridge!.SubmitAsync(new(Guid.NewGuid().ToString("D"), sessionId,
                        epoch, new NoeSessionCommand.Close()));
                    if (closed.Status is not (Accepted or NotFound))
                        throw new InvalidOperationException($"Could not close isolated CodeAlta session ({closed.Status}).");
                }
            }
            finally { _inFlight.TryRemove(thread, out _); }
        }
    }

    private static ProviderSession Session(ThreadId thread, string provider, string sessionId, OwnerEpoch epoch)
    {
        var version = typeof(CodeAltaHost).Assembly.GetName().Version!.ToString();
        var generation = provider == "codex-cli" ? ProviderGeneration.Codex(CodexPinnedRelease.Version) : ProviderGeneration.DirectApi(version);
        return new(new(provider), generation, thread, epoch, new(sessionId), null, DateTimeOffset.UtcNow);
    }

    private static SessionBridgeResult Convert(NoeSessionCommandResult result) =>
        new(result.CommandId, result.SessionId, result.OwnerEpoch, result.Status switch
        {
            Accepted => SessionBridgeStatus.Accepted,
            Busy => SessionBridgeStatus.Busy,
            NotFound => SessionBridgeStatus.NotFound,
            _ => SessionBridgeStatus.Failed
        }, result.Code, result.RunId);
}
