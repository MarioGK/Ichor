namespace Noe.Host.Config;

/// <summary>One configuration problem: where it came from, which key, and what is wrong.</summary>
/// <param name="Source">File name (e.g. <c>noe.toml</c>) or environment variable (e.g. <c>NOE_UI_PORT</c>).</param>
/// <param name="Path">Dotted key path, e.g. <c>web.sse.keepalive_seconds</c>. Empty for whole-file errors.</param>
/// <param name="Message">What is wrong and, where useful, what is accepted.</param>
/// <param name="Line">1-based line for syntax errors.</param>
/// <param name="Column">1-based column for syntax errors.</param>
public sealed record NoeConfigError(string Source, string Path, string Message, int? Line = null, int? Column = null)
{
    public override string ToString()
    {
        var location = Line is { } line ? $"{Source}({line},{Column ?? 1})" : Source;
        return Path.Length == 0 ? $"{location}: {Message}" : $"{location}: {Path}: {Message}";
    }
}

/// <summary>Thrown when configuration is used while it still has errors. <see cref="Exception.Message"/> lists every error.</summary>
public sealed class NoeConfigException : Exception
{
    public NoeConfigException(IReadOnlyList<NoeConfigError> errors)
        : base(FormatMessage(errors))
    {
        Errors = errors;
    }

    public IReadOnlyList<NoeConfigError> Errors { get; }

    private static string FormatMessage(IReadOnlyList<NoeConfigError> errors) =>
        errors.Count switch
        {
            0 => "Invalid Noe configuration.",
            1 => $"Invalid Noe configuration: {errors[0]}",
            _ => $"Invalid Noe configuration ({errors.Count} errors):{Environment.NewLine}  "
                + string.Join(Environment.NewLine + "  ", errors),
        };
}
