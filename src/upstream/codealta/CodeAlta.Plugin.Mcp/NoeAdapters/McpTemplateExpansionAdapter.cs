// NOE: C08e public MCP variable normalization, header/env template expansion, and runtime validation adapter.
using System.Collections.ObjectModel;
using System.Diagnostics.CodeAnalysis;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Result of normalizing external MCP placeholder variables on a server definition.
/// </summary>
public sealed record NoeMcpVariableNormalizationResult
{
    /// <summary>Gets a value indicating whether normalization succeeded.</summary>
    public required bool Success { get; init; }

    /// <summary>Gets the normalized server definition when <see cref="Success"/> is <see langword="true"/>, or the original definition on failure.</summary>
    public required NoeMcpServerDefinition Definition { get; init; }

    /// <summary>Gets the skip reason when <see cref="Success"/> is <see langword="false"/>.</summary>
    public NoeMcpSkipReason? SkipReason { get; init; }

    /// <summary>Gets a secret-free diagnostic message when <see cref="Success"/> is <see langword="false"/>.</summary>
    public string? DiagnosticMessage { get; init; }
}

/// <summary>
/// Result of expanding <c>${NAME}</c> / <c>${NAME:-default}</c> templates in a single string.
/// </summary>
/// <remarks>
/// <see cref="ToString"/> never emits <see cref="ExpandedValue"/> because expanded values may contain secrets.
/// </remarks>
public sealed record NoeMcpTemplateExpansionResult
{
    /// <summary>Gets a value indicating whether all referenced templates resolved successfully.</summary>
    public required bool Success { get; init; }

    /// <summary>Gets a value indicating whether the input contained at least one <c>${...}</c> template token.</summary>
    public required bool HadTemplates { get; init; }

    /// <summary>Gets the expanded string when <see cref="Success"/> is <see langword="true"/>; otherwise <see langword="null"/>.</summary>
    public string? ExpandedValue { get; init; }

    /// <summary>Gets the name of the first unresolved variable when <see cref="Success"/> is <see langword="false"/>.</summary>
    public string? MissingVariable { get; init; }

    /// <inheritdoc />
    public override string ToString()
        => $"NoeMcpTemplateExpansionResult {{ Success = {Success}, HadTemplates = {HadTemplates}, HasExpandedValue = {ExpandedValue is not null}, MissingVariable = {MissingVariable ?? "<null>"} }}";
}

/// <summary>
/// Result of expanding and validating all connection, environment, and header templates on an MCP server definition.
/// </summary>
public sealed record NoeMcpServerExpansionResult
{
    /// <summary>Gets a value indicating whether expansion and validation succeeded.</summary>
    [MemberNotNullWhen(true, nameof(ExpandedDefinition))]
    [MemberNotNullWhen(false, nameof(Diagnostic))]
    public bool Success => ExpandedDefinition is not null && Diagnostic is null;

    /// <summary>Gets the fully expanded server definition on success; otherwise <see langword="null"/>.</summary>
    public NoeMcpServerDefinition? ExpandedDefinition { get; init; }

    /// <summary>Gets a secret-free diagnostic describing the first expansion or validation failure; otherwise <see langword="null"/>.</summary>
    public NoeMcpDiagnostic? Diagnostic { get; init; }
}

/// <summary>
/// Public facade over CodeAlta's internal MCP external-variable normalization (<c>McpExternalVariables</c>)
/// and runtime template expansion/validation helpers (<c>McpRuntimeService</c>).
/// </summary>
public static class McpTemplateExpansionAdapter
{
    /// <summary>
    /// Normalizes external tool variable placeholders (such as <c>${workspaceFolder}</c>, <c>${userHome}</c>,
    /// <c>${env:NAME}</c>, <c>${secret:NAME}</c>, <c>${var:NAME}</c>) into CodeAlta's canonical form, rejecting
    /// interactive <c>${input:...}</c> and unknown variables.
    /// </summary>
    /// <param name="definition">The server definition to normalize.</param>
    /// <param name="context">Workspace and user home context.</param>
    /// <returns>The normalization outcome with secret-free failure diagnostics.</returns>
    public static NoeMcpVariableNormalizationResult NormalizeExternalVariables(
        NoeMcpServerDefinition definition,
        NoeMcpExternalContext context)
    {
        ArgumentNullException.ThrowIfNull(definition);

        var internalDefinition = McpAdapterMapper.ToInternal(definition);
        if (McpExternalVariables.TryNormalize(
                internalDefinition,
                McpAdapterMapper.ToInternal(context),
                out var normalized,
                out var reason,
                out var message))
        {
            return new NoeMcpVariableNormalizationResult
            {
                Success = true,
                Definition = McpAdapterMapper.ToPublic(normalized),
            };
        }

        return new NoeMcpVariableNormalizationResult
        {
            Success = false,
            Definition = definition,
            SkipReason = McpAdapterMapper.ToPublic(reason),
            DiagnosticMessage = McpRedactor.RedactValue(null, message),
        };
    }

