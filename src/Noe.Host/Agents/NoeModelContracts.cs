using System.Text.Json;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents;

// Contract between the native agent engine and the provider HTTP clients.

/// <summary>Team-scoped model endpoint built by the engine from a resolved team subscription.</summary>
public sealed record NoeModelEndpoint(
    string ProviderKey,
    string ProviderType,
    TeamSubscriptionKind Kind,
    string? ApiBaseUrl,
    string ModelId,
    Noe.Primitives.WorkspaceId? WorkspaceId = null,
    string? AccountId = null);

/// <summary>A workspace-scoped secret. Never printed.</summary>
public sealed class NoeModelCredential(string? value)
{
    public static readonly NoeModelCredential None = new(null);
    public string? Value { get; } = value;
    public override string ToString() => "***";
}

public enum NoeChatRole { User, Assistant, Tool }

public abstract record NoeContentPart
{
    private NoeContentPart() { }

    public sealed record Text(string Value) : NoeContentPart;

    /// <summary>Assistant only.</summary>
    public sealed record ToolCall(string Id, string Name, string ArgumentsJson) : NoeContentPart;

    /// <summary>Tool role only.</summary>
    public sealed record ToolResult(string CallId, string Content, bool IsError) : NoeContentPart;

    /// <summary>User only: an audio, image or document file on local disk, already validated by the engine.</summary>
    public sealed record File(string Path, string MediaType, string Name) : NoeContentPart;
}

public sealed record NoeChatMessage(NoeChatRole Role, IReadOnlyList<NoeContentPart> Parts)
{
    public static NoeChatMessage UserText(string text) => new(NoeChatRole.User, [new NoeContentPart.Text(text)]);
    public static NoeChatMessage AssistantText(string text) => new(NoeChatRole.Assistant, [new NoeContentPart.Text(text)]);
}

/// <summary>A tool offered to the model. <paramref name="ParametersSchema"/> is a JSON schema of type object.</summary>
public sealed record NoeToolSpec(string Name, string Description, JsonElement ParametersSchema);

public sealed record NoeModelRequest(
    NoeModelEndpoint Endpoint,
    NoeModelCredential Credential,
    string SystemPrompt,
    IReadOnlyList<NoeChatMessage> Messages,
    IReadOnlyList<NoeToolSpec> Tools,
    int? MaxOutputTokens = null,
    string? CacheKey = null,
    string? ReasoningEffort = null, // low | medium | high | xhigh; null = model default. Map or ignore per provider.
    bool FailFastOnRateLimit = false)
{
    /// <summary>The thread this call works for. Placement keeps its steps on one server while that server has room.</summary>
    public Noe.Primitives.ThreadId? Thread { get; init; }
}

public abstract record NoeModelEvent
{
    private NoeModelEvent() { }

    public sealed record TextDelta(string Text) : NoeModelEvent;
    public sealed record ReasoningDelta(string Text) : NoeModelEvent;

    /// <summary>Emitted once the call's arguments are complete.</summary>
    public sealed record ToolCall(string Id, string Name, string ArgumentsJson) : NoeModelEvent;

    /// <summary>Cumulative for this call. The last one wins. <paramref name="InputTokens"/> includes cache reads and writes.</summary>
    public sealed record Usage(long InputTokens, long OutputTokens, long CacheReadTokens, long CacheWriteTokens,
        decimal CostUsd = 0m) : NoeModelEvent;

    public sealed record Completed(NoeStopReason Reason) : NoeModelEvent;
}

public enum NoeStopReason { EndTurn, ToolUse, MaxTokens, ContentFilter, Other }

public enum NoeModelErrorKind { Auth, RateLimited, QuotaExhausted, ContextOverflow, InvalidRequest, ModelUnavailable, Transient, Other }

/// <summary>A classified provider failure. The message must be safe to show and must not contain secrets.</summary>
public sealed class NoeModelException(NoeModelErrorKind kind, string safeMessage, TimeSpan? retryAfter = null,
    Exception? inner = null) : Exception(safeMessage, inner)
{
    public NoeModelErrorKind Kind { get; } = kind;
    public TimeSpan? RetryAfter { get; } = retryAfter;

    /// <summary>One of <see cref="NoeFailureCause"/> when more is known than the kind says.</summary>
    public string? Cause { get; init; }

    /// <summary>Exit code of the provider CLI.</summary>
    public int? ExitCode { get; set; }

    /// <summary>The end of the CLI's error output, without secrets. For the log only.</summary>
    public string? ErrorOutput { get; set; }

    /// <summary>The server that ran the call.</summary>
    public string? Server { get; init; }
}

/// <summary>Why a model call failed, where the user can do something specific about it.</summary>
public static class NoeFailureCause
{
    public const string SignedOut = "signed_out";
    public const string SignInExpired = "sign_in_expired";
    public const string NoServer = "no_server";
    public const string CliMissing = "cli_missing";
    public const string CliCrashed = "cli_crashed";
    public const string Timeout = "timeout";
    public const string ServerLost = "server_lost";
}

/// <summary>Streams one stateless model call. Implemented by the provider clients.</summary>
public interface INoeModelClient
{
    bool Supports(NoeModelEndpoint endpoint);
    IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, CancellationToken ct);
}

/// <summary>Registered until a provider client is added. Every endpoint is unsupported.</summary>
public sealed class UnavailableModelClient : INoeModelClient
{
    public bool Supports(NoeModelEndpoint endpoint) => false;

    public IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, CancellationToken ct) =>
        throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, "No native model client is registered.");
}
