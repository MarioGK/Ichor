using System.Runtime.CompilerServices;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using Microsoft.Extensions.Caching.Memory;
using Noe.Contracts.Ui;
using Noe.Policy.Engine;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

public sealed partial class LiveProjectFileService
{
    private const int IconBytes = 128 * 1024;
    private static readonly string[] ConventionalIcons =
    [
        "favicon.svg", "favicon.ico", "favicon.png",
        "public/favicon.svg", "public/favicon.ico", "public/favicon.png",
        "web/public/favicon.svg", "web/public/favicon.ico", "web/public/favicon.png",
        "app/favicon.ico", "app/favicon.png", "app/icon.svg", "app/icon.png", "app/icon.ico",
        "src/favicon.ico", "src/favicon.svg", "src/app/favicon.ico", "src/app/icon.svg", "src/app/icon.png",
        "assets/icon.svg", "assets/icon.png", "assets/logo.svg", "assets/logo.png", ".idea/icon.svg"
    ];
    private static readonly string[] FallbackIcons =
        ["web/favicon.png", "static/favicon.svg", "static/favicon.ico", "static/favicon.png", "src/lib/assets/favicon.svg"];
    private static readonly string[] IconSources = ["index.html", "public/index.html", "src/index.html", "web/index.html"];
    // Attached to the singleton store: this service is scoped, and every page load is a new scope.
    private static readonly ConditionalWeakTable<SqliteLiveWorkspaceStore, MemoryCache> IconCaches = new();
    private MemoryCache ProjectIcons => IconCaches.GetValue(store, static _ => new(new MemoryCacheOptions { SizeLimit = 128 }));
    private static readonly Regex HtmlLink = new("""<!--.*?(?:-->|\z)|<link\b(?:[^"'<>]|"[^"]*"|'[^']*')*>""",
        RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromMilliseconds(100));
    private static readonly Regex HtmlAttribute = new("""\s+(rel|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""",
        RegexOptions.IgnoreCase, TimeSpan.FromMilliseconds(100));
    private static readonly Regex SafeLocalUrl = new("""^url\(\s*#[A-Za-z_][A-Za-z0-9_.-]*\s*\)$""",
        RegexOptions.IgnoreCase, TimeSpan.FromMilliseconds(100));

    public Task<string?> ReadProjectIconAsync(ViewerContext viewer, ProjectId project, CancellationToken ct = default) =>
        Task.Run(() => ReadProjectIcon(viewer, project, ct), ct);

    private string? ReadProjectIcon(ViewerContext viewer, ProjectId project, CancellationToken ct)
    {
        var key = (viewer.WorkspaceId, project);
        if (ProjectIcons.TryGetValue(key, out string? cached)) return cached;
        var repos = Repositories(viewer, project).Where(r => r.Alias != "drive").OrderByDescending(r => r.IsPrimary).Take(4);
        foreach (var repo in repos)
        {
            foreach (var path in ConventionalIcons.Concat(DeclaredIcons(repo)).Concat(FallbackIcons))
            {
                ct.ThrowIfCancellationRequested();
                if (!ValidPath(path) || ProtectedPathEvaluator.Default.IsProtected(path, out _)) continue;
                var bytes = ReadIconCandidate(repo, path);
                if (bytes is null || Mime(path, bytes) is not { } mime) continue;
                var icon = $"data:{mime};base64,{Convert.ToBase64String(bytes)}";
                ProjectIcons.Set(key, icon, new MemoryCacheEntryOptions
                    { Size = 1, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(10) });
                return icon;
            }
        }
        ProjectIcons.Set<string?>(key, null, new MemoryCacheEntryOptions
            { Size = 1, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(1) });
        return null;
    }

