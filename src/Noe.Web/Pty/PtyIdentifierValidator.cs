namespace Noe.Web.Pty;

/// <summary>
/// Strict identifier validation for PTY sandbox and session IDs (<c>^[a-zA-Z0-9._-]{1,128}$</c>,
/// excluding dot traversal segments and whitespace/control characters).
/// </summary>
public static class PtyIdentifierValidator
{
    public const int MaxIdentifierLength = 128;

    public static bool IsValidSandboxId(string? value) => IsValidIdentifier(value);

    public static bool IsValidPtyId(string? value) => IsValidIdentifier(value);

    public static bool IsValidIdentifier(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > MaxIdentifierLength)
        {
            return false;
        }

        if (value is "." or "..")
        {
            return false;
        }

        ReadOnlySpan<char> span = value.AsSpan();
        bool prevDot = false;
        for (int i = 0; i < span.Length; i++)
        {
            char ch = span[i];
            bool allowed =
                (ch is >= 'a' and <= 'z') ||
                (ch is >= 'A' and <= 'Z') ||
                (ch is >= '0' and <= '9') ||
                ch is '.' or '_' or '-';

            if (!allowed)
            {
                return false;
            }

            if (ch == '.')
            {
                if (prevDot)
                {
                    return false;
                }

                prevDot = true;
            }
            else
            {
                prevDot = false;
            }
        }

        return true;
    }
}

/// <summary>Allowed terminal grid dimensions for PTY resize requests.</summary>
public static class PtyTerminalLimits
{
    public const int MinCols = 1;
    public const int MaxCols = 1000;
    public const int MinRows = 1;
    public const int MaxRows = 500;

    public static bool IsValid(int cols, int rows) =>
        cols is >= MinCols and <= MaxCols &&
        rows is >= MinRows and <= MaxRows;

    public static void ThrowIfInvalid(int cols, int rows)
    {
        if (cols is < MinCols or > MaxCols)
        {
            throw new ArgumentOutOfRangeException(
                nameof(cols),
                cols,
                $"Terminal columns must be between {MinCols} and {MaxCols}.");
        }

        if (rows is < MinRows or > MaxRows)
        {
            throw new ArgumentOutOfRangeException(
                nameof(rows),
                rows,
                $"Terminal rows must be between {MinRows} and {MaxRows}.");
        }
    }
}
