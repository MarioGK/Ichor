using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Registry.Mcp;

/// <summary>
/// Mesh-synced MCP manager implementing <see cref="IMcpRegistry"/>.
/// Enforces nullable scope uniqueness <c>(Scope, ScopeId, Name)</c>, secret-safe vault reference storage,
/// bounded <c>.mcp.json</c> import, 7-harness compatibility evaluation, single-authority OAuth refresh
/// delegation via <see cref="OAuthRefreshCoordinator"/>, and ephemeral harness config materialization.
/// </summary>
public sealed partial class McpRegistryService : IMcpRegistry
{
    private readonly IMcpStore _store;
    private readonly OAuthRefreshCoordinator _oauthCoordinator;
    private readonly McpCompatibilityMatrix _compatibilityMatrix;
    private readonly McpConfigImporter _importer;
    private readonly IMcpUpstreamAdapter _adapter;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _mutationGate = new(1, 1);

    [GeneratedRegex(@"\$\{secret:([A-Za-z0-9._:/-]+)\}", RegexOptions.CultureInvariant)]
    private static partial Regex SecretRefTokenRegex();

    public McpRegistryService(
        IMcpStore store,
        OAuthRefreshCoordinator? oauthCoordinator = null,
        McpCompatibilityMatrix? compatibilityMatrix = null,
        McpConfigImporter? importer = null,
        IMcpUpstreamAdapter? adapter = null,
        TimeProvider? timeProvider = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _oauthCoordinator = oauthCoordinator ?? new OAuthRefreshCoordinator();
        _compatibilityMatrix = compatibilityMatrix ?? McpCompatibilityMatrix.Default;
        _adapter = adapter ?? StandaloneMcpUpstreamAdapter.Default;
        _importer = importer ?? new McpConfigImporter(_adapter);
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    // -------------------------------------------------------------------------
    // IMcpRegistry (mesh contract)
    // -------------------------------------------------------------------------

    /// <inheritdoc />
    public async ValueTask<IReadOnlyList<McpServerRegistration>> ListAsync(CancellationToken ct = default)
    {
        var records = await _store.ListServersAsync(ct).ConfigureAwait(false);
        return records.Select(static r => r.ToContract()).ToArray();
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<McpServerRegistration>> RegisterAsync(
        McpServerRegistration server,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(server);

        var transport = McpTransportKindExtensions.FromContract(server.Transport);
        var request = new McpServerRegistrationRequest
        {
            ServerId = server.ServerId,
            Name = server.Name,
            Scope = McpScope.Global,
            ScopeId = null,
            Transport = transport,
            Command = transport == McpTransportKind.Stdio ? server.Endpoint : null,
            Url = transport == McpTransportKind.Stdio ? null : server.Endpoint
        };

        var result = await RegisterServerAsync(request, ct).ConfigureAwait(false);
        return result.IsSuccess
            ? NoeResult<McpServerRegistration>.Success(result.Value.ToContract())
            : NoeResult<McpServerRegistration>.Failure(result.Error);
    }

    /// <inheritdoc />
    public ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default)
        => _store.GetGrantAsync(grantId, ct);

    /// <inheritdoc />
    public async ValueTask<NoeResult<McpOAuthGrant>> RegisterGrantAsync(
        McpOAuthGrant grant,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(grant);

        if (grant.RefreshAuthorityPeerId == default)
        {
            return NoeResult<McpOAuthGrant>.Failure(
                NoeErrorCode.ValidationFailed,
                "An OAuth grant requires a valid refresh authority peer ID.");
        }

        if (string.IsNullOrWhiteSpace(grant.GrantId.Value))
        {
            return NoeResult<McpOAuthGrant>.Failure(
                NoeErrorCode.ValidationFailed,
                "An OAuth grant requires a non-empty grant ID.");
        }

        if (string.IsNullOrWhiteSpace(grant.SecretRef.Value))
        {
            return NoeResult<McpOAuthGrant>.Failure(
                NoeErrorCode.ValidationFailed,
                "An OAuth grant requires a non-empty vault secret reference.");
        }

        if (McpSecretValidator.LooksLikeRawCredential(grant.SecretRef.Value))
        {
            return NoeResult<McpOAuthGrant>.Failure(
                NoeErrorCode.ValidationFailed,
                "OAuth grant SecretRef must reference a vault secret, never a raw plaintext credential.");
        }

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var server = await _store.GetServerAsync(grant.ServerId, ct).ConfigureAwait(false);
            if (server is null)
            {
                return NoeResult<McpOAuthGrant>.Failure(
                    NoeErrorCode.NotFound,
                    $"MCP server '{grant.ServerId}' is not registered.");
            }

            var existing = await _store.GetGrantAsync(grant.GrantId, ct).ConfigureAwait(false);
            if (existing is not null)
            {
                if (existing == grant)
                {
                    return NoeResult<McpOAuthGrant>.Success(existing);
                }

                return NoeResult<McpOAuthGrant>.Failure(
                    NoeErrorCode.Conflict,
                    $"OAuth grant '{grant.GrantId}' is already registered.");
            }

            await _store.UpsertGrantAsync(grant, ct).ConfigureAwait(false);
            var coordinatorGrantId = new OAuthGrantId(grant.GrantId.Value);
            _oauthCoordinator.RegisterAuthority(coordinatorGrantId, grant.RefreshAuthorityPeerId);
            return NoeResult<McpOAuthGrant>.Success(grant);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    // -------------------------------------------------------------------------
    // Rich MCP Server CRUD (nullable scope uniqueness on (Scope, ScopeId, Name))
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<McpServerRecord>> RegisterServerAsync(
        McpServerRegistrationRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);

        var diagnostics = McpSecretValidator.Validate(request, _adapter);
        if (diagnostics.Count > 0)
        {
            return NoeResult<McpServerRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                diagnostics[0].Message);
        }

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var serverId = request.ServerId ?? McpServerId.New();
            var normalizedScopeId = request.Scope == McpScope.Global ? null : request.ScopeId!.Trim();
            var normalizedName = request.Name.Trim();

            var byId = await _store.GetServerAsync(serverId, ct).ConfigureAwait(false);
            if (byId is not null)
            {
                return NoeResult<McpServerRecord>.Failure(
                    NoeErrorCode.Conflict,
                    $"MCP server ID '{serverId}' is already registered.");
            }

            var byScope = await _store.GetServerByScopeAndNameAsync(request.Scope, normalizedScopeId, normalizedName, ct)
                .ConfigureAwait(false);
            if (byScope is not null)
            {
                return NoeResult<McpServerRecord>.Failure(
                    NoeErrorCode.Conflict,
                    $"MCP server '{normalizedName}' is already registered in scope ({request.Scope}, {normalizedScopeId ?? "<global>"}).");
            }

            var now = _timeProvider.GetUtcNow();
            var record = BuildRecord(serverId, normalizedName, request.Scope, normalizedScopeId, request, createdAt: now, updatedAt: now);
            await _store.UpsertServerAsync(record, ct).ConfigureAwait(false);
            return NoeResult<McpServerRecord>.Success(record);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    public ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default)
        => _store.GetServerAsync(serverId, ct);

