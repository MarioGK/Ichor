using System.Security.Cryptography;
using System.Text.Json;

namespace Noe.Web.Tests.Assets;

public sealed class MonacoBundleTests
{
    private const string ExpectedMonacoVersion = "0.58.0";
    private const string LoaderInventoryPath = "src/Noe.Web/wwwroot/vendor/monaco/vs/loader.js";

    private static readonly string[] DisallowedCdnHosts =
    [
        "cdn.jsdelivr.net",
        "unpkg.com",
        "cdnjs.cloudflare.com",
        "ajax.googleapis.com",
        "cdn.skypack.dev",
        "esm.sh",
        "fonts.googleapis.com",
        "fonts.gstatic.com"
    ];

    private static readonly HashSet<string> ScannedWebExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".razor",
        ".cs",
        ".js",
        ".css",
        ".html",
        ".cshtml",
        ".json",
        ".webmanifest"
    };

    [Theory]
    [InlineData("vs/loader.js")]
    [InlineData("vs/editor/editor.main.js")]
    [InlineData("vs/editor/editor.main.css")]
    [InlineData("LICENSE")]
    public void CoreBundleFiles_ExistAndAreNonEmpty(string relativeAssetPath)
    {
        var fullPath = Path.Combine(GetMonacoRoot(), relativeAssetPath.Replace('/', Path.DirectorySeparatorChar));

        Assert.True(File.Exists(fullPath), $"Expected self-hosted Monaco asset at '{relativeAssetPath}' to exist.");
        var info = new FileInfo(fullPath);
        Assert.True(info.Length > 0, $"Expected self-hosted Monaco asset '{relativeAssetPath}' to be non-empty.");
    }

    [Fact]
    public void VendoredLicense_ContainsMicrosoftMitLicenseText()
    {
        var licensePath = Path.Combine(GetMonacoRoot(), "LICENSE");
        Assert.True(File.Exists(licensePath), "Expected vendored Monaco LICENSE file to exist.");

        var text = File.ReadAllText(licensePath);
        Assert.Contains("MIT License", text, StringComparison.Ordinal);
        Assert.Contains("Microsoft Corporation", text, StringComparison.Ordinal);
        Assert.Contains("Permission is hereby granted, free of charge", text, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("csharp")]
    [InlineData("markdown")]
    [InlineData("razor")]
    [InlineData("json")]
    [InlineData("yaml")]
    [InlineData("typescript")]
    [InlineData("css")]
    [InlineData("html")]
    [InlineData("shell")]
    [InlineData("sql")]
    [InlineData("dockerfile")]
    public void RequiredLanguageBundles_ExistAndAreNonEmpty(string language)
    {
        var vsDir = Path.Combine(GetMonacoRoot(), "vs");
        Assert.True(Directory.Exists(vsDir), "Expected Monaco 'vs' directory to exist.");

        var matches = FindLanguageBundleFiles(vsDir, language);

        Assert.True(
            matches.Count > 0,
            $"Expected at least one self-hosted Monaco bundle for language '{language}' under '{vsDir}'.");

        foreach (var file in matches)
        {
            var info = new FileInfo(file);
            Assert.True(
                info.Length > 0,
                $"Expected Monaco language bundle '{Path.GetRelativePath(GetMonacoRoot(), file)}' to be non-empty.");
        }
    }

    [Fact]
    public void LanguageContributionsAndWorkers_ExistAndAreNonEmpty()
    {
        var vsDir = Path.Combine(GetMonacoRoot(), "vs");
        string[] requiredContributions =
        [
            "basic-languages/monaco.contribution.js",
            "language/json/monaco.contribution.js",
            "language/typescript/monaco.contribution.js",
            "language/css/monaco.contribution.js",
            "language/html/monaco.contribution.js"
        ];

        foreach (var relativePath in requiredContributions)
        {
            var fullPath = Path.Combine(vsDir, relativePath.Replace('/', Path.DirectorySeparatorChar));
            Assert.True(File.Exists(fullPath), $"Expected Monaco language contribution 'vs/{relativePath}' to exist.");
            Assert.True(new FileInfo(fullPath).Length > 0, $"Expected Monaco language contribution 'vs/{relativePath}' to be non-empty.");
        }

        var assetsDir = Path.Combine(vsDir, "assets");
        Assert.True(Directory.Exists(assetsDir), "Expected Monaco worker assets directory 'vs/assets' to exist.");

        string[] workerPrefixes = ["editor.worker-", "json.worker-", "css.worker-", "html.worker-", "ts.worker-"];
        foreach (var prefix in workerPrefixes)
        {
            var workerFiles = Directory.GetFiles(assetsDir, $"{prefix}*.js", SearchOption.TopDirectoryOnly);
            Assert.True(workerFiles.Length > 0, $"Expected self-hosted Monaco worker matching 'vs/assets/{prefix}*.js'.");
            Assert.All(workerFiles, f => Assert.True(new FileInfo(f).Length > 0, $"Worker '{f}' must be non-empty."));
        }
    }

    [Fact]
    public void MonacoBundle_ContainsZeroSourcemapFiles()
    {
        var monacoRoot = GetMonacoRoot();
        Assert.True(Directory.Exists(monacoRoot), "Expected Monaco root directory to exist.");

        var sourcemapFiles = Directory
            .EnumerateFiles(monacoRoot, "*", SearchOption.AllDirectories)
            .Where(path => path.EndsWith(".map", StringComparison.OrdinalIgnoreCase))
            .Select(path => Path.GetRelativePath(monacoRoot, path))
            .OrderBy(path => path, StringComparer.Ordinal)
            .ToList();

        Assert.True(
            sourcemapFiles.Count == 0,
            $"Found unexpected .map sourcemap bloat files under wwwroot/vendor/monaco/: {string.Join(", ", sourcemapFiles)}");
    }

    [Fact]
    public void LicensesInventory_RecordsMonacoEditorWithMitLicenseAndExactLoaderIntegrity()
    {
        var repoRoot = FindRepoRoot();
        var inventoryPath = Path.Combine(repoRoot, "docs", "licenses-inventory.json");
        var loaderPath = Path.Combine(GetMonacoRoot(), "vs", "loader.js");

        Assert.True(File.Exists(inventoryPath), "Expected docs/licenses-inventory.json to exist.");
        Assert.True(File.Exists(loaderPath), "Expected vendored Monaco vs/loader.js to exist.");

        using var document = JsonDocument.Parse(File.ReadAllText(inventoryPath));
        Assert.True(document.RootElement.TryGetProperty("jsAssets", out var jsAssets), "Missing 'jsAssets' array in docs/licenses-inventory.json.");

        JsonElement? monacoEntry = null;
        foreach (var asset in jsAssets.EnumerateArray())
        {
            if (asset.TryGetProperty("id", out var idProp) &&
                string.Equals(idProp.GetString(), "monaco-editor", StringComparison.Ordinal))
            {
                monacoEntry = asset;
                break;
            }
        }

        Assert.True(monacoEntry.HasValue, "Expected 'monaco-editor' entry in docs/licenses-inventory.json jsAssets.");
        var entry = monacoEntry.Value;

        Assert.Equal("monaco-editor", entry.GetProperty("package").GetString());
        Assert.Equal(ExpectedMonacoVersion, entry.GetProperty("version").GetString());
        Assert.Equal(LoaderInventoryPath, entry.GetProperty("path").GetString());
        Assert.True(entry.GetProperty("vendored").GetBoolean(), "Expected monaco-editor inventory entry to have vendored=true.");
        Assert.True(entry.GetProperty("redistributable").GetBoolean(), "Expected monaco-editor inventory entry to have redistributable=true.");
        Assert.Equal("MIT", entry.GetProperty("resolvedLicense").GetString());
        Assert.False(entry.GetProperty("disallowed").GetBoolean(), "Expected monaco-editor inventory entry to have disallowed=false.");

        var loaderBytes = File.ReadAllBytes(loaderPath);
        var actualSha256 = Convert.ToHexStringLower(SHA256.HashData(loaderBytes));

        Assert.Equal(loaderBytes.LongLength, entry.GetProperty("bytes").GetInt64());
        Assert.Equal(actualSha256, entry.GetProperty("sha256").GetString());
    }

    [Fact]
    public void ThirdPartyNotices_MentionsMonacoEditorWithMatchingVersionAndDigest()
    {
        var repoRoot = FindRepoRoot();
        var noticesPath = Path.Combine(repoRoot, "THIRD_PARTY_NOTICES.md");
        var loaderPath = Path.Combine(GetMonacoRoot(), "vs", "loader.js");

        Assert.True(File.Exists(noticesPath), "Expected THIRD_PARTY_NOTICES.md to exist.");
        Assert.True(File.Exists(loaderPath), "Expected vendored Monaco vs/loader.js to exist.");

        var notices = File.ReadAllText(noticesPath);
        var loaderSha256 = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(loaderPath)));

        Assert.Contains("monaco-editor", notices, StringComparison.Ordinal);
        Assert.Contains(ExpectedMonacoVersion, notices, StringComparison.Ordinal);
        Assert.Contains(LoaderInventoryPath, notices, StringComparison.Ordinal);
        Assert.Contains(loaderSha256, notices, StringComparison.Ordinal);
    }

    [Fact]
    public void NoeWebAndVendoredMonaco_ContainZeroExternalCdnReferences()
    {
        var repoRoot = FindRepoRoot();
        var webRoot = Path.Combine(repoRoot, "src", "Noe.Web");
        Assert.True(Directory.Exists(webRoot), "Expected src/Noe.Web directory to exist.");

        var violations = new List<string>();

        foreach (var file in EnumerateWebSourceAndAssetFiles(webRoot))
        {
            var content = File.ReadAllText(file);
            foreach (var cdnHost in DisallowedCdnHosts)
            {
                if (content.Contains(cdnHost, StringComparison.OrdinalIgnoreCase))
                {
                    var relativePath = Path.GetRelativePath(repoRoot, file).Replace('\\', '/');
                    violations.Add($"{relativePath} -> {cdnHost}");
                }
            }
        }

        Assert.True(
            violations.Count == 0,
            $"Found disallowed external CDN reference(s) in src/Noe.Web: {string.Join("; ", violations)}");
    }

    private static List<string> FindLanguageBundleFiles(string vsDir, string language)
    {
        var matches = new HashSet<string>(StringComparer.Ordinal);

        // Monaco 0.58 Rollup-hashed chunks under vs/<language>-*.js
        foreach (var file in Directory.EnumerateFiles(vsDir, $"{language}-*.js", SearchOption.TopDirectoryOnly))
        {
            matches.Add(file);
        }

        // Classic Monaco basic-languages layout: vs/basic-languages/<language>/*.js
        var basicLangDir = Path.Combine(vsDir, "basic-languages", language);
        if (Directory.Exists(basicLangDir))
        {
            foreach (var file in Directory.EnumerateFiles(basicLangDir, "*.js", SearchOption.AllDirectories))
            {
                matches.Add(file);
            }
        }

        // Rich language services (json, typescript, css, html): vs/language/<language>/*.js and vs/<modePrefix>Mode-*.js
        var richLangDir = Path.Combine(vsDir, "language", language);
        if (Directory.Exists(richLangDir))
        {
            foreach (var file in Directory.EnumerateFiles(richLangDir, "*.js", SearchOption.AllDirectories))
            {
                matches.Add(file);
            }
        }

        var modePrefix = language switch
        {
            "typescript" => "ts",
            "json" => "json",
            "css" => "css",
            "html" => "html",
            _ => null
        };

        if (modePrefix is not null)
        {
            foreach (var file in Directory.EnumerateFiles(vsDir, $"{modePrefix}Mode-*.js", SearchOption.TopDirectoryOnly))
            {
                matches.Add(file);
            }
        }

        return [.. matches.OrderBy(p => p, StringComparer.Ordinal)];
    }

    private static IEnumerable<string> EnumerateWebSourceAndAssetFiles(string webRoot)
    {
        var stack = new Stack<string>();
        stack.Push(webRoot);

        while (stack.Count > 0)
        {
            var current = stack.Pop();
            foreach (var subDir in Directory.EnumerateDirectories(current))
            {
                var name = Path.GetFileName(subDir);
                if (string.Equals(name, "bin", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(name, "obj", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                stack.Push(subDir);
            }

            foreach (var file in Directory.EnumerateFiles(current))
            {
                if (ScannedWebExtensions.Contains(Path.GetExtension(file)))
                {
                    yield return file;
                }
            }
        }
    }

    private static string GetMonacoRoot() =>
        Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "vendor", "monaco");

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate repository root containing Noe.slnx.");
    }
}
