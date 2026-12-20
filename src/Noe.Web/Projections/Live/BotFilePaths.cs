using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Stable storage location for the project bot, shared by its workers.</summary>
public static class BotFilePaths
{
    public static string Resolve(string dataDirectory, WorkspaceId workspace, ProjectId project) =>
        Path.Combine(Path.GetFullPath(dataDirectory), "bot-files", Folder(workspace.Value), Folder(project.Value));

    public static bool IsSafeRoot(string root)
    {
        // Check the three storage components below the configured data directory.
        DirectoryInfo? directory = new(root);
        for (int i = 0; i < 3 && directory is not null; i++, directory = directory.Parent)
            if (directory.LinkTarget is not null) return false;
        return true;
    }

    private static string Folder(string id) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
}
