using System.Text.Json;
using Noe.Primitives;
using Noe.Secrets;

namespace Noe.Identity.Shares;

/// <summary>Immutable frozen envelopes. Verify the digest against the requested address on every read.</summary>
public sealed class FileShareSnapshotContentStore(string directory) : IShareSnapshotContentStore
{
    private readonly string _directory = Path.GetFullPath(directory);

    private string PathFor(string contentRef)
    {
        const string prefix = "cas:sha256:";
        if (!contentRef.StartsWith(prefix, StringComparison.Ordinal) ||
            !Sha256Digest.TryParse(contentRef.AsSpan(prefix.Length), out var digest))
            throw new ArgumentException("Invalid snapshot address.", nameof(contentRef));
        return Path.Combine(_directory, digest.Value + ".json");
    }

    private static bool Matches(string contentRef, FrozenShareSnapshotContent content) =>
        contentRef == $"cas:sha256:{content.ContentDigest.Value}" &&
        content.ContentDigest == ShareSnapshotFreezer.ComputeContentDigest(
            content.SnapshotId, content.WorkspaceId, content.FrozenAt, content.Kind, content.SourceRef,
            content.Title, content.Items, content.FrozenHtml, content.FrozenJson);

    public async ValueTask StoreAsync(string contentRef, FrozenShareSnapshotContent content, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var path = PathFor(contentRef);
        if (!Matches(contentRef, content))
            throw new InvalidDataException("Snapshot content does not match its address.");
        if (!PrivateFile.TryCreate(path, file => JsonSerializer.Serialize(file, content)) &&
            await GetAsync(contentRef, ct).ConfigureAwait(false) is null)
            throw new InvalidDataException("Stored snapshot does not match its address.");
    }

    public async ValueTask<FrozenShareSnapshotContent?> GetAsync(string contentRef, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        try
        {
            await using var file = File.OpenRead(PathFor(contentRef));
            var content = await JsonSerializer.DeserializeAsync<FrozenShareSnapshotContent>(file, cancellationToken: ct)
                .ConfigureAwait(false);
            return content != null && Matches(contentRef, content) ? content : null;
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (JsonException) { return null; }
    }
}
