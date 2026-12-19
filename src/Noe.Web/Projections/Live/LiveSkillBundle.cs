using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Bounded local imports use the same directory digest as Noe.Registry's SkillBundleHasher.
/// Reject links, parent traversal and oversized trees before publishing a manifest.</summary>
internal static class LiveSkillBundle
{
    private static readonly HashSet<string> Excluded = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git","__MACOSX",".Spotlight-V100",".Trashes",".fseventsd",".TemporaryItems",
        ".DS_Store","Thumbs.db","desktop.ini",".localized"
    };

    internal static async Task<Sha256Digest> DigestAsync(string root, string reference, CancellationToken ct)
    {
        if (Path.IsPathRooted(reference) || reference.Contains('\\'))
            throw new LiveCommandException("invalid_skill_path");
        try
        {
            string directory = root;
            foreach (var part in reference.Split('/'))
            {
                if (part is "" or ".." or "." || Excluded.Contains(part)) throw new LiveCommandException("invalid_skill_path");
                directory = Path.Combine(directory, part);
                if (!Directory.Exists(directory) || File.GetAttributes(directory).HasFlag(FileAttributes.ReparsePoint))
                    throw new LiveCommandException("invalid_skill_path");
            }
            if (!File.Exists(Path.Combine(directory, "SKILL.md"))) throw new LiveCommandException("missing_skill_manifest");

            List<string> files = [];
            int count = 0;
            void Visit(string path, int depth)
            {
                if (depth > 12) throw new LiveCommandException("skill_too_large");
                foreach (var entry in Directory.EnumerateFileSystemEntries(path))
                {
                    ct.ThrowIfCancellationRequested();
                    if (++count > 1000) throw new LiveCommandException("skill_too_large");
                    if (Excluded.Contains(Path.GetFileName(entry))) continue;
                    var attributes = File.GetAttributes(entry);
                    if (attributes.HasFlag(FileAttributes.ReparsePoint)) throw new LiveCommandException("invalid_skill_path");
                    if (attributes.HasFlag(FileAttributes.Directory)) Visit(entry, depth + 1);
                    else files.Add(Path.GetRelativePath(directory, entry).Replace(Path.DirectorySeparatorChar, '/'));
                }
            }
            Visit(directory, 0);
            files.Sort(StringComparer.Ordinal);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            hash.AppendData("noe-skill-bundle-v1\n"u8);
            long remaining = 8 * 1024 * 1024;
            foreach (var path in files)
            {
                await using var file = File.OpenRead(Path.Combine(directory, path));
                long size = file.Length;
                if ((remaining -= size) < 0) throw new LiveCommandException("skill_too_large");
                var content = new byte[(int)size];
                await file.ReadExactlyAsync(content, ct);
                string digest = Convert.ToHexStringLower(SHA256.HashData(content));
                var line = string.Create(CultureInfo.InvariantCulture, $"file\0{path}\0{size}\0{digest}\n");
                hash.AppendData(Encoding.UTF8.GetBytes(line));
            }
            return new Sha256Digest(Convert.ToHexStringLower(hash.GetHashAndReset()));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            throw new LiveCommandException("unreadable_skill_bundle");
        }
    }
}
