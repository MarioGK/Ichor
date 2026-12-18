using System.Text;

namespace Noe.Desktop;

/// <summary>
/// Validated navigation target and origin for <c>Noe.Desktop</c> with strict Astra M21
/// bootstrap-credential redaction.
/// </summary>
public sealed class BootstrapTarget
{
    public const int MaxUriLength = 4096;
    public const int MaxBootstrapCodeLength = 4096;
    public const int MaxBootstrapCodeFileBytes = 16 * 1024;
    public const string BootstrapFragmentPrefix = "c=";

    private BootstrapTarget(Uri origin, Uri navigationUri, bool isLoopback, bool hasBootstrapCredential)
    {
        Origin = origin;
        NavigationUri = navigationUri;
        IsLoopback = isLoopback;
        HasBootstrapCredential = hasBootstrapCredential;
        RedactedNavigationUri = RedactUriForLog(navigationUri);
    }

    /// <summary>Scheme + host + effective port (never contains path, query, or fragment).</summary>
    public Uri Origin { get; }

    /// <summary>
    /// Full URI passed to <c>NeoAstra.NavigateAsync</c>. May contain <c>#c=&lt;one-use-credential&gt;</c>;
    /// <b>never</b> log or print this property.
    /// </summary>
    internal Uri NavigationUri { get; }

    /// <summary>Log-safe URI with fragment and query parameters stripped.</summary>
    public string RedactedNavigationUri { get; }

    /// <summary>True when <see cref="Origin"/> targets <c>127.0.0.1</c>, <c>[::1]</c>, or <c>localhost</c>.</summary>
    public bool IsLoopback { get; }

    /// <summary>True when the target carries a one-use bootstrap credential fragment.</summary>
    public bool HasBootstrapCredential { get; }

    /// <summary>
    /// Validates target options and optionally attaches a one-use loopback bootstrap credential.
    /// </summary>
    public static bool TryResolve(
        DesktopShellOptions options,
        string? bootstrapCode,
        out BootstrapTarget? target,
        out string? error)
    {
        ArgumentNullException.ThrowIfNull(options);

        Uri baseUri;
        if (options.RawUrl is null)
        {
            baseUri = new Uri($"http://127.0.0.1:{options.EffectivePort}/", UriKind.Absolute);
        }
        else if (!TryValidateTargetUri(options.RawUrl, options.AllowRemoteHttps, out baseUri!, out error))
        {
            target = null;
            return false;
        }

        var origin = new Uri(baseUri.GetLeftPart(UriPartial.Authority), UriKind.Absolute);
        var isLoopback = DesktopNavigationPolicy.IsLoopbackHost(origin);
        var urlHasBootstrapFragment = HasBootstrapFragment(baseUri);

        if (urlHasBootstrapFragment && !isLoopback)
        {
            target = null;
            error = "Bootstrap credentials (#c=...) are only permitted for loopback targets.";
            return false;
        }

        if (bootstrapCode is not null)
        {
            if (urlHasBootstrapFragment)
            {
                target = null;
                error = "Duplicate bootstrap credential: --url already contains a #c= fragment.";
                return false;
            }

            if (!isLoopback)
            {
                target = null;
                error = "Bootstrap credentials are only permitted for loopback targets (127.0.0.1, [::1], localhost).";
                return false;
            }

            if (!TryValidateBootstrapCode(bootstrapCode, out var validatedCode, out error))
            {
                target = null;
                return false;
            }

            var bootstrapUri = BuildBootstrapUri(origin, validatedCode);
            target = new BootstrapTarget(origin, bootstrapUri, isLoopback: true, hasBootstrapCredential: true);
            error = null;
            return true;
        }

        target = new BootstrapTarget(origin, baseUri, isLoopback, urlHasBootstrapFragment);
        error = null;
        return true;
    }

