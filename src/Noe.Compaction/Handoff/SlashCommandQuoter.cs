using System.Text.RegularExpressions;

namespace Noe.Compaction.Handoff;

public static partial class SlashCommandQuoter
{
    // A second slash in the same word denotes a path. Leave already quoted commands alone.
    [GeneratedRegex(@"(?<!\S)/(?!\u2060)(?=[^\s/]+(?:\s|$))")]
    private static partial Regex QuotedCommand();

    [GeneratedRegex(@"^\s*/(?!\u2060)[^\s/]+(?:\s|$)")]
    private static partial Regex OpeningCommand();

    public static string Quote(string text) => QuotedCommand().Replace(text, "/\u2060");
    public static bool IsSlashCommand(string userText) => OpeningCommand().IsMatch(userText);
}
