using System.Text;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.UnitTests.Data;

public sealed class AttachmentCasStoreTests : IDisposable
{
    private readonly string _tempRoot;

    public AttachmentCasStoreTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-cas-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch
        {
            // Best-effort cleanup of temp directory.
        }
    }

    [Fact]
    public async Task StageAsync_PublishesDurablyWithParentDirectoryFsync_AndDeduplicatesCleanly()
    {
        var store = new AttachmentCasStore(new JournalStorageOptions { DataDirectory = _tempRoot });
        var payload = Encoding.UTF8.GetBytes("durable-cas-fsync-regression-payload");
        var expectedDigest = Sha256Digest.Compute(payload);

        StagedAttachment first;
        using (var ms = new MemoryStream(payload))
        {
            first = await store.StageAsync(ms);
        }

        Assert.Equal(expectedDigest, first.Digest);
        Assert.Equal(payload.Length, first.ByteLength);
        Assert.False(first.Deduplicated);
        Assert.True(store.Exists(expectedDigest));
        Assert.Empty(Directory.GetFiles(store.TempDirectoryPath));

        var integrity = await store.VerifyIntegrityAsync(expectedDigest);
        Assert.True(integrity.Exists);
        Assert.True(integrity.IsValid);

        StagedAttachment second;
        using (var ms = new MemoryStream(payload))
        {
            second = await store.StageAsync(ms);
        }

        Assert.Equal(expectedDigest, second.Digest);
        Assert.True(second.Deduplicated);
        Assert.Empty(Directory.GetFiles(store.TempDirectoryPath));
    }
}
