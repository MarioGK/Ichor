namespace Noe.Events.Breakers;

/// <summary>
/// Explicit, observable reason why a handler run was skipped — Noe never silently drops handler executions (§16.2–§16.3).
/// </summary>
public enum SkipReason
{
    None = 0,
    HourlyCapExceeded = 1,
    DailyCapExceeded = 2,
    AutoDisabled = 3,
    CausationDepthExceeded = 4,
    SelfFeedback = 5,
}
