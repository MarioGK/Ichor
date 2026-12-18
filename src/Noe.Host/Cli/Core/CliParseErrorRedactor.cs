namespace Noe.Host.Cli.Core;

/// <summary>
/// Redacts or replaces raw command-line parse errors so sensitive values mistakenly supplied on argv
/// (e.g., <c>noe secret set key --value &lt;secret&gt;</c>, <c>noe join --token &lt;secret&gt;</c>, or
/// <c>--password</c>) are never echoed to <c>stderr</c> or JSON error payloads.
/// </summary>
internal static class CliParseErrorRedactor
{
    private static readonly HashSet<string> SensitiveOptionNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "value",
        "token",
        "password",
        "passphrase",
        "secret",
        "step-up-code",
        "api-key",
        "apikey",
    };

    private static readonly HashSet<string> SafeSecretSetTokens = new(StringComparer.OrdinalIgnoreCase)
    {
        "secret",
        "set",
        "--scope",
        "--value-stdin",
        "--json",
        "--help",
        "-h",
        "-?",
    };

    public static IReadOnlyList<string> SanitizeParseErrors(
        IEnumerable<string> rawMessages,
        IReadOnlyList<string> args)
    {
        ArgumentNullException.ThrowIfNull(rawMessages);
        ArgumentNullException.ThrowIfNull(args);

        bool isSecretSet = IsSecretSetInvocation(args);
        bool isJoin = IsJoinInvocation(args);
        bool hasSensitiveFlag = HasSensitiveOption(args);
        List<string> secretsToScrub = CollectSensitiveValues(args, isSecretSet, isJoin);

        // When someone passes --value or extra sensitive arguments to `secret set`, emit a single safe
        // guidance message instead of echoing any raw parse tokens from argv.
        if (isSecretSet && (hasSensitiveFlag || secretsToScrub.Count > 0))
        {
            return
            [
                "Invalid arguments for 'secret set'. Secret values must not be passed on the command line; pipe the value via stdin with --value-stdin.",
            ];
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var sanitized = new List<string>();
        foreach (string raw in rawMessages)
        {
            string cleaned = ScrubMessage(raw, secretsToScrub);
            if (!string.IsNullOrWhiteSpace(cleaned) && seen.Add(cleaned))
            {
                sanitized.Add(cleaned);
            }
        }

        if (sanitized.Count == 0)
        {
            sanitized.Add("Invalid command-line arguments.");
        }

        return sanitized;
    }

    public static string SanitizeSingleMessage(string rawMessage, IReadOnlyList<string> args)
    {
        IReadOnlyList<string> results = SanitizeParseErrors([rawMessage], args);
        return results[0];
    }

    private static bool IsSecretSetInvocation(IReadOnlyList<string> args)
    {
        int foundSecret = -1;
        for (int i = 0; i < args.Count; i++)
        {
            string arg = args[i];
            if (foundSecret < 0)
            {
                if (string.Equals(arg, "secret", StringComparison.OrdinalIgnoreCase))
                {
                    foundSecret = i;
                }
            }
            else if (string.Equals(arg, "set", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsJoinInvocation(IReadOnlyList<string> args)
    {
        for (int i = 0; i < args.Count; i++)
        {
            if (string.Equals(args[i], "join", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static bool HasSensitiveOption(IReadOnlyList<string> args)
    {
        for (int i = 0; i < args.Count; i++)
        {
            if (IsSensitiveOptionToken(args[i], out _))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsSensitiveOptionToken(string arg, out string? inlineValue)
    {
        inlineValue = null;
        if (string.IsNullOrEmpty(arg))
        {
            return false;
        }

        int sep = arg.IndexOfAny(['=', ':']);
        string optionPart = sep > 0 ? arg[..sep] : arg;
        string? bareOption = StripOptionPrefix(optionPart);
        if (bareOption is null || !SensitiveOptionNames.Contains(bareOption))
        {
            return false;
        }

        if (sep > 0 && sep + 1 < arg.Length)
        {
            inlineValue = arg[(sep + 1)..];
        }

        return true;
    }

    private static string? StripOptionPrefix(string optionPart)
    {
        if (optionPart.StartsWith("--", StringComparison.Ordinal))
        {
            return optionPart[2..];
        }

        if (optionPart.StartsWith('-') || optionPart.StartsWith('/'))
        {
            return optionPart[1..];
        }

        return null;
    }

    private static List<string> CollectSensitiveValues(IReadOnlyList<string> args, bool isSecretSet, bool isJoin)
    {
        var values = new List<string>();
        bool seenSecretSet = false;
        bool seenSecretName = false;
        bool expectingScopeValue = false;

        for (int i = 0; i < args.Count; i++)
        {
            string arg = args[i];

            if (IsSensitiveOptionToken(arg, out string? inlineValue))
            {
                if (!string.IsNullOrEmpty(inlineValue))
                {
                    values.Add(inlineValue);
                    values.Add(arg);
                }
                else if (i + 1 < args.Count && !string.IsNullOrEmpty(args[i + 1]))
                {
                    values.Add(args[i + 1]);
                }

                continue;
            }

            if (isSecretSet)
            {
                if (!seenSecretSet)
                {
                    if (string.Equals(arg, "set", StringComparison.OrdinalIgnoreCase))
                    {
                        seenSecretSet = true;
                    }

                    continue;
                }

                if (expectingScopeValue)
                {
                    expectingScopeValue = false;
                    continue;
                }

                if (string.Equals(arg, "--scope", StringComparison.OrdinalIgnoreCase))
                {
                    expectingScopeValue = true;
                    continue;
                }

                if (arg.StartsWith("--scope=", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (SafeSecretSetTokens.Contains(arg))
                {
                    continue;
                }

                if (!arg.StartsWith('-') && !seenSecretName)
                {
                    seenSecretName = true;
                    continue;
                }

                // Any other option value or unexpected positional token after `secret set <name>` may be a secret.
                int eq = arg.IndexOf('=');
                if (eq > 0 && eq + 1 < arg.Length)
                {
                    values.Add(arg[(eq + 1)..]);
                }
                else if (!string.IsNullOrEmpty(arg))
                {
                    values.Add(arg);
                }
            }
            else if (isJoin)
            {
                int sep = arg.IndexOfAny(['=', ':']);
                if (sep > 0 && sep + 1 < arg.Length && IsOptionStylePrefix(arg, sep))
                {
                    values.Add(arg[(sep + 1)..]);
                }
            }
        }

        // Scrub longest values first so partial overlaps don't leave fragments behind.
        values.Sort(static (a, b) => b.Length.CompareTo(a.Length));
        return values;
    }

    private static bool IsOptionStylePrefix(string arg, int sep)
    {
        if (arg.StartsWith('-'))
        {
            return true;
        }

        if (arg.StartsWith('/'))
        {
            int nextSlash = arg.IndexOf('/', 1);
            return nextSlash < 0 || nextSlash > sep;
        }

        return false;
    }

    private static string ScrubMessage(string raw, List<string> secretsToScrub)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return raw;
        }

        string cleaned = raw;
        foreach (string secret in secretsToScrub)
        {
            if (string.IsNullOrEmpty(secret))
            {
                continue;
            }

            if (cleaned.Contains(secret, StringComparison.Ordinal))
            {
                cleaned = cleaned.Replace(secret, "<redacted>", StringComparison.Ordinal);
            }
        }

        return cleaned;
    }
}
