using Noe.Primitives;
using Noe.Web.Pages.Onboarding;

namespace Noe.Web.Projections.Live;

public sealed record LiveChatAttachment(string Name, string ContentType, long Size, string Digest, string Path);

public sealed record LiveChatTurnRequest(
    string WorkspaceId, string ProjectId, string ProjectSlug, string ThreadId, string UserId,
    string UserName, string Text, string MessageId, string? ClientCommandId, string? RepoPath, string Mode = "send",
    IReadOnlyList<LiveChatAttachment>? Attachments = null,
    string? ProviderId = null, string? ModelId = null, string? ReasoningEffort = null,
    string? InteractionMode = null, IReadOnlyList<string>? AudioFilePaths = null);

public sealed record LiveChatDispatchResult(bool Accepted, string? Error = null, string? TurnId = null);

public readonly record struct LiveControlActor(WorkspaceId WorkspaceId, UserId UserId);

public interface INoeLiveChatDispatcher
{
    bool IsConfigured { get; }
    bool HasActiveRun(WorkspaceId workspace, ThreadId thread) => false;

    /// <summary>
    /// True when a turn's command stays on the durable <c>effects</c> queue until the turn ends, so a dead letter
    /// there means that the turn was lost.
    /// </summary>
    bool TracksTurnsInOutbox => false;
    string StatusSummary { get; }
    Task<LiveChatDispatchResult> DispatchUserMessageAsync(LiveChatTurnRequest request, CancellationToken ct);
    Task<bool> ControlThreadAsync(LiveControlActor actor, string threadId, string action, string? text, CancellationToken ct, string? messageId = null);
}

/// <summary>Use the same provider message id for all deltas and completion. Pass null final text
/// to finalize the durable accumulated text. Error and tool summaries must be safe for viewers.</summary>
public interface INoeLiveTranscriptRecorder
{
    /// <summary>Tell open pages that a turn runs now, so they show it and offer Stop before the first text.</summary>
    Task AnnounceTurnAsync(string threadId, CancellationToken ct = default) => Task.CompletedTask;
    Task AppendAssistantDeltaAsync(string threadId, string messageId, string delta, CancellationToken ct = default);
    Task CompleteAssistantMessageAsync(string threadId, string messageId, string? markdown = null, CancellationToken ct = default);
    Task RecordToolAsync(string threadId, string toolName, string summary, CancellationToken ct = default);
    /// <summary>Show a shell command to the thread's viewers: its text when it starts, its outcome when the wait for it ends.</summary>
    Task RecordCommandAsync(string threadId, string? command, string? outcome, CancellationToken ct = default) =>
        RecordToolAsync(threadId, "run_command", outcome ?? "Started", ct);
    Task RecordUsageAsync(string threadId, string model, long inputTokens, long outputTokens, long cachedInputTokens = 0,
        decimal costUsd = 0, CancellationToken ct = default);
    Task RecordErrorAsync(string threadId, string error, CancellationToken ct = default);
    /// <summary>
    /// Drop everything after the first <paramref name="length"/> characters of an unfinished answer. The rest was
    /// interrupted and will be written again.
    /// </summary>
    Task RewindAssistantMessageAsync(string threadId, string messageId, int length, CancellationToken ct = default) =>
        Task.CompletedTask;
    /// <summary>Record a failure of one known turn, so whoever is waiting on that turn learns about it.</summary>
    Task RecordTurnErrorAsync(string threadId, string messageId, string error, CancellationToken ct = default) =>
        RecordErrorAsync(threadId, error, ct);
    /// <summary><paramref name="unread"/>: the turn was stopped before it read the user's last message.</summary>
    Task RecordCancellationAsync(string threadId, string messageId, bool unread = false, CancellationToken ct = default) =>
        RecordErrorAsync(threadId, "Turn cancelled.", ct);
    /// <summary>Start a turn for a message that was sent to a running turn but came too late for it.</summary>
    Task<bool> RequeueMessageAsync(string threadId, string messageId, CancellationToken ct = default) => Task.FromResult(false);
}

public sealed record LiveRuntimeReadiness(OnboardingReadiness Onboarding, bool ChatConfigured, string ChatStatus);

public interface INoeRuntimeReadinessProvider
{
    Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct = default);
}
