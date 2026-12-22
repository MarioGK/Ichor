using Microsoft.Extensions.Options;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    internal long MaxImageBytes => Math.Min(20L * 1024 * 1024,
        Svc<IOptions<NoeWebStreamingOptions>>()?.Value.MaxUploadBytes ?? 20L * 1024 * 1024);

    internal static bool SupportedImageType(string? mediaType) =>
        mediaType is "image/png" or "image/jpeg" or "image/gif" or "image/webp";

    internal static bool MatchesImageHeader(string mediaType, ReadOnlySpan<byte> header) => mediaType switch
    {
        "image/png" => header.StartsWith(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }),
        "image/jpeg" => header.StartsWith(new byte[] { 255, 216, 255 }),
        "image/gif" => header.StartsWith("GIF87a"u8) || header.StartsWith("GIF89a"u8),
        "image/webp" => header.Length >= 12 && header.StartsWith("RIFF"u8) && header[8..].StartsWith("WEBP"u8),
        _ => false
    };

    private async Task<IReadOnlyList<NoeDemoState.Attachment>?> ResolveComposerImagesAsync(
        WorkspaceId workspace, UserId user, ThreadId thread, IReadOnlyList<NoeComposerAttachment> images, CancellationToken ct)
    {
        if (images.Count == 0)
            return [];
        if (images.Count > 8 || Svc<AttachmentCasStore>() is not { } store || Svc<NoeDemoState>() is not { } receipts)
            return null;

        List<NoeDemoState.Attachment> resolved = [];
        foreach (var image in images)
        {
            if (image.UploadId is not { Length: > 0 } id || string.IsNullOrWhiteSpace(image.Name)
                || receipts.FindUpload(workspace, user, thread, id, image.Name, store.CasRootPath) is not { } upload
                || !SupportedImageType(upload.ContentType) || upload.ContentType != image.MediaType
                || upload.Size != image.SizeBytes || upload.Size < 12 || upload.Size > MaxImageBytes)
                return null;

            var digest = new Sha256Digest(upload.Digest);
            var integrity = await store.VerifyIntegrityAsync(digest, ct).ConfigureAwait(false);
            if (!integrity.IsValid || integrity.ByteLength != upload.Size)
                return null;
            await using var stream = await store.OpenReadAsync(digest, ct).ConfigureAwait(false);
            var header = new byte[12];
            await stream.ReadExactlyAsync(header, ct).ConfigureAwait(false);
            if (!MatchesImageHeader(upload.ContentType, header))
                return null;
            resolved.Add(upload);
        }
        return resolved;
    }
}
