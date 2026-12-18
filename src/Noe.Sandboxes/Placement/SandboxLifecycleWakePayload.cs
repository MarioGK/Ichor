using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Queue payload enqueued on <c>sandbox_lifecycle</c> when execution intent triggers pre-wake (§5.7, §10.9, S03).
/// </summary>
public sealed record SandboxLifecycleWakePayload(
    string Action,
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    JournalGeneration Generation,
    ProjectId ProjectId,
    ThreadId? ThreadId,
    PreWakeTrigger Trigger,
    DateTimeOffset RequestedAtUtc);
