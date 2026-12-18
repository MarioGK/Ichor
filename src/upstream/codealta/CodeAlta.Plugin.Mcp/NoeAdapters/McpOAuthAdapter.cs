// NOE: C08e public MCP OAuth forwarding, browser authorization, validation, and token cache status adapter.
using ModelContextProtocol.Authentication;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Public facade over CodeAlta's internal MCP OAuth helpers (<c>McpOAuthForwarding</c>,
/// <c>McpOAuthBrowserAuthorization</c>, <c>McpOAuthTokenCache</c>, and <c>McpRuntimeService.ValidateOAuthOptions</c>).
/// </summary>
public static class McpOAuthAdapter
{
    /// <summary>Gets the default browser OAuth authorization timeout (5 minutes).</summary>
    public static TimeSpan DefaultBrowserTimeout => McpOAuthBrowserAuthorization.DefaultTimeout;

    /// <summary>
    /// Runs a forwarded OAuth authorization callback where another node opens the browser and captures the
    /// loopback callback URI while this node retains the PKCE verifier and validates <c>state</c>, <c>code</c>,
    /// and callback path.
    /// </summary>
    /// <param name="authorization">The MCP SDK authorization callback context.</param>
    /// <param name="forwarded">Callback that opens the authorization page remotely and returns the captured callback URI.</param>
    /// <param name="reportStatus">Optional secret-safe status sink.</param>
    /// <param name="cancellationToken">Cancels the authorization wait.</param>
    /// <returns>The validated <see cref="AuthorizationResult"/>, or <see langword="null"/> if cancelled or invalid.</returns>
    public static Task<AuthorizationResult?> AuthorizeForwardedAsync(
        AuthorizationCallbackContext authorization,
        McpOAuthForwardedAuthorize forwarded,
        Action<string>? reportStatus = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(authorization);
        ArgumentNullException.ThrowIfNull(forwarded);
        return McpOAuthForwarding.AuthorizeAsync(authorization, forwarded, reportStatus, cancellationToken);
    }

    /// <summary>
    /// Runs a local loopback browser OAuth authorization flow using CodeAlta's <c>McpOAuthBrowserAuthorization</c>.
    /// </summary>
    /// <param name="authorization">The MCP SDK authorization callback context.</param>
    /// <param name="reportStatus">Optional secret-safe status sink.</param>
    /// <param name="reportPrompt">Optional structured prompt sink receiving the authorization URL and deadline.</param>
    /// <param name="openBrowser">Whether to attempt opening the system browser automatically.</param>
    /// <param name="timeout">Optional authorization timeout; defaults to <see cref="DefaultBrowserTimeout"/>.</param>
    /// <param name="cancellationToken">Cancels the authorization wait.</param>
    /// <returns>The validated <see cref="AuthorizationResult"/>, or <see langword="null"/> if invalid.</returns>
    public static Task<AuthorizationResult?> AuthorizeBrowserAsync(
        AuthorizationCallbackContext authorization,
        Action<string>? reportStatus = null,
        Action<McpOAuthBrowserPrompt>? reportPrompt = null,
        bool openBrowser = true,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(authorization);
        var browser = new McpOAuthBrowserAuthorization(
            reportStatus,
            reportPrompt,
            openBrowser,
            timeout ?? DefaultBrowserTimeout);
        return browser.AuthorizeAsync(authorization, cancellationToken);
    }

    /// <summary>
    /// Formats a human-readable browser authorization prompt line with the authorization URL at the end.
    /// </summary>
    /// <param name="prompt">The browser prompt details.</param>
    /// <returns>The formatted prompt text.</returns>
    public static string FormatBrowserPrompt(McpOAuthBrowserPrompt prompt)
        => McpOAuthBrowserAuthorization.FormatPrompt(prompt);

    /// <summary>
    /// Formats a timeout duration in words (for example <c>5 minutes</c> or <c>90 seconds</c>).
    /// </summary>
    /// <param name="duration">The duration to format.</param>
    /// <returns>A human-readable duration string.</returns>
    public static string FormatDuration(TimeSpan duration)
        => McpOAuthBrowserAuthorization.FormatDuration(duration);

