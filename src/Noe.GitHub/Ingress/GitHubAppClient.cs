using System.Buffers;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Events;

namespace Noe.GitHub.Ingress;

/// <summary>
/// GitHub App REST/GraphQL client. App JWTs are minted with RS256 and cached until shortly before expiry;
/// installation tokens are cached per installation and narrowing scope, refreshed ahead of expiry, single-flight per slot.
/// Redirects are refused, every path segment is validated, and credentials never appear in logs or exceptions.
/// Use an <see cref="HttpClient"/> whose handler has <c>AllowAutoRedirect = false</c>; 3xx answers are refused anyway.
/// </summary>
public sealed partial class GitHubAppClient : IGitHubAppClient, IGitHubHookDeliveryApi, IDisposable
{
    public const string HttpClientName = "noe-github-app";

    private static readonly MediaTypeHeaderValue JsonMediaType = new("application/json") { CharSet = "utf-8" };

    private readonly HttpClient _http;
    private readonly GitHubAppClientOptions _options;
    private readonly IGitHubAppPrivateKeySource _keySource;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly string _base;
    private readonly SemaphoreSlim _appGate = new(1, 1);
    private readonly ConcurrentDictionary<(long Installation, string Scope), TokenSlot> _installationTokens = new();
    private readonly ConcurrentDictionary<string, long> _repositoryInstallations = new(StringComparer.OrdinalIgnoreCase);
    private readonly Lock _deliveryAttemptsGate = new();
    private readonly Dictionary<string, long> _deliveryAttempts = new(StringComparer.Ordinal);
    private readonly Queue<string> _deliveryAttemptOrder = new();
    private RSA? _key;
    private long _keyGeneration = -1;
    private long _credentialGeneration;
    private volatile CachedSecret? _appJwt;
    private int _disposed;

