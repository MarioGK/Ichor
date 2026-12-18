using System.Text;
using System.Text.Json;
using Noe.Primitives;

namespace Noe.Registry.Mcp;

/// <summary>
/// Parses and validates external <c>.mcp.json</c>, Claude, and VS Code MCP configuration documents
/// bounded to 1 MiB. Refuses entries containing raw plaintext credentials and emits secret-safe warnings.
/// </summary>
public sealed class McpConfigImporter
{
    public const int DefaultMaxConfigBytes = 1024 * 1024;

    private readonly IMcpUpstreamAdapter _adapter;
    private readonly int _maxConfigBytes;

    public McpConfigImporter(IMcpUpstreamAdapter? adapter = null, int maxConfigBytes = DefaultMaxConfigBytes)
    {
        if (maxConfigBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxConfigBytes), maxConfigBytes, "Max config size must be positive.");
        }

        _adapter = adapter ?? StandaloneMcpUpstreamAdapter.Default;
        _maxConfigBytes = maxConfigBytes;
    }

    public static McpConfigImporter Default { get; } = new();

    /// <summary>
    /// Reads a configuration stream bounded to the configured byte ceiling and imports it.
    /// </summary>
    public async ValueTask<NoeResult<McpImportResult>> ImportFromStreamAsync(
        Stream stream,
        McpScope scope = McpScope.Project,
        string? scopeId = null,
        string sourcePath = ".mcp.json",
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(stream);

        if (scope == McpScope.Project && string.IsNullOrWhiteSpace(scopeId))
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.ValidationFailed,
                "Project-scoped MCP import requires a non-empty scopeId.");
        }

        if (scope == McpScope.Global && scopeId is not null)
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.ValidationFailed,
                "Global MCP import cannot specify a scopeId.");
        }

        long maxBytesPlusOne = (long)_maxConfigBytes + 1;
        var buffer = new byte[(int)Math.Min(maxBytesPlusOne, 64 * 1024)];
        using var memory = new MemoryStream();
        long totalRead = 0;

        while (true)
        {
            int toRead = (int)Math.Min(buffer.Length, maxBytesPlusOne - totalRead);
            int read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }

            totalRead += read;
            if (totalRead > _maxConfigBytes)
            {
                return NoeResult<McpImportResult>.Failure(
                    NoeErrorCode.BudgetExceeded,
                    $"MCP configuration '{sourcePath}' exceeds maximum allowed size of {_maxConfigBytes} bytes.");
            }

            memory.Write(buffer, 0, read);
        }

        var json = Encoding.UTF8.GetString(memory.GetBuffer(), 0, (int)memory.Length);
        return Import(json, scope, scopeId, sourcePath);
    }

    /// <summary>
    /// Parses and validates an MCP JSON payload bounded to the configured byte ceiling.
    /// Any server entry containing raw plaintext credentials is refused and never returned in
    /// <see cref="McpImportResult.Servers"/>; a secret-safe warning is recorded instead.
    /// </summary>
    public NoeResult<McpImportResult> Import(
        string json,
        McpScope scope = McpScope.Project,
        string? scopeId = null,
        string sourcePath = ".mcp.json")
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        if (Encoding.UTF8.GetByteCount(json) > _maxConfigBytes)
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.BudgetExceeded,
                $"MCP configuration '{sourcePath}' exceeds maximum allowed size of {_maxConfigBytes} bytes.");
        }

        if (scope == McpScope.Project && string.IsNullOrWhiteSpace(scopeId))
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.ValidationFailed,
                "Project-scoped MCP import requires a non-empty scopeId.");
        }

        if (scope == McpScope.Global && scopeId is not null)
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.ValidationFailed,
                "Global MCP import cannot specify a scopeId.");
        }

        UpstreamMcpConfigDocument parsed;
        try
        {
            parsed = _adapter.ParseConfig(json, scope, sourcePath);
        }
        catch (Exception ex) when (ex is JsonException or InvalidDataException or ArgumentException)
        {
            return NoeResult<McpImportResult>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Failed to parse MCP configuration '{sourcePath}': {ex.Message}");
        }

        var validServers = new List<McpServerRegistrationRequest>(parsed.Entries.Count);
        var warnings = new List<McpImportWarning>();
        var rejected = new List<McpRejectedImportEntry>(parsed.SkippedEntries);

        foreach (var entry in parsed.Entries)
        {
            var candidate = new McpServerRegistrationRequest
            {
                Name = entry.Name,
                Scope = scope,
                ScopeId = scope == McpScope.Global ? null : scopeId,
                Transport = entry.Transport,
                Command = entry.Command,
                Args = entry.Args,
                Cwd = entry.Cwd,
                Env = entry.Env,
                Url = entry.Url,
                Headers = entry.Headers,
                OAuth = entry.OAuth,
                Enabled = true,
                HiddenTools = entry.HiddenTools,
                SourcePath = entry.SourcePath ?? sourcePath
            };

            var diagnostics = McpSecretValidator.Validate(candidate, _adapter);
            if (diagnostics.Count > 0)
            {
                foreach (var diag in diagnostics)
                {
                    warnings.Add(new McpImportWarning(diag.Code, entry.Name, diag.Message));
                }

                var primary = diagnostics[0];
                rejected.Add(new McpRejectedImportEntry(entry.Name, primary.Code, primary.Message));
                continue;
            }

            validServers.Add(candidate);
        }

        return NoeResult<McpImportResult>.Success(new McpImportResult(
            Flavor: parsed.Flavor,
            RootKey: parsed.RootKey,
            Servers: validServers,
            Warnings: warnings,
            RejectedEntries: rejected));
    }
}
