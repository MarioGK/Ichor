using System.Collections.Immutable;
using System.Collections.ObjectModel;
using System.Text;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Registry.Mcp;

/// <summary>
/// Scope of an MCP server registration. Global registrations must have a <c>null</c> scope ID;
/// project registrations must carry a non-empty project scope ID.
/// </summary>
public enum McpScope
{
    Global,
    Project
}

/// <summary>
/// Transport protocol for an MCP server registration.
/// </summary>
public enum McpTransportKind
{
    Stdio,
    StreamableHttp,
    Sse
}

/// <summary>
/// Mapping helpers between <see cref="McpTransportKind"/> and the mesh contract <see cref="McpTransport"/>.
/// </summary>
public static class McpTransportKindExtensions
{
    public static McpTransport ToContract(this McpTransportKind transport) => transport switch
    {
        McpTransportKind.Stdio => McpTransport.Stdio,
        McpTransportKind.StreamableHttp => McpTransport.Http,
        McpTransportKind.Sse => McpTransport.Sse,
        _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport kind.")
    };

    public static McpTransportKind FromContract(McpTransport transport) => transport switch
    {
        McpTransport.Stdio => McpTransportKind.Stdio,
        McpTransport.Http => McpTransportKind.StreamableHttp,
        McpTransport.Sse => McpTransportKind.Sse,
        _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport.")
    };
}

/// <summary>
/// OAuth configuration metadata for an MCP server.
/// Secrets are stored strictly as vault references (<c>${secret:...}</c>), never raw plaintext.
/// </summary>
public sealed record McpOAuthConfig
{
    public bool Enabled { get; init; } = true;
    public string? ClientId { get; init; }
    public string? ClientSecretRef { get; init; }
    public string? RedirectUri { get; init; }
    public ImmutableArray<string> Scopes { get; init; } = [];
    public bool DynamicClientRegistration { get; init; } = true;

    /// <inheritdoc />
    public override string ToString()
        => $"McpOAuthConfig {{ Enabled = {Enabled}, ClientId = {ClientId ?? "<null>"}, HasClientSecretRef = {!string.IsNullOrEmpty(ClientSecretRef)}, Scopes = [{Scopes.Length}], DynamicClientRegistration = {DynamicClientRegistration} }}";
}

/// <summary>
/// Mesh-synced MCP server registration stored by <see cref="IMcpStore"/>.
/// Secret-bearing values are stored exclusively as vault references (<c>${secret:...}</c>).
/// <see cref="ToString"/> never prints headers, env values, secret references, or URL query strings.
/// </summary>
public sealed record McpServerRecord
{
    public required McpServerId ServerId { get; init; }
    public required string Name { get; init; }
    public required McpScope Scope { get; init; }
    public string? ScopeId { get; init; }
    public required McpTransportKind Transport { get; init; }
    public string? Command { get; init; }
    public ImmutableArray<string> Args { get; init; } = [];
    public string? Cwd { get; init; }
    public IReadOnlyDictionary<string, string> Env { get; init; } = ReadOnlyDictionary<string, string>.Empty;
    public string? Url { get; init; }
    public IReadOnlyDictionary<string, string> Headers { get; init; } = ReadOnlyDictionary<string, string>.Empty;
    public McpOAuthConfig? OAuth { get; init; }
    public bool Enabled { get; init; } = true;
    public ImmutableArray<string> HiddenTools { get; init; } = [];
    public string? SourcePath { get; init; }
    public DateTimeOffset CreatedAt { get; init; }
    public DateTimeOffset UpdatedAt { get; init; }

    public McpServerRegistration ToContract()
    {
        var endpoint = Transport == McpTransportKind.Stdio
            ? Command ?? string.Empty
            : McpRedactionHelper.StripQueryAndUserInfo(Url) ?? string.Empty;

        return new McpServerRegistration(ServerId, Name, Transport.ToContract(), endpoint);
    }