    /// <summary>
    /// Resolves folder placeholders (<c>${workspaceFolder}</c>, <c>${workspaceFolderBasename}</c>,
    /// <c>${userHome}</c>, <c>${pathSeparator}</c>, <c>${/}</c>) and project-relative working directory on a
    /// project-scoped CodeAlta server definition while keeping <c>${NAME}</c> / <c>${secret:...}</c> intact.
    /// </summary>
    /// <param name="definition">The server definition.</param>
    /// <param name="projectDirectory">The project directory, or <see langword="null"/>.</param>
    /// <param name="userHome">The user home directory.</param>
    /// <returns>The definition with folder placeholders resolved.</returns>
    public static NoeMcpServerDefinition ResolveProjectFolders(
        NoeMcpServerDefinition definition,
        string? projectDirectory,
        string userHome)
    {
        ArgumentNullException.ThrowIfNull(definition);
        ArgumentException.ThrowIfNullOrWhiteSpace(userHome);

        var resolved = McpExternalVariables.ResolveProjectFolders(
            McpAdapterMapper.ToInternal(definition),
            projectDirectory,
            userHome);
        return McpAdapterMapper.ToPublic(resolved);
    }

    /// <summary>
    /// Expands <c>${NAME}</c> and <c>${NAME:-default}</c> templates in a single string using the supplied resolver.
    /// </summary>
    /// <param name="template">The input string to expand.</param>
    /// <param name="variableResolver">Callback that resolves a variable or reference key (such as <c>API_KEY</c> or <c>secret:NAME</c>) to its value or <see langword="null"/>.</param>
    /// <returns>A secret-safe expansion result.</returns>
    public static NoeMcpTemplateExpansionResult ExpandTemplate(string template, Func<string, string?> variableResolver)
    {
        ArgumentNullException.ThrowIfNull(template);
        ArgumentNullException.ThrowIfNull(variableResolver);

        var hadTemplates = McpRuntimeService.TryExpandEnvironmentVariables(template, variableResolver, out var expanded, out var missingVariable);
        if (missingVariable is not null)
        {
            return new NoeMcpTemplateExpansionResult
            {
                Success = false,
                HadTemplates = hadTemplates,
                ExpandedValue = null,
                MissingVariable = missingVariable,
            };
        }

        return new NoeMcpTemplateExpansionResult
        {
            Success = true,
            HadTemplates = hadTemplates,
            ExpandedValue = expanded,
            MissingVariable = null,
        };
    }

