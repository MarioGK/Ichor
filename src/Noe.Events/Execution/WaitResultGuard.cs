using System.Text.Json;

namespace Noe.Events.Execution;

/// <summary>
/// Keeps raw secrets out of <c>wait_subscriptions.result_json</c>. A resolved wait's result is checked with the rules the
/// D07 execution ledger applies to every call result (known credential field names, one-use handles and recognizable raw
/// credentials); a secret-bearing result is never written: the subscription stores <see cref="RedactedResult"/> instead,
/// and every consumer treats that placeholder as a refused result (<see cref="WaitResultRejectedException"/>,
/// <c>WaitResultRejected</c>) rather than as data a resumed run could read.
/// </summary>
public static class WaitResultGuard
{
    /// <summary>The placeholder persisted in place of a secret-bearing wait result.</summary>
    public const string RedactedResult = """{"redacted":true}""";

    /// <summary>Whether <paramref name="resultJson"/> is the <see cref="RedactedResult"/> placeholder.</summary>
    public static bool IsRedacted(string? resultJson) =>
        resultJson is not null && string.Equals(resultJson, RedactedResult, StringComparison.Ordinal);

    /// <summary>
    /// <paramref name="resultJson"/> when it is safe to persist, else <see cref="RedactedResult"/>. A document that is not
    /// valid JSON is redacted too: it cannot be classified, so it is never written.
    /// </summary>
    public static string Sanitize(string resultJson) => IsSecretBearing(resultJson) ? RedactedResult : resultJson;

    /// <summary>
    /// Whether <paramref name="json"/> carries data the execution ledger refuses to persist (or is not valid JSON). The
    /// rules mirror D07's <c>DurableJson</c> so a result this guard accepts is one the ledger also accepts.
    /// </summary>
    public static bool IsSecretBearing(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        try
        {
            using var document = JsonDocument.Parse(json, new JsonDocumentOptions { AllowDuplicateProperties = false });
            return Contains(document.RootElement);
        }
        catch (JsonException)
        {
            return true;
        }
    }

    private static bool Contains(JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                foreach (var property in value.EnumerateObject())
                {
                    if (IsSecretFieldName(property.Name) || IsSecretText(property.Name) || Contains(property.Value))
                    {
                        return true;
                    }
                }

                return false;

            case JsonValueKind.Array:
                foreach (var item in value.EnumerateArray())
                {
                    if (Contains(item))
                    {
                        return true;
                    }
                }

                return false;

            case JsonValueKind.String:
                return IsSecretText(value.GetString()!);

            default:
                return false;
        }
    }

    private static bool IsSecretFieldName(string propertyName)
    {
        var name = propertyName.TrimStart('$').Replace("_", string.Empty, StringComparison.Ordinal)
            .Replace("-", string.Empty, StringComparison.Ordinal).ToLowerInvariant();
        return name is "secret" or "secretvalue" or "rawsecret" or "clientsecret" or "secrethandle" or
            "oneusehandle" or "onetimehandle" or "password" or "passphrase" or "privatekey" or
            "apikey" or "xapikey" or "secretaccesskey" or "authorization" or "proxyauthorization" or
            "cookie" or "setcookie" or "token" or "accesstoken" or "refreshtoken" or "apitoken" or "idtoken";
    }

    private static bool IsSecretText(string text) =>
        text.Contains("Bearer ", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("secret-handle:", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("one-use-handle:", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("secret://", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("PRIVATE KEY-----", StringComparison.Ordinal) ||
        text.StartsWith("ghp_", StringComparison.Ordinal) || text.StartsWith("github_pat_", StringComparison.Ordinal) ||
        text.StartsWith("sk-", StringComparison.Ordinal);
}
