using System.Security.Cryptography;
using System.Text;

namespace Noe.GitHub.Ingress;

/// <summary>Header names, validation and signature parsing for GitHub webhook deliveries.</summary>
public static class GitHubWebhookHeaders
{
    public const string Delivery = "X-GitHub-Delivery";
    public const string Event = "X-GitHub-Event";
    public const string Signature256 = "X-Hub-Signature-256";
    public const string HookInstallationTargetId = "X-GitHub-Hook-Installation-Target-ID";
    public const string ContentType = "Content-Type";
    public const string ContentLength = "Content-Length";

    private const string SignaturePrefix = "sha256=";

    /// <summary>Case-insensitive header lookup that tolerates dictionaries built with any comparer.</summary>
    public static string? Find(IReadOnlyDictionary<string, string> headers, string name)
    {
        ArgumentNullException.ThrowIfNull(headers);
        if (headers.TryGetValue(name, out var direct))
            return direct;
        foreach (var (key, value) in headers)
        {
            if (string.Equals(key, name, StringComparison.OrdinalIgnoreCase))
                return value;
        }

        return null;
    }

    /// <summary>Delivery IDs are GUIDs in practice. Accept a conservative opaque token shape, length-capped.</summary>
    public static bool IsValidDeliveryId(string? value, int maxLength)
    {
        if (string.IsNullOrEmpty(value) || value.Length > maxLength)
            return false;
        if (!char.IsAsciiLetterOrDigit(value[0]))
            return false;
        foreach (var c in value)
        {
            if (!char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or '.' or ':'))
                return false;
        }

        return true;
    }

    public static bool IsWellFormedEventName(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 64)
            return false;
        foreach (var c in value)
        {
            if (c is not (>= 'a' and <= 'z' or '_'))
                return false;
        }

        return true;
    }

    /// <summary>Parses <c>sha256=&lt;64 hex&gt;</c> into the 32-byte MAC. Anything else is rejected.</summary>
    public static bool TryParseSignature(string? header, out byte[] mac)
    {
        mac = [];
        if (header is null)
            return false;
        var span = header.AsSpan().Trim();
        if (span.Length != SignaturePrefix.Length + 64 || !span.StartsWith(SignaturePrefix, StringComparison.Ordinal))
            return false;
        var hex = span[SignaturePrefix.Length..];
        if (hex.ContainsAnyExcept("0123456789abcdefABCDEF"))
            return false;
        mac = Convert.FromHexString(hex);
        return true;
    }

    /// <summary>Formats the header GitHub would send for <paramref name="body"/> under <paramref name="secret"/>.</summary>
    public static string ComputeSignature(ReadOnlySpan<byte> body, string secret)
    {
        ArgumentNullException.ThrowIfNull(secret);
        var key = Encoding.UTF8.GetBytes(secret);
        try
        {
            return SignaturePrefix + Convert.ToHexStringLower(HMACSHA256.HashData(key, body));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    /// <summary>Accepts <c>application/json</c> with optional parameters. Null means the transport did not say.</summary>
    public static bool IsJsonContentType(string? contentType)
    {
        if (contentType is null)
            return true;
        var media = contentType.AsSpan();
        var semicolon = media.IndexOf(';');
        if (semicolon >= 0)
            media = media[..semicolon];
        return media.Trim().Equals("application/json", StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>Source of webhook HMAC secrets (current first, then rotation-overlap secrets).</summary>
public interface IGitHubWebhookSecretSource
{
    ValueTask<IReadOnlyList<byte[]>> GetSecretsAsync(CancellationToken ct);
}

/// <summary>Source of the GitHub App private key PEM. Implementations must never log the value.</summary>
public interface IGitHubAppPrivateKeySource
{
    ValueTask<string> GetPrivateKeyPemAsync(CancellationToken ct);
}

/// <summary>Secrets supplied directly (tests, or resolved by the host from the vault at startup).</summary>
public sealed class StaticGitHubWebhookSecretSource : IGitHubWebhookSecretSource
{
    private readonly IReadOnlyList<byte[]> _secrets;

    public StaticGitHubWebhookSecretSource(IEnumerable<string> secrets)
    {
        ArgumentNullException.ThrowIfNull(secrets);
        _secrets = secrets.Where(static s => !string.IsNullOrEmpty(s)).Select(static s => Encoding.UTF8.GetBytes(s)).ToArray();
    }

    public ValueTask<IReadOnlyList<byte[]>> GetSecretsAsync(CancellationToken ct) => ValueTask.FromResult(_secrets);
}

public sealed class StaticGitHubAppPrivateKeySource(string privateKeyPem) : IGitHubAppPrivateKeySource
{
    private readonly string _pem = privateKeyPem ?? throw new ArgumentNullException(nameof(privateKeyPem));

    public ValueTask<string> GetPrivateKeyPemAsync(CancellationToken ct) => ValueTask.FromResult(_pem);

    public override string ToString() => nameof(StaticGitHubAppPrivateKeySource);
}
