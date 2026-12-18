// NOE: C08e public MCP adapter models wrapping CodeAlta.Plugin.Mcp internal configuration and policy types.
using System.Collections.ObjectModel;
using System.Text;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Describes the scope of an MCP configuration source.
/// </summary>
public enum NoeMcpConfigScope
{
    /// <summary>User-global configuration.</summary>
    Global,

    /// <summary>Project-local configuration.</summary>
    Project,
}

/// <summary>
/// Describes the JSON schema flavor of an MCP configuration document.
/// </summary>
public enum NoeMcpConfigFlavor
{
    /// <summary>CodeAlta-native <c>mcpServers</c> configuration format.</summary>
    CodeAlta,

    /// <summary>GitHub Copilot CLI MCP configuration format (<c>local</c> / <c>tools</c>).</summary>
    Copilot,

    /// <summary>Visual Studio Code <c>servers</c> configuration format.</summary>
    Vscode,

    /// <summary>Claude MCP configuration format (explicit <c>stdio</c> / <c>http</c> / <c>sse</c> types).</summary>
    Claude,

    /// <summary>IntelliJ MCP configuration format (untyped URL entries).</summary>
    Intellij,
}

/// <summary>
/// Identifies the tool origin of an MCP configuration file.
/// </summary>
public enum NoeMcpConfigOrigin
{
    /// <summary>CodeAlta configuration file (<c>.alta/mcp.json</c> or <c>~/.alta/mcp.json</c>).</summary>
    CodeAlta,

    /// <summary>Shared project MCP configuration file (<c>.mcp.json</c>).</summary>
    Common,

    /// <summary>GitHub Copilot configuration file (<c>.github/mcp.json</c> or <c>~/.copilot/mcp-config.json</c>).</summary>
    Copilot,

    /// <summary>Visual Studio Code workspace configuration file (<c>.vscode/mcp.json</c>).</summary>
    Vscode,
}

/// <summary>
/// Identifies the transport kind of an MCP server definition.
/// </summary>
public enum NoeMcpTransportKind
{
    /// <summary>Standard input/output local process transport.</summary>
    Stdio,

    /// <summary>HTTP, Streamable HTTP, or Server-Sent Events (SSE) remote transport.</summary>
    Http,
}

/// <summary>
/// Explains why a server entry in an external MCP configuration file was skipped during import.
/// </summary>
public enum NoeMcpSkipReason
{
    /// <summary>The server definition is structurally invalid or uses an unsupported transport.</summary>
    Invalid,

    /// <summary>The server references an interactive Visual Studio Code <c>${input:...}</c> placeholder.</summary>
    InputVariable,

    /// <summary>The server references an unrecognized placeholder variable.</summary>
    UnknownVariable,

    /// <summary>The server loads environment variables from an unsupported <c>envFile</c>.</summary>
    EnvironmentFile,
}

/// <summary>
/// OAuth configuration parsed from an MCP HTTP server definition.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> never includes <see cref="ClientSecret"/>.
/// </remarks>
public sealed record NoeMcpOAuthConfig
{
    /// <summary>Gets a value indicating whether OAuth is enabled for the server.</summary>
    public bool Enabled { get; init; } = true;

    /// <summary>Gets the configured OAuth client identifier, if any.</summary>
    public string? ClientId { get; init; }

    /// <summary>Gets the configured OAuth client secret, if any.</summary>
    public string? ClientSecret { get; init; }

    /// <summary>Gets the configured OAuth client metadata document URI, if any.</summary>
    public string? ClientMetadataDocumentUri { get; init; }

    /// <summary>Gets the configured OAuth loopback redirect URI, if any.</summary>
    public string? RedirectUri { get; init; }

    /// <summary>Gets the requested OAuth scopes.</summary>
    public IReadOnlyList<string> Scopes { get; init; } = [];

    /// <summary>Gets a value indicating whether dynamic client registration is enabled.</summary>
    public bool DynamicClientRegistration { get; init; } = true;

    /// <summary>
    /// Returns a copy of this configuration with <see cref="ClientSecret"/> redacted when present.
    /// </summary>
    /// <returns>A secret-safe copy of this configuration.</returns>
    public NoeMcpOAuthConfig ToRedacted() => this with
    {
        ClientSecret = string.IsNullOrEmpty(ClientSecret) ? ClientSecret : "[redacted]",
    };

    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpOAuthConfig {{ Enabled = {Enabled}, ClientId = {ClientId ?? "<null>"}, HasClientSecret = {!string.IsNullOrEmpty(ClientSecret)}, RedirectUri = {McpRedactor.RedactUrl(RedirectUri) ?? "<null>"}, Scopes = [{Scopes.Count}], DynamicClientRegistration = {DynamicClientRegistration} }}";
}

