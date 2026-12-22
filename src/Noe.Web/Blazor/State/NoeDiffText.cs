using System.Text;
using Noe.Web.Projections;

namespace Noe.Web.Blazor.State;

/// <summary>Rebuilds original / modified texts from unified diff hunks for Monaco's DiffEditor.</summary>
public static class NoeDiffText
{
    public static (string Original, string Modified) Reconstruct(SeededDiffFile file)
    {
        ArgumentNullException.ThrowIfNull(file);
        int originalCapacity = 0;
        int modifiedCapacity = 0;
        for (int h = 0; h < file.Hunks.Count; h++)
        {
            if (h > 0)
            {
                originalCapacity += 2;
                modifiedCapacity += 2;
            }

            var lines = file.Hunks[h].Lines;
            for (int i = 0; i < lines.Count; i++)
            {
                var line = lines[i];
                int len = line.Text.Length + 1;
                switch (line.Kind)
                {
                    case '+':
                        modifiedCapacity += len;
                        break;
                    case '-':
                        originalCapacity += len;
                        break;
                    default:
                        originalCapacity += len;
                        modifiedCapacity += len;
                        break;
                }
            }
        }

        var original = new StringBuilder(originalCapacity);
        var modified = new StringBuilder(modifiedCapacity);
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