    public GitHubAppClient(
        HttpClient http,
        GitHubAppClientOptions options,
        IGitHubAppPrivateKeySource keySource,
        TimeProvider? timeProvider = null,
        ILogger<GitHubAppClient>? logger = null)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
        ArgumentNullException.ThrowIfNull(options);
        _options = options.Validate();
        _keySource = keySource ?? throw new ArgumentNullException(nameof(keySource));
        _time = timeProvider ?? TimeProvider.System;
        _logger = logger ?? (ILogger)NullLogger.Instance;
        _base = _options.ApiBase.AbsoluteUri.TrimEnd('/');
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        Interlocked.Exchange(ref _key, null)?.Dispose();
        _appGate.Dispose();
        foreach (var slot in _installationTokens.Values)
            slot.Gate.Dispose();
    }

    /// <summary>Drops cached credentials, e.g. after the App key was rotated in the vault.</summary>
    public void InvalidateCredentials()
    {
        Interlocked.Increment(ref _credentialGeneration);
        _appJwt = null;
        foreach (var slot in _installationTokens.Values)
            slot.Token = null;
    }

    // ------------------------------------------------------------------ authentication

    internal async ValueTask<string> GetAppJwtAsync(CancellationToken ct)
    {
        long gen = Volatile.Read(ref _credentialGeneration);
        var now = _time.GetUtcNow();
        if (_appJwt is { } cached && cached.Generation == gen && cached.ExpiresAt - now > TimeSpan.FromSeconds(60))
            return cached.Value;

        await _appGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            gen = Volatile.Read(ref _credentialGeneration);
            now = _time.GetUtcNow();
            if (_appJwt is { } again && again.Generation == gen && again.ExpiresAt - now > TimeSpan.FromSeconds(60))
                return again.Value;
            if (string.IsNullOrWhiteSpace(_options.AppId))
                throw new GitHubAppAuthenticationException("The GitHub App ID is not configured.");
            RSA activeKey;
            if (_key is { } existingKey && _keyGeneration == gen)
            {
                activeKey = existingKey;
            }
            else
            {
                activeKey = await LoadKeyAsync(ct).ConfigureAwait(false);
                Interlocked.Exchange(ref _key, activeKey)?.Dispose();
                _keyGeneration = gen;
            }

            var (token, expiresAt) = GitHubAppJwt.Create(activeKey, _options.AppId, now, _options.JwtLifetime, _options.JwtClockSkew);
            var secret = new CachedSecret(token, expiresAt, gen);
            if (Volatile.Read(ref _credentialGeneration) == gen)
                _appJwt = secret;
            return token;
        }
        finally
        {
            _appGate.Release();
        }
    }

    private async ValueTask<RSA> LoadKeyAsync(CancellationToken ct)
    {
        string pem = await _keySource.GetPrivateKeyPemAsync(ct).ConfigureAwait(false);
        var rsa = RSA.Create();
        try
        {
            rsa.ImportFromPem(pem);
            if (rsa.KeySize < 2048)
                throw new CryptographicException();
            return rsa;
        }
        catch (Exception error) when (error is ArgumentException or CryptographicException)
        {
            rsa.Dispose();
            // No inner exception and no detail: parser messages must never echo key material.
            throw new GitHubAppAuthenticationException("The GitHub App private key could not be loaded (expected an RSA key of at least 2048 bits in PEM form).");
        }
    }

    /// <summary>An installation access token with the configured default narrowing.</summary>
    internal ValueTask<string> GetInstallationTokenAsync(long installationId, CancellationToken ct) =>
        GetInstallationTokenAsync(installationId, scope: null, ct);

    /// <summary>
    /// An installation access token narrowed to <paramref name="scope"/> (repositories, repository IDs, permissions),
    /// or to the configured default scope when null. Cached per installation and scope, refreshed ahead of expiry;
    /// concurrent callers share one exchange (T15-L6).
    /// </summary>
    internal async ValueTask<string> GetInstallationTokenAsync(long installationId, GitHubInstallationTokenScope? scope, CancellationToken ct)
    {
        var effective = scope ?? _options.DefaultTokenScope;
        var slot = _installationTokens.GetOrAdd((installationId, effective.CacheKey), static _ => new TokenSlot());
        long gen = Volatile.Read(ref _credentialGeneration);
        if (slot.Token is { } current && current.Generation == gen && IsFresh(current))
            return current.Value;

        await slot.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            gen = Volatile.Read(ref _credentialGeneration);
            if (slot.Token is { } again && again.Generation == gen && IsFresh(again))
                return again.Value;
            using var response = await SendAsync(HttpMethod.Post, $"app/installations/{installationId}/access_tokens",
                Auth.App, effective.ToRequestBody(), ct).ConfigureAwait(false);
            if (response.Status != HttpStatusCode.Created && response.Status != HttpStatusCode.OK)
                throw new GitHubAppAuthenticationException($"Installation token exchange failed with HTTP {(int)response.Status}.", response.Status);
            var root = response.Json().RootElement;
            var token = Str(root, "token");
            var expiresAt = root.TryGetProperty("expires_at", out var expires) && expires.TryGetDateTimeOffset(out var at)
                ? at : _time.GetUtcNow().AddMinutes(55);
            if (string.IsNullOrEmpty(token))
                throw new GitHubAppAuthenticationException("Installation token exchange returned no token.", response.Status);
            var secret = new CachedSecret(token, expiresAt, gen);
            if (Volatile.Read(ref _credentialGeneration) == gen)
                slot.Token = secret;
            return token;
        }
        finally
        {
            slot.Gate.Release();
        }
    }

    private bool IsFresh(CachedSecret token) => token.ExpiresAt - _time.GetUtcNow() > _options.TokenRefreshMargin;

    internal async ValueTask<long> ResolveInstallationIdAsync(string owner, string repo, CancellationToken ct)
    {
        if (_options.InstallationId is { } fixedId)
            return fixedId;
        var key = owner + "/" + repo;
        if (_repositoryInstallations.TryGetValue(key, out var cached))
            return cached;
        using var response = await SendAsync(HttpMethod.Get, $"repos/{GitHubSlugs.Segment(owner)}/{GitHubSlugs.Segment(repo)}/installation",
            Auth.App, null, ct).ConfigureAwait(false);
        EnsureSuccess(response, "Resolve installation");
        var id = Int64(response.Json().RootElement, "id")
            ?? throw new GitHubApiException("The installation lookup returned no ID.", response.Status);
        _repositoryInstallations[key] = id;
        return id;
    }

    // ------------------------------------------------------------------ transport

    private readonly record struct Auth(bool IsApp, string? Owner, string? Repo)
    {
        public static Auth App => new(true, null, null);

        public static Auth Repository(string owner, string repo) => new(false, owner, repo);
    }

    private async ValueTask<string> TokenForAsync(Auth auth, CancellationToken ct)
    {
        if (auth.IsApp)
            return await GetAppJwtAsync(ct).ConfigureAwait(false);
        var installation = await ResolveInstallationIdAsync(auth.Owner!, auth.Repo!, ct).ConfigureAwait(false);
        return await GetInstallationTokenAsync(installation, ct).ConfigureAwait(false);
    }

    private ValueTask<ApiResponse> SendAsync(HttpMethod method, string relative, Auth auth, byte[]? jsonBody, CancellationToken ct) =>
        SendAbsoluteAsync(method, new Uri(_base + "/" + relative), auth, jsonBody, _options.MaxResponseBytes, ct);

    private async ValueTask<ApiResponse> SendAbsoluteAsync(
        HttpMethod method, Uri uri, Auth auth, byte[]? jsonBody, long maxResponseBytes, CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(_disposed != 0, this);
        var token = await TokenForAsync(auth, ct).ConfigureAwait(false);
        using var request = new HttpRequestMessage(method, uri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        request.Headers.TryAddWithoutValidation("X-GitHub-Api-Version", GitHubAppClientOptions.ApiVersion);
        request.Headers.TryAddWithoutValidation("User-Agent", _options.UserAgent);
        if (jsonBody is not null)
        {
            request.Content = new ByteArrayContent(jsonBody);
            request.Content.Headers.ContentType = JsonMediaType;
        }

        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        int status = (int)response.StatusCode;
        if (status is >= 300 and < 400)
            throw new GitHubRedirectRefusedException(response.StatusCode);
        if (status == 401 && !auth.IsApp)
        {
            // A revoked or expired installation token: drop it so the next call exchanges a fresh one.
            foreach (var slot in _installationTokens.Values)
                slot.Token = null;
        }

        var body = await ReadBoundedAsync(response.Content, maxResponseBytes, ct).ConfigureAwait(false);
        TimeSpan? retryAfter = response.Headers.RetryAfter?.Delta;
        return new ApiResponse(response.StatusCode, body, NextRelativeLink(response), retryAfter);
    }

    private static async ValueTask<byte[]> ReadBoundedAsync(HttpContent content, long max, CancellationToken ct)
    {
        if (content.Headers.ContentLength is { } declared && declared > max)
            throw new GitHubApiException($"GitHub response exceeds the {max}-byte limit.");
        await using var stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        byte[] chunk = ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            int read;
            while ((read = await stream.ReadAsync(chunk.AsMemory(), ct).ConfigureAwait(false)) > 0)
            {
                if (buffer.Length + read > max)
                    throw new GitHubApiException($"GitHub response exceeds the {max}-byte limit.");
                buffer.Write(chunk, 0, read);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(chunk);
        }

        return buffer.ToArray();
    }

    /// <summary>The <c>rel="next"</c> link, only when it points back under the configured API base.</summary>
    private string? NextRelativeLink(HttpResponseMessage response)
    {
        if (!response.Headers.TryGetValues("Link", out var values))
            return null;
        foreach (var header in values)
        {
            foreach (Match match in LinkRegex().Matches(header))
            {
                if (!string.Equals(match.Groups["rel"].Value, "next", StringComparison.Ordinal))
                    continue;
                var url = match.Groups["url"].Value;
                if (!url.StartsWith(_base + "/", StringComparison.Ordinal))
                {
                    LogForeignLink(_logger);
                    return null;
                }

                return url[(_base.Length + 1)..];
            }
        }

        return null;
    }

    private void EnsureSuccess(ApiResponse response, string operation)
    {
        if ((int)response.Status is >= 200 and < 300)
            return;
        throw Failure(response, operation);
    }

    private GitHubApiException Failure(ApiResponse response, string operation) =>
        new($"{operation} failed with HTTP {(int)response.Status}: {Redact(response.ErrorMessage())}", response.Status, response.RetryAfter);

    /// <summary>Removes anything credential-shaped from text that may be shown or logged.</summary>
    internal string Redact(string? text)
    {
        if (string.IsNullOrEmpty(text))
            return string.Empty;
        var result = text;
        if (_appJwt is { } jwt)
            result = result.Replace(jwt.Value, "[redacted]", StringComparison.Ordinal);
        foreach (var slot in _installationTokens.Values)
        {
            if (slot.Token is { } token)
                result = result.Replace(token.Value, "[redacted]", StringComparison.Ordinal);
        }

        result = CredentialRegex().Replace(result, "[redacted]");
        return result.Length > 300 ? result[..300] + "…" : result;
    }

    private static byte[] Json(Action<Utf8JsonWriter> write)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var writer = new Utf8JsonWriter(buffer))
            write(writer);
        return buffer.WrittenSpan.ToArray();
    }

    internal static string? Str(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;

    internal static long? Int64(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt64(out var number) ? number : null;

    internal static bool? Bool(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value)
            ? value.ValueKind switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null }
            : null;

    internal static JsonElement Obj(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Object
            ? value : default;

    internal static IEnumerable<JsonElement> Arr(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray() : [];

    private sealed record CachedSecret(string Value, DateTimeOffset ExpiresAt, long Generation)
    {
        public override string ToString() => $"CachedSecret(expires {ExpiresAt:O})";
    }

    private sealed class TokenSlot
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);

        public volatile CachedSecret? Token;
    }

    private sealed class ApiResponse(HttpStatusCode status, byte[] body, string? next, TimeSpan? retryAfter) : IDisposable
    {
        private JsonDocument? _document;

        public HttpStatusCode Status { get; } = status;

        public string? NextRelative { get; } = next;

        public TimeSpan? RetryAfter { get; } = retryAfter;

        public ReadOnlyMemory<byte> Body { get; } = body;

        public JsonDocument Json()
        {
            if (_document is not null)
                return _document;
            try
            {
                return _document = JsonDocument.Parse(Body);
            }
            catch (JsonException)
            {
                throw new GitHubApiException($"GitHub returned a non-JSON body (HTTP {(int)Status}).", Status);
            }
        }

        public string? ErrorMessage()
        {
            if (Body.IsEmpty)
                return null;
            try
            {
                return Str(Json().RootElement, "message");
            }
            catch (GitHubApiException)
            {
                return null;
            }
        }

        public void Dispose() => _document?.Dispose();
    }

    [GeneratedRegex("<(?<url>[^>]+)>\\s*;\\s*rel=\"(?<rel>[a-z]+)\"", RegexOptions.CultureInvariant)]
    private static partial Regex LinkRegex();

    [GeneratedRegex(@"gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)", RegexOptions.CultureInvariant)]
    private static partial Regex CredentialRegex();

    [LoggerMessage(EventId = 4121, Level = LogLevel.Warning, Message = "GitHub returned a pagination link outside the API base; pagination stopped.")]
    private static partial void LogForeignLink(ILogger logger);
}
