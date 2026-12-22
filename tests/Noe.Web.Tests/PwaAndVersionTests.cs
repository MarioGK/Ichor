using System.Buffers.Binary;
using System.Globalization;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Noe.Web.Endpoints;

namespace Noe.Web.Tests;

public sealed class PwaAndVersionTests
{
    private static readonly byte[] PngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

    [Fact]
    public async Task VersionEndpoint_Returns200NoStoreJsonWithNonEmptyVersionAndStartedAtUtc()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        await using var app = builder.Build();
        app.MapNoeVersionEndpoints();
        await app.StartAsync();

        using HttpClient client = app.GetTestClient();
        using HttpResponseMessage response = await client.GetAsync(NoeVersionEndpoints.VersionPattern);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);

        Assert.NotNull(response.Headers.CacheControl);
        Assert.True(response.Headers.CacheControl!.NoStore);
        Assert.Equal(TimeSpan.Zero, response.Headers.CacheControl.MaxAge);

        Assert.True(response.Headers.TryGetValues("Pragma", out var pragmaValues));
        Assert.Contains("no-cache", pragmaValues);

        Assert.True(response.Headers.TryGetValues("X-Content-Type-Options", out var nosniffValues));
        Assert.Contains("nosniff", nosniffValues);

        string json = await response.Content.ReadAsStringAsync();
        using JsonDocument doc = JsonDocument.Parse(json);
        JsonElement root = doc.RootElement;

        Assert.True(root.TryGetProperty("version", out JsonElement versionEl));
        Assert.True(root.TryGetProperty("startedAtUtc", out JsonElement startedEl));

        string? version = versionEl.GetString();
        string? startedAt = startedEl.GetString();

        Assert.False(string.IsNullOrWhiteSpace(version));
        Assert.Equal(NoeBuildVersion.Current, version);
        Assert.False(string.IsNullOrWhiteSpace(startedAt));
        Assert.True(
            DateTimeOffset.TryParse(
                startedAt,
                CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind,
                out DateTimeOffset parsed),
            $"Expected ISO-8601 startedAtUtc, got '{startedAt}'.");
        Assert.Equal(TimeSpan.Zero, parsed.Offset);

        // Verify process build stamp is stable across calls.
        using HttpResponseMessage second = await client.GetAsync(NoeVersionEndpoints.VersionPattern);
        Assert.Equal(json, await second.Content.ReadAsStringAsync());
    }

    [Fact]
    public void NoeBuildVersion_Resolve_PrefersEnvironmentVariableAndFallsBackToAssemblyAndTimestamp()
    {
        var started = new DateTimeOffset(2026, 12, 19, 15, 30, 45, TimeSpan.Zero);

        string fromEnv = NoeBuildVersion.Resolve("  2026.12.19-abc123  ", null, typeof(NoeBuildVersion).Assembly, started);
        Assert.Equal("2026.12.19-abc123", fromEnv);

        string fallback = NoeBuildVersion.Resolve(null, null, typeof(NoeBuildVersion).Assembly, started);
        Assert.False(string.IsNullOrWhiteSpace(fallback));
        Assert.EndsWith("-20261219153045", fallback, StringComparison.Ordinal);

        string blankEnv = NoeBuildVersion.Resolve("   ", null, null, started);
        Assert.Equal("0.0.0-20261219153045", blankEnv);
    }

    [Fact]
    public void ManifestWebmanifest_ParsesCleanlyAndReferencesValidPngAndMaskableIconsOnDisk()
    {
        string wwwroot = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot");
        string manifestPath = Path.Combine(wwwroot, "manifest.webmanifest");
        Assert.True(File.Exists(manifestPath), $"Missing manifest at {manifestPath}");

        using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(manifestPath));
        JsonElement root = doc.RootElement;

        Assert.Equal("Noe", root.GetProperty("name").GetString());
        Assert.Equal("Noe", root.GetProperty("short_name").GetString());
        Assert.Equal("/", root.GetProperty("id").GetString());
        Assert.Equal("/", root.GetProperty("start_url").GetString());
        Assert.Equal("/", root.GetProperty("scope").GetString());
        Assert.Equal("standalone", root.GetProperty("display").GetString());
        Assert.Equal("#111113", root.GetProperty("background_color").GetString());
        Assert.Equal("#111113", root.GetProperty("theme_color").GetString());
        Assert.False(root.GetProperty("prefer_related_applications").GetBoolean());
        Assert.Equal("focus-existing", root.GetProperty("launch_handler").GetProperty("client_mode").GetString());

        string[] displayOverride = root.GetProperty("display_override")
            .EnumerateArray()
            .Select(e => e.GetString()!)
            .ToArray();
        Assert.Equal(["window-controls-overlay", "standalone"], displayOverride);

        var icons = root.GetProperty("icons").EnumerateArray().ToList();
        Assert.True(icons.Count >= 5, "Expected at least 5 manifest icon entries.");

        AssertPngIconEntry(icons, wwwroot, "/icons/icon-192.png", "192x192", "any", 192, 192);
        AssertPngIconEntry(icons, wwwroot, "/icons/icon-512.png", "512x512", "any", 512, 512);
        AssertPngIconEntry(icons, wwwroot, "/icons/icon-maskable-192.png", "192x192", "maskable", 192, 192);
        AssertPngIconEntry(icons, wwwroot, "/icons/icon-maskable-512.png", "512x512", "maskable", 512, 512);

        JsonElement svgIcon = Assert.Single(icons, i => i.GetProperty("src").GetString() == "/icons/icon.svg");
        Assert.Equal("any", svgIcon.GetProperty("sizes").GetString());
        Assert.Equal("image/svg+xml", svgIcon.GetProperty("type").GetString());
        Assert.Equal("any", svgIcon.GetProperty("purpose").GetString());
        Assert.True(File.Exists(Path.Combine(wwwroot, "icons", "icon.svg")));

        // Verify opaque 180x180 Apple touch icon exists on disk.
        AssertPngFileDimensions(wwwroot, "/icons/apple-touch-icon.png", 180, 180);

        // Verify Richer PWA Install UI screenshots (wide desktop + narrow mobile).
        var screenshots = root.GetProperty("screenshots").EnumerateArray().ToList();
        AssertScreenshotEntry(screenshots, wwwroot, "/icons/screenshot-wide.png", "1280x720", "wide", 1280, 720);
        AssertScreenshotEntry(screenshots, wwwroot, "/icons/screenshot-narrow.png", "540x960", "narrow", 540, 960);
    }

    [Fact]
    public void ServiceWorker_UsesImmediateActivationAndNeverStoresResponsesInCacheStorage()
    {
        string swPath = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "sw.js");
        Assert.True(File.Exists(swPath), $"Missing service worker at {swPath}");

        string sw = File.ReadAllText(swPath);

        Assert.Contains("self.skipWaiting()", sw, StringComparison.Ordinal);
        Assert.Contains("self.clients.claim()", sw, StringComparison.Ordinal);
        Assert.Contains("caches.delete", sw, StringComparison.Ordinal);

        // Must never open or write app/API responses to CacheStorage.
        Assert.DoesNotContain("caches.open", sw, StringComparison.Ordinal);
        Assert.DoesNotContain(".put(", sw, StringComparison.Ordinal);
        Assert.DoesNotContain(".add(", sw, StringComparison.Ordinal);
        Assert.DoesNotContain(".addAll(", sw, StringComparison.Ordinal);
        Assert.DoesNotContain("caches.match", sw, StringComparison.Ordinal);

        // Must bypass Blazor, SignalR hubs, WebSockets, APIs, auth, and version routes.
        Assert.Contains("'/_blazor'", sw, StringComparison.Ordinal);
        Assert.Contains("'/hubs/'", sw, StringComparison.Ordinal);
        Assert.Contains("'/ws/'", sw, StringComparison.Ordinal);
        Assert.Contains("'/api/'", sw, StringComparison.Ordinal);
        Assert.Contains("'/auth/'", sw, StringComparison.Ordinal);
        Assert.Contains("'/_noe/'", sw, StringComparison.Ordinal);

        // Must keep Web Push listeners intact.
        Assert.Contains("addEventListener('push'", sw, StringComparison.Ordinal);
        Assert.Contains("addEventListener('notificationclick'", sw, StringComparison.Ordinal);
    }

    private static void AssertPngIconEntry(
        List<JsonElement> icons,
        string wwwroot,
        string expectedSrc,
        string expectedSizes,
        string expectedPurpose,
        uint expectedWidth,
        uint expectedHeight)
    {
        JsonElement entry = Assert.Single(icons, i => i.GetProperty("src").GetString() == expectedSrc);
        Assert.Equal(expectedSizes, entry.GetProperty("sizes").GetString());
        Assert.Equal("image/png", entry.GetProperty("type").GetString());
        Assert.Equal(expectedPurpose, entry.GetProperty("purpose").GetString());

        AssertPngFileDimensions(wwwroot, expectedSrc, expectedWidth, expectedHeight);
    }

    private static void AssertScreenshotEntry(
        List<JsonElement> screenshots,
        string wwwroot,
        string expectedSrc,
        string expectedSizes,
        string expectedFormFactor,
        uint expectedWidth,
        uint expectedHeight)
    {
        JsonElement entry = Assert.Single(screenshots, s => s.GetProperty("src").GetString() == expectedSrc);
        Assert.Equal(expectedSizes, entry.GetProperty("sizes").GetString());
        Assert.Equal("image/png", entry.GetProperty("type").GetString());
        Assert.Equal(expectedFormFactor, entry.GetProperty("form_factor").GetString());
        Assert.False(string.IsNullOrWhiteSpace(entry.GetProperty("label").GetString()));
        AssertPngFileDimensions(wwwroot, expectedSrc, expectedWidth, expectedHeight);
    }

    private static void AssertPngFileDimensions(string wwwroot, string src, uint expectedWidth, uint expectedHeight)
    {
        string relativePath = src.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
        string fullPath = Path.Combine(wwwroot, relativePath);
        Assert.True(File.Exists(fullPath), $"Missing PNG asset at {fullPath}");

        byte[] bytes = File.ReadAllBytes(fullPath);
        Assert.True(bytes.Length >= 24, $"PNG asset '{src}' is too short ({bytes.Length} bytes).");
        Assert.Equal(PngSignature, bytes[..8]);
        Assert.Equal("IHDR"u8.ToArray(), bytes[12..16]);

        uint width = BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(16, 4));
        uint height = BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(20, 4));
        Assert.Equal(expectedWidth, width);
        Assert.Equal(expectedHeight, height);
    }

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