    /// <summary>
    /// Expands all values in a header or environment dictionary using the supplied resolver.
    /// </summary>
    /// <param name="values">The raw key/value dictionary.</param>
    /// <param name="variableResolver">Callback that resolves template keys to values or <see langword="null"/>.</param>
    /// <param name="failedKey">When expansion fails, the dictionary key whose value referenced an unresolved variable.</param>
    /// <param name="missingVariable">When expansion fails, the unresolved variable name.</param>
    /// <returns>A read-only dictionary of expanded values on success; <see langword="null"/> if any variable is missing.</returns>
    public static IReadOnlyDictionary<string, string>? TryExpandDictionary(
        IReadOnlyDictionary<string, string> values,
        Func<string, string?> variableResolver,
        out string? failedKey,
        out string? missingVariable)
    {
        ArgumentNullException.ThrowIfNull(values);
        ArgumentNullException.ThrowIfNull(variableResolver);

        if (values.Count == 0)
        {
            failedKey = null;
            missingVariable = null;
            return ReadOnlyDictionary<string, string>.Empty;
        }

        var expanded = new Dictionary<string, string>(values.Count, StringComparer.Ordinal);
        foreach (var (key, value) in values)
        {
            _ = McpRuntimeService.TryExpandEnvironmentVariables(value, variableResolver, out var expandedValue, out var missing);
            if (missing is not null)
            {
                failedKey = key;
                missingVariable = missing;
                return null;
            }

            expanded[key] = expandedValue;
        }

        failedKey = null;
        missingVariable = null;
        return new ReadOnlyDictionary<string, string>(expanded);
    }

    /// <summary>
    /// Resolves project folders, expands all templates in <c>Command</c>, <c>Args</c>, <c>Cwd</c>, <c>Url</c>,
    /// <c>Env</c>, and <c>Headers</c>, enforces vault-secret argument protection, and runs CodeAlta's full
    /// runtime transport, URL, HTTP header, and OAuth validation.
    /// </summary>
    /// <param name="definition">The MCP server definition to expand and validate.</param>
    /// <param name="variableResolver">Callback resolving environment, secret, or variable keys.</param>
    /// <param name="projectDirectory">Optional project directory for folder expansion and relative <c>cwd</c> resolution.</param>
    /// <param name="userHome">Optional user home override; defaults to <see cref="McpConfigParserAdapter.GetUserHome"/>.</param>
    /// <param name="isVaultSecret">
    /// Optional predicate returning <see langword="true"/> when a referenced key is stored in a vault and therefore
    /// forbidden from appearing in process command-line arguments (<c>Command</c> or <c>Args</c>).
    /// </param>
    /// <returns>The expanded server definition on success, or a secret-safe diagnostic on failure.</returns>
    public static NoeMcpServerExpansionResult ExpandAndValidateServer(
        NoeMcpServerDefinition definition,
        Func<string, string?> variableResolver,
        string? projectDirectory = null,
        string? userHome = null,
        Func<string, bool>? isVaultSecret = null)
    {
        ArgumentNullException.ThrowIfNull(definition);
        ArgumentNullException.ThrowIfNull(variableResolver);

        var normalizedProject = string.IsNullOrWhiteSpace(projectDirectory) ? null : Path.GetFullPath(projectDirectory);
        var resolvedHome = McpConfigDiscovery.GetUserHome(userHome);
        var internalDef = McpExternalVariables.ResolveProjectFolders(
            McpAdapterMapper.ToInternal(definition),
            normalizedProject,
            resolvedHome);

        // Memoize per-expansion lookups so validation and expansion observe identical values and each reference is read once.
        var memo = new Dictionary<string, string?>(StringComparer.Ordinal);
        string? ReadMemoized(string key)
        {
            if (memo.TryGetValue(key, out var cached))
            {
                return cached;
            }

            var value = variableResolver(key);
            memo[key] = value;
            return value;
        }

        string? vaultBlocked = null;
        string? ReadArgument(string key)
        {
            if (isVaultSecret is not null && isVaultSecret(key))
            {
                vaultBlocked ??= key.StartsWith("secret:", StringComparison.Ordinal) ? key["secret:".Length..] : key;
                return string.Empty;
            }

            return ReadMemoized(key);
        }

        var transportLabel = internalDef.Transport == McpTransportKind.Stdio ? "stdio" : "http";
        string? missing = null;
        string? missingField = null;

        string? ExpandField(string? value, string fieldName, Func<string, string?> reader)
        {
            if (value is null || missing is not null)
            {
                return value;
            }

            _ = McpRuntimeService.TryExpandEnvironmentVariables(value, reader, out var result, out var variable);
            if (variable is not null)
            {
                missing = variable;
                missingField = fieldName;
                return value;
            }

            return result;
        }

        var command = ExpandField(internalDef.Command, "command", ReadArgument);
        var args = internalDef.Args.Count == 0
            ? internalDef.Args
            : internalDef.Args.Select(arg => ExpandField(arg, "args", ReadArgument)!).ToArray();

        if (vaultBlocked is not null)
        {
            return new NoeMcpServerExpansionResult
            {
                Diagnostic = new NoeMcpDiagnostic
                {
                    Code = "vault_secret_in_arguments",
                    Server = internalDef.Key,
                    Transport = transportLabel,
                    Message = $"Invalid MCP server '{internalDef.Key}': its command line references ${{secret:{vaultBlocked}}}, which is kept in a vault and cannot be passed in command arguments. Provide it in 'env' or 'headers' instead.",
                },
            };
        }

        var cwd = ExpandField(internalDef.Cwd, "cwd", ReadMemoized);
        var url = ExpandField(internalDef.Url, "url", ReadMemoized);

        if (missing is not null)
        {
            return new NoeMcpServerExpansionResult
            {
                Diagnostic = new NoeMcpDiagnostic
                {
                    Code = "environment_variable_not_found",
                    Server = internalDef.Key,
                    Transport = transportLabel,
                    Message = $"Invalid MCP server '{internalDef.Key}': '{missingField}' references variable '{missing}', but it is not set.",
                },
            };
        }

        if (normalizedProject is not null &&
            internalDef is { Transport: McpTransportKind.Stdio, SourceScope: McpConfigScope.Project } &&
            internalDef.SourcePath != McpConfigDiscovery.SessionServersPath &&
            !string.IsNullOrWhiteSpace(cwd) &&
            !Path.IsPathRooted(cwd))
        {
            cwd = Path.GetFullPath(Path.Combine(normalizedProject, cwd));
        }

        var expandedConnection = internalDef with
        {
            Command = command,
            Args = args,
            Cwd = cwd,
            Url = url,
        };

        var validationDiagnostic = McpRuntimeService.ValidateRuntimeDefinition(expandedConnection, ReadMemoized);
        if (validationDiagnostic is not null)
        {
            return new NoeMcpServerExpansionResult
            {
                Diagnostic = McpAdapterMapper.ToPublic(validationDiagnostic),
            };
        }

        var expandedEnv = McpRuntimeService.ExpandDictionary(expandedConnection.Env, ReadMemoized);
        var expandedHeaders = McpRuntimeService.ExpandDictionary(expandedConnection.Headers, ReadMemoized);

        var finalDefinition = expandedConnection with
        {
            Env = expandedEnv,
            Headers = expandedHeaders,
        };

        return new NoeMcpServerExpansionResult
        {
            ExpandedDefinition = McpAdapterMapper.ToPublic(finalDefinition),
        };
    }