    public ValueTask<McpServerRecord?> GetServerByNameAsync(
        McpScope scope,
        string? scopeId,
        string name,
        CancellationToken ct = default)
        => _store.GetServerByScopeAndNameAsync(scope, scopeId, name, ct);

    public async ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(
        McpScope? scope = null,
        string? scopeId = null,
        CancellationToken ct = default)
    {
        var all = await _store.ListServersAsync(ct).ConfigureAwait(false);
        if (scope is null)
        {
            return all;
        }

        return all
            .Where(s => s.Scope == scope.Value &&
                        (scope.Value == McpScope.Global || string.Equals(s.ScopeId, scopeId, StringComparison.Ordinal)))
            .ToArray();
    }

    public async ValueTask<NoeResult<McpServerRecord>> UpdateServerAsync(
        McpServerId serverId,
        McpServerRegistrationRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);

        var diagnostics = McpSecretValidator.Validate(request, _adapter);
        if (diagnostics.Count > 0)
        {
            return NoeResult<McpServerRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                diagnostics[0].Message);
        }

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var existing = await _store.GetServerAsync(serverId, ct).ConfigureAwait(false);
            if (existing is null)
            {
                return NoeResult<McpServerRecord>.Failure(
                    NoeErrorCode.NotFound,
                    $"MCP server '{serverId}' was not found.");
            }

            var normalizedScopeId = request.Scope == McpScope.Global ? null : request.ScopeId!.Trim();
            var normalizedName = request.Name.Trim();

            var conflict = await _store.GetServerByScopeAndNameAsync(request.Scope, normalizedScopeId, normalizedName, ct)
                .ConfigureAwait(false);
            if (conflict is not null && conflict.ServerId != serverId)
            {
                return NoeResult<McpServerRecord>.Failure(
                    NoeErrorCode.Conflict,
                    $"MCP server '{normalizedName}' is already registered in scope ({request.Scope}, {normalizedScopeId ?? "<global>"}).");
            }

            var now = _timeProvider.GetUtcNow();
            var updated = BuildRecord(serverId, normalizedName, request.Scope, normalizedScopeId, request, existing.CreatedAt, now);
            await _store.UpsertServerAsync(updated, ct).ConfigureAwait(false);
            return NoeResult<McpServerRecord>.Success(updated);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    public async ValueTask<NoeResult<bool>> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default)
    {
        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var deleted = await _store.DeleteServerAsync(serverId, ct).ConfigureAwait(false);
            return deleted
                ? NoeResult<bool>.Success(true)
                : NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"MCP server '{serverId}' was not found.");
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    // -------------------------------------------------------------------------
    // .mcp.json import
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<McpImportResult>> ImportConfigAsync(
        string json,
        McpScope scope = McpScope.Project,
        string? scopeId = null,
        string sourcePath = ".mcp.json",
        bool persistValidEntries = true,
        CancellationToken ct = default)
    {
        var parsed = _importer.Import(json, scope, scopeId, sourcePath);
        if (!parsed.IsSuccess)
        {
            return parsed;
        }

        if (persistValidEntries)
        {
            foreach (var server in parsed.Value.Servers)
            {
                var registered = await RegisterServerAsync(server, ct).ConfigureAwait(false);
                if (!registered.IsSuccess && registered.Error.Code != NoeErrorCode.Conflict)
                {
                    return NoeResult<McpImportResult>.Failure(registered.Error);
                }
            }
        }

        return parsed;
    }

    // -------------------------------------------------------------------------
    // 7-harness compatibility matrix
    // -------------------------------------------------------------------------

    public McpCompatibilityEntry EvaluateCompatibility(
        McpServerRecord server,
        HarnessParity harness,
        McpCompatibilityContext? context = null)
        => _compatibilityMatrix.Evaluate(server, harness, context);

    public IReadOnlyList<McpCompatibilityEntry> EvaluateCompatibilityMatrix(
        McpServerRecord server,
        McpCompatibilityContext? context = null)
        => _compatibilityMatrix.EvaluateAll(server, context);

    // -------------------------------------------------------------------------
    // Single OAuth refresh authority wiring (D10 OAuthRefreshCoordinator)
    // -------------------------------------------------------------------------

    /// <summary>
    /// Refreshes an MCP OAuth grant exclusively through <see cref="OAuthRefreshCoordinator"/>.
    /// Non-authority peers receive <see cref="DelegatedToAuthority"/> without invoking <paramref name="exchange"/>.
    /// Concurrent refreshes on the authority peer coalesce onto a single <paramref name="exchange"/> invocation.
    /// </summary>
    public async ValueTask<OAuthRefreshResult> RefreshGrantAsync(
        GrantId grantId,
        PeerId callerPeerId,
        Func<CancellationToken, Task> exchange,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(exchange);

        var grant = await _store.GetGrantAsync(grantId, ct).ConfigureAwait(false)
            ?? throw new InvalidOperationException($"MCP OAuth grant '{grantId}' is not registered.");

        var coordinatorGrantId = new OAuthGrantId(grant.GrantId.Value);
        // Ensure coordinator has the persisted authority registered (e.g., after restart from JSON store).
        _oauthCoordinator.RegisterAuthority(coordinatorGrantId, grant.RefreshAuthorityPeerId);

        return await _oauthCoordinator
            .RefreshIfAuthorityAsync(coordinatorGrantId, callerPeerId, exchange, ct)
            .ConfigureAwait(false);
    }

    /// <summary>
    /// Transfers OAuth refresh authority for <paramref name="grantId"/> atomically via <see cref="OAuthRefreshCoordinator"/>.
    /// </summary>
    public async ValueTask<bool> TransferGrantAuthorityAsync(
        GrantId grantId,
        PeerId currentAuthorityPeerId,
        PeerId nextAuthorityPeerId,
        CancellationToken ct = default)
    {
        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (nextAuthorityPeerId == default)
            {
                return false;
            }

            var grant = await _store.GetGrantAsync(grantId, ct).ConfigureAwait(false);
            if (grant is null || grant.RefreshAuthorityPeerId != currentAuthorityPeerId)
            {
                return false;
            }

            var coordinatorGrantId = new OAuthGrantId(grant.GrantId.Value);
            _oauthCoordinator.RegisterAuthority(coordinatorGrantId, grant.RefreshAuthorityPeerId);

            // Persist before transferring in-memory coordinator authority so a concurrent
            // RefreshGrantAsync cannot run under nextAuthorityPeerId if persistence fails.
            await _store.UpsertGrantAsync(grant with { RefreshAuthorityPeerId = nextAuthorityPeerId }, ct)
                .ConfigureAwait(false);

            bool transferred;
            try
            {
                transferred = await _oauthCoordinator
                    .TransferAuthorityAsync(coordinatorGrantId, currentAuthorityPeerId, nextAuthorityPeerId, ct)
                    .ConfigureAwait(false);
            }
            catch
            {
                await TryRevertGrantAsync(grant).ConfigureAwait(false);
                throw;
            }

            if (!transferred)
            {
                await TryRevertGrantAsync(grant).ConfigureAwait(false);
            }

            return transferred;
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    private async ValueTask TryRevertGrantAsync(McpOAuthGrant previousGrant)
    {
        try
        {
            await _store.UpsertGrantAsync(previousGrant, CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // Best-effort revert; never mask the original transfer exception or CAS failure.
        }
    }

    // -------------------------------------------------------------------------
    // Ephemeral sandbox harness MCP config materialization
    // -------------------------------------------------------------------------

    /// <summary>
    /// Builds a ready-to-mount harness MCP config. Secret references (<c>${secret:...}</c>) are expanded
    /// ONLY through <paramref name="secretResolver"/> during materialization; persisted records remain untouched.
    /// </summary>
    public async ValueTask<McpHarnessConfig> BuildHarnessMcpConfigAsync(
        HarnessParity harness,
        IReadOnlyList<McpServerRecord> servers,
        ISecretGrantResolver secretResolver,
        McpCompatibilityContext? compatibilityContext = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(servers);
        ArgumentNullException.ThrowIfNull(secretResolver);

        var warnings = new List<McpDiagnostic>();
        var materialized = new List<MaterializedServer>(servers.Count);

        foreach (var server in servers.Where(static s => s.Enabled).OrderBy(static s => s.Name, StringComparer.Ordinal))
        {
            var compat = _compatibilityMatrix.Evaluate(server, harness, compatibilityContext);
            if (compat.Status == McpCompatibilityStatus.Unsupported)
            {
                warnings.Add(new McpDiagnostic("unsupported_harness_transport", compat.Reason ?? $"Unsupported on {harness}.", server.Name));
                continue;
            }

            if (compat.Status == McpCompatibilityStatus.Degraded && compat.Reason is not null)
            {
                warnings.Add(new McpDiagnostic("degraded_harness_transport", compat.Reason, server.Name));
            }

            var env = await ExpandDictionaryAsync(server.Env, server, secretResolver, warnings, "env", ct).ConfigureAwait(false);
            var headers = await ExpandDictionaryAsync(server.Headers, server, secretResolver, warnings, "headers", ct).ConfigureAwait(false);
            materialized.Add(new MaterializedServer(server, env, headers));
        }

        return harness switch
        {
            HarnessParity.ClaudeCode => BuildJsonServerMapConfig(harness, "claude-mcp-config", ".mcp.json", "mcpServers", materialized, warnings, includeType: true),
            HarnessParity.OpenCodeV1 => BuildOpenCodeConfig(harness, materialized, warnings),
            HarnessParity.OpenCodeV2 => BuildOpenCodeConfig(harness, materialized, warnings),
            HarnessParity.Codex => BuildCodexTomlConfig(materialized, warnings),
            HarnessParity.Antigravity => BuildJsonServerMapConfig(harness, "antigravity-cli-disabled", ".antigravity/mcp.json", "mcpServers", materialized, warnings, includeType: true),
            HarnessParity.Pi => BuildJsonServerMapConfig(harness, "pi-extension-config", ".pi/mcp-extension.json", "servers", materialized, warnings, includeType: true),
            HarnessParity.DirectApi => BuildJsonServerMapConfig(harness, "direct-api-inproc", "inproc://noe/mcp.json", "mcpServers", materialized, warnings, includeType: true),
            _ => throw new ArgumentOutOfRangeException(nameof(harness), harness, "Unknown harness parity entry.")
        };
    }

    private sealed record MaterializedServer(
        McpServerRecord Server,
        IReadOnlyDictionary<string, string> Env,
        IReadOnlyDictionary<string, string> Headers);

    private static async ValueTask<IReadOnlyDictionary<string, string>> ExpandDictionaryAsync(
        IReadOnlyDictionary<string, string> source,
        McpServerRecord server,
        ISecretGrantResolver resolver,
        List<McpDiagnostic> warnings,
        string sectionName,
        CancellationToken ct)
    {
        if (source.Count == 0)
        {
            return new Dictionary<string, string>(StringComparer.Ordinal);
        }

        var result = new Dictionary<string, string>(source.Count, StringComparer.Ordinal);
        var resolvedCache = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in source)
        {
            var matches = SecretRefTokenRegex().Matches(value);
            if (matches.Count == 0)
            {
                result[key] = value;
                continue;
            }

            var sb = new StringBuilder(value.Length);
            int cursor = 0;
            bool failed = false;
            foreach (Match match in matches)
            {
                sb.Append(value, cursor, match.Index - cursor);
                var secretKey = match.Groups[1].Value;
                if (!resolvedCache.TryGetValue(secretKey, out var resolved))
                {
                    resolved = await resolver.ResolveSecretAsync(match.Value, server, ct).ConfigureAwait(false)
                        ?? await resolver.ResolveSecretAsync(secretKey, server, ct).ConfigureAwait(false);
                    if (resolved is null)
                    {
                        warnings.Add(new McpDiagnostic(
                            "missing_secret_grant",
                            $"Secret reference for '{sectionName}.{key}' could not be resolved during materialization.",
                            server.Name,
                            $"{sectionName}.{key}"));
                        failed = true;
                        break;
                    }

                    if (ContainsControlCharacter(resolved))
                    {
                        warnings.Add(new McpDiagnostic(
                            "invalid_resolved_secret",
                            $"Resolved secret for '{sectionName}.{key}' contained disallowed control characters.",
                            server.Name,
                            $"{sectionName}.{key}"));
                        failed = true;
                        break;
                    }

                    resolvedCache[secretKey] = resolved;
                }

                sb.Append(resolved);
                cursor = match.Index + match.Length;
            }

            if (!failed)
            {
                sb.Append(value, cursor, value.Length - cursor);
                result[key] = sb.ToString();
            }
        }

        return result;
    }

    private static bool ContainsControlCharacter(string value)
    {
        foreach (char ch in value)
        {
            if (ch < 0x20 || ch == 0x7F)
            {
                return true;
            }
        }

        return false;
    }

    private static McpHarnessConfig BuildJsonServerMapConfig(
        HarnessParity harness,
        string format,
        string targetPath,
        string rootKey,
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings,
        bool includeType)
    {
        var serverMap = new JsonObject();
        foreach (var item in servers)
        {
            var s = item.Server;
            var obj = new JsonObject();
            if (includeType)
            {
                obj["type"] = s.Transport switch
                {
                    McpTransportKind.Stdio => "stdio",
                    McpTransportKind.StreamableHttp => "http",
                    McpTransportKind.Sse => "sse",
                    _ => "stdio"
                };
            }

            if (s.Transport == McpTransportKind.Stdio)
            {
                obj["command"] = s.Command;
                if (s.Args.Length > 0)
                {
                    var argsArr = new JsonArray();
                    foreach (var arg in s.Args)
                    {
                        argsArr.Add(arg);
                    }

                    obj["args"] = argsArr;
                }

                if (!string.IsNullOrEmpty(s.Cwd))
                {
                    obj["cwd"] = s.Cwd;
                }

                if (item.Env.Count > 0)
                {
                    obj["env"] = ToJsonObject(item.Env);
                }
            }
            else
            {
                obj["url"] = s.Url;
                if (item.Headers.Count > 0)
                {
                    obj["headers"] = ToJsonObject(item.Headers);
                }
            }

            serverMap[s.Name] = obj;
        }

        var root = new JsonObject { [rootKey] = serverMap };
        var content = root.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        return new McpHarnessConfig(harness, format, targetPath, content, warnings);
    }

    private static McpHarnessConfig BuildOpenCodeConfig(
        HarnessParity harness,
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings)
    {
        var mcpMap = new JsonObject();
        foreach (var item in servers)
        {
            var s = item.Server;
            var obj = new JsonObject
            {
                ["type"] = "remote",
                ["url"] = s.Url,
                ["enabled"] = s.Enabled
            };

            if (item.Headers.Count > 0)
            {
                obj["headers"] = ToJsonObject(item.Headers);
            }

            mcpMap[s.Name] = obj;
        }

        var root = new JsonObject { ["mcp"] = mcpMap };
        var content = root.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        return new McpHarnessConfig(harness, "opencode-json", "opencode.json", content, warnings);
    }

    private static McpHarnessConfig BuildCodexTomlConfig(
        IReadOnlyList<MaterializedServer> servers,
        IReadOnlyList<McpDiagnostic> warnings)
    {
        var sb = new StringBuilder();
        foreach (var item in servers)
        {
            var s = item.Server;
            sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine("]");
            if (s.Transport == McpTransportKind.Stdio)
            {
                sb.Append("command = ").AppendLine(FormatTomlString(s.Command ?? string.Empty));
                if (s.Args.Length > 0)
                {
                    sb.Append("args = [")
                      .Append(string.Join(", ", s.Args.Select(FormatTomlString)))
                      .AppendLine("]");
                }

                if (item.Env.Count > 0)
                {
                    sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine(".env]");
                    foreach (var (k, v) in item.Env.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
                    {
                        sb.Append(FormatTomlKey(k)).Append(" = ").AppendLine(FormatTomlString(v));
                    }
                }
            }
            else
            {
                sb.Append("url = ").AppendLine(FormatTomlString(s.Url ?? string.Empty));
                if (item.Headers.Count > 0)
                {
                    sb.Append("[mcp_servers.").Append(FormatTomlKey(s.Name)).AppendLine(".http_headers]");
                    foreach (var (k, v) in item.Headers.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
                    {
                        sb.Append(FormatTomlKey(k)).Append(" = ").AppendLine(FormatTomlString(v));
                    }
                }
            }

            sb.AppendLine();
        }

        return new McpHarnessConfig(HarnessParity.Codex, "codex-config-toml", "CODEX_HOME/config.toml", sb.ToString(), warnings);
    }

    private static JsonObject ToJsonObject(IReadOnlyDictionary<string, string> dict)
    {
        var obj = new JsonObject();
        foreach (var (k, v) in dict.OrderBy(static kv => kv.Key, StringComparer.Ordinal))
        {
            obj[k] = v;
        }

        return obj;
    }

    private static string FormatTomlString(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (char ch in value)
        {
            switch (ch)
            {
                case '\\': sb.Append(@"\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\b': sb.Append(@"\b"); break;
                case '\t': sb.Append(@"\t"); break;
                case '\n': sb.Append(@"\n"); break;
                case '\f': sb.Append(@"\f"); break;
                case '\r': sb.Append(@"\r"); break;
                default:
                    if (ch < 0x20 || ch == 0x7F)
                    {
                        sb.Append(@"\u").Append(((int)ch).ToString("X4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(ch);
                    }
                    break;
            }
        }

        sb.Append('"');
        return sb.ToString();
    }

    private static string FormatTomlKey(string key)
    {
        foreach (char ch in key)
        {
            if (!char.IsAsciiLetterOrDigit(ch) && ch is not ('_' or '-'))
            {
                return FormatTomlString(key);
            }
        }

        return key;
    }

    private static McpServerRecord BuildRecord(
        McpServerId serverId,
        string name,
        McpScope scope,
        string? scopeId,
        McpServerRegistrationRequest request,
        DateTimeOffset createdAt,
        DateTimeOffset updatedAt)
        => new()
        {
            ServerId = serverId,
            Name = name,
            Scope = scope,
            ScopeId = scopeId,
            Transport = request.Transport,
            Command = request.Transport == McpTransportKind.Stdio ? request.Command : null,
            Args = [.. request.Args],
            Cwd = request.Cwd,
            Env = new Dictionary<string, string>(request.Env, StringComparer.Ordinal),
            Url = request.Transport == McpTransportKind.Stdio ? null : request.Url,
            Headers = new Dictionary<string, string>(request.Headers, StringComparer.OrdinalIgnoreCase),
            OAuth = request.OAuth,
            Enabled = request.Enabled,
            HiddenTools = [.. request.HiddenTools],
            SourcePath = request.SourcePath,
            CreatedAt = createdAt,
            UpdatedAt = updatedAt
        };
}
