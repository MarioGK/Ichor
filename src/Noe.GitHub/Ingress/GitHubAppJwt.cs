using System.Buffers;
using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Noe.GitHub.Ingress;

/// <summary>RS256 GitHub App JWTs (<c>iat</c> backdated for clock skew, total lifetime at most 10 minutes).</summary>
public static class GitHubAppJwt
{
    public static readonly TimeSpan MaxLifetime = TimeSpan.FromMinutes(10);

    private static readonly string Header = Base64Url.EncodeToString("""{"alg":"RS256","typ":"JWT"}"""u8);

    /// <returns>The compact JWT and its expiry.</returns>
    public static (string Token, DateTimeOffset ExpiresAt) Create(RSA key, string issuer, DateTimeOffset now, TimeSpan lifetime, TimeSpan clockSkew)
    {
        ArgumentNullException.ThrowIfNull(key);
        ArgumentException.ThrowIfNullOrWhiteSpace(issuer);
        if (lifetime <= TimeSpan.Zero || lifetime > MaxLifetime)
            throw new ArgumentOutOfRangeException(nameof(lifetime), lifetime, "App JWTs live at most 10 minutes.");

        long issuedAt = (now - clockSkew).ToUnixTimeSeconds();
        long expires = issuedAt + (long)lifetime.TotalSeconds;
        var payload = new ArrayBufferWriter<byte>(128);
        using (var writer = new Utf8JsonWriter(payload))
        {
            writer.WriteStartObject();
            writer.WriteNumber("iat", issuedAt);
            writer.WriteNumber("exp", expires);
            writer.WriteString("iss", issuer);
            writer.WriteEndObject();
        }

        var signingInput = Header + "." + Base64Url.EncodeToString(payload.WrittenSpan);
        var signature = key.SignData(Encoding.ASCII.GetBytes(signingInput), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        return (signingInput + "." + Base64Url.EncodeToString(signature), DateTimeOffset.FromUnixTimeSeconds(expires));
    }
}
