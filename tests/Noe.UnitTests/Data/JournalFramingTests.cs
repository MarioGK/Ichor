using System.Data.Common;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.UnitTests.Data;

public sealed class JournalFramingTests : IDisposable
{
    private readonly string _tempRoot;

    public JournalFramingTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-d08-tests-{Guid.NewGuid():N}");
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
            // Best-effort cleanup of temp test directory.
        }
    }

    private string CreateSubDir(string name)
    {
        var path = Path.Combine(_tempRoot, name);
        Directory.CreateDirectory(path);
        return path;
    }

    [Fact]
    public async Task AppendBatch_WritesCanonicalHashChainedFrames_AndFsyncsBeforeReferenceCommit()
    {
        var dataDir = CreateSubDir("fsync-before-commit");
        var options = new JournalStorageOptions { DataDirectory = dataDir };
        var innerRefs = new InMemoryJournalReferenceStore();
        var observedDiskLengthsDuringCommit = new List<long>();
        var observedDiskBytesValidDuringCommit = new List<bool>();

        ThreadJournalStore? store = null;
        var hookRefs = new InterceptingJournalReferenceStore(
            innerRefs,
            onBeforeCommit: (tid, gen, seq, byteEnd, sha256) =>
            {
                var path = store!.GetJournalPath(tid, gen);
                Assert.True(File.Exists(path), "Journal file must already exist on disk before reference commit.");
                var bytes = File.ReadAllBytes(path);
                observedDiskLengthsDuringCommit.Add(bytes.Length);
                Assert.Equal(byteEnd, bytes.Length);
                Assert.Equal((byte)'\n', bytes[^1]);

                // Verify the last line on disk hashes to the committed sha256.
                var text = Encoding.UTF8.GetString(bytes);
                var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries);
                Assert.Equal(seq, lines.Length);
                var lastLineDigest = Sha256Digest.Compute(Encoding.UTF8.GetBytes(lines[^1]));
                observedDiskBytesValidDuringCommit.Add(lastLineDigest == sha256);
            });

        store = new ThreadJournalStore(options, hookRefs);

        var threadId = ThreadId.New();
        var generation = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var batchResult = await store.AppendBatchAsync(
            threadId,
            generation,
            epoch,
            [
                new JournalFrameInput("""{"z": 2, "a": 1, "text": "hello\nworld"}""", "frame-1"),
                new JournalFrameInput("""{"kind": "turn_end", "tokens": 42.0}""", "frame-2"),
                new JournalFrameInput("""{"items": [3, 2, 1]}""", "frame-3")
            ]);

        Assert.Equal(3, batchResult.Frames.Count);
        Assert.Single(observedDiskLengthsDuringCommit);
        Assert.Equal(batchResult.Reference.ByteEnd, observedDiskLengthsDuringCommit[0]);
        Assert.Equal([true], observedDiskBytesValidDuringCommit);

        // Verify layout path <dataDir>/journals/<threadId>/<generation>.jsonl
        var expectedPath = Path.Combine(dataDir, "journals", threadId.Value, "1.jsonl");
        Assert.Equal(expectedPath, store.GetJournalPath(threadId, generation));
        Assert.True(File.Exists(expectedPath));

        // Verify canonicalization, §5.9 schema, and hash chain.
        var readBack = await store.ReadFramesAsync(threadId, generation);
        Assert.Equal(3, readBack.Count);

        Assert.Equal(1, readBack[0].Frame.Version);
        Assert.Equal("frame-1", readBack[0].Frame.FrameId);
        Assert.Equal(1, readBack[0].Frame.Seq);
        Assert.Equal(epoch, readBack[0].Frame.Epoch);
        Assert.Equal(generation, readBack[0].Frame.Generation);
        Assert.Equal(JournalFrame.GenesisPrevSha256, readBack[0].Frame.PrevSha256);
        Assert.Equal("""{"a":1,"text":"hello\nworld","z":2}""", readBack[0].Frame.CanonicalBodyJson);
        Assert.Equal(Encoding.UTF8.GetByteCount(readBack[0].Frame.CanonicalBodyJson), readBack[0].Frame.BodyLength);
        Assert.Equal(Sha256Digest.Compute(readBack[0].Frame.CanonicalBodyJson), readBack[0].Frame.BodySha256);

        Assert.Equal(readBack[0].LineDigest, readBack[1].Frame.PrevSha256);
        Assert.Equal("""{"kind":"turn_end","tokens":42}""", readBack[1].Frame.CanonicalBodyJson);

        Assert.Equal(readBack[1].LineDigest, readBack[2].Frame.PrevSha256);
        Assert.Equal(readBack[2].LineDigest, batchResult.Reference.Sha256);
        Assert.Equal(readBack[2].ByteEnd, batchResult.Reference.ByteEnd);

        // Verify raw JSONL line properties on disk match §5.9 field names exactly.
        var rawLines = (await File.ReadAllTextAsync(expectedPath)).Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(3, rawLines.Length);
        using var doc = JsonDocument.Parse(rawLines[0]);
        var names = doc.RootElement.EnumerateObject().Select(p => p.Name).ToArray();
        Assert.Equal(["v", "frameId", "seq", "epoch", "gen", "prevSha256", "len", "sha256", "body"], names);
    }

    [Fact]
    public async Task FailedReferenceCommit_LeavesDurableOrphanedFrame_ThatRecoveryAdoptsCleanly()
    {
        var dataDir = CreateSubDir("failed-ref-commit");
        var options = new JournalStorageOptions { DataDirectory = dataDir };
        var innerRefs = new InMemoryJournalReferenceStore();
        bool failNextCommit = false;

        var flakyRefs = new InterceptingJournalReferenceStore(
            innerRefs,
            onBeforeCommit: (_, _, _, _, _) =>
            {
                if (failNextCommit)
                    throw new IOException("Simulated SQLite commit crash after fsync.");
            });

        var store = new ThreadJournalStore(options, flakyRefs);
        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var first = await store.AppendAsync(threadId, gen, epoch, """{"msg":"committed"}""");

        // Second append fsyncs to disk, then reference commit fails.
        failNextCommit = true;
        await Assert.ThrowsAsync<IOException>(async () =>
            await store.AppendAsync(threadId, gen, epoch, """{"msg":"orphaned-but-durable"}"""));

        // Reference store still points at seq 1 (never marked committed).
        var refBeforeRecovery = await innerRefs.GetReferenceAsync(threadId, gen);
        Assert.NotNull(refBeforeRecovery);
        Assert.Equal(1, refBeforeRecovery.Seq);
        Assert.Equal(first.Reference.ByteEnd, refBeforeRecovery.ByteEnd);

        // Appending before recovery is rejected so unrecovered tail is never overwritten.
        failNextCommit = false;
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await store.AppendAsync(threadId, gen, epoch, """{"msg":"should-wait-for-recovery"}"""));

        // Recovery scans forward, finds valid seq 2, and adopts it.
        var report = await store.RecoverAsync(threadId, gen, adoptOrphanedValidFrames: true);
        Assert.False(report.HadQuarantinedTail);
        Assert.Equal(0, report.QuarantinedByteCount);
        Assert.Single(report.OrphanedValid);
        Assert.True(report.OrphanedFramesAdopted);
        Assert.Equal(2, report.OrphanedValid[0].Frame.Seq);
        Assert.Equal("""{"msg":"orphaned-but-durable"}""", report.OrphanedValid[0].Frame.CanonicalBodyJson);
        Assert.NotNull(report.FinalReference);
        Assert.Equal(2, report.FinalReference.Seq);

        // Subsequent append continues cleanly at seq 3.
        var third = await store.AppendAsync(threadId, gen, epoch, """{"msg":"after-recovery"}""");
        Assert.Equal(3, third.Reference.Seq);
        Assert.Equal(report.OrphanedValid[0].LineDigest, third.Frames[0].Frame.PrevSha256);

        var all = await store.ReadFramesAsync(threadId, gen);
        Assert.Equal(3, all.Count);
    }

    [Fact]
    public async Task RecoverAsync_PartialTornTrailingLine_QuarantinesTruncatesAndAllowsSubsequentAppend()
    {
        var dataDir = CreateSubDir("torn-tail");
        var options = new JournalStorageOptions { DataDirectory = dataDir };
        var refs = new InMemoryJournalReferenceStore();
        var store = new ThreadJournalStore(options, refs);

        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var initial = await store.AppendBatchAsync(
            threadId,
            gen,
            epoch,
            [
                new JournalFrameInput("""{"n":1}"""),
                new JournalFrameInput("""{"n":2}""")
            ]);

        // Simulate a crash leaving a torn partial JSON line at EOF.
        var journalPath = store.GetJournalPath(threadId, gen);
        var tornBytes = Encoding.UTF8.GetBytes("""{"v":1,"frameId":"torn","seq":3,"epoch":1,"gen":1,"body":{"partial":tr""");
        await using (var fs = new FileStream(journalPath, FileMode.Append, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(tornBytes);
            fs.Flush(flushToDisk: true);
        }

        var report = await store.RecoverAsync(threadId, gen);
        Assert.True(report.HadQuarantinedTail);
        Assert.Equal(JournalQuarantineReason.TruncatedLine, report.QuarantineReason);
        Assert.Equal(tornBytes.Length, report.QuarantinedByteCount);
        Assert.Equal(initial.Reference.ByteEnd, report.QuarantinedFromOffset);
        Assert.Equal(initial.Reference.ByteEnd, report.RecoveredByteEnd);
        Assert.Empty(report.OrphanedValid);
        Assert.Equal(store.GetQuarantinePath(threadId, gen), report.QuarantinePath);

        // Forensic bytes preserved verbatim in <gen>.jsonl.quarantine.
        Assert.True(File.Exists(report.QuarantinePath!));
        var quarantined = await File.ReadAllBytesAsync(report.QuarantinePath!);
        Assert.Equal(tornBytes, quarantined);

        // Main journal file truncated cleanly back to last valid frame end.
        Assert.Equal(initial.Reference.ByteEnd, new FileInfo(journalPath).Length);

        // Subsequent append continues cleanly from seq 3.
        var resumed = await store.AppendAsync(threadId, gen, epoch, """{"n":3}""");
        Assert.Equal(3, resumed.Reference.Seq);
        Assert.Equal(initial.Reference.Sha256, resumed.Frames[0].Frame.PrevSha256);

        var allFrames = await store.ReadFramesAsync(threadId, gen);
        Assert.Equal(3, allFrames.Count);
        Assert.Equal("""{"n":3}""", allFrames[2].Frame.CanonicalBodyJson);
    }

    [Fact]
    public async Task RecoverAsync_AdoptsValidOrphanAndQuarantinesFollowingCorruptFrames()
    {
        var dataDir = CreateSubDir("orphan-plus-corrupt");
        var options = new JournalStorageOptions { DataDirectory = dataDir };
        var innerRefs = new InMemoryJournalReferenceStore();
        bool failCommit = false;
        var refs = new InterceptingJournalReferenceStore(
            innerRefs,
            (_, _, _, _, _) =>
            {
                if (failCommit)
                    throw new IOException("fail commit");
            });
        var store = new ThreadJournalStore(options, refs);

        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var frame1 = await store.AppendAsync(threadId, gen, epoch, """{"step":1}""");

        // Write valid unreferenced frame 2.
        failCommit = true;
        await Assert.ThrowsAsync<IOException>(async () =>
            await store.AppendAsync(threadId, gen, epoch, """{"step":2}"""));
        failCommit = false;

        var journalPath = store.GetJournalPath(threadId, gen);
        var validEndAfterFrame2 = new FileInfo(journalPath).Length;

        // Append corrupt trailing bytes after valid frame 2.
        var garbage = Encoding.UTF8.GetBytes("{\"v\":1,\"corrupt\":true}\n");
        await using (var fs = new FileStream(journalPath, FileMode.Append, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(garbage);
            fs.Flush(flushToDisk: true);
        }

        var report = await store.RecoverAsync(threadId, gen);
        Assert.Single(report.OrphanedValid);
        Assert.True(report.OrphanedFramesAdopted);
        Assert.Equal(2, report.OrphanedValid[0].Frame.Seq);
        Assert.True(report.HadQuarantinedTail);
        Assert.Equal(JournalQuarantineReason.InvalidSchema, report.QuarantineReason);
        Assert.Equal(validEndAfterFrame2, report.RecoveredByteEnd);
        Assert.Equal(garbage.Length, report.QuarantinedByteCount);
        Assert.Equal(garbage, await File.ReadAllBytesAsync(report.QuarantinePath!));
        Assert.Equal(validEndAfterFrame2, new FileInfo(journalPath).Length);
        Assert.Equal(2, report.FinalReference!.Seq);
        Assert.Equal(frame1.Reference.Sha256, report.OrphanedValid[0].Frame.PrevSha256);
    }

    [Theory]
    [InlineData("corrupted-body-byte", JournalQuarantineReason.BodySha256Mismatch)]
    [InlineData("wrong-sha256", JournalQuarantineReason.BodySha256Mismatch)]
    [InlineData("broken-prev-sha256", JournalQuarantineReason.PrevSha256Mismatch)]
    [InlineData("wrong-generation", JournalQuarantineReason.GenerationMismatch)]
    [InlineData("wrong-version", JournalQuarantineReason.UnsupportedVersion)]
    [InlineData("wrong-seq", JournalQuarantineReason.SequenceMismatch)]
    public async Task RecoverAsync_QuarantinesCorruptedOrTamperedFrames(
        string scenario,
        JournalQuarantineReason expectedReason)
    {
        var dataDir = CreateSubDir($"corrupt-{scenario}");
        var options = new JournalStorageOptions { DataDirectory = dataDir };
        var refs = new InMemoryJournalReferenceStore();
        var store = new ThreadJournalStore(options, refs);

        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var committed = await store.AppendAsync(threadId, gen, epoch, """{"k":"ok"}""");
        var journalPath = store.GetJournalPath(threadId, gen);

        var body = """{"k":"tampered"}""";
        var bodyBytes = Encoding.UTF8.GetBytes(body);
        var validBodySha = Sha256Digest.Compute(bodyBytes).Value;
        var prevSha = committed.Reference.Sha256.Value;

        string badLine = scenario switch
        {
            "corrupted-body-byte" =>
                // Same byte length as body, different byte so len matches but sha256 fails.
                $"{{\"v\":1,\"frameId\":\"f2\",\"seq\":2,\"epoch\":1,\"gen\":1,\"prevSha256\":\"{prevSha}\",\"len\":{bodyBytes.Length},\"sha256\":\"{validBodySha}\",\"body\":{{\"k\":\"tamperex\"}}}}\n",
            "wrong-sha256" =>
                $"{{\"v\":1,\"frameId\":\"f2\",\"seq\":2,\"epoch\":1,\"gen\":1,\"prevSha256\":\"{prevSha}\",\"len\":{bodyBytes.Length},\"sha256\":\"{new string('a', 64)}\",\"body\":{body}}}\n",
            "broken-prev-sha256" =>
                $"{{\"v\":1,\"frameId\":\"f2\",\"seq\":2,\"epoch\":1,\"gen\":1,\"prevSha256\":\"{new string('b', 64)}\",\"len\":{bodyBytes.Length},\"sha256\":\"{validBodySha}\",\"body\":{body}}}\n",
            "wrong-generation" =>
                $"{{\"v\":1,\"frameId\":\"f2\",\"seq\":2,\"epoch\":1,\"gen\":2,\"prevSha256\":\"{prevSha}\",\"len\":{bodyBytes.Length},\"sha256\":\"{validBodySha}\",\"body\":{body}}}\n",
            "wrong-version" =>
                $"{{\"v\":2,\"frameId\":\"f2\",\"seq\":2,\"epoch\":1,\"gen\":1,\"prevSha256\":\"{prevSha}\",\"len\":{bodyBytes.Length},\"sha256\":\"{validBodySha}\",\"body\":{body}}}\n",
            "wrong-seq" =>
                $"{{\"v\":1,\"frameId\":\"f2\",\"seq\":9,\"epoch\":1,\"gen\":1,\"prevSha256\":\"{prevSha}\",\"len\":{bodyBytes.Length},\"sha256\":\"{validBodySha}\",\"body\":{body}}}\n",
            _ => throw new ArgumentOutOfRangeException(nameof(scenario))
        };

        var badBytes = Encoding.UTF8.GetBytes(badLine);
        await using (var fs = new FileStream(journalPath, FileMode.Append, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(badBytes);
            fs.Flush(flushToDisk: true);
        }

        var report = await store.RecoverAsync(threadId, gen);
        Assert.True(report.HadQuarantinedTail);
        Assert.Equal(expectedReason, report.QuarantineReason);
        Assert.Equal(badBytes.Length, report.QuarantinedByteCount);
        Assert.Equal(committed.Reference.ByteEnd, report.RecoveredByteEnd);
        Assert.Equal(badBytes, await File.ReadAllBytesAsync(report.QuarantinePath!));
        Assert.Equal(committed.Reference.ByteEnd, new FileInfo(journalPath).Length);

        // Journal stays healthy and appendable after quarantine.
        var next = await store.AppendAsync(threadId, gen, epoch, """{"k":"recovered"}""");
        Assert.Equal(2, next.Reference.Seq);
    }

    [Fact]
    public async Task ReadChunkAsync_BoundedBackupRead_AndVerifiedChunkReplication()
    {
        var sourceDir = CreateSubDir("repl-source");
        var replicaDir = CreateSubDir("repl-target");

        var sourceStore = new ThreadJournalStore(
            new JournalStorageOptions { DataDirectory = sourceDir },
            new InMemoryJournalReferenceStore());
        var replicaStore = new ThreadJournalStore(
            new JournalStorageOptions { DataDirectory = replicaDir },
            new InMemoryJournalReferenceStore());

        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();
        var ownership = new ThreadOwnership(threadId, PeerId.New(), epoch);

        var firstBatch = await sourceStore.AppendBatchAsync(
            threadId,
            gen,
            epoch,
            [
                new JournalFrameInput("""{"turn":1,"text":"alpha"}"""),
                new JournalFrameInput("""{"turn":2,"text":"beta"}""")
            ]);

        long backupSnapshotByteEnd = firstBatch.Reference.ByteEnd;

        // Append additional frames AFTER the backup barrier.
        var secondBatch = await sourceStore.AppendBatchAsync(
            threadId,
            gen,
            epoch,
            [
                new JournalFrameInput("""{"turn":3,"text":"gamma"}"""),
                new JournalFrameInput("""{"turn":4,"text":"delta"}""")
            ]);

        // Also append uncommitted garbage bytes to disk to verify default ReadChunkAsync never leaks past committedByteEnd.
        var sourcePath = sourceStore.GetJournalPath(threadId, gen);
        await using (var fs = new FileStream(sourcePath, FileMode.Append, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(Encoding.UTF8.GetBytes("{\"uncommitted\":true"));
            fs.Flush(flushToDisk: true);
        }

        // 1. Bounded backup read up to backupSnapshotByteEnd only returns frames 1..2.
        var backupChunk = await sourceStore.ReadChunkAsync(
            threadId,
            gen,
            offset: 0,
            maxBytes: 1024 * 1024,
            upToByteEnd: backupSnapshotByteEnd);
        Assert.True(backupChunk.IsEndOfCommittedRange);
        Assert.Equal(backupSnapshotByteEnd, backupChunk.Bytes.Length);
        Assert.Equal(backupSnapshotByteEnd, backupChunk.CommittedByteEnd);

        // 2. Multi-chunk replication using default committedByteEnd excludes uncommitted tail and replicates cleanly.
        int perChunkMaxBytes = checked((int)(firstBatch.Frames[0].ByteEnd + 40));
        long offset = 0;
        int chunkCount = 0;
        while (true)
        {
            // Chunk size fits ~1 frame, forcing multiple frame-aligned chunks across all 4 frames.
            var chunk = await sourceStore.ReadChunkAsync(threadId, gen, offset, maxBytes: perChunkMaxBytes, alignToFrameBoundary: true);
            Assert.Equal(secondBatch.Reference.ByteEnd, chunk.CommittedByteEnd);
            if (chunk.Bytes.IsEmpty)
                break;

            var wireFrame = new JournalChunkFrame(ownership, gen, chunk.Offset, chunk.Bytes, chunk.ChunkDigest);
            await replicaStore.AppendVerifiedFramesAsync(wireFrame);
            offset = chunk.NextOffset;
            chunkCount++;
            if (chunk.IsEndOfCommittedRange)
                break;
        }

        Assert.True(chunkCount >= 2, "Expected multi-chunk replication across small maxBytes window.");
        Assert.Equal(secondBatch.Reference.ByteEnd, offset);

        // Requesting aligned read smaller than a single frame fails clearly.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await sourceStore.ReadChunkAsync(threadId, gen, 0, maxBytes: 32, alignToFrameBoundary: true));

        var sourceFrames = await sourceStore.ReadFramesAsync(threadId, gen);
        var replicaFrames = await replicaStore.ReadFramesAsync(threadId, gen);
        Assert.Equal(4, replicaFrames.Count);
        Assert.Equal(sourceFrames, replicaFrames);

        // 3. Tampered chunk fails AppendVerifiedFramesAsync without modifying replica disk.
        var replicaLengthBefore = new FileInfo(replicaStore.GetJournalPath(threadId, gen)).Length;
        var badChunkBytes = Encoding.UTF8.GetBytes(
            $"{{\"v\":1,\"frameId\":\"bad\",\"seq\":5,\"epoch\":1,\"gen\":2,\"prevSha256\":\"{secondBatch.Reference.Sha256.Value}\",\"len\":2,\"sha256\":\"{Sha256Digest.Compute("{}").Value}\",\"body\":{{}}}}\n");
        var badWireFrame = new JournalChunkFrame(
            ownership,
            gen,
            secondBatch.Reference.ByteEnd,
            badChunkBytes,
            Sha256Digest.Compute(badChunkBytes));

        var ex = await Assert.ThrowsAsync<JournalVerificationException>(async () =>
            await replicaStore.AppendVerifiedFramesAsync(badWireFrame));
        Assert.Equal(JournalQuarantineReason.GenerationMismatch, ex.Reason);
        Assert.Equal(replicaLengthBefore, new FileInfo(replicaStore.GetJournalPath(threadId, gen)).Length);

        // Mismatched FrameDigest on wire chunk is also rejected without touching disk.
        var badDigestFrame = new JournalChunkFrame(
            ownership,
            gen,
            secondBatch.Reference.ByteEnd,
            badChunkBytes,
            Sha256Digest.Compute("wrong-chunk-digest"));
        var digestEx = await Assert.ThrowsAsync<JournalVerificationException>(async () =>
            await replicaStore.AppendVerifiedFramesAsync(badDigestFrame));
        Assert.Equal(JournalQuarantineReason.BodySha256Mismatch, digestEx.Reason);
        Assert.Equal(replicaLengthBefore, new FileInfo(replicaStore.GetJournalPath(threadId, gen)).Length);
    }

    [Fact]
    public async Task ThreadJournalStore_RejectsPathTraversalAndEscapingSymlinks()
    {
        var dataDir = CreateSubDir("journal-security");
        var outsideDir = CreateSubDir("outside-secret");
        var store = new ThreadJournalStore(
            new JournalStorageOptions { DataDirectory = dataDir },
            new InMemoryJournalReferenceStore());

        // Traversal via ThreadId and raw generation strings.
        Assert.Throws<ArgumentException>(() => store.GetJournalPath(new ThreadId(".."), JournalGeneration.New()));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath(new ThreadId("../escape"), JournalGeneration.New()));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath(new ThreadId("a/b"), JournalGeneration.New()));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath(new ThreadId("a\\b"), JournalGeneration.New()));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath(new ThreadId(".hidden"), JournalGeneration.New()));
        Assert.Throws<ArgumentOutOfRangeException>(() => store.GetJournalPath(ThreadId.New(), default));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath("valid-thread", "../1"));
        Assert.Throws<ArgumentException>(() => store.GetJournalPath("valid-thread", "0"));

        // Symlink inside <dataDir>/journals/<threadId> pointing outside root must be rejected.
        var journalsRoot = Path.Combine(dataDir, "journals");
        Directory.CreateDirectory(journalsRoot);
        var linkedThreadId = new ThreadId("symlinked-thread");
        var linkPath = Path.Combine(journalsRoot, linkedThreadId.Value);
        Directory.CreateSymbolicLink(linkPath, outsideDir);

        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () =>
            await store.AppendAsync(linkedThreadId, JournalGeneration.New(), OwnerEpoch.New(), """{"x":1}"""));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () =>
            await store.RecoverAsync(linkedThreadId, JournalGeneration.New()));

        // Symlink on the <gen>.jsonl file itself pointing outside root must also be rejected.
        var fileLinkThreadId = new ThreadId("file-link-thread");
        var fileLinkDir = Path.Combine(journalsRoot, fileLinkThreadId.Value);
        Directory.CreateDirectory(fileLinkDir);
        var outsideJournal = Path.Combine(outsideDir, "outside.jsonl");
        await File.WriteAllTextAsync(outsideJournal, "outside");
        File.CreateSymbolicLink(Path.Combine(fileLinkDir, "1.jsonl"), outsideJournal);

        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () =>
            await store.AppendAsync(fileLinkThreadId, JournalGeneration.New(), OwnerEpoch.New(), """{"x":1}"""));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () =>
            await store.ReadChunkAsync(fileLinkThreadId, JournalGeneration.New(), 0, 1024));
    }

    [Fact]
    public async Task SqliteJournalReferenceStore_PersistsThroughWriteExecutorAndPreventsRegression()
    {
        var dbPath = Path.Combine(CreateSubDir("sqlite-refs"), "noe-test.db");
        await using var executor = new TestSqliteWriteExecutor($"Data Source={dbPath}");
        var refStore = new SqliteJournalReferenceStore(executor);
        await refStore.EnsureSchemaAsync();

        var dataDir = CreateSubDir("sqlite-journal-data");
        var journalStore = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = dataDir }, refStore);

        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var appended = await journalStore.AppendBatchAsync(
            threadId,
            gen,
            epoch,
            [
                new JournalFrameInput("""{"event":"start"}"""),
                new JournalFrameInput("""{"event":"done"}""")
            ]);

        var persisted = await refStore.GetReferenceAsync(threadId, gen);
        Assert.Equal(appended.Reference, persisted);
        Assert.Contains(new TopicKey($"journal:{threadId.Value}:{gen.Value}"), executor.RegisteredTopics);

        // Idempotent re-commit succeeds.
        await refStore.CommitReferenceAsync(threadId, gen, persisted!.Seq, persisted.ByteEnd, persisted.Sha256);

        // Regression to lower seq/byteEnd is rejected.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refStore.CommitReferenceAsync(threadId, gen, 1, 10, Sha256Digest.Compute("stale")));
    }

    [Fact]
    public async Task AttachmentCasStore_StageDeduplicateVerifyBitRotLimitAndTraversalRejection()
    {
        var dataDir = CreateSubDir("cas-store");
        var outsideFile = Path.Combine(CreateSubDir("cas-outside"), "secret.txt");
        await File.WriteAllTextAsync(outsideFile, "top-secret");

        var cas = new AttachmentCasStore(new JournalStorageOptions { DataDirectory = dataDir });

        // 1. Streaming stage & layout verification (<dataDir>/attachments/cas/sha256/<ab>/<cd>/<fullHex>).
        var payload = Encoding.UTF8.GetBytes("hello noe content-addressed attachment payload!");
        var expectedDigest = Sha256Digest.Compute(payload);

        StagedAttachment firstStage;
        using (var ms = new MemoryStream(payload))
        {
            firstStage = await cas.StageAsync(ms);
        }

        var (digest, byteLength) = firstStage;
        Assert.Equal(expectedDigest, digest);
        Assert.Equal(payload.Length, byteLength);
        Assert.False(firstStage.Deduplicated);
        Assert.True(cas.Exists(digest));

        var expectedBlobPath = Path.Combine(
            dataDir,
            "attachments",
            "cas",
            "sha256",
            expectedDigest.Value[..2],
            expectedDigest.Value[2..4],
            expectedDigest.Value);
        Assert.Equal(expectedBlobPath, cas.GetObjectPath(digest));
        Assert.True(File.Exists(expectedBlobPath));
        Assert.Empty(Directory.GetFiles(cas.TempDirectoryPath));

        await using (var readStream = await cas.OpenReadAsync(digest))
        using (var ms = new MemoryStream())
        {
            await readStream.CopyToAsync(ms);
            Assert.Equal(payload, ms.ToArray());
        }

        // 2. Deduplication of identical content leaves zero leftover temp files.
        StagedAttachment secondStage;
        using (var ms = new MemoryStream(payload))
        {
            secondStage = await cas.StageAsync(ms);
        }
        Assert.Equal(expectedDigest, secondStage.Digest);
        Assert.Equal(payload.Length, secondStage.ByteLength);
        Assert.True(secondStage.Deduplicated);
        Assert.Empty(Directory.GetFiles(cas.TempDirectoryPath));

        // 3. Integrity verification passes for intact blob and reports missing for unknown digest.
        var intact = await cas.VerifyIntegrityAsync(digest);
        Assert.True(intact.Exists);
        Assert.True(intact.IsValid);
        Assert.Equal(digest, intact.ActualDigest);
        Assert.Equal(payload.Length, intact.ByteLength);

        var missing = await cas.VerifyIntegrityAsync(Sha256Digest.Compute("does-not-exist"));
        Assert.False(missing.Exists);
        Assert.False(missing.IsValid);
        Assert.Null(missing.ActualDigest);

        // 4. Bit-rot / tampering detection.
        var tamperedBytes = (byte[])payload.Clone();
        tamperedBytes[0] ^= 0xFF;
        await File.WriteAllBytesAsync(expectedBlobPath, tamperedBytes);

        var bitRot = await cas.VerifyIntegrityAsync(digest);
        Assert.True(bitRot.Exists);
        Assert.False(bitRot.IsValid);
        Assert.Equal(Sha256Digest.Compute(tamperedBytes), bitRot.ActualDigest);
        Assert.NotEqual(digest, bitRot.ActualDigest);

        // 5. maxBytes overflow (non-seekable stream) throws and immediately deletes temp file.
        using (var oversizedStream = new NonSeekableChunkStream(totalBytes: 4096, chunkSize: 512))
        {
            var tooLarge = await Assert.ThrowsAsync<AttachmentTooLargeException>(async () =>
                await cas.StageAsync(oversizedStream, maxBytes: 1024));
            Assert.Equal(1024, tooLarge.MaxBytes);
        }
        Assert.Empty(Directory.GetFiles(cas.TempDirectoryPath));

        // 6. Empty (0-byte) attachment stages cleanly with SHA-256 of empty bytes.
        using (var empty = new MemoryStream())
        {
            var emptyStaged = await cas.StageAsync(empty);
            Assert.Equal(Sha256Digest.Compute(ReadOnlySpan<byte>.Empty), emptyStaged.Digest);
            Assert.Equal(0, emptyStaged.ByteLength);
            Assert.True(cas.Exists(emptyStaged.Digest));
            var emptyVerify = await cas.VerifyIntegrityAsync(emptyStaged.Digest);
            Assert.True(emptyVerify.Exists && emptyVerify.IsValid);
        }

        // 7. Traversal and escaping symlink rejection.
        Assert.Throws<ArgumentException>(() => cas.GetObjectPath(default(Sha256Digest)));
        Assert.Throws<ArgumentException>(() => cas.GetObjectPath("../../etc/passwd"));
        Assert.Throws<ArgumentException>(() => cas.GetObjectPath("../secret"));
        await Assert.ThrowsAsync<ArgumentException>(async () => await cas.OpenReadAsync("../../etc/passwd"));

        var linkedDigest = Sha256Digest.Compute("symlink-victim");
        var linkedDir = Path.Combine(cas.CasRootPath, linkedDigest.Value[..2], linkedDigest.Value[2..4]);
        Directory.CreateDirectory(linkedDir);
        var linkedBlob = Path.Combine(linkedDir, linkedDigest.Value);
        File.CreateSymbolicLink(linkedBlob, outsideFile);

        Assert.Throws<UnauthorizedAccessException>(() => cas.Exists(linkedDigest));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () => await cas.OpenReadAsync(linkedDigest));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(async () => await cas.VerifyIntegrityAsync(linkedDigest));
    }

    [Fact]
    public async Task AddNoeJournals_RegistersStoresAndOptions()
    {
        var dataDir = CreateSubDir("di-wiring");
        var services = new ServiceCollection();
        services.AddNoeJournals(opts => opts.DataDirectory = dataDir);

        await using var provider = services.BuildServiceProvider();
        var journalStore = provider.GetRequiredService<ThreadJournalStore>();
        var casStore = provider.GetRequiredService<AttachmentCasStore>();
        var refStore = provider.GetRequiredService<IJournalReferenceStore>();

        Assert.IsType<InMemoryJournalReferenceStore>(refStore);

        var tid = ThreadId.New();
        var gen = JournalGeneration.New();
        var appended = await journalStore.AppendAsync(tid, gen, OwnerEpoch.New(), """{"ok":true}""");
        Assert.Equal(1, appended.Reference.Seq);

        using var ms = new MemoryStream(Encoding.UTF8.GetBytes("di-attachment"));
        var staged = await casStore.StageAsync(ms);
        Assert.True(casStore.Exists(staged.Digest));
    }

    private sealed class InterceptingJournalReferenceStore(
        IJournalReferenceStore inner,
        Action<ThreadId, JournalGeneration, long, long, Sha256Digest> onBeforeCommit) : IJournalReferenceStore
    {
        public ValueTask<JournalReference?> GetReferenceAsync(
            ThreadId threadId,
            JournalGeneration generation,
            CancellationToken ct = default)
            => inner.GetReferenceAsync(threadId, generation, ct);

        public ValueTask CommitReferenceAsync(
            ThreadId threadId,
            JournalGeneration generation,
            long seq,
            long byteEnd,
            Sha256Digest sha256,
            CancellationToken ct = default)
        {
            onBeforeCommit(threadId, generation, seq, byteEnd, sha256);
            return inner.CommitReferenceAsync(threadId, generation, seq, byteEnd, sha256, ct);
        }
    }

    private sealed class NonSeekableChunkStream(int totalBytes, int chunkSize) : Stream
    {
        private int _remaining = totalBytes;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override void Flush() { }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_remaining <= 0)
                return 0;
            int toProduce = Math.Min(Math.Min(count, chunkSize), _remaining);
            Array.Fill(buffer, (byte)'X', offset, toProduce);
            _remaining -= toProduce;
            return toProduce;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (_remaining <= 0)
                return ValueTask.FromResult(0);
            int toProduce = Math.Min(Math.Min(buffer.Length, chunkSize), _remaining);
            buffer.Span[..toProduce].Fill((byte)'X');
            _remaining -= toProduce;
            return ValueTask.FromResult(toProduce);
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private sealed class TestSqliteWriteExecutor : ISqliteWriteExecutor, IAsyncDisposable
    {
        private readonly SqliteConnection _connection;

        public TestSqliteWriteExecutor(string connectionString)
        {
            _connection = new SqliteConnection(connectionString);
            _connection.Open();
        }

        public List<TopicKey> RegisteredTopics { get; } = [];

        public async ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await using var transaction = await _connection.BeginTransactionAsync(ct);
            var unit = new TestWriteUnit(_connection, transaction, RegisteredTopics);
            var result = await operation(unit, ct);
            await transaction.CommitAsync(ct);
            return result;
        }

        public ValueTask DisposeAsync() => _connection.DisposeAsync();

        private sealed class TestWriteUnit(
            DbConnection connection,
            DbTransaction transaction,
            List<TopicKey> topics) : IWriteUnit
        {
            public DbConnection Connection => connection;
            public DbTransaction Transaction => transaction;
            public long PostCommitCommitSeq { get; set; }
            public void RegisterPostCommitTopic(TopicKey topic) => topics.Add(topic);
        }
    }
}
