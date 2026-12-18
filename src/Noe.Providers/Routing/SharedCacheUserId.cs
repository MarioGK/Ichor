using System.Security.Cryptography;
using System.Text;

namespace Noe.Providers.Routing;

/// <summary>
/// Deterministic provider <c>user_id</c> per (workspace, owner). Every subagent of the same owner in the
/// same workspace sends the same value so DeepSeek's KV cache is not fragmented. Never a random UUID.
/// </summary>
public static class SharedCacheUserId
{
    private const string Domain = "noe/shared-cache-user-id/v1";

    public static string For(string workspaceId, string ownerUserId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(workspaceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(ownerUserId);

        // Length-prefixed fields keep ("ab","c") and ("a","bc") distinct.
        var payload = $"{Domain}\n{workspaceId.Length}:{workspaceId}\n{ownerUserId.Length}:{ownerUserId}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(payload));
        return "noe-" + Convert.ToHexStringLower(hash.AsSpan(0, 16));
    }
}
