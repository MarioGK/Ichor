// NOE: C08e public redaction adapter over internal McpRedactor and McpRuntimeService.RedactRuntimeMessage.
namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Public facade over CodeAlta's internal MCP secret redaction helpers (<c>McpRedactor</c>).
/// </summary>
public static class McpRedactionAdapter
{
    /// <summary>
    /// Redacts a single value when its key indicates a credential or when the value carries a credential prefix.
    /// </summary>
    /// <param name="key">Optional field, header, or environment variable name.</param>
    /// <param name="value">The value to inspect and redact if sensitive.</param>
    /// <returns>The original value or <c>[redacted]</c>.</returns>
    public static string RedactValue(string? key, string? value)
        => McpRedactor.RedactValue(key, value);

    /// <summary>
    /// Returns a copy of a string dictionary with sensitive values redacted.
    /// </summary>
    /// <param name="values">The key/value pairs (such as headers or environment variables).</param>
    /// <returns>A dictionary with sensitive values replaced by <c>[redacted]</c>.</returns>
    public static IReadOnlyDictionary<string, string> RedactDictionary(IReadOnlyDictionary<string, string> values)
        => McpRedactor.RedactDictionary(values);

    /// <summary>
    /// Returns a copy of command-line arguments with secret flags, inline tokens, and credential-like values redacted.
    /// </summary>
    /// <param name="arguments">The raw command-line arguments.</param>
    /// <returns>A redacted list of arguments preserving ordinary file paths.</returns>
    public static IReadOnlyList<string> RedactArguments(IReadOnlyList<string> arguments)
        => McpRedactor.RedactArguments(arguments);

    /// <summary>
    /// Redacts sensitive query parameter values in a URL while preserving scheme, host, and path.
    /// </summary>
    /// <param name="url">The URL to redact.</param>
    /// <returns>The redacted URL, or <paramref name="url"/> if null or empty.</returns>
    public static string? RedactUrl(string? url)
        => McpRedactor.RedactUrl(url);

    /// <summary>
    /// Replaces resolved secret or variable values (including percent-encoded forms) inside diagnostic text
    /// with their template reference syntax (for example <c>${secret:NAME}</c>).
    /// </summary>
    /// <param name="text">The diagnostic or error text.</param>
    /// <param name="resolvedReferences">The key/value pairs that were resolved when starting or calling the server.</param>
    /// <returns>The sanitized text with resolved values replaced by template references.</returns>
    public static string RestoreReferences(string text, IEnumerable<KeyValuePair<string, string?>> resolvedReferences)
        => McpRedactor.RestoreReferences(text, resolvedReferences);

    /// <summary>
    /// Redacts server URL query secrets, configured header values, and credential-like prefixes from an error message.
    /// </summary>
    /// <param name="definition">The MCP server definition associated with the error.</param>
    /// <param name="message">The raw error message.</param>
    /// <returns>A secret-safe diagnostic message.</returns>
    public static string RedactRuntimeMessage(NoeMcpServerDefinition definition, string message)
    {
        ArgumentNullException.ThrowIfNull(definition);
        ArgumentNullException.ThrowIfNull(message);
        return McpRuntimeService.RedactRuntimeMessage(McpAdapterMapper.ToInternal(definition), message);
    }
}