    /// <summary>
    /// Validates a target URL against Noe's loopback-first security policy.
    /// Rejects non-HTTP(S) schemes, userinfo credentials, control/whitespace characters,
    /// plain HTTP to non-loopback hosts, and remote HTTPS unless <paramref name="allowRemoteHttps"/> is set.
    /// </summary>
    public static bool TryValidateTargetUri(
        string rawUrl,
        bool allowRemoteHttps,
        out Uri? validatedUri,
        out string? error)
    {
        if (string.IsNullOrWhiteSpace(rawUrl))
        {
            validatedUri = null;
            error = "Target URL cannot be empty.";
            return false;
        }

        if (rawUrl.Length > MaxUriLength)
        {
            validatedUri = null;
            error = $"Target URL exceeds maximum allowed length of {MaxUriLength} characters.";
            return false;
        }

        if (DesktopNavigationPolicy.ContainsControlOrWhitespace(rawUrl))
        {
            validatedUri = null;
            error = "Target URL must not contain control characters or whitespace.";
            return false;
        }

        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri))
        {
            validatedUri = null;
            error = $"Invalid target URL '{RedactUriTextForLog(rawUrl)}'; expected an absolute http:// or https:// URI.";
            return false;
        }

        if (uri.Scheme is not ("http" or "https"))
        {
            validatedUri = null;
            error = $"Disallowed URI scheme '{uri.Scheme}:'; only http:// (loopback) and https:// are permitted.";
            return false;
        }

        if (string.IsNullOrEmpty(uri.Host))
        {
            validatedUri = null;
            error = "Target URL must include a host.";
            return false;
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            validatedUri = null;
            error = "Target URL must not contain embedded userinfo credentials.";
            return false;
        }

        var isLoopback = DesktopNavigationPolicy.IsLoopbackHost(uri);
        if (!isLoopback)
        {
            if (uri.Scheme == "http")
            {
                validatedUri = null;
                error = $"Plain http:// is only permitted for loopback hosts (127.0.0.1, [::1], localhost); got '{uri.IdnHost}'.";
                return false;
            }

            if (!allowRemoteHttps)
            {
                validatedUri = null;
                error = $"Remote https:// target '{uri.IdnHost}' requires explicit --allow-remote-https.";
                return false;
            }
        }

        validatedUri = uri;
        error = null;
        return true;
    }

    /// <summary>
    /// Constructs <c>http(s)://&lt;loopback-host&gt;:&lt;port&gt;/auth/bootstrap#c=&lt;escaped-code&gt;</c>.
    /// </summary>
    public static Uri BuildBootstrapUri(Uri loopbackOrigin, string code)
    {
        ArgumentNullException.ThrowIfNull(loopbackOrigin);
        if (!DesktopNavigationPolicy.IsLoopbackHost(loopbackOrigin))
        {
            throw new ArgumentException("Bootstrap URIs require a loopback origin.", nameof(loopbackOrigin));
        }

        if (!TryValidateBootstrapCode(code, out var validated, out var error))
        {
            throw new ArgumentException(error, nameof(code));
        }

        var escaped = Uri.EscapeDataString(validated);
        var authority = loopbackOrigin.GetLeftPart(UriPartial.Authority);
        return new Uri($"{authority}{DesktopShellOptions.BootstrapPath}#{BootstrapFragmentPrefix}{escaped}", UriKind.Absolute);
    }

    /// <summary>
    /// Validates a one-use bootstrap credential without echoing its value in any error message.
    /// </summary>
    public static bool TryValidateBootstrapCode(string? rawCode, out string validatedCode, out string? error)
    {
        if (string.IsNullOrWhiteSpace(rawCode))
        {
            validatedCode = string.Empty;
            error = "Bootstrap credential is empty.";
            return false;
        }

        var trimmed = rawCode.Trim();
        if (trimmed.Length > MaxBootstrapCodeLength)
        {
            validatedCode = string.Empty;
            error = $"Bootstrap credential exceeds maximum allowed length of {MaxBootstrapCodeLength} characters.";
            return false;
        }

        if (DesktopNavigationPolicy.ContainsControlOrWhitespace(trimmed))
        {
            validatedCode = string.Empty;
            error = "Bootstrap credential must not contain control characters or whitespace.";
            return false;
        }

        validatedCode = trimmed;
        error = null;
        return true;
    }

    /// <summary>
    /// Reads a one-use bootstrap credential from <paramref name="filePath"/>, zeroes its contents,
    /// and deletes the file in a <c>finally</c> block so the secret does not linger on disk.
    /// </summary>
    public static bool TryReadBootstrapCodeFromFile(string filePath, out string? code, out string? error)
    {
        if (string.IsNullOrWhiteSpace(filePath))
        {
            code = null;
            error = "Bootstrap code file path is empty.";
            return false;
        }

        var fullPath = Path.GetFullPath(filePath);
        FileInfo info;
        FileAttributes attributes;
        try
        {
            info = new FileInfo(fullPath);
            attributes = info.Attributes;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            code = null;
            error = $"Failed to inspect bootstrap code file '{fullPath}': {ex.Message}";
            return false;
        }

        if (info.LinkTarget is not null || IsReparsePoint(attributes))
        {
            code = null;
            error = $"Bootstrap code file must not be a symbolic link or reparse point: '{fullPath}'.";
            return false;
        }

        if (attributes != (FileAttributes)(-1) && (attributes & FileAttributes.Directory) != 0)
        {
            code = null;
            error = $"Bootstrap code file path is a directory: '{fullPath}'.";
            return false;
        }

        if (!info.Exists)
        {
            code = null;
            error = $"Bootstrap code file not found: '{fullPath}'.";
            return false;
        }

        var shouldWipeAndDelete = false;
        byte[]? buffer = null;
        try
        {
            if (info.Length > MaxBootstrapCodeFileBytes)
            {
                code = null;
                error = $"Bootstrap code file exceeds maximum allowed size of {MaxBootstrapCodeFileBytes} bytes.";
                return false;
            }

            using (var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (stream.Length > MaxBootstrapCodeFileBytes)
                {
                    code = null;
                    error = $"Bootstrap code file exceeds maximum allowed size of {MaxBootstrapCodeFileBytes} bytes.";
                    return false;
                }

                var openedInfo = new FileInfo(fullPath);
                if (openedInfo.LinkTarget is not null || IsReparsePoint(openedInfo.Attributes))
                {
                    code = null;
                    error = $"Bootstrap code file must not be a symbolic link or reparse point: '{fullPath}'.";
                    return false;
                }

                buffer = new byte[stream.Length];
                stream.ReadExactly(buffer);
            }

            shouldWipeAndDelete = true;

            var raw = Encoding.UTF8.GetString(buffer);
            if (!TryValidateBootstrapCode(raw, out var validated, out error))
            {
                code = null;
                return false;
            }

            code = validated;
            error = null;
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            code = null;
            error = $"Failed to read bootstrap code file '{fullPath}': {ex.Message}";
            return false;
        }
        finally
        {
            if (buffer is not null)
            {
                System.Security.Cryptography.CryptographicOperations.ZeroMemory(buffer);
            }

            if (shouldWipeAndDelete)
            {
                ZeroAndDeleteFileBestEffort(fullPath);
            }
        }
    }

    /// <summary>
    /// Reads <c>NOE_BOOTSTRAP_CODE</c> and immediately unsets it so child processes and diagnostics cannot see it.
    /// Returns <c>(true, null, null)</c> when the variable is unset.
    /// </summary>
    public static bool TryReadBootstrapCodeFromEnvironment(
        out string? code,
        out string? error,
        Func<string, string?>? getter = null,
        Action<string, string?>? setter = null)
    {
        getter ??= Environment.GetEnvironmentVariable;
        setter ??= Environment.SetEnvironmentVariable;

        var raw = getter(DesktopShellOptions.BootstrapCodeEnvironmentVariable);
        if (raw is null)
        {
            code = null;
            error = null;
            return true;
        }

        // Always clear immediately, even if validation fails.
        setter(DesktopShellOptions.BootstrapCodeEnvironmentVariable, null);

        if (!TryValidateBootstrapCode(raw, out var validated, out error))
        {
            code = null;
            return false;
        }

        code = validated;
        error = null;
        return true;
    }

    /// <summary>
    /// Produces a log-safe string representation of a <see cref="Uri"/> by stripping fragments
    /// and redacting query strings.
    /// </summary>
    public static string RedactUriForLog(Uri? uri)
    {
        if (uri is null)
        {
            return "<null>";
        }

        if (!uri.IsAbsoluteUri)
        {
            return RedactUriTextForLog(uri.OriginalString);
        }

        var hasQuery = !string.IsNullOrEmpty(uri.Query);
        var hasFragment = !string.IsNullOrEmpty(uri.Fragment);

        var pathPart = uri.GetLeftPart(UriPartial.Path);

        if (string.IsNullOrEmpty(pathPart))
        {
            return $"{uri.Scheme}:<redacted>";
        }

        var sb = new StringBuilder(StripAuthorityUserInfo(pathPart));
        if (hasQuery)
        {
            sb.Append("?<redacted>");
        }

        if (hasFragment)
        {
            sb.Append("#<redacted>");
        }

        return sb.ToString();
    }

    /// <summary>
    /// Redacts raw URI text without parsing errors or leaking credentials, fragments, or query values.
    /// </summary>
    public static string RedactUriTextForLog(string rawUri)
    {
        if (string.IsNullOrEmpty(rawUri))
        {
            return "<empty>";
        }

        var hashIndex = rawUri.IndexOf('#');
        var queryIndex = rawUri.IndexOf('?');

        var cutIndex = (hashIndex, queryIndex) switch
        {
            (>= 0, >= 0) => Math.Min(hashIndex, queryIndex),
            (>= 0, < 0) => hashIndex,
            (< 0, >= 0) => queryIndex,
            _ => -1,
        };

        if (cutIndex < 0)
        {
            return StripAuthorityUserInfo(rawUri);
        }

        var prefix = StripAuthorityUserInfo(rawUri[..cutIndex]);
        var sb = new StringBuilder(prefix);
        if (queryIndex >= 0 && (hashIndex < 0 || queryIndex < hashIndex))
        {
            sb.Append("?<redacted>");
        }

        if (hashIndex >= 0)
        {
            sb.Append("#<redacted>");
        }

        return sb.ToString();
    }

    private static string StripAuthorityUserInfo(string prefix)
    {
        var schemeEnd = prefix.IndexOf("://", StringComparison.Ordinal);
        if (schemeEnd < 0)
        {
            return prefix;
        }

        var authorityStart = schemeEnd + 3;
        var authorityEnd = prefix.IndexOfAny(['/', '\\'], authorityStart);
        if (authorityEnd < 0)
        {
            authorityEnd = prefix.Length;
        }

        var authority = prefix.AsSpan(authorityStart, authorityEnd - authorityStart);
        var atIndex = authority.LastIndexOf('@');
        if (atIndex < 0)
        {
            return prefix;
        }

        return string.Concat(prefix.AsSpan(0, authorityStart), authority[(atIndex + 1)..], prefix.AsSpan(authorityEnd));
    }

    /// <summary>Never exposes the raw bootstrap credential or URL fragment.</summary>
    public override string ToString() =>
        $"BootstrapTarget {{ Origin = {Origin.GetLeftPart(UriPartial.Authority)}, Target = {RedactedNavigationUri}, IsLoopback = {IsLoopback}, HasBootstrapCredential = {HasBootstrapCredential} }}";

    private static bool HasBootstrapFragment(Uri uri)
    {
        if (string.IsNullOrEmpty(uri.Fragment))
        {
            return false;
        }

        var fragment = uri.Fragment.AsSpan();
        if (fragment.StartsWith("#", StringComparison.Ordinal))
        {
            fragment = fragment[1..];
        }

        return fragment.StartsWith(BootstrapFragmentPrefix, StringComparison.Ordinal)
            || fragment.Contains("&c=", StringComparison.Ordinal);
    }

    private static bool IsReparsePoint(FileAttributes attributes) =>
        attributes != (FileAttributes)(-1) && (attributes & FileAttributes.ReparsePoint) != 0;

    private static void ZeroAndDeleteFileBestEffort(string fullPath)
    {
        try
        {
            var info = new FileInfo(fullPath);
            var attributes = info.Attributes;
            if (!info.Exists || info.LinkTarget is not null || IsReparsePoint(attributes) || (attributes & FileAttributes.Directory) != 0)
            {
                return;
            }

            try
            {
                using var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Write, FileShare.None);
                var length = stream.Length;
                if (length > 0 && length <= MaxBootstrapCodeFileBytes * 4)
                {
                    var zeros = new byte[Math.Min(4096, (int)length)];
                    var remaining = length;
                    while (remaining > 0)
                    {
                        var chunk = (int)Math.Min(zeros.Length, remaining);
                        stream.Write(zeros, 0, chunk);
                        remaining -= chunk;
                    }

                    stream.Flush(flushToDisk: true);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Still attempt deletion even if overwriting failed.
            }

            File.Delete(fullPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Never throw credential-file cleanup failures with sensitive data.
        }
    }
}
