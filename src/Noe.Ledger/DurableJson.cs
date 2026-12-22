using System.Text.Json;

namespace Noe.Ledger;

/// <summary>
/// Producers must supply only public evidence. Opaque values cannot be classified from JSON alone.
/// Reject known credential fields, one-use handles and recognizable raw credentials before binding SQL.
/// </summary>
internal static class DurableJson
{
    internal static void Validate(string json)
    {
        using var document = JsonDocument.Parse(json, new JsonDocumentOptions { AllowDuplicateProperties = false });
        Check(document.RootElement);
    }

    private static void Check(JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                foreach (var property in value.EnumerateObject())
                {
                    var propName = property.Name;
                    if (IsForbiddenPropertyName(propName))
                        throw SecretDetected();
                    CheckText(propName);
                    Check(property.Value);
                }
                break;
            case JsonValueKind.Array:
                foreach (var item in value.EnumerateArray())
                    Check(item);
                break;
            case JsonValueKind.String:
                CheckText(value.GetString()!);
                break;
        }
    }

    internal static void CheckText(string text)
    {
        if (text.Contains("Bearer ", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("secret-handle:", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("one-use-handle:", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("secret://", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("PRIVATE KEY-----", StringComparison.Ordinal) ||
            text.StartsWith("ghp_", StringComparison.Ordinal) || text.StartsWith("github_pat_", StringComparison.Ordinal) ||
            text.StartsWith("sk-", StringComparison.Ordinal))
            throw SecretDetected();
    }

    private static bool IsForbiddenPropertyName(ReadOnlySpan<char> rawName)
    {
        int start = 0;
        while (start < rawName.Length && rawName[start] == '$')
            start++;

        Span<char> normalized = stackalloc char[18];
        int len = 0;
        for (int i = start; i < rawName.Length; i++)
        {
            char c = rawName[i];
            if (c is '_' or '-')
                continue;
            if (len == normalized.Length)
                return false;
            normalized[len++] = char.ToLowerInvariant(c);
        }

        ReadOnlySpan<char> name = normalized[..len];
        return name is "secret" or "secretvalue" or "rawsecret" or "clientsecret" or "secrethandle" or
            "oneusehandle" or "onetimehandle" or "password" or "passphrase" or "privatekey" or
            "apikey" or "xapikey" or "secretaccesskey" or "authorization" or "proxyauthorization" or
            "cookie" or "setcookie" or "token" or "accesstoken" or "refreshtoken" or "apitoken" or "idtoken";
    }

    private static InvalidOperationException SecretDetected() =>
        new("Secret-bearing data cannot be persisted in the execution ledger.");
}
