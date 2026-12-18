// NOE: C08e public MCP configuration parser, normalization, discovery, and serialization adapter.
using System.Text.Json;
using System.Text.Json.Nodes;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Public facade over CodeAlta's internal MCP configuration parsers (<c>McpConfigFormatAdapter</c>),
/// discovery engine (<c>McpConfigDiscovery</c>), bounded reader (<c>McpBoundedTextReader</c>),
/// policy loader (<c>McpPolicyLoader</c>), and built-in server registry (<c>McpBuiltInServers</c>).
/// </summary>
public static class McpConfigParserAdapter
{
    /// <summary>Synthetic source path assigned to in-memory session MCP servers.</summary>
    public const string SessionServersSourcePath = McpConfigDiscovery.SessionServersPath;

    /// <summary>Synthetic source path assigned to platform built-in MCP servers.</summary>
    public const string BuiltInServersSourcePath = McpBuiltInServers.SourcePath;

    /// <summary>
    /// Parses a strict CodeAlta MCP JSON document (<c>mcpServers</c> or <c>servers</c> root) without comments
    /// or trailing commas.
    /// </summary>
    /// <param name="json">Raw JSON text.</param>
    /// <param name="scope">Configuration scope to tag parsed definitions with.</param>
    /// <param name="sourcePath">Logical or filesystem source path to record on parsed definitions.</param>
    /// <returns>The parsed flavor, root key, and server definitions.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="json"/> is <see langword="null"/>.</exception>
    /// <exception cref="ArgumentException"><paramref name="sourcePath"/> is null or whitespace.</exception>
    /// <exception cref="InvalidDataException">The JSON structure or server definition is invalid.</exception>
    /// <exception cref="JsonException">The input is not valid JSON.</exception>
    public static NoeMcpConfigParseResult ParseConfig(string json, NoeMcpConfigScope scope, string sourcePath)
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        var document = McpConfigFormatAdapter.ParseDocument(json);
        var servers = McpConfigFormatAdapter.ReadServers(document, McpAdapterMapper.ToInternal(scope), sourcePath);
        return new NoeMcpConfigParseResult
        {
            Flavor = McpAdapterMapper.ToPublic(document.Flavor),
            RootKey = document.RootKey,
            Servers = servers.Count == 0 ? [] : [.. servers.Select(McpAdapterMapper.ToPublic)],
            SkippedServers = [],
        };
    }

    /// <summary>
    /// Parses an external tool MCP JSON document (such as <c>.mcp.json</c>, Claude, GitHub Copilot, VS Code,
    /// IntelliJ, or a bare root server map) with comment/trailing-comma support and lenient per-server skipping.
    /// </summary>
    /// <param name="json">Raw JSON or JSONC text.</param>
    /// <param name="scope">Configuration scope to tag parsed definitions with.</param>
    /// <param name="origin">Tool origin of the source file.</param>
    /// <param name="sourcePath">Logical or filesystem source path to record on parsed definitions.</param>
    /// <param name="context">Workspace and user home paths for resolving folder variables.</param>
    /// <returns>The parsed definitions plus any skipped entries with secret-safe reasons.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="json"/> is <see langword="null"/>.</exception>
    /// <exception cref="ArgumentException"><paramref name="sourcePath"/> is null or whitespace.</exception>
    /// <exception cref="InvalidDataException">The document root is not a valid MCP configuration object.</exception>
    /// <exception cref="JsonException">The input is not valid JSON/JSONC.</exception>
    public static NoeMcpConfigParseResult ParseExternalConfig(
        string json,
        NoeMcpConfigScope scope,
        NoeMcpConfigOrigin origin,
        string sourcePath,
        NoeMcpExternalContext context)
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        var document = McpConfigFormatAdapter.ParseExternalDocument(json);
        var servers = McpConfigFormatAdapter.ReadExternalServers(
            document,
            McpAdapterMapper.ToInternal(scope),
            McpAdapterMapper.ToInternal(origin),
            sourcePath,
            McpAdapterMapper.ToInternal(context),
            out var skipped);
        return new NoeMcpConfigParseResult
        {
            Flavor = McpAdapterMapper.ToPublic(document.Flavor),
            RootKey = document.RootKey,
            Servers = servers.Count == 0 ? [] : [.. servers.Select(McpAdapterMapper.ToPublic)],
            SkippedServers = skipped.Count == 0 ? [] : [.. skipped.Select(McpAdapterMapper.ToPublic)],
        };
    }

    /// <summary>
    /// Attempts to parse an external tool MCP JSON document, converting parse errors into a secret-safe diagnostic.
    /// </summary>
    /// <param name="json">Raw JSON or JSONC text.</param>
    /// <param name="scope">Configuration scope to tag parsed definitions with.</param>
    /// <param name="origin">Tool origin of the source file.</param>
    /// <param name="sourcePath">Logical or filesystem source path to record on parsed definitions.</param>
    /// <param name="context">Workspace and user home paths for resolving folder variables.</param>
    /// <param name="result">The parsed configuration on success; otherwise <see langword="null"/>.</param>
    /// <param name="diagnostic">A secret-safe diagnostic on failure; otherwise <see langword="null"/>.</param>
    /// <returns><see langword="true"/> when parsing succeeded; otherwise <see langword="false"/>.</returns>
    public static bool TryParseExternalConfig(
        string json,
        NoeMcpConfigScope scope,
        NoeMcpConfigOrigin origin,
        string sourcePath,
        NoeMcpExternalContext context,
        out NoeMcpConfigParseResult? result,
        out NoeMcpDiagnostic? diagnostic)
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        try
        {
            result = ParseExternalConfig(json, scope, origin, sourcePath, context);
            diagnostic = null;
            return true;
        }
        catch (Exception ex) when (ex is JsonException or InvalidDataException or ArgumentException)
        {
            result = null;
            diagnostic = new NoeMcpDiagnostic
            {
                Code = "invalid_mcp_config",
                Message = McpRedactor.RedactValue(null, ex.Message),
            };
            return false;
        }
    }

    /// <summary>
    /// Discovers MCP configuration sources across global, project, external, inherited, session, and built-in
    /// layers and computes the effective server overlay and shadowed entries.
    /// </summary>
    /// <param name="options">Discovery paths and options.</param>
    /// <returns>The resolved configuration snapshot.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="options"/> is <see langword="null"/>.</exception>
    public static NoeMcpConfigSnapshot Discover(NoeMcpConfigDiscoveryOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        var pathOptions = new McpConfigPathOptions
        {
            ProbeWritability = options.ProbeWritability,
            BoundedRead = options.BoundedRead,
            Home = options.Home,
            ProjectDirectory = options.ProjectDirectory,
            InheritedProjectDirectories = options.InheritedProjectDirectories,
            SessionServers = options.SessionServers.Count == 0
                ? []
                : [.. options.SessionServers.Select(McpAdapterMapper.ToInternal)],
        };
        if (options.BuiltInServers is not null)
        {
            pathOptions = pathOptions with
            {
                BuiltInServers = options.BuiltInServers.Count == 0
                    ? []
                    : [.. options.BuiltInServers.Select(McpAdapterMapper.ToInternal)],
            };
        }

        var snapshot = new McpConfigDiscovery().Discover(pathOptions);
        return McpAdapterMapper.ToPublic(snapshot);
    }

    /// <summary>
    /// Serializes a list of normalized server definitions into canonical MCP JSON for the requested target flavor.
    /// </summary>
    /// <param name="servers">The server definitions to render.</param>
    /// <param name="flavor">The target configuration schema flavor.</param>
    /// <returns>Indented JSON ending with a platform newline.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="servers"/> is <see langword="null"/>.</exception>
    public static string SerializeServers(
        IReadOnlyList<NoeMcpServerDefinition> servers,
        NoeMcpConfigFlavor flavor = NoeMcpConfigFlavor.CodeAlta)
    {
        ArgumentNullException.ThrowIfNull(servers);

        var internalFlavor = McpAdapterMapper.ToInternal(flavor);
        var rootKey = internalFlavor == McpConfigFlavor.Vscode ? "servers" : "mcpServers";
        var document = new McpConfigDocument
        {
            Root = new JsonObject
            {
                [rootKey] = new JsonObject(),
            },
            Flavor = internalFlavor,
            RootKey = rootKey,
        };

        foreach (var server in servers)
        {
            ArgumentNullException.ThrowIfNull(server, nameof(servers));
            McpConfigFormatAdapter.AddOrUpdateServer(document, McpAdapterMapper.ToInternal(server));
        }

        return McpConfigFormatAdapter.Serialize(document.Root);
    }

    /// <summary>
    /// Inserts or updates a server definition inside an existing MCP JSON document (or creates an empty
    /// CodeAlta document when <paramref name="existingJson"/> is null or whitespace), preserving unknown fields.
    /// </summary>
    /// <param name="existingJson">Existing JSON text, or <see langword="null"/>/whitespace to start a fresh document.</param>
    /// <param name="definition">The server definition to insert or update.</param>
    /// <returns>The updated indented JSON text.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="definition"/> is <see langword="null"/>.</exception>
    public static string UpsertServerInJson(string? existingJson, NoeMcpServerDefinition definition)
    {
        ArgumentNullException.ThrowIfNull(definition);

        var document = string.IsNullOrWhiteSpace(existingJson)
            ? McpConfigFormatAdapter.CreateEmptyDocument()
            : McpConfigFormatAdapter.ParseDocument(existingJson);
        McpConfigFormatAdapter.AddOrUpdateServer(document, McpAdapterMapper.ToInternal(definition));
        return McpConfigFormatAdapter.Serialize(document.Root);
    }

    /// <summary>
    /// Removes a server entry by key from an MCP JSON document.
    /// </summary>
    /// <param name="existingJson">Existing MCP JSON text.</param>
    /// <param name="serverKey">The server key to remove.</param>
    /// <param name="removed">Set to <see langword="true"/> when a matching server key was removed.</param>
    /// <returns>The updated indented JSON text.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="existingJson"/> is <see langword="null"/>.</exception>
    /// <exception cref="ArgumentException"><paramref name="serverKey"/> is null or whitespace.</exception>
    public static string RemoveServerFromJson(string existingJson, string serverKey, out bool removed)
    {
        ArgumentNullException.ThrowIfNull(existingJson);
        ArgumentException.ThrowIfNullOrWhiteSpace(serverKey);

        var document = McpConfigFormatAdapter.ParseDocument(existingJson);
        removed = McpConfigFormatAdapter.RemoveServer(document, serverKey);
        return McpConfigFormatAdapter.Serialize(document.Root);
    }

    /// <summary>
    /// Loads effective MCP policy settings from TOML configuration files.
    /// </summary>
    /// <param name="globalConfigPath">Path to the global <c>config.toml</c>, or <see langword="null"/>.</param>
    /// <param name="projectConfigPath">Path to the project <c>.alta/config.toml</c>, or <see langword="null"/>.</param>
    /// <param name="inheritedConfigPaths">Optional inherited project <c>config.toml</c> paths, nearest first.</param>
    /// <param name="globalConfigContent">Optional callback supplying global TOML content instead of reading from disk.</param>
    /// <param name="bounded">When <see langword="true"/> and no inherited paths are given, uses the bounded 1 MiB reader.</param>
    /// <returns>A public read-only policy snapshot.</returns>
    public static NoeMcpPolicySnapshot LoadPolicy(
        string? globalConfigPath,
        string? projectConfigPath,
        IReadOnlyList<string>? inheritedConfigPaths = null,
        Func<string?>? globalConfigContent = null,
        bool bounded = false)
    {
        var loader = new McpPolicyLoader(globalConfigContent);
        var policy = inheritedConfigPaths is { Count: > 0 }
            ? loader.Load(globalConfigPath, inheritedConfigPaths, projectConfigPath)
            : bounded
                ? loader.LoadBoundedForInventory(globalConfigPath, projectConfigPath)
                : loader.Load(globalConfigPath, projectConfigPath);
        return McpAdapterMapper.ToPublic(policy);
    }

    /// <summary>
    /// Reads a configuration text file using CodeAlta's 1 MiB bounded reader.
    /// </summary>
    /// <param name="path">The file path to read.</param>
    /// <returns>The file contents.</returns>
    /// <exception cref="InvalidDataException">The file exceeds the 1 MiB read limit.</exception>
    public static string ReadBoundedText(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        return McpBoundedTextReader.Read(path);
    }

    /// <summary>
    /// Gets the global MCP configuration file path (<c>&lt;root&gt;/mcp.json</c>) for the given home.
    /// </summary>
    /// <param name="home">The CodeAlta home/root specification.</param>
    /// <returns>The global <c>mcp.json</c> path.</returns>
    public static string GetGlobalConfigPath(McpHome home = default)
        => McpConfigDiscovery.GetGlobalConfigPath(home);

    /// <summary>
    /// Gets the project-local CodeAlta MCP configuration path (<c>&lt;project&gt;/.alta/mcp.json</c>).
    /// </summary>
    /// <param name="projectDirectory">The project directory path.</param>
    /// <returns>The project <c>.alta/mcp.json</c> path.</returns>
    public static string GetProjectConfigPath(string projectDirectory)
        => McpConfigDiscovery.GetProjectConfigPath(projectDirectory);

    /// <summary>
    /// Resolves the effective user home directory with environment fallbacks.
    /// </summary>
    /// <param name="userHomeDirectory">Optional explicit override.</param>
    /// <returns>The resolved home directory path.</returns>
    public static string GetUserHome(string? userHomeDirectory = null)
        => McpConfigDiscovery.GetUserHome(userHomeDirectory);

    /// <summary>
    /// Returns the built-in MCP servers available on the current machine.
    /// </summary>
    /// <returns>The machine's built-in MCP server definitions.</returns>
    public static IReadOnlyList<NoeMcpServerDefinition> GetBuiltInServers()
    {
        var builtIns = McpBuiltInServers.ForThisComputer();
        return builtIns.Count == 0 ? [] : [.. builtIns.Select(McpAdapterMapper.ToPublic)];
    }
}
