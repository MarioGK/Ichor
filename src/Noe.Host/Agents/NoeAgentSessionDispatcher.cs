using Noe.Host.Hosting;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>A server-resolved file for a turn (voice snippet or verified attachment).</summary>
public sealed record NoeAgentFile(string Path, string MediaType, string Name);

/// <summary>
/// Wire payload of native commands. The trusted provider, model and audio fields are part of the admission digest.
/// </summary>
public sealed record NoeAgentCommandPayload(
    string? Text = null,
    string? Prompt = null,
    string? Message = null,
    string? ProviderId = null,
    string? ModelId = null,
    NoeAgentTarget? Target = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? AudioFilePaths = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<NoeAgentFile>? Files = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReasoningEffort = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? InteractionMode = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MessageId = null)
{
    private static readonly string[] Efforts = ["low", "medium", "high", "xhigh"];

    /// <summary>Plan turns are read-only. Unknown modes fail closed to plan.</summary>
    public bool IsPlan => InteractionMode is not (null or "build");

    public string? Effort => ReasoningEffort is { } effort && Efforts.Contains(effort) ? effort : null;
}

/// <summary>Where a thread lives. Backed by the live workspace store in production.</summary>
public interface INoeAgentThreadDirectory
{
    WorkspaceId? GetWorkspace(ThreadId thread);

    /// <summary>The thread's repository, or null when it has none. False when the thread does not exist.</summary>
    bool TryGetRepository(ThreadId thread, out string? repository);
}

public sealed class LiveAgentThreadDirectory(LiveWorkspaceMutator live, SqliteLiveWorkspaceStore store) : INoeAgentThreadDirectory
{
    public WorkspaceId? GetWorkspace(ThreadId thread) => live.ThreadWorkspace(thread);
    public bool TryGetRepository(ThreadId thread, out string? repository) => store.TryGetThreadRepository(thread, out repository);
}

/// <summary>Checks, inside the writer, that this node still owns the thread at the admitted epoch.</summary>
public interface INoeAgentOwnershipFence
{
    Task RequireAsync(ThreadId thread, OwnerEpoch epoch, CancellationToken ct);
}

public sealed class SqliteAgentOwnershipFence(ISqliteWriteExecutor writer, IThreadOwnershipProvider ownership, NoeNodeIdentity node)
    : INoeAgentOwnershipFence
{
    public async Task RequireAsync(ThreadId thread, OwnerEpoch epoch, CancellationToken ct)
    {
        var (owner, current, frozen) = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(ownership.GetOwnership(unit, thread)), ct);
        if (owner != node.PeerId || current != epoch || frozen)
            throw new UnauthorizedAccessException("Thread ownership changed.");
    }
}