    private static byte[]? ReadIconCandidate(ProjectRepoSummary repo, string path)
    {
        try
        {
            if (Resolve(repo, path) is not { } file || !File.Exists(file)) return null;
            var info = new FileInfo(file);
            if (info.Length is < 1 or > IconBytes) return null;
            using var stream = File.OpenRead(file);
            if (stream.Length is < 1 or > IconBytes) return null;
            byte[] buffer = new byte[stream.Length];
            stream.ReadExactly(buffer);
            return buffer;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return null;
        }
    }

    private static IEnumerable<string> DeclaredIcons(ProjectRepoSummary repo)
    {
        foreach (var path in IconSources)
        {
            var bytes = ReadIconCandidate(repo, path);
            if (bytes is null) continue;
            foreach (var href in ParseIconLinks(bytes))
            {
                var split = path.LastIndexOf('/');
                if (!href.StartsWith('/') && split >= 0) yield return path[..(split + 1)] + href;
                var relative = href.TrimStart('/');
                yield return "public/" + relative;
                yield return relative;
            }
        }
    }

    private static List<string> ParseIconLinks(byte[] bytes)
    {
        List<string> links = [];
        try
        {
            foreach (Match link in HtmlLink.Matches(System.Text.Encoding.UTF8.GetString(bytes)))
            {
                if (link.Value.StartsWith("<!--", StringComparison.Ordinal)) continue;
                var attrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (Match attr in HtmlAttribute.Matches(link.Value))
                    attrs.TryAdd(attr.Groups[1].Value, attr.Groups.Cast<Group>().Skip(2).First(g => g.Success).Value);
                if (!attrs.TryGetValue("rel", out var rel) ||
                    !rel.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Contains("icon", StringComparer.OrdinalIgnoreCase) ||
                    !attrs.TryGetValue("href", out var href)) continue;
                href = Uri.UnescapeDataString(System.Net.WebUtility.HtmlDecode(href).Split('?', '#')[0].Trim());
                if (href.Length is > 0 and <= 240 && !href.StartsWith("//", StringComparison.Ordinal) &&
                    Path.GetExtension(href).ToLowerInvariant() is ".png" or ".ico" or ".svg") links.Add(href);
                if (links.Count == 8) break;
            }
        }
        catch (RegexMatchTimeoutException) { }
        return links;
    }

    private static string? Mime(string path, byte[] bytes) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".png" when bytes.AsSpan().StartsWith(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) => "image/png",
        ".ico" when bytes.AsSpan().StartsWith(new byte[] { 0, 0, 1, 0 }) => "image/x-icon",
        ".svg" when SafeSvg(bytes) => "image/svg+xml",
        _ => null
    };

    // Data is rendered exclusively in an image element. Reject active content and externally
    // referenced resources before sending it, including XML document declarations.
    private static bool SafeSvg(byte[] bytes)
    {
        try
        {
            using var stream = new MemoryStream(bytes);
            using var xml = XmlReader.Create(stream, new XmlReaderSettings
                { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = IconBytes });
            var document = XDocument.Load(xml);
            XNamespace svg = "http://www.w3.org/2000/svg";
            return document.Root?.Name == svg + "svg" &&
                !document.Nodes().Any(node => node is XProcessingInstruction) &&
                document.Root.DescendantsAndSelf().All(element =>
                    element.Name.Namespace == svg &&
                    element.Name.LocalName is not ("script" or "foreignObject" or "style" or "image" or "a" or "set") &&
                    !element.Name.LocalName.StartsWith("animate", StringComparison.Ordinal) &&
                    element.Attributes().All(attribute => attribute.IsNamespaceDeclaration ||
                        (!attribute.Name.LocalName.StartsWith("on", StringComparison.OrdinalIgnoreCase) &&
                         !attribute.Name.LocalName.Equals("style", StringComparison.OrdinalIgnoreCase) &&
                         (!attribute.Value.Contains("url(", StringComparison.OrdinalIgnoreCase) ||
                          SafeLocalUrl.IsMatch(attribute.Value.Trim())) &&
                         (attribute.Name.LocalName != "href" || attribute.Value.StartsWith('#')))));
        }
        catch (XmlException) { return false; }
    }
}