/// <summary>
/// Metadata describing the cached OAuth token state for an MCP HTTP server without exposing token values.
/// </summary>
public sealed record NoeMcpOAuthTokenStatus
{
    /// <summary>Gets the logical MCP server key.</summary>
    public required string Server { get; init; }

    /// <summary>Gets a value indicating whether a usable cached token record exists.</summary>
    public bool HasToken { get; init; }

    /// <summary>Gets the OAuth token type (for example <c>Bearer</c>), if present.</summary>
    public string? TokenType { get; init; }

    /// <summary>Gets the granted OAuth scope string, if present.</summary>
    public string? Scope { get; init; }

    /// <summary>Gets the timestamp when the token was obtained, if known.</summary>
    public DateTimeOffset? ObtainedAt { get; init; }

    /// <summary>Gets the computed token expiration timestamp, if known.</summary>
    public DateTimeOffset? ExpiresAt { get; init; }

    /// <summary>Gets the path to the token cache file, if known.</summary>
    public string? Path { get; init; }
}

/// <summary>
/// Normalized MCP server definition parsed from configuration files or created programmatically.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> redacts URL query secrets, secret-like arguments, environment values, header values,
/// and OAuth client secrets so raw credentials are never emitted to logs or diagnostics.
/// </remarks>
public sealed record NoeMcpServerDefinition
{
    /// <summary>Gets the unique server key within its configuration map.</summary>
    public required string Key { get; init; }

    /// <summary>Gets the transport kind.</summary>
    public required NoeMcpTransportKind Transport { get; init; }

    /// <summary>Gets the configuration scope where the definition originated.</summary>
    public required NoeMcpConfigScope SourceScope { get; init; }

    /// <summary>Gets the file path or synthetic source URI where the definition originated.</summary>
    public required string SourcePath { get; init; }

    /// <summary>Gets the detected configuration format flavor.</summary>
    public required NoeMcpConfigFlavor SourceFlavor { get; init; }

    /// <summary>Gets the configuration origin.</summary>
    public NoeMcpConfigOrigin SourceOrigin { get; init; }

    /// <summary>Gets the command executable for stdio servers.</summary>
    public string? Command { get; init; }

    /// <summary>Gets the command arguments for stdio servers.</summary>
    public IReadOnlyList<string> Args { get; init; } = [];

    /// <summary>Gets the working directory for stdio servers.</summary>
    public string? Cwd { get; init; }

    /// <summary>Gets the environment variable definitions for stdio servers.</summary>
    public IReadOnlyDictionary<string, string> Env { get; init; } = ReadOnlyDictionary<string, string>.Empty;

    /// <summary>Gets the endpoint URL for HTTP/SSE/streamable-HTTP servers.</summary>
    public string? Url { get; init; }

    /// <summary>Gets the HTTP headers configured for HTTP/SSE/streamable-HTTP servers.</summary>
    public IReadOnlyDictionary<string, string> Headers { get; init; } = ReadOnlyDictionary<string, string>.Empty;

    /// <summary>Gets the optional OAuth settings for HTTP servers.</summary>
    public NoeMcpOAuthConfig? OAuth { get; init; }

    /// <summary>
    /// Returns a copy of this server definition with sensitive fields redacted via <see cref="McpRedactionAdapter"/>.
    /// </summary>
    /// <returns>A secret-safe copy of this definition.</returns>
    public NoeMcpServerDefinition ToRedacted() => this with
    {
        Args = McpRedactor.RedactArguments(Args),
        Url = McpRedactor.RedactUrl(Url),
        Env = McpRedactor.RedactDictionary(Env),
        Headers = McpRedactor.RedactDictionary(Headers),
        OAuth = OAuth?.ToRedacted(),
    };