    /// <summary>
    /// Validates an MCP server definition (transport fields, URL scheme, RFC 7230 HTTP header names, CRLF injection,
    /// required template variables, and OAuth URIs) using CodeAlta's internal validator.
    /// </summary>
    /// <param name="definition">The MCP server definition to validate.</param>
    /// <param name="variableResolver">Callback resolving referenced variables in <c>Env</c> and <c>Headers</c>.</param>
    /// <returns>A secret-safe diagnostic if invalid; otherwise <see langword="null"/>.</returns>
    public static NoeMcpDiagnostic? ValidateDefinition(
        NoeMcpServerDefinition definition,
        Func<string, string?> variableResolver)
    {
        ArgumentNullException.ThrowIfNull(definition);
        ArgumentNullException.ThrowIfNull(variableResolver);

        var diagnostic = McpRuntimeService.ValidateRuntimeDefinition(McpAdapterMapper.ToInternal(definition), variableResolver);
        return diagnostic is null ? null : McpAdapterMapper.ToPublic(diagnostic);
    }

    /// <summary>
    /// Validates whether a string is a valid RFC 7230 HTTP header token name.
    /// </summary>
    /// <param name="headerName">The candidate HTTP header name.</param>
    /// <returns><see langword="true"/> if valid; otherwise <see langword="false"/>.</returns>
    public static bool IsValidHttpHeaderName(string headerName)
    {
        ArgumentNullException.ThrowIfNull(headerName);
        return McpRuntimeService.IsValidHttpHeaderName(headerName);
    }
}
