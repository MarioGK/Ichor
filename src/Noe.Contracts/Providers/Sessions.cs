using Noe.Primitives;

namespace Noe.Contracts.Providers;

/// <summary>An MCP server pinned to a content digest for one session (§11.3).</summary>
public sealed record McpServerPin(McpServerId ServerId, string Version, Sha256Digest ConfigDigest);

/// <summary>A skill pinned to a content digest for one session (§11.4).</summary>
public sealed record SkillPin(SkillId SkillId, string Version, Sha256Digest ContentDigest);

/// <summary>
/// Opens (or resumes) a native session. Every session is bound to <c>(ThreadId, OwnerEpoch)</c> so that every
/// event it produces can be fenced against the current owner (§12.1).
/// </summary>
public sealed record OpenSessionRequest(
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    ProjectId ProjectId,
    string WorkspacePath,
    ModelProfileRef Profile,
    SandboxId? SandboxId,
    string? EnvironmentRef,
    GrantId? GrantRef,
    IReadOnlyList<McpServerPin> McpServers,
    IReadOnlyList<SkillPin> Skills,
    string? ResumeToken);

/// <summary>A live native session handle returned by an adapter.</summary>
public sealed record ProviderSession(
    ProviderInstanceId InstanceId,
    ProviderGeneration Generation,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    ProviderThreadId NativeSessionId,
    string? ResumeToken,
    DateTimeOffset OpenedAt);