    /// <summary>
    /// Computes the deterministic per-server OAuth token cache file path under the given CodeAlta home.
    /// </summary>
    /// <param name="home">The CodeAlta home/root specification.</param>
    /// <param name="serverKey">The logical MCP server key.</param>
    /// <param name="serverUrl">The server endpoint URL, if any.</param>
    /// <returns>The full path to the token cache file.</returns>
    public static string GetTokenCachePath(McpHome home, string serverKey, string? serverUrl)
        => McpOAuthTokenCache.GetTokenPath(home, serverKey, serverUrl);

    /// <summary>
    /// Reads non-secret OAuth token metadata asynchronously from the token cache without decrypting or exposing tokens.
    /// </summary>
    /// <param name="home">The CodeAlta home/root specification.</param>
    /// <param name="serverKey">The logical MCP server key.</param>
    /// <param name="serverUrl">The server endpoint URL, if any.</param>
    /// <param name="expectedClientId">Optional configured OAuth client ID used to detect client mismatches.</param>
    /// <param name="cancellationToken">Cancels the read.</param>
    /// <returns>Secret-free token status metadata.</returns>
    public static async Task<NoeMcpOAuthTokenStatus> GetTokenStatusAsync(
        McpHome home,
        string serverKey,
        string? serverUrl,
        string? expectedClientId = null,
        CancellationToken cancellationToken = default)
    {
        var path = McpOAuthTokenCache.GetTokenPath(home, serverKey, serverUrl);
        var cache = new McpOAuthTokenCache(path, expectedClientId);
        var status = await cache.GetStatusAsync(serverKey, cancellationToken).ConfigureAwait(false);
        return McpAdapterMapper.ToPublic(status);
    }

    /// <summary>
    /// Reads non-secret OAuth token metadata synchronously from the token cache without decrypting or exposing tokens.
    /// </summary>
    /// <param name="home">The CodeAlta home/root specification.</param>
    /// <param name="serverKey">The logical MCP server key.</param>
    /// <param name="serverUrl">The server endpoint URL, if any.</param>
    /// <param name="expectedClientId">Optional configured OAuth client ID used to detect client mismatches.</param>
    /// <returns>Secret-free token status metadata.</returns>
    public static NoeMcpOAuthTokenStatus GetTokenStatus(
        McpHome home,
        string serverKey,
        string? serverUrl,
        string? expectedClientId = null)
    {
        var path = McpOAuthTokenCache.GetTokenPath(home, serverKey, serverUrl);
        var cache = new McpOAuthTokenCache(path, expectedClientId);
        return McpAdapterMapper.ToPublic(cache.GetStatus(serverKey));
    }

    /// <summary>
    /// Deletes the cached OAuth token file for an MCP server if present.
    /// </summary>
    /// <param name="home">The CodeAlta home/root specification.</param>
    /// <param name="serverKey">The logical MCP server key.</param>
    /// <param name="serverUrl">The server endpoint URL, if any.</param>
    public static void DeleteCachedTokens(McpHome home, string serverKey, string? serverUrl)
    {
        var path = McpOAuthTokenCache.GetTokenPath(home, serverKey, serverUrl);
        new McpOAuthTokenCache(path).Delete();
    }

    /// <summary>
    /// Validates OAuth settings (loopback HTTP redirect URI with explicit non-default port, HTTPS client metadata URI)
    /// using CodeAlta's internal validator.
    /// </summary>
    /// <param name="serverKey">The logical MCP server key used in diagnostic messages.</param>
    /// <param name="config">The OAuth configuration to validate.</param>
    /// <returns>A secret-safe diagnostic if invalid; otherwise <see langword="null"/>.</returns>
    public static NoeMcpDiagnostic? ValidateOAuthConfig(string serverKey, NoeMcpOAuthConfig config)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serverKey);
        ArgumentNullException.ThrowIfNull(config);

        var placeholder = new McpServerDefinition
        {
            Key = serverKey,
            Transport = McpTransportKind.Http,
            SourceScope = McpConfigScope.Project,
            SourcePath = "noe:validation",
            SourceFlavor = McpConfigFlavor.CodeAlta,
            OAuth = McpAdapterMapper.ToInternal(config),
        };
        var diagnostic = McpRuntimeService.ValidateOAuthOptions(placeholder, placeholder.OAuth!);
        return diagnostic is null ? null : McpAdapterMapper.ToPublic(diagnostic);
    }
}
