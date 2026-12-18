namespace Noe.Contracts.Providers;

/// <summary>Probed adapter capabilities (§12.1). Never faked: an adapter reports only what its generation proved.</summary>
[Flags]
public enum ProviderCapabilities : long
{
    None = 0,
    Streaming = 1L << 0,
    Steer = 1L << 1,
    Interrupt = 1L << 2,
    Compact = 1L << 3,
    PreparedCompaction = 1L << 4,
    IdleCompaction = 1L << 5,
    NativeAsyncCompaction = 1L << 6,
    Fork = 1L << 7,
    Mcp = 1L << 8,
    Subagents = 1L << 9,
    Attachments = 1L << 10,
    ReasoningEffort = 1L << 11,
    ResumeBySessionId = 1L << 12,
    ToolCalls = 1L << 13,
    CacheTelemetry = 1L << 14,
    Elicitation = 1L << 15,
    QueuedDelivery = 1L << 16,
    StreamRecovery = 1L << 17,
    ParallelToolCalls = 1L << 18
}

public static class ProviderCapabilitiesExtensions
{
    public static bool HasAll(this ProviderCapabilities capabilities, ProviderCapabilities required) =>
        (capabilities & required) == required;

    public static ProviderCapabilities Missing(this ProviderCapabilities capabilities, ProviderCapabilities required) =>
        required & ~capabilities;
}
