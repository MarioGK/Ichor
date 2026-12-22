using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.FileProviders;

namespace Noe.Web.Assets;

/// <summary>
/// The app's stylesheets as one response. The sheets stay separate, readable files in <c>wwwroot/css</c> with no build
/// step; the host joins them once at startup and compresses the result once. A page then needs one render-blocking request
/// instead of thirty, and the content hash in <see cref="Href"/> lets browsers keep it until a deploy changes it.
/// </summary>
public sealed class NoeStylesheetBundle
{
    public const string Path = "/css/noe.bundle.css";

    /// <summary>Every app stylesheet in cascade order. Later sheets override earlier ones, so order matters.</summary>
    public static IReadOnlyList<string> Files { get; } =
    [
        "/_content/BlazorBlueprint.Components/blazorblueprint.css",
        "/css/wterm.css",
        "/css/tokens.css",
        "/css/blueprint-theme.css",
        "/css/layout.css",
        "/css/noe.css",
        "/css/blazor-app.css",
        "/css/t3-motion.css",
        "/css/t3-mobile-shell.css",
        "/css/chat-polish.css",
        "/css/inbox.css",
        "/css/terminal-tabs.css",
        "/css/git-panel.css",
        "/css/shortcuts.css",
        "/css/chat-actions.css",
        "/css/composer-context.css",
        "/css/reviews.css",
        "/css/editor-polish.css",
        "/css/settings-polish.css",
        "/css/snippet-copy.css",
        "/css/audit-log.css",
        "/css/shared-limits.css",
        "/css/showcase.css",
        "/css/showcase-chat.css",
        "/css/showcase-panel.css",
        "/css/showcase-settings.css",
        "/css/app-shell.css",
        "/css/side-pane.css",
        "/css/agents.css",
        "/css/code-workspace.css",
        "/css/guidance.css",
        "/css/fleet-ops.css",
    ];

    private NoeStylesheetBundle(byte[] content)
    {
        Content = content;
        Hash = Convert.ToHexStringLower(SHA256.HashData(content))[..16];
        Brotli = Compress(content, static s => new BrotliStream(s, CompressionLevel.Optimal));
        Gzip = Compress(content, static s => new GZipStream(s, CompressionLevel.Optimal));
    }

    public string Hash { get; }

    public string Href => $"{Path}?v={Hash}";

    public ReadOnlyMemory<byte> Content { get; }

    public ReadOnlyMemory<byte> Brotli { get; }

    public ReadOnlyMemory<byte> Gzip { get; }

    /// <summary>
    /// Joins the sheets, or returns <see langword="null"/> when one is missing. The page then links the files one by one, so a
    /// packaging mistake costs speed instead of styling.
    /// </summary>
    public static NoeStylesheetBundle? TryCreate(Func<string, IFileInfo> resolve)
    {
        ArgumentNullException.ThrowIfNull(resolve);
        using var output = new MemoryStream(1 << 19);
        ReadOnlySpan<byte> utf8Bom = [0xEF, 0xBB, 0xBF];
        var prefixBuffer = new byte[256];
        var copyBuffer = new byte[16 * 1024];

        foreach (var file in Files)
        {
            var info = resolve(file);
            if (!info.Exists)
                return null;

            var header = $"/* {file} */\n";
            var headerByteCount = Encoding.UTF8.GetByteCount(header);
            if (headerByteCount <= prefixBuffer.Length)
            {
                var written = Encoding.UTF8.GetBytes(header, prefixBuffer);
                output.Write(prefixBuffer, 0, written);
            }
            else
            {
                output.Write(Encoding.UTF8.GetBytes(header));
            }

            using var stream = info.CreateReadStream();
            var firstChunk = true;
            int read;
            while ((read = stream.Read(copyBuffer, 0, copyBuffer.Length)) > 0)
            {
                var offset = 0;
                if (firstChunk)
                {
                    firstChunk = false;
                    if (read >= 3 && copyBuffer.AsSpan(0, 3).SequenceEqual(utf8Bom))
                        offset = 3;
                }

                if (read > offset)
                    output.Write(copyBuffer, offset, read - offset);
            }

            output.WriteByte((byte)'\n');
        }

        return new NoeStylesheetBundle(output.ToArray());
    }

    private static byte[] Compress(byte[] content, Func<Stream, Stream> open)
    {
        using var output = new MemoryStream();
        using (var stream = open(output))
            stream.Write(content);
        return output.ToArray();
    }
}
