namespace Noe.Web.Components.Models;

public enum NoeBotStatus
{
    Idle,
    Working,
    Waiting,
    Failed
}

public enum NoeBadgeVariant
{
    Default,
    Outline,
    Mono,
    Accent,
    Working,
    Waiting,
    Failed,
    Idle,
    NeedsYou,
    Swarm,
    Verified,
    Pm,
    Coding,
    Qa,
    Review
}

public enum NoeSpecialistRole
{
    Pm,
    Coding,
    Qa,
    Review
}

public enum NoeSize
{
    Xs,
    Sm,
    Md,
    Lg,
    Xl
}

public enum NoeDrawerPlacement
{
    Right,
    Left,
    Bottom
}

public enum NoeToastVariant
{
    Info,
    Success,
    Warning,
    Error,
    NeedsYou
}

public enum NoeMessageKind
{
    User,
    Bot,
    System,
    Aside
}

public enum NoePresenceState
{
    None,
    Online,
    Away
}

public enum NoeVerificationState
{
    Verified,
    Pending,
    Stale,
    Failed
}

public enum NoeCheckOutcome
{
    Passed,
    Failed,
    Running,
    Skipped
}

public enum NoeNeedsYouKind
{
    Decision,
    Approval,
    SecretRequest,
    Escalation,
    Review
}

public enum NoeNeedsYouState
{
    Open,
    Claimed,
    Resolved
}

public enum NoeRecoverabilityState
{
    Ok,
    Warn,
    Critical,
    Info
}

public enum NoeCostState
{
    Normal,
    Warn,
    Over
}
