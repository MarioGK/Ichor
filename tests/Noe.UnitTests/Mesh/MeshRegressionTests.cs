using System.Reflection;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Mesh.Replication;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed partial class PeerTransportAndReplicationTests
{
    private static readonly ThreadOwnership Owner = new(new ThreadId("mesh-thread"), new PeerId("mesh-owner"), new OwnerEpoch(2));
    private static readonly JournalGeneration Generation = new(1);
    private static readonly PeerId Replica = new("mesh-replica");
    private static readonly StubOwnershipResolver Resolver = new(
        new Dictionary<ThreadId, ThreadOwnership> { [Owner.ThreadId] = Owner });

    private static async Task<JournalChunkFrame> ReadFrameAsync(ThreadJournalStore store, long offset = 0, long? end = null)
    {
        var chunk = await store.ReadChunkAsync(Owner.ThreadId, Generation, offset, 4096, end);
        return new JournalChunkFrame(Owner, Generation, offset, chunk.Bytes, chunk.ChunkDigest);
    }

    [Fact]
    public async Task RemeshH5_SqliteOwnerAndReferenceAreCheckedInOneWriteUnit()
    {
        var (source, _, _) = CreateNodeStorage("sql-source");
        var first = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var firstFrame = await ReadFrameAsync(source);
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "2");
        var secondFrame = await ReadFrameAsync(source, first.Reference.ByteEnd);

        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "journal.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        var storage = new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "sql-replica") };
        var store = new ThreadJournalStore(storage, refs);
        var receiver = new JournalAttachmentReplicator(Replica, store, new AttachmentCasStore(storage), refs,
            ownershipResolver: Resolver, journalWriter: writer);
        await writer.ExecuteAsync(async (unit, ct) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                CREATE TABLE thread_owners(thread_id TEXT, owner_peer_id TEXT, owner_epoch INTEGER, superseded_at_ms INTEGER);
                INSERT INTO thread_owners VALUES ('mesh-thread', 'mesh-owner', 2, NULL);
                """;
            return await cmd.ExecuteNonQueryAsync(ct);
        });
        Assert.True((await receiver.PutChunkAsync(firstFrame, CancellationToken.None)).IsSuccess);

        // The resolver stays stale while the authoritative SQLite projection advances.
        await writer.ExecuteAsync(async (unit, ct) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                UPDATE thread_owners SET superseded_at_ms = 1;
                INSERT INTO thread_owners VALUES ('mesh-thread', 'next-owner', 3, NULL);
                """;
            return await cmd.ExecuteNonQueryAsync(ct);
        });
        var result = await receiver.PutChunkAsync(secondFrame, CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, result.Error.Code);
        Assert.Equal(first.Reference, await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        Assert.Equal(first.Reference.ByteEnd, new FileInfo(store.GetJournalPath(Owner.ThreadId, Generation)).Length);
        Assert.Equal(first.Reference, (await store.RecoverAsync(Owner.ThreadId, Generation)).FinalReference);
    }

    [Fact]
    public async Task RemeshH5_CancelledCommitCheckCannotLeaveRecoverableBytes()
    {
        var (source, _, _) = CreateNodeStorage("cancel-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        var (store, cas, refs) = CreateNodeStorage("cancel-replica");
        using var stop = new CancellationTokenSource();
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs,
            ownershipResolver: new CancelAtCommitResolver(stop));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => receiver.PutChunkAsync(frame, stop.Token).AsTask());
        Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        Assert.Equal(0, new FileInfo(store.GetJournalPath(Owner.ThreadId, Generation)).Length);
        Assert.Null((await store.RecoverAsync(Owner.ThreadId, Generation)).FinalReference);
    }

    private sealed class CancelAtCommitResolver(CancellationTokenSource stop) : IAuthoritativeThreadOwnershipResolver
    {
        private int _checks;

        public ValueTask<ThreadOwnership?> GetAuthoritativeOwnershipAsync(ThreadId threadId, CancellationToken ct = default)
        {
            if (++_checks == 3)
                stop.Cancel();
            ct.ThrowIfCancellationRequested();
            return ValueTask.FromResult<ThreadOwnership?>(Owner);
        }
    }

    [Fact]
    public async Task RemeshH6_DivergentStagedPrefixNeverCommitsAndCorrectRetrySucceeds()
    {
        var (source, _, _) = CreateNodeStorage("good");
        var (divergent, _, _) = CreateNodeStorage("divergent");
        var (store, cas, refs) = CreateNodeStorage("replica");
        var historical = new OwnerEpoch(1);
        var first = await source.AppendAsync(Owner.ThreadId, Generation, historical, "1", "first");
        var last = await source.AppendAsync(Owner.ThreadId, Generation, historical, "2", "last");
        await divergent.AppendAsync(Owner.ThreadId, Generation, historical, "9", "first");
        await divergent.AppendAsync(Owner.ThreadId, Generation, historical, "2", "last");
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs, ownershipResolver: Resolver);
        receiver.RegisterHistoricalBoundary(Owner.ThreadId, Generation,
            new CommittedHistoricalBoundary(last.Reference.ByteEnd, last.Reference.Sha256, historical));

        var wrong = await ReadFrameAsync(divergent, end: first.Reference.ByteEnd);
        var correct = await ReadFrameAsync(source, end: first.Reference.ByteEnd);
        var terminal = await ReadFrameAsync(source, first.Reference.ByteEnd);
        var wrongTerminal = await ReadFrameAsync(divergent, first.Reference.ByteEnd);
        foreach (var tail in new[] { wrongTerminal, terminal })
        {
            // A divergent terminal fails the pin. A correct terminal fails the link to the staged line.
            var pending = await receiver.PutChunkAsync(wrong, isHistoricalRecovery: true);
            Assert.False(pending.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, pending.Error.Code);
            Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
            var rejected = await receiver.PutChunkAsync(tail, isHistoricalRecovery: true);
            Assert.False(rejected.IsSuccess);
            Assert.Equal(NoeErrorCode.ValidationFailed, rejected.Error.Code);
            Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
            Assert.False(File.Exists(store.GetJournalPath(Owner.ThreadId, Generation)));
            Assert.False((await receiver.PutChunkAsync(terminal, isHistoricalRecovery: true)).IsSuccess);
        }

        Assert.False((await receiver.PutChunkAsync(correct, isHistoricalRecovery: true)).IsSuccess);
        Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        var ack = await receiver.PutChunkAsync(terminal, isHistoricalRecovery: true);
        Assert.True(ack.IsSuccess);
        Assert.Equal(last.Reference.Sha256, ack.Value.Sha256);
        Assert.Equal(last.Reference, await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        Assert.Equal(2, (await store.ReadFramesAsync(Owner.ThreadId, Generation)).Count);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RemeshH5H6_QueuedPutUsesPinsInstalledByWaitingRegistration(bool changeGeneration)
    {
        var (source, _, _) = CreateNodeStorage("pin-source");
        var tip = await source.AppendAsync(Owner.ThreadId, Generation, new OwnerEpoch(1), "1");
        var frame = await ReadFrameAsync(source);
        var (store, cas, refs) = CreateNodeStorage("pins");
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs, ownershipResolver: Resolver);
        var boundary = new CommittedHistoricalBoundary(tip.Reference.ByteEnd, tip.Reference.Sha256, new OwnerEpoch(1));
        receiver.RegisterExpectedGeneration(Owner.ThreadId, Generation);
        receiver.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary);

        // Hold the actual thread gate and queue registration ahead of the incoming put.
        var gate = (SemaphoreSlim)typeof(JournalAttachmentReplicator)
            .GetMethod("GetThreadGate", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(receiver, [Owner.ThreadId])!;
        await gate.WaitAsync();
        var registration = new Thread(() =>
        {
            if (changeGeneration)
                receiver.RegisterExpectedGeneration(Owner.ThreadId, Generation.Next());
            else
                receiver.RegisterHistoricalBoundary(Owner.ThreadId, Generation,
                    boundary with { ExpectedDigest = JournalFrame.GenesisPrevSha256 });
        });
        Task<NoeResult<JournalAck>> queued;
        try
        {
            registration.Start();
            await WaitUntilAsync(() => !registration.IsAlive || registration.ThreadState.HasFlag(ThreadState.WaitSleepJoin));
            Assert.True(registration.IsAlive);
            queued = receiver.PutChunkAsync(frame, isHistoricalRecovery: true).AsTask();
            Assert.False(queued.IsCompleted);
        }
        finally
        {
            gate.Release();
        }

        var rejected = await queued.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(rejected.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, rejected.Error.Code);
        Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
    }

    [Fact]
    public async Task RemeshH9_HandshakeTimeoutRetriesAndReplaysPendingFrame()
    {
        var local = Peer("retry-a", "0000000000000011");
        var remote = Peer("retry-b", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var stalled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var timedOut = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var dialer = new CancellationCheckingDialer(network.RegisterNode(local), channel =>
            channel.ConnectionGeneration == 2 ? new StalledHelloChannel(channel, stalled, timedOut) : channel);
        var options = new PeerTransportOptions
        {
            AutoReconnect = true,
            InitialReconnectDelay = TimeSpan.FromMilliseconds(10),
            MaxReconnectDelay = TimeSpan.FromMilliseconds(30),
            HandshakeTimeout = TimeSpan.FromMilliseconds(150),
            BackoffJitterRatio = 0
        };
        await using var sender = new LogicalPeerTransport(local, remote, dialer, options: options);
        await using var receiver = new LogicalPeerTransport(remote, local, network.RegisterNode(remote),
            options: new PeerTransportOptions { AutoReconnect = false });
        network.SetInboundHandler(remote.PeerId, ch => new ValueTask(receiver.AttachChannelAsync(ch).AsTask()));
        network.Faults.DropPredicate = (_, _, frame) => frame.Kind == PeerWireFrameKind.Data && frame.ConnectionGeneration == 1;
        Assert.True(await sender.ConnectAsync());
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        Assert.Equal(1, sender.PendingTotalFrameCount);
        await receiver.CloseAsync("network_reset");
        await stalled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await timedOut.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await WaitUntilAsync(() => sender.ConnectionGeneration >= 3 && sender.LastAckedSeq(PeerStream.Rpc) == 1 &&
            receiver.Snapshot.ReceivedFrames == 1);
        Assert.True(sender.HasActiveConnection);
        Assert.Equal(0, sender.PendingTotalFrameCount);
        Assert.Equal(1, receiver.Snapshot.ReceivedFrames);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RemeshH10_AlreadyCancelledCloseOrInvalidatePreservesLiveReceiver(bool invalidate)
    {
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        Assert.True(await receiver.AttachChannelAsync(server));
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        if (invalidate)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => receiver.InvalidateTransportAsync(ct: cancelled.Token).AsTask());
        else
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => receiver.CloseAsync(ct: cancelled.Token).AsTask());

        Assert.True(receiver.HasActiveConnection);
        Assert.Equal(1, receiver.ConnectionGeneration);
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "still-live"), CancellationToken.None);
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 1 && receiver.Snapshot.ReceivedFrames == 1);
    }

    [Fact]
    public async Task RemeshH11_LostAcksAndOneEntryWindow_ReplayIsReackedWithoutRedelivery()
    {
        var (network, sender, receiver) = CreateTransports(dedupeWindow: 1);
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        network.Faults.DropPredicate = (_, _, frame) => frame.Kind == PeerWireFrameKind.Ack && frame.ConnectionGeneration == 1;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        Assert.True(await receiver.AttachChannelAsync(server));
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "first"), CancellationToken.None);
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "second"), CancellationToken.None);
        await WaitUntilAsync(() => receiver.Snapshot.ReceivedFrames == 2);
        Assert.Equal(2, sender.PendingTotalFrameCount);

        var (newClient, newServer) = network.CreateChannelPair(sender.Local, receiver.Local, 2);
        Assert.True(await sender.AttachChannelAsync(newClient));
        Assert.True(await receiver.AttachChannelAsync(newServer));
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 2 &&
            receiver.Snapshot.DroppedDuplicateFrames + receiver.Snapshot.ReceivedFrames == 4);
        Assert.Equal(2, receiver.Snapshot.ReceivedFrames);
        Assert.Equal(2, receiver.Snapshot.DroppedDuplicateFrames);
        Assert.Equal(0, sender.PendingTotalFrameCount);
    }

    [Fact]
    public async Task RemeshH11_AckValidatedBeforeIncarnationChangeCannotClearNewPendingFrames()
    {
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        const BindingFlags PrivateInstance = BindingFlags.Instance | BindingFlags.NonPublic;
        var session = typeof(LogicalPeerTransport).GetField("_activeSession", PrivateInstance)!;
        var processAck = typeof(LogicalPeerTransport).GetMethod("ProcessAck", PrivateInstance)!;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        await using var disposeServer = server;
        Assert.True(await sender.AttachChannelAsync(client));
        var oldSession = session.GetValue(sender);
        var oldIncarnation = sender.Remote.Incarnation;

        var replacement = Peer(receiver.Local.PeerId.Value, "0000000000000033");
        var (newClient, newServer) = network.CreateChannelPair(sender.Local, replacement, 2);
        await using var disposeNewServer = newServer;
        Assert.True(await sender.AttachChannelAsync(newClient));
        await sender.SendAsync(MakeEnvelope(sender.Local, 2, PeerStream.Oplog, "new"), CancellationToken.None);
        var newSession = session.GetValue(sender);

        // Resume at the mutation boundary as if replacement occurred just after sender validation.
        processAck.Invoke(sender, [oldSession, oldIncarnation, PeerStream.Oplog, 1L]);
        processAck.Invoke(sender, [oldSession, replacement.Incarnation, PeerStream.Oplog, 1L]);
        processAck.Invoke(sender, [newSession, oldIncarnation, PeerStream.Oplog, 1L]);
        Assert.Equal(0, sender.LastAckedSeq(PeerStream.Oplog));
        Assert.Equal(1, sender.PendingTotalFrameCount);
        processAck.Invoke(sender, [newSession, replacement.Incarnation, PeerStream.Oplog, 1L]);
        Assert.Equal(1, sender.LastAckedSeq(PeerStream.Oplog));
        Assert.Equal(0, sender.PendingTotalFrameCount);
    }

    private static (InMemoryPeerWireNetwork Network, LogicalPeerTransport Sender, LogicalPeerTransport Receiver)
        CreateTransports(int dedupeWindow = 32)
    {
        var a = Peer(Owner.OwnerPeerId.Value, "0000000000000011");
        var b = Peer(Replica.Value, "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var options = new PeerTransportOptions { AutoReconnect = false, DedupeWindowSize = dedupeWindow };
        return (network,
            new LogicalPeerTransport(a, b, network.RegisterNode(a), options: options),
            new LogicalPeerTransport(b, a, network.RegisterNode(b), options: options));
    }

    [Fact]
    public async Task RemeshH8_RepairStopsOnFirstExcessByteAndDeletesTemporaryFile()
    {
        var (store, cas, refs) = CreateNodeStorage("too-large");
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs,
            new JournalReplicationOptions { MaxAttachmentBytes = 32 });
        var digest = Sha256Digest.Compute("abcd"u8);
        var manifest = new AttachmentManifest(Owner, Generation, 4, digest);
        var path = cas.GetObjectPath(digest);
        var directory = Path.GetDirectoryName(path)!;
        Directory.CreateDirectory(directory);
        await File.WriteAllTextAsync(path, "corrupt");
        using var unbounded = new MemoryStream(new byte[512 * 1024]);
        var result = await receiver.PutAttachmentAsync(manifest, unbounded, CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Equal(manifest.ByteLength + 1, unbounded.Position);
        Assert.Equal("corrupt", await File.ReadAllTextAsync(path));
        Assert.Empty(Directory.GetFiles(directory, "*.tmp"));

        using var oversized = new MemoryStream(new byte[33]);
        var overLimit = await receiver.PutAttachmentAsync(new AttachmentManifest(Owner, Generation, 33, digest),
            oversized, CancellationToken.None);
        Assert.False(overLimit.IsSuccess);
        Assert.Equal(0, oversized.Position);
    }

    [Fact]
    public async Task RemeshH8_RepairFileIsPrivateBeforeFirstWriteAndAfterPublication()
    {
        if (OperatingSystem.IsWindows())
            return;

        var (store, cas, refs) = CreateNodeStorage("permissions");
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs);
        var bytes = "replacement"u8.ToArray();
        var digest = Sha256Digest.Compute(bytes);
        var manifest = new AttachmentManifest(Owner, Generation, bytes.Length, digest);
        var path = cas.GetObjectPath(digest);
        var directory = Path.GetDirectoryName(path)!;
        Directory.CreateDirectory(directory);
        await File.WriteAllTextAsync(path, "corrupt");
        UnixFileMode? temporaryMode = null;
        using var content = new FirstReadStream(bytes, true, () =>
        {
            if (!OperatingSystem.IsWindows())
                temporaryMode = File.GetUnixFileMode(Assert.Single(Directory.GetFiles(directory, "*.tmp")));
        });

        Assert.True((await receiver.PutAttachmentAsync(manifest, content, CancellationToken.None)).IsSuccess);
        const UnixFileMode privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        Assert.Equal(privateMode, temporaryMode);
        Assert.Equal(privateMode, File.GetUnixFileMode(path));
        Assert.Empty(Directory.GetFiles(directory, "*.tmp"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RemeshH8_CorruptConcurrentCasWinnerIsReplacedBeforeAck(bool seekable)
    {
        var (store, cas, refs) = CreateNodeStorage("cas-race");
        var receiver = new JournalAttachmentReplicator(Replica, store, cas, refs);
        var bytes = "correct-payload"u8.ToArray();
        var digest = Sha256Digest.Compute(bytes);
        var manifest = new AttachmentManifest(Owner, Generation, bytes.Length, digest);
        var path = cas.GetObjectPath(digest);
        using var content = new FirstReadStream(bytes, seekable, () =>
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllBytes(path, new byte[bytes.Length]);
        });

        var result = await receiver.PutAttachmentAsync(manifest, content, CancellationToken.None);
        Assert.True(result.IsSuccess);
        Assert.True((await cas.VerifyIntegrityAsync(digest)).IsValid);
        Assert.Equal(bytes, await File.ReadAllBytesAsync(path));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
        Assert.Empty(Directory.GetFiles(cas.CasRootPath, "*.tmp", SearchOption.AllDirectories));
    }

    private sealed class FirstReadStream(byte[] bytes, bool seekable, Action firstRead) : MemoryStream(bytes)
    {
        private bool _started;
        public override bool CanSeek => seekable;

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_started)
            {
                _started = true;
                firstRead();
            }
            return base.ReadAsync(buffer, cancellationToken);
        }
    }

    [Theory]
    [InlineData(JournalStorageOptions.DefaultMaxFrameLineBytes * 2)]
    [InlineData(JournalReplicationOptions.DefaultMaxChunkBytes)]
    public async Task RemeshM3_OverLimitLineNeverLeavesSenderEvenWhenStorageAllowsIt(int chunkBytes)
    {
        var storage = new JournalStorageOptions
        {
            DataDirectory = Path.Combine(_tempRoot, "big-frame"),
            MaxFrameLineBytes = JournalStorageOptions.DefaultMaxFrameLineBytes * 2
        };
        var refs = new InMemoryJournalReferenceStore();
        var store = new ThreadJournalStore(storage, refs);
        var source = new JournalAttachmentReplicator(Owner.OwnerPeerId, store, new AttachmentCasStore(storage), refs,
            new JournalReplicationOptions { MaxChunkBytes = chunkBytes });
        // Only the delimiter is relevant to the aligned reader. Avoid serializing a 16 MiB JSON body.
        var path = store.GetJournalPath(Owner.ThreadId, Generation);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using (var file = File.Create(path))
        {
            file.Position = JournalStorageOptions.DefaultMaxFrameLineBytes;
            file.WriteByte((byte)'\n');
        }
        await refs.CommitReferenceAsync(Owner.ThreadId, Generation, 1, new FileInfo(path).Length, Sha256Digest.Compute("tip"u8));
        var (destination, cas, destinationRefs) = CreateNodeStorage("small-replica");
        var replica = new JournalAttachmentReplicator(Replica, destination, cas, destinationRefs, ownershipResolver: Resolver);
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        Assert.True(await receiver.AttachChannelAsync(server));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var pumps = Task.WhenAll(source.RunPumpAsync(sender, stop.Token), replica.RunPumpAsync(receiver, stop.Token));
        try
        {
            var result = await source.ReplicateThreadAsync(Owner, Generation, sender, ct: stop.Token);
            Assert.False(result.IsSuccess);
            Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
            Assert.Equal(1, sender.Snapshot.SentFrames); // QueryTip only
            Assert.Null(await destinationRefs.GetReferenceAsync(Owner.ThreadId, Generation));
        }
        finally
        {
            await stop.CancelAsync();
            await IgnoreCancel(pumps);
        }
    }
}
