using System.IO.Compression;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Noe.Web.Assets;

namespace Noe.Web.Tests.Assets;

public sealed class NoeStylesheetBundleTests
{
    [Fact]
    public void JoinsEverySheetInCascadeOrder_AndEachAppSheetExistsOnDisk()
    {
        var bundle = NoeStylesheetBundle.TryCreate(static path => new TextFile(path))!;
        var css = Encoding.UTF8.GetString(bundle.Content.Span);

        var positions = NoeStylesheetBundle.Files.Select(f => css.IndexOf($"/* {f} */", StringComparison.Ordinal)).ToArray();
        Assert.DoesNotContain(-1, positions);
        Assert.Equal(positions.Order(), positions);
        Assert.Equal(css, Decompress(new BrotliStream(new MemoryStream(bundle.Brotli.ToArray()), CompressionMode.Decompress)));
        Assert.Equal(css, Decompress(new GZipStream(new MemoryStream(bundle.Gzip.ToArray()), CompressionMode.Decompress)));

        var root = Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot");
        Assert.All(NoeStylesheetBundle.Files.Where(static f => f.StartsWith("/css/", StringComparison.Ordinal)),
            f => Assert.True(File.Exists(root + f), f));
        // A relative url() would resolve against the bundle's path instead of its own sheet.
        Assert.All(NoeStylesheetBundle.Files.Where(static f => f.StartsWith("/css/", StringComparison.Ordinal)),
            f => Assert.DoesNotMatch(@"url\(\s*[""']?(?!/|data:|#|[""'])", File.ReadAllText(root + f)));
    }

    [Fact]
    public void TheHashFollowsTheContent_AndAMissingSheetDisablesTheBundle()
    {
        var a = NoeStylesheetBundle.TryCreate(static path => new TextFile(path))!;
        var same = NoeStylesheetBundle.TryCreate(static path => new TextFile(path))!;
        var changed = NoeStylesheetBundle.TryCreate(static path => new TextFile(path + "!"))!;

        Assert.Equal(a.Href, same.Href);
        Assert.NotEqual(a.Href, changed.Href);
        Assert.Null(NoeStylesheetBundle.TryCreate(static path => path == "/css/inbox.css" ? new NotFoundFileInfo(path) : new TextFile(path)));
    }

    [Fact]
    public async Task Endpoint_IsImmutableOnlyForTheCurrentHash_AndNegotiatesCompression()
    {
        var bundle = NoeStylesheetBundle.TryCreate(static path => new TextFile(path))!;
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddSingleton(new NoeStylesheetBundleHolder { Bundle = bundle });
        await using var app = builder.Build();
        app.MapNoeStylesheetBundle();
        await app.StartAsync();
        using var client = app.GetTestClient();

        using var current = await client.GetAsync(bundle.Href);
        Assert.Equal(HttpStatusCode.OK, current.StatusCode);
        Assert.Equal("text/css", current.Content.Headers.ContentType?.MediaType);
        Assert.Contains("immutable", current.Headers.CacheControl!.ToString(), StringComparison.Ordinal);
        Assert.Empty(current.Content.Headers.ContentEncoding);
        Assert.Equal(bundle.Content.ToArray(), await current.Content.ReadAsByteArrayAsync());

        using var stale = await client.GetAsync(NoeStylesheetBundle.Path + "?v=older");
        Assert.True(stale.Headers.CacheControl!.NoCache);

        using var request = new HttpRequestMessage(HttpMethod.Get, bundle.Href);
        request.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        using var compressed = await client.SendAsync(request);
        Assert.Equal(["br"], compressed.Content.Headers.ContentEncoding);
        Assert.Contains("Accept-Encoding", compressed.Headers.Vary);

        using var refused = new HttpRequestMessage(HttpMethod.Get, bundle.Href);
        refused.Headers.TryAddWithoutValidation("Accept-Encoding", "br;q=0, gzip");
        using var gzip = await client.SendAsync(refused);
        Assert.Equal(["gzip"], gzip.Content.Headers.ContentEncoding);
    }

    private static string Decompress(Stream stream)
    {
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "src", "Noe.Web")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Repository root not found.");
    }

    private sealed class TextFile(string text) : IFileInfo
    {
        private readonly byte[] _content = Encoding.UTF8.GetBytes($".x {{ content: \"{text}\"; }}");
        public bool Exists => true;
        public long Length => _content.Length;
        public string? PhysicalPath => null;
        public string Name => text;
        public DateTimeOffset LastModified => DateTimeOffset.UnixEpoch;
        public bool IsDirectory => false;
        public Stream CreateReadStream() => new MemoryStream(_content);
    }
}
