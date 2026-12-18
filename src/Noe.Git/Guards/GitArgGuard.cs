namespace Noe.Git.Guards;

public static class GitArgGuard
{
    public static void RejectLeadingDash(string value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.StartsWith('-'))
            throw new ArgumentException("Git operands cannot start with a dash.", paramName);
    }

    internal static void RequireObjectId(string value, string paramName)
    {
        if (value is not { Length: 40 or 64 } || !value.All(char.IsAsciiHexDigit) || value.All(c => c == '0'))
            throw new ArgumentException("Expected a full Git object ID.", paramName);
    }
}
