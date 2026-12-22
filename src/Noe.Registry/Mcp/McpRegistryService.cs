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
public sealed partial class McpRegistryService : IMcpRegistry, IDisposable
{
    private readonly IMcpStore _store;
    private readonly OAuthRefreshCoordinator _oauthCoordinator;
    private readonly McpCompatibilityMatrix _compatibilityMatrix;
    private readonly McpConfigImporter _importer;
    private readonly IMcpUpstreamAdapter _adapter;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _mutationGate = new(1, 1);
    private int _disposed;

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

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _mutationGate.Dispose();
        }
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
    public ValueTask<McpHarnessConfig> BuildHarnessMcpConfigAsync(
        HarnessParity harness,
        IReadOnlyList<McpServerRecord> servers,
        ISecretGrantResolver secretResolver,
        McpCompatibilityContext? compatibilityContext = null,
        CancellationToken ct = default) =>
        McpHarnessConfigBuilder.BuildAsync(harness, servers, _compatibilityMatrix, secretResolver, compatibilityContext, ct);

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