    /// <inheritdoc />
    public override string ToString()
    {
        var sb = new StringBuilder();
        sb.Append("NoeMcpServerDefinition { Key = ").Append(Key);
        sb.Append(", Transport = ").Append(Transport);
        sb.Append(", SourceScope = ").Append(SourceScope);
        sb.Append(", SourceFlavor = ").Append(SourceFlavor);
        sb.Append(", SourceOrigin = ").Append(SourceOrigin);
        sb.Append(", SourcePath = ").Append(SourcePath);
        if (!string.IsNullOrEmpty(Command))
        {
            sb.Append(", Command = ").Append(Command);
        }

        if (Args.Count > 0)
        {
            sb.Append(", Args = [").Append(string.Join(", ", McpRedactor.RedactArguments(Args))).Append(']');
        }

        if (!string.IsNullOrEmpty(Cwd))
        {
            sb.Append(", Cwd = ").Append(Cwd);
        }

        if (!string.IsNullOrEmpty(Url))
        {
            sb.Append(", Url = ").Append(McpRedactor.RedactUrl(Url));
        }

        if (Env.Count > 0)
        {
            sb.Append(", EnvKeys = [").Append(string.Join(", ", Env.Keys.Order(StringComparer.Ordinal))).Append(']');
        }

        if (Headers.Count > 0)
        {
            sb.Append(", HeaderNames = [").Append(string.Join(", ", Headers.Keys.Order(StringComparer.Ordinal))).Append(']');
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
/// Describes a server entry from an external configuration file that could not be imported.
/// </summary>
public sealed record NoeMcpSkippedServer
{
    /// <summary>Gets the skipped server key.</summary>
    public required string Key { get; init; }

    /// <summary>Gets the configuration scope of the source file.</summary>
    public required NoeMcpConfigScope Scope { get; init; }

    /// <summary>Gets the origin of the source file.</summary>
    public required NoeMcpConfigOrigin Origin { get; init; }

    /// <summary>Gets the source file path.</summary>
    public required string Path { get; init; }

    /// <summary>Gets the structured reason the server was skipped.</summary>
    public required NoeMcpSkipReason Reason { get; init; }

    /// <summary>Gets a secret-free diagnostic message describing why the server was skipped.</summary>
    public required string Message { get; init; }
}

/// <summary>
/// Represents a discovered MCP configuration source file and its parsed contents.
/// </summary>
public sealed record NoeMcpConfigSource
{
    /// <summary>Gets the inherited project directory index when inherited from a parent folder, or <see langword="null"/>.</summary>
    public int? InheritedIndex { get; init; }

    /// <summary>Gets the configuration scope.</summary>
    public required NoeMcpConfigScope Scope { get; init; }

    /// <summary>Gets the configuration origin.</summary>
    public NoeMcpConfigOrigin Origin { get; init; }

    /// <summary>Gets the source file path or synthetic URI.</summary>
    public required string Path { get; init; }

    /// <summary>Gets a value indicating whether the source file exists.</summary>
    public bool Exists { get; init; }

    /// <summary>Gets a value indicating whether the parent directory exists.</summary>
    public bool DirectoryExists { get; init; }

    /// <summary>Gets a value indicating whether the source was probed as writable.</summary>
    public bool IsWritable { get; init; }

    /// <summary>Gets the detected configuration flavor, if parsed.</summary>
    public NoeMcpConfigFlavor? Flavor { get; init; }

    /// <summary>Gets the top-level JSON root key (<c>mcpServers</c>, <c>servers</c>, or empty for root server maps).</summary>
    public string? RootKey { get; init; }

    /// <summary>Gets a value indicating whether the source parsed without fatal errors.</summary>
    public bool IsValid { get; init; } = true;

    /// <summary>Gets a secret-free diagnostic message when <see cref="IsValid"/> is <see langword="false"/>.</summary>
    public string? Diagnostic { get; init; }

    /// <summary>Gets the servers parsed from this source.</summary>
    public IReadOnlyList<NoeMcpServerDefinition> Servers { get; init; } = [];

    /// <summary>Gets the servers skipped while importing this external source.</summary>
    public IReadOnlyList<NoeMcpSkippedServer> SkippedServers { get; init; } = [];
}

/// <summary>
/// Represents a winning MCP server definition after precedence overlay resolution.
/// </summary>
public sealed record NoeMcpEffectiveServer
{
    /// <summary>Gets the inherited directory index when sourced from an inherited root, or <see langword="null"/>.</summary>
    public int? InheritedIndex { get; init; }

    /// <summary>Gets the winning server definition.</summary>
    public required NoeMcpServerDefinition Definition { get; init; }

    /// <summary>Gets a value indicating whether this project definition overrides a global definition.</summary>
    public bool OverridesGlobal { get; init; }

    /// <summary>Gets the shadowed global definition when <see cref="OverridesGlobal"/> is <see langword="true"/>.</summary>
    public NoeMcpServerDefinition? ShadowedGlobalDefinition { get; init; }
}

/// <summary>
/// Represents a server definition shadowed by a higher-precedence source with the same key.
/// </summary>
public sealed record NoeMcpShadowedServer
{
    /// <summary>Gets the shadowed server definition.</summary>
    public required NoeMcpServerDefinition Definition { get; init; }

    /// <summary>Gets the higher-precedence server definition that won.</summary>
    public required NoeMcpServerDefinition OverriddenBy { get; init; }
}

/// <summary>
/// Complete MCP configuration discovery snapshot across CodeAlta and external tool sources.
/// </summary>
public sealed record NoeMcpConfigSnapshot
{
    /// <summary>Gets the native CodeAlta configuration sources.</summary>
    public IReadOnlyList<NoeMcpConfigSource> Sources { get; init; } = [];

    /// <summary>Gets the discovered external, inherited, session, and built-in sources.</summary>
    public IReadOnlyList<NoeMcpConfigSource> ExternalSources { get; init; } = [];

    /// <summary>Gets the resolved effective servers ordered by key.</summary>
    public IReadOnlyList<NoeMcpEffectiveServer> EffectiveServers { get; init; } = [];

    /// <summary>Gets the shadowed server definitions ordered by key.</summary>
    public IReadOnlyList<NoeMcpShadowedServer> ShadowedServers { get; init; } = [];

    /// <summary>Gets the default write scope based on whether a project directory was supplied.</summary>
    public NoeMcpConfigScope DefaultWriteScope { get; init; }
}

/// <summary>
/// Result of parsing a single MCP configuration JSON payload.
/// </summary>
public sealed record NoeMcpConfigParseResult
{
    /// <summary>Gets the detected configuration flavor.</summary>
    public required NoeMcpConfigFlavor Flavor { get; init; }

    /// <summary>Gets the detected root property name (<c>mcpServers</c>, <c>servers</c>, or empty for root server maps).</summary>
    public required string RootKey { get; init; }

    /// <summary>Gets the parsed server definitions.</summary>
    public IReadOnlyList<NoeMcpServerDefinition> Servers { get; init; } = [];

    /// <summary>Gets the skipped server entries (populated for lenient external parsing).</summary>
    public IReadOnlyList<NoeMcpSkippedServer> SkippedServers { get; init; } = [];
}

/// <summary>
/// Secret-safe diagnostic reported by MCP parsing, validation, expansion, or tool forwarding.
/// </summary>
public sealed record NoeMcpDiagnostic
{
    /// <summary>Gets the machine-readable diagnostic code.</summary>
    public required string Code { get; init; }

    /// <summary>Gets the secret-safe human-readable diagnostic message.</summary>
    public required string Message { get; init; }

    /// <summary>Gets the associated MCP server key, if any.</summary>
    public string? Server { get; init; }

    /// <summary>Gets the associated MCP tool name, if any.</summary>
    public string? Tool { get; init; }

    /// <summary>Gets the associated transport label (<c>stdio</c> or <c>http</c>), if any.</summary>
    public string? Transport { get; init; }
}

/// <summary>
/// Folder context used to normalize external MCP placeholders such as <c>${workspaceFolder}</c> and <c>${userHome}</c>.
/// </summary>
/// <param name="ProjectDirectory">The project directory, or <see langword="null"/> for global scope.</param>
/// <param name="UserHome">The user home directory used for <c>${userHome}</c>.</param>
public readonly record struct NoeMcpExternalContext(string? ProjectDirectory, string UserHome);

/// <summary>
/// Options controlling MCP configuration discovery across global, project, external, inherited, and session sources.
/// </summary>
public sealed record NoeMcpConfigDiscoveryOptions
{
    /// <summary>Gets a value indicating whether to probe source files and directories for writability.</summary>
    public bool ProbeWritability { get; init; }

    /// <summary>Gets whether CodeAlta files should use the 1 MiB bounded reader; <see langword="null"/> follows CodeAlta defaults.</summary>
    public bool? BoundedRead { get; init; }

    /// <summary>Gets the user home directory override, if any.</summary>
    public string? UserHomeDirectory { get; init; }

    /// <summary>Gets the CodeAlta root directory override, if any.</summary>
    public string? CodeAltaRoot { get; init; }

    /// <summary>Gets or initializes the home and CodeAlta root pair together.</summary>
    public McpHome Home
    {
        get => new(UserHomeDirectory, CodeAltaRoot) { ResolveCopilotFolder = _resolveCopilotFolder };
        init => (UserHomeDirectory, CodeAltaRoot, _resolveCopilotFolder) = (value.UserHomeDirectory, value.CodeAltaRoot, value.ResolveCopilotFolder);
    }

    private readonly Func<string?>? _resolveCopilotFolder;

    /// <summary>Gets the project directory whose MCP files are discovered, if any.</summary>
    public string? ProjectDirectory { get; init; }

    /// <summary>Gets inherited parent project directories, nearest first.</summary>
    public IReadOnlyList<string> InheritedProjectDirectories { get; init; } = [];

    /// <summary>Gets in-memory session server definitions to overlay after project CodeAlta config.</summary>
    public IReadOnlyList<NoeMcpServerDefinition> SessionServers { get; init; } = [];

    /// <summary>Gets explicit built-in server definitions, or <see langword="null"/> to use platform defaults.</summary>
    public IReadOnlyList<NoeMcpServerDefinition>? BuiltInServers { get; init; }
}

/// <summary>
/// Read-only public snapshot of MCP policy settings loaded from <c>config.toml</c>.
/// </summary>
public sealed record NoeMcpPolicySnapshot
{
    /// <summary>Gets whether MCP integration is enabled globally.</summary>
    public bool Enabled { get; init; } = true;

    /// <summary>Gets whether MCP servers may connect on startup.</summary>
    public bool ConnectOnStartup { get; init; } = true;

    /// <summary>Gets the default startup timeout in milliseconds.</summary>
    public int StartupTimeoutMs { get; init; } = 30000;

    /// <summary>Gets the default tool call timeout in milliseconds.</summary>
    public int ToolTimeoutMs { get; init; } = 60000;

    /// <summary>Gets the maximum tool output length in characters.</summary>
    public int MaxToolOutputChars { get; init; } = 120000;

    /// <summary>Gets whether MCP servers are summarized in prompts.</summary>
    public bool DiscoverInPrompt { get; init; } = true;

    /// <summary>Gets the maximum number of servers listed in a prompt summary.</summary>
    public int PromptMaxServers { get; init; } = 10;

    /// <summary>Gets the maximum number of tools listed in a prompt summary.</summary>
    public int PromptMaxTools { get; init; } = 20;

    /// <summary>Gets the direct tool exposure policy (<c>auto</c>, <c>none</c>, <c>allowlist</c>, or <c>all</c>).</summary>
    public string DirectExposure { get; init; } = "auto";

    /// <summary>Gets the direct tool exposure count threshold for <c>auto</c> mode.</summary>
    public int DirectToolThreshold { get; init; } = 40;

    /// <summary>Gets the configured config scope mode.</summary>
    public string ConfigScopes { get; init; } = "auto";

    /// <summary>Gets the preferred configuration write scope.</summary>
    public string PreferredWriteScope { get; init; } = "project";

    /// <summary>Gets per-server policy overrides keyed by server key.</summary>
    public IReadOnlyDictionary<string, NoeMcpServerPolicySnapshot> Servers { get; init; } = ReadOnlyDictionary<string, NoeMcpServerPolicySnapshot>.Empty;

    /// <summary>Gets space allowlists per server key from global policy.</summary>
    public IReadOnlyDictionary<string, IReadOnlyList<string>> ServerSpaces { get; init; } = ReadOnlyDictionary<string, IReadOnlyList<string>>.Empty;
}

/// <summary>
/// Read-only public snapshot of per-server MCP policy settings.
/// </summary>
public sealed record NoeMcpServerPolicySnapshot
{
    /// <summary>Gets whether the server is explicitly enabled or disabled.</summary>
    public bool? Enabled { get; init; }

    /// <summary>Gets whether the server is required.</summary>
    public bool? Required { get; init; }

    /// <summary>Gets the server-specific direct exposure mode, if set.</summary>
    public string? DirectExposure { get; init; }

    /// <summary>Gets tools configured for eager/direct exposure.</summary>
    public IReadOnlyList<string> DirectTools { get; init; } = [];

    /// <summary>Gets the allowlisted tool names, if non-empty.</summary>
    public IReadOnlyList<string> AllowedTools { get; init; } = [];

    /// <summary>Gets explicitly disabled tool names.</summary>
    public IReadOnlyList<string> DisabledTools { get; init; } = [];

    /// <summary>Gets explicitly disabled skill URIs or names.</summary>
    public IReadOnlyList<string> DisabledSkills { get; init; } = [];

    /// <summary>Gets the inherited repository name that locked this server disabled, if any.</summary>
    public string? DisabledByRepository { get; init; }

    /// <summary>Gets tool disable locks inherited from parent repositories.</summary>
    public IReadOnlyDictionary<string, string> ToolLocks { get; init; } = ReadOnlyDictionary<string, string>.Empty;

    /// <summary>Gets skill disable locks inherited from parent repositories.</summary>
    public IReadOnlyDictionary<string, string> SkillLocks { get; init; } = ReadOnlyDictionary<string, string>.Empty;

    /// <summary>Gets the server-specific startup timeout in milliseconds, if set.</summary>
    public int? StartupTimeoutMs { get; init; }

    /// <summary>Gets the server-specific tool timeout in milliseconds, if set.</summary>
    public int? ToolTimeoutMs { get; init; }
}