/// <summary>
/// The outbox's session bridge for native agents. Turns run to completion inside <see cref="SubmitAsync"/>;
/// controls arrive on their own lane and address the exact run returned by <see cref="GetState"/>.
/// </summary>
public sealed class NoeAgentSessionDispatcher(
    NoeAgentEngine engine,
    INoeAgentThreadDirectory threads,
    INoeAgentOwnershipFence fence,
    INoeLiveTranscriptRecorder? transcript = null,
    WorkboardOrchestrationService? workboard = null,
    LiveToolContextFactory? toolContexts = null,
    ILogger<NoeAgentSessionDispatcher>? logger = null) : ISessionBridgeDispatcher
{
    public const long MaxFileBytes = 25 * 1024 * 1024;
    private const string VoicePrompt = "Respond to the attached voice message.";

    public NoeAgentThreadState? GetState(ThreadId thread) =>
        threads.GetWorkspace(thread) is { } workspace ? engine.GetState(workspace, thread) : null;

    /// <summary>The native engine keeps no detached timers, so nothing waits to resume after a restart.</summary>
    public Task<IReadOnlyList<UpstreamResumeRecord>> ExportPendingResumesAsync(CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<UpstreamResumeRecord>>([]);

    public async Task<SessionBridgeResult> SubmitAsync(AdmittedCommand command, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var input = command.Command;
        SessionBridgeResult Result(SessionBridgeStatus status, string? code = null, string? session = null, string? run = null) =>
            new(input.CommandId.Value, session ?? input.ThreadId.Value, command.OwnerEpoch.Value, status, code, run);

        if (command.OwnerEpoch != input.ExpectedOwnerEpoch) return Result(SessionBridgeStatus.Failed, "stale_epoch");
        NoeAgentCommandPayload? payload;
        try { payload = JsonSerializer.Deserialize<NoeAgentCommandPayload>(input.PayloadJson, NoeJsonConventions.Options); }
        catch (JsonException) { return Result(SessionBridgeStatus.Failed, "invalid_payload"); }
        if (payload is null) return Result(SessionBridgeStatus.Failed, "invalid_payload");
        if (threads.GetWorkspace(input.ThreadId) is not { } workspace)
            return Result(SessionBridgeStatus.NotFound, "workspace_missing");

        var kind = input.Kind == ThreadCommandKind.Turn ? input.Delivery switch
        {
            DeliveryMode.Steer => ThreadCommandKind.Steer,
            DeliveryMode.Interrupt => ThreadCommandKind.Interrupt,
            _ => ThreadCommandKind.Turn,
        } : input.Kind;
        var text = payload.Text ?? payload.Prompt ?? payload.Message;

        switch (kind)
        {
            case ThreadCommandKind.Turn:
                return await TurnAsync(command, workspace, payload, text, ct);
            case ThreadCommandKind.Steer:
                if (string.IsNullOrWhiteSpace(text)) return Result(SessionBridgeStatus.Failed, "prompt_required");
                if (payload.Target is not { } steerTarget) return Result(SessionBridgeStatus.Failed, "exact_target_required");
                // A turn that ended meanwhile cannot read the message any more, so it starts the next one.
                return engine.Steer(input.ThreadId, steerTarget, text, payload.MessageId) ||
                    engine.SteerSuspended(workspace, input.ThreadId, steerTarget, text, payload.MessageId) ||
                    payload.MessageId is { } message && transcript is not null &&
                    await transcript.RequeueMessageAsync(input.ThreadId.Value, message, ct)
                    ? Result(SessionBridgeStatus.Accepted, session: steerTarget.SessionId, run: steerTarget.RunId)
                    : Result(SessionBridgeStatus.NotFound, "target_unavailable");
            case ThreadCommandKind.Interrupt or ThreadCommandKind.Cancel:
                if (payload.Target is not { } stopTarget) return Result(SessionBridgeStatus.Failed, "exact_target_required");
                return await engine.InterruptAsync(input.ThreadId, stopTarget, ct)
                    ? Result(SessionBridgeStatus.Accepted, session: stopTarget.SessionId, run: stopTarget.RunId)
                    : Result(SessionBridgeStatus.NotFound, "target_unavailable");
            case ThreadCommandKind.Compact:
                if (payload.Target is not { } compactTarget) return Result(SessionBridgeStatus.Failed, "exact_target_required");
                try
                {
                    return await engine.CompactAsync(workspace, input.ThreadId, compactTarget, onlyIfNeeded: false, null, ct)
                        ? Result(SessionBridgeStatus.Accepted, session: compactTarget.SessionId)
                        : Result(SessionBridgeStatus.NotFound, "target_unavailable");
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    return Result(SessionBridgeStatus.Suspended, "suspended", compactTarget.SessionId);
                }
            case ThreadCommandKind.Detach:
                return engine.Detach(input.ThreadId, workspace)
                    ? Result(SessionBridgeStatus.Accepted)
                    : Result(SessionBridgeStatus.Busy, "session_busy");
            default:
                return Result(SessionBridgeStatus.Failed, "unsupported_command");
        }
    }

    private async Task<SessionBridgeResult> TurnAsync(AdmittedCommand command, WorkspaceId workspace,
        NoeAgentCommandPayload payload, string? text, CancellationToken ct)
    {
        var input = command.Command;
        var thread = input.ThreadId;
        var runId = input.CommandId.Value;
        SessionBridgeResult Result(SessionBridgeStatus status, string? code = null, string? session = null) =>
            new(runId, session ?? thread.Value, command.OwnerEpoch.Value, status, code, status == SessionBridgeStatus.Accepted ? runId : null);

        var files = new List<NoeContentPart>();
        foreach (var path in payload.AudioFilePaths ?? [])
        {
            if (AudioMediaType(path) is not { } media || !ValidFile(path))
                return await RejectAsync("invalid_audio_attachment");
            files.Add(new NoeContentPart.File(Path.GetFullPath(path), media, Path.GetFileName(path)));
        }
        foreach (var file in payload.Files ?? [])
        {
            if (!ValidFile(file.Path) || string.IsNullOrWhiteSpace(file.MediaType)) return await RejectAsync("invalid_attachment");
            files.Add(new NoeContentPart.File(Path.GetFullPath(file.Path), file.MediaType, file.Name));
        }
        if (string.IsNullOrWhiteSpace(text))
        {
            if (files.Count == 0) return Result(SessionBridgeStatus.Failed, "prompt_required");
            text = VoicePrompt;
        }
        if (!threads.TryGetRepository(thread, out var repository)) return await RejectAsync("workspace_missing");
        var directory = repository ?? engine.Store.ScratchDirectory(workspace);
        if (repository is null) Directory.CreateDirectory(directory);

        List<NoeContentPart> parts = [new NoeContentPart.Text(text), .. files];
        var observer = transcript is null ? null : new TranscriptObserver(transcript, thread.Value, runId);
        var epoch = command.OwnerEpoch;
        var delegation = !payload.IsPlan && workboard is not null
            ? await workboard.OpenBotDelegationAsync(workspace, thread, input.CommandId, ct)
            : null;
        Task RequireWriteAsync(CancellationToken token) => fence.RequireAsync(thread, epoch, token);
        var toolContext = toolContexts?.Open(workspace, thread, input.CommandId, !payload.IsPlan, RequireWriteAsync, delegation);
        var result = await engine.RunAsync(new(workspace, thread, runId, [new NoeChatMessage(NoeChatRole.User, parts)],
            directory, payload.ProviderId, payload.ModelId, AllowWrites: !payload.IsPlan,
            RequireWriteAsync: RequireWriteAsync,
            Observer: observer, ReasoningEffort: payload.Effort, Delegation: delegation, ToolContext: toolContext), CancellationToken.None);

        switch (result.Admission)
        {
            case NoeRunAdmission.Suspended:
                // No receipt and no transcript entry: the outbox hands the command to the next process.
                return Result(SessionBridgeStatus.Suspended, result.Code, result.SessionId);
            case NoeRunAdmission.Busy:
                return Result(SessionBridgeStatus.Busy, result.Code, result.SessionId);
            case NoeRunAdmission.Accepted when result.Outcome!.Status == NoeRunStatus.Cancelled:
                if (transcript is not null) await SafeAsync(() => transcript.RecordCancellationAsync(thread.Value, runId, observer?.Unread == true, ct));
                return Result(SessionBridgeStatus.Accepted, result.Code, result.SessionId);
            case NoeRunAdmission.Accepted when result.Outcome!.Status == NoeRunStatus.Completed:
                if (transcript is not null) await SafeAsync(() => transcript.CompleteAssistantMessageAsync(thread.Value, runId, ct: ct));
                return Result(SessionBridgeStatus.Accepted, result.Code, result.SessionId);
            case NoeRunAdmission.Accepted:
                await ReportAsync(result.Outcome!.Error?.ToString() ?? result.Code, result);
                return Result(SessionBridgeStatus.Failed, result.Code, result.SessionId) with { RunId = runId };
            default:
                await ReportAsync(result.Code, result);
                return Result(SessionBridgeStatus.Failed, result.Code ?? "failed");
        }

        // Refused before the engine saw it, so the engine did not log it.
        async Task<SessionBridgeResult> RejectAsync(string code)
        {
            logger?.LogWarning("Turn refused: {Cause}. Message {Message}, thread {Thread}, provider {Provider}, model {Model}",
                code, runId, thread, payload.ProviderId, payload.ModelId);
            await ReportAsync(code);
            return Result(SessionBridgeStatus.Failed, code);
        }

        async Task ReportAsync(string? code, NoeRunResult? failed = null)
        {
            if (transcript is not null) await SafeAsync(() => transcript.RecordTurnErrorAsync(thread.Value, runId,
                failed?.Outcome is { Status: NoeRunStatus.BudgetExceeded, ErrorMessage: { } stopped } ? stopped :
                FailureMessage(code, failed?.ProviderName ?? failed?.ProviderKey, failed?.ModelId ?? payload.ModelId, failed?.Outcome?.Failure), ct));
        }
    }

    /// <summary>Viewer-safe text for a failure code. Names the provider and server, but never quotes provider output.</summary>
    public static string FailureMessage(string? code, string? provider = null, string? model = null, NoeModelException? failure = null)
    {
        provider ??= "the model provider";
        var server = failure?.Server is { } name ? $" on {name}" : "";
        return (failure?.Cause ?? code) switch
        {
            NoeFailureCause.SignedOut => $"No account is signed in for {provider}. Sign in under Settings → Models, then send the message again.",
            NoeFailureCause.SignInExpired => $"The sign-in for {provider} has expired and could not be renewed. Sign in again under Settings → Models, then send the message again.",
            NoeFailureCause.NoServer => "No server is connected to run this work. Connect one on the Fleet page, then send the message again.",
            NoeFailureCause.CliMissing => $"No connected server has the program for {provider} installed. Install it on a server or choose another model.",
            NoeFailureCause.CliCrashed => $"The program for {provider} stopped unexpectedly{server}" +
                (failure?.ExitCode is { } exit ? $" (exit code {exit})" : "") + $". Send the message again. {SeeLogs}",
            NoeFailureCause.Timeout => $"Waited too long for an answer from {provider}{server}. Send a message to continue from here.",
            NoeFailureCause.ServerLost => "The servers running this turn kept disconnecting. Check them on the Fleet page, then send a message to continue from here.",
            nameof(NoeModelErrorKind.Auth) => $"The sign-in or API key was refused by {provider}. Sign in again or replace the key under Settings → Models.",
            nameof(NoeModelErrorKind.RateLimited) => $"Too many requests for {provider} right now. Try again in a few minutes or choose another model.",
            nameof(NoeModelErrorKind.QuotaExhausted) => $"The usage limit or credit of {provider} is used up. Wait until it resets or choose another model.",
            nameof(NoeModelErrorKind.ContextOverflow) => "The conversation is too long for this model.",
            nameof(NoeModelErrorKind.ModelUnavailable) or "model_unavailable" or "provider_unsupported" =>
                $"The model {(model is null ? "" : model + " ")}is not available from {provider}. Choose another model or check Settings → Models.",
            "provider_not_configured" => "The provider chosen for this turn is no longer connected. Choose another model or check Settings → Models.",
            "no_model_configured" => "Add a model provider under Settings → Models.",
            "workspace_missing" or "thread_workspace_mismatch" => "The workspace for this thread is unavailable.",
            "journal_corrupt" => $"The saved history of this thread cannot be read. Start a new thread. {SeeLogs}",
            NoeAgentEngine.RepositoryUnavailable => "The server that holds this project's repository is unavailable, so nothing was changed. Check it on the Fleet page, then try again.",
            "invalid_audio_attachment" or "invalid_attachment" => "An attachment could not be read.",
            nameof(NoeModelErrorKind.Transient) =>
                "The connection to the model was lost and trying again did not help. Send a message to continue from here.",
            nameof(NoeModelErrorKind.InvalidRequest) => "The model did not accept this request. Try again without attachments or with another model.",
            "budget_exceeded" => "This turn reached its budget. Send a message to continue from here.",
            _ => $"This turn failed for a reason Noe does not recognize. Try again or choose another model. {SeeLogs}",
        };
    }

    private const string SeeLogs = "The administrator can see the cause under Settings → Logs.";

    public static string? AudioMediaType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".wav" => "audio/wav",
        ".mp3" => "audio/mpeg",
        ".ogg" or ".oga" or ".opus" => "audio/ogg",
        ".webm" => "audio/webm",
        ".m4a" or ".mp4" => "audio/mp4",
        ".flac" => "audio/flac",
        _ => null,
    };

    private static bool ValidFile(string path)
    {
        try
        {
            return Path.IsPathFullyQualified(path) && File.Exists(path) &&
                new FileInfo(path) is { Length: > 0 and <= MaxFileBytes, LinkTarget: null };
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return false; }
    }

    private static async Task SafeAsync(Func<Task> action)
    {
        try { await action(); }
        catch (Exception e) when (e is not OutOfMemoryException and not OperationCanceledException) { }
    }

    /// <summary>Streams a run into the live transcript under the command's message ID.</summary>
    private sealed class TranscriptObserver(INoeLiveTranscriptRecorder transcript, string thread, string message) : INoeAgentObserver
    {
        /// <summary>The user stopped the turn before it read their last message.</summary>
        public bool Unread { get; private set; }

        public async ValueTask<bool> OnUnreadAsync(string? steer, bool stopped, CancellationToken ct)
        {
            Unread |= stopped;
            return !stopped && steer is not null && await transcript.RequeueMessageAsync(thread, steer, ct);
        }

        public async ValueTask OnStartedAsync(CancellationToken ct) => await SafeAsync(() => transcript.AnnounceTurnAsync(thread, ct));

        public async ValueTask OnTextDeltaAsync(string text, CancellationToken ct) =>
            await SafeAsync(() => transcript.AppendAssistantDeltaAsync(thread, message, text, ct));

        public async ValueTask OnThinkingAsync(CancellationToken ct) =>
            await SafeAsync(() => transcript.RecordToolAsync(thread, "Noe", "Thinking", ct));

        public async ValueTask OnRewindAsync(int length, CancellationToken ct) =>
            await SafeAsync(() => transcript.RewindAssistantMessageAsync(thread, message, length, ct));

        public async ValueTask OnRetryingAsync(TimeSpan delay, CancellationToken ct) =>
            await SafeAsync(() => transcript.RecordToolAsync(thread, "Noe",
                $"The model provider did not respond. Retrying in {Math.Max(1, (int)Math.Ceiling(delay.TotalSeconds))} s", ct));

        public async ValueTask OnToolStartedAsync(string tool, string? command, CancellationToken ct) =>
            await SafeAsync(() => command is null ? transcript.RecordToolAsync(thread, tool, "Started", ct)
                : transcript.RecordCommandAsync(thread, command, null, ct));

        public async ValueTask OnToolCompletedAsync(string tool, bool succeeded, string? note, CancellationToken ct) =>
            await SafeAsync(() => note is null ? transcript.RecordToolAsync(thread, tool, succeeded ? "Completed" : "Failed", ct)
                : transcript.RecordCommandAsync(thread, null, note, ct));

        public async ValueTask OnUsageAsync(string model, NoeAgentUsage usage, CancellationToken ct) =>
            await SafeAsync(() => transcript.RecordUsageAsync(thread, model, usage.TotalInput, usage.Output, usage.CacheRead,
                usage.CostUsd, ct));
    }
}
