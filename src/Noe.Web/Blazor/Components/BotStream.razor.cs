using System.Text.RegularExpressions;

namespace Noe.Web.Blazor.Components;

public partial class BotStream
{
    // Generate the matcher at build time so cold compilation cannot consume the match budget.
    [GeneratedRegex(
        @"(?<![\w/.-])(?:[\w.-]+/)*[\w.-]+\.(?:cs|razor|cshtml|ts|tsx|js|jsx|mjs|css|html|json|yml|yaml|md|sql|sh|csproj|slnx|py|go|rs|toml|xml|txt)(?![\w.-])",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, 50)]
    private static partial Regex FileRefRegex();
}
