using System.Text;
using Noe.Web.Projections;

namespace Noe.Web.Blazor.State;

/// <summary>Rebuilds original / modified texts from unified diff hunks for Monaco's DiffEditor.</summary>
public static class NoeDiffText
{
    public static (string Original, string Modified) Reconstruct(SeededDiffFile file)
    {
        ArgumentNullException.ThrowIfNull(file);
        var original = new StringBuilder();
        var modified = new StringBuilder();
        for (int h = 0; h < file.Hunks.Count; h++)
        {
            if (h > 0)
            {
                original.Append("⋯\n");
                modified.Append("⋯\n");
            }

            foreach (var line in file.Hunks[h].Lines)
            {
                switch (line.Kind)
                {
                    case '+':
                        modified.Append(line.Text).Append('\n');
                        break;
                    case '-':
                        original.Append(line.Text).Append('\n');
                        break;
                    default:
                        original.Append(line.Text).Append('\n');
                        modified.Append(line.Text).Append('\n');
                        break;
                }
            }
        }

        return (original.ToString(), modified.ToString());
    }
}