    /// <inheritdoc />
    public override string ToString()
    {
        var sb = new StringBuilder();
        sb.Append("McpServerRecord { ServerId = ").Append(ServerId.Value);
        sb.Append(", Name = ").Append(Name);
        sb.Append(", Scope = ").Append(Scope);
        if (ScopeId is not null)
        {
            sb.Append(", ScopeId = ").Append(ScopeId);
        }

        sb.Append(", Transport = ").Append(Transport);
        sb.Append(", Enabled = ").Append(Enabled);

        if (!string.IsNullOrEmpty(Command))
        {
            sb.Append(", Command = ").Append(McpRedactionHelper.RedactValue("command", Command));
        }

        if (Args.Length > 0)
        {
            sb.Append(", ArgsCount = ").Append(Args.Length);
        }

        if (!string.IsNullOrEmpty(Url))
        {
            sb.Append(", Url = ").Append(McpRedactionHelper.StripQueryAndUserInfo(Url));
        }

        if (Env.Count > 0)
        {
            sb.Append(", EnvKeys = [").Append(string.Join(", ", Env.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (Headers.Count > 0)
        {
            sb.Append(", HeaderNames = [").Append(string.Join(", ", Headers.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (HiddenTools.Length > 0)
        {
            sb.Append(", HiddenToolsCount = ").Append(HiddenTools.Length);
        }

        if (OAuth is not null)
        {
            sb.Append(", OAuth = ").Append(OAuth);
        }

        sb.Append(" }");
        return sb.ToString();
    }
}

/// <summary>
/// Input request for creating or updating an <see cref="McpServerRecord"/>.
/// </summary>
public sealed record McpServerRegistrationRequest
{
    public McpServerId? ServerId { get; init; }
    public required string Name { get; init; }
    public McpScope Scope { get; init; } = McpScope.Global;
    public string? ScopeId { get; init; }
    public required McpTransportKind Transport { get; init; }
    public string? Command { get; init; }
    public IReadOnlyList<string> Args { get; init; } = [];
    public string? Cwd { get; init; }
    public IReadOnlyDictionary<string, string> Env { get; init; } = ReadOnlyDictionary<string, string>.Empty;
    public string? Url { get; init; }
    public IReadOnlyDictionary<string, string> Headers { get; init; } = ReadOnlyDictionary<string, string>.Empty;
    public McpOAuthConfig? OAuth { get; init; }
    public bool Enabled { get; init; } = true;
    public IReadOnlyList<string> HiddenTools { get; init; } = [];
    public string? SourcePath { get; init; }

    /// <inheritdoc />
    public override string ToString()
    {
        var sb = new StringBuilder();
        sb.Append("McpServerRegistrationRequest {");
        if (ServerId is { } serverId)
        {
            sb.Append(" ServerId = ").Append(serverId.Value).Append(',');
        }

        sb.Append(" Name = ").Append(Name);
        sb.Append(", Scope = ").Append(Scope);
        if (ScopeId is not null)
        {
            sb.Append(", ScopeId = ").Append(ScopeId);
        }

        sb.Append(", Transport = ").Append(Transport);
        sb.Append(", Enabled = ").Append(Enabled);

        if (!string.IsNullOrEmpty(Command))
        {
            sb.Append(", Command = ").Append(McpRedactionHelper.RedactValue("command", Command));
        }

        if (Args.Count > 0)
        {
            sb.Append(", ArgsCount = ").Append(Args.Count);
        }

        if (!string.IsNullOrEmpty(Url))
        {
            sb.Append(", Url = ").Append(McpRedactionHelper.StripQueryAndUserInfo(Url));
        }

        if (Env.Count > 0)
        {
            sb.Append(", EnvKeys = [").Append(string.Join(", ", Env.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (Headers.Count > 0)
        {
            sb.Append(", HeaderNames = [").Append(string.Join(", ", Headers.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (HiddenTools.Count > 0)
        {
            sb.Append(", HiddenToolsCount = ").Append(HiddenTools.Count);
        }

        if (OAuth is not null)
        {
            sb.Append(", OAuth = ").Append(OAuth);
        }

        sb.Append(" }");
        return sb.ToString();
    }
}

/// <summary>
/// Secret-safe diagnostic produced during MCP validation, import, or compatibility checks.
/// </summary>
public sealed record McpDiagnostic(string Code, string Message, string? ServerName = null, string? Field = null);

/// <summary>
/// Warning emitted during <c>.mcp.json</c> import. Never contains raw credential values.
/// </summary>
public sealed record McpImportWarning(string Code, string ServerName, string Message);

/// <summary>
/// Entry rejected during <c>.mcp.json</c> import because it was invalid or contained raw credentials.
/// </summary>
public sealed record McpRejectedImportEntry(string ServerName, string ReasonCode, string Message);

/// <summary>
/// Result of parsing and validating an external <c>.mcp.json</c> document.
/// </summary>
public sealed record McpImportResult(
    string Flavor,
    string RootKey,
    IReadOnlyList<McpServerRegistrationRequest> Servers,
    IReadOnlyList<McpImportWarning> Warnings,
    IReadOnlyList<McpRejectedImportEntry> RejectedEntries)
{
    public bool HasWarnings => Warnings.Count > 0;
    public bool HasRejections => RejectedEntries.Count > 0;
}

/// <summary>
/// Explicit resolver invoked ONLY during ephemeral sandbox config materialization to expand
/// vault secret references (<c>${secret:mcp/token}</c>). Resolved plaintext is never persisted.
/// </summary>
public interface ISecretGrantResolver
{
    ValueTask<string?> ResolveSecretAsync(string secretReference, McpServerRecord server, CancellationToken ct = default);
}

/// <summary>
/// Ephemeral materialized harness MCP config ready to mount inside a sandbox.
/// <see cref="ToString"/> never emits <see cref="Content"/>, headers, env values, or secrets.
/// </summary>
public sealed record McpHarnessConfig(
    HarnessParity Harness,
    string Format,
    string TargetPath,
    string Content,
    IReadOnlyList<McpDiagnostic> Warnings)
{
    /// <inheritdoc />
    public override string ToString()
        => $"McpHarnessConfig {{ Harness = {Harness}, Format = {Format}, TargetPath = {TargetPath}, ContentBytes = {Encoding.UTF8.GetByteCount(Content)}, Warnings = {Warnings.Count} }}";
}

/// <summary>
/// Configuration options for the Noe MCP manager subsystem (N08).
/// </summary>
public sealed class NoeMcpOptions
{
    /// <summary>Optional path for atomic JSON file persistence. When <c>null</c>, uses in-memory storage.</summary>
    public string? StoreFilePath { get; set; }

    /// <summary>Maximum allowed UTF-8 byte size for imported <c>.mcp.json</c> documents (default 1 MiB).</summary>
    public int MaxConfigBytes { get; set; } = 1024 * 1024;

    /// <summary>Maximum allowed UTF-8 byte size for proxy tool JSON schemas (default 8 KiB).</summary>
    public int MaxProxySchemaBytes { get; set; } = 8 * 1024;

    /// <summary>Optional local peer identity used when checking OAuth refresh authority.</summary>
    public PeerId? LocalPeerId { get; set; }
}
