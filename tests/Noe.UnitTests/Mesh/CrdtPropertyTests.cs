using System.Text.Json;
using FsCheck;
using FsCheck.Xunit;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data;
using Noe.Mesh.Crdt;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.UnitTests.Mesh;

public sealed class CrdtPropertyTests
{
    private static PeerIncarnation Peer(int i) => new(new($"peer-{i}"), new($"{i + 1:x16}"));
    private static readonly PeerIncarnation A = Peer(0);
    private static readonly PeerIncarnation B = Peer(1);
    private static readonly HlcTimestamp Stamp = new(100, 2, "node");

    private static string Wire<T>(T value) => JsonSerializer.Serialize(value, NoeJsonConventions.Options);

    private static T RoundTrip<T>(T value) where T : notnull
    {
        var json = Wire(value);
        var copy = JsonSerializer.Deserialize<T>(json, NoeJsonConventions.Options);
        Assert.NotNull(copy);
        Assert.Equal(json, Wire(copy));
        return copy;
    }

    // Exercise both complete state and deltas. Compare the causal metadata and tombstones too.
    private static T HealPartition<T>(Random random, T[] peers, List<T> packets, Func<T, T, T> merge)
    {
        static void Same(T expected, T actual) =>
            Assert.Equal(NoeJsonConventions.Canonicalize(Wire(expected)), NoeJsonConventions.Canonicalize(Wire(actual)));

        var a = peers[0];
        var b = peers[^1];
        var c = peers.Length > 2 ? peers[1] : packets[random.Next(packets.Count)];
        Same(merge(a, b), merge(b, a));
        Same(merge(merge(a, b), c), merge(a, merge(b, c)));
        Same(a, merge(a, a));

        var complete = peers.Aggregate(merge);
        // Deliver a different permutation including duplicates and stale snapshots to every peer.
        var delayed = packets.Concat(peers).Concat(packets.Where(_ => random.Next(2) == 0)).ToArray();
        foreach (var peer in peers)
        {
            random.Shuffle(delayed);
            Same(complete, delayed.Aggregate(peer, merge));
        }
        return complete;
    }

    [Property(MaxTest = 512, Replay = "104729,15485863")]
    public void LwwRegistersAndMapsConvergeAcrossPartitions(DoNotSize<int> seed)
    {
        var random = new Random(seed.Item);
        int count = random.Next(2, 6);
        int split = random.Next(1, count);
        var registers = new LwwRegister<int>[count];
        var maps = Enumerable.Range(0, count).Select(_ => new LwwMap<int, int>()).ToArray();
        var writes = new List<LwwRegister<int>>();
        var changes = new List<LwwMap<int, int>>();
        for (int i = 0; i < 24; i++)
        {
            int source = i < count ? i : random.Next(count);
            var actor = Peer(source);
            var time = new HlcTimestamp(random.Next(4), (uint)random.Next(3), "same-node");
            int key = random.Next(4);
            int value = random.Next();
            var write = new LwwRegister<int>(value, time, actor);
            var empty = new LwwMap<int, int>();
            var change = random.Next(3) == 0 ? empty.Remove(key, time, actor) : empty.Set(key, value, time, actor);
            writes.Add(write);
            changes.Add(change);
            for (int p = 0; p < count; p++)
            {
                if (source != p && ((source < split) != (p < split) || random.Next(2) == 0))
                    continue;
                registers[p] = registers[p]?.Merge(write) ?? write;
                maps[p] = maps[p].Merge(change);
            }
        }

        var winner = HealPartition(random, registers, writes, (x, y) => x.Merge(y));
        var map = HealPartition(random, maps, changes, (x, y) => x.Merge(y));
        Assert.Equal(writes.Max(w => w.Timestamp), winner.Timestamp);
        foreach (var field in changes.SelectMany(m => m.Fields).GroupBy(f => f.Key))
            Assert.Equal(field.Max(f => f.Value.Timestamp), map.Fields[field.Key].Timestamp);
    }

    [Property(MaxTest = 512, Replay = "999983,32452843")]
    public void DottedSetsConvergeWithReorderedDuplicatedDeltasAndPartitions(DoNotSize<int> seed)
    {
        var random = new Random(seed.Item);
        int count = random.Next(2, 6);
        int split = random.Next(1, count);
        var sets = Enumerable.Range(0, count).Select(_ => new DottedOrSet<int>()).ToArray();
        var packets = new List<DottedOrSet<int>>();
        var adds = new Dictionary<OplogDot, int>();
        var removed = new HashSet<OplogDot>();
        var issued = new long[count];

        for (int i = 0; i < 32; i++)
        {
            int source = random.Next(count);
            int member = random.Next(4);
            DottedOrSet<int> delta;
            if (random.Next(5) < 3)
            {
                var actor = Peer(source);
                delta = sets[source].AddDelta(member, actor);
                adds.Add(new(actor, ++issued[source]), member);
            }
            else
            {
                removed.UnionWith(sets[source].ObservedAdds(member));
                delta = sets[source].RemoveDelta(member);
            }

            sets[source] = sets[source].Merge(delta);
            packets.Add(delta);
            int target = random.Next(count);
            if ((source < split) == (target < split))
                sets[target] = sets[target].Merge(delta);
        }

        var result = HealPartition(random, sets, packets, (x, y) => x.Merge(y));
        Assert.Empty(result.Context.Cloud);
        for (int i = 0; i < count; i++)
            Assert.Equal(issued[i], result.Context.Contiguous(Peer(i)));
        Assert.Equal(adds.Count - removed.Count, result.Entries.Length);
        foreach (var (dot, value) in adds)
        {
            Assert.True(result.Context.Contains(dot));
            Assert.Equal(!removed.Contains(dot), result.ObservedAdds(value).Contains(dot));
        }
    }

    [Property(MaxTest = 512, Replay = "1729,49979687")]
    public void ConcurrentAddWinsAndDelayedCopiesCannotResurrectObservedDots(DoNotSize<int> seed)
    {
        var random = new Random(seed.Item);
        var before = new DottedOrSet<string>();
        int count = random.Next(2, 6);
        for (int i = 0; i < count; i++)
            before = before.Add("tag", Peer(i));
        var removal = before.RemoveDelta("tag");
        var concurrent = before.AddDelta("tag", Peer(random.Next(count)));
        var messages = new[] { removal, concurrent, before, removal, before };
        random.Shuffle(messages);
        var joined = messages.Aggregate((a, b) => a.Merge(b));
        Assert.Equal(concurrent.Entries, joined.Entries);
        var after = RoundTrip(joined.Remove("tag"));
        Assert.False(after.Merge(before).Merge(concurrent).Merge(joined).Contains("tag"));
    }

    [Fact]
    public void SparseRemovalsRoundTripAndOnlyContiguousPrefixesCollapse()
    {
        var third = DottedOrSet<string>.Addition("x", new(A, 3));
        var removeThird = third.RemoveDelta("x");
        var sparse = RoundTrip(removeThird.Merge(DottedOrSet<string>.Addition("y", new(A, 1))));
        Assert.Equal(1, sparse.Context.Contiguous(A));
        Assert.Equal(new OplogDot(A, 3), Assert.Single(sparse.Context.Cloud));
        Assert.Equal(4, Assert.Single(sparse.AddDelta("z", A).Entries).Dot.Seq);
        var filled = RoundTrip(sparse.Merge(DottedOrSet<string>.Addition("x", new(A, 2))).Merge(third));
        Assert.Equal(3, filled.Context.Contiguous(A));
        Assert.Empty(filled.Context.Cloud);
        Assert.Equal(new OplogDot(A, 2), Assert.Single(filled.ObservedAdds("x")));
        Assert.True(filled.Contains("y"));
        Assert.False(filled.Remove("x").Merge(third).Contains("x"));
    }

    [Fact]
    public void ANewIncarnationHasAnIndependentCounterAndOldRemovalsCannotCoverIt()
    {
        var restored = A with { Incarnation = B.Incarnation };
        var old = new DottedOrSet<string>().Add("x", A);
        var joined = old.Remove("x").Merge(new DottedOrSet<string>().Add("x", restored));
        Assert.Equal(new OplogDot(restored, 1), Assert.Single(joined.ObservedAdds("x")));
        Assert.Equal(2, joined.Context.VersionVector.Length);
    }

    [Fact]
    public void RegisterUsesTypedWriterTupleAndSurvivesExactJsonRoundTrip()
    {
        var first = new LwwRegister<string>("a", new(100, 2, "z"), A);
        var second = new LwwRegister<string>("b", new(100, 2, "a"), B);
        var newer = first with { Writer = A with { Incarnation = B.Incarnation } };
        Assert.Equal(second, first.Merge(second));
        Assert.Equal(second, second.Merge(first));
        Assert.Equal(newer, first.Merge(newer));
        Assert.Equal(first, RoundTrip(first));
        Assert.Contains("\"timestamp\":\"0000000000000000100:0000000002:z\"", Wire(first));
        var sameStamp = first with { Value = "different" };
        Assert.Equal(first.Merge(sameStamp), sameStamp.Merge(first));
    }

    [Fact]
    public void MapKeepsTombstonesWithoutHidingDefaultValuesOrUnrelatedFields()
    {
        var original = new LwwMap<string, int>().Set("a", 1, Stamp, A).Set("b", 0, Stamp, A);
        var removed = RoundTrip(original.Remove("a", Stamp, B)).Merge(original);
        Assert.False(removed.TryGetValue("a", out _));
        Assert.True(removed.TryGetValue("b", out int value));
        Assert.Equal(0, value);
        Assert.True(removed.Set("a", 7, new(101, 0, "a"), A).TryGetValue("a", out value));
        Assert.Equal(7, value);
    }

    [Fact]
    public async Task PersistedHighWaterMarkSurvivesLargeRollbacksAndRepeatedReboots()
    {
        var store = new InMemoryHlcStore();
        var random = new Random(26113);
        var last = await new PersistentHlcClock(A, store).TickAsync(1_000_000);
        for (int i = 0; i < 512; i++)
        {
            var rebooted = new PersistentHlcClock(A, store);
            long now = random.NextInt64(last.PhysicalMs + 100_000);
            var next = i % 2 == 0
                ? await rebooted.TickAsync(now)
                : await rebooted.ReceiveAsync(B, new(now + 1, (uint)i, "other"), now);
            Assert.True(next.CompareTo(last) > 0);
            last = next;
        }
    }

    [Fact]
    public async Task ClocksSharingOneStoreNeverAllocateTheSameTimestamp()
    {
        var store = new InMemoryHlcStore();
        var stamps = new HlcTimestamp[512];
        await Parallel.ForEachAsync(Enumerable.Range(0, stamps.Length), async (i, ct) =>
            stamps[i] = await new PersistentHlcClock(A, store).TickAsync(1, ct));
        Assert.Equal(stamps.Length, stamps.Distinct().Count());
        Assert.Equal(511u, stamps.Max(t => t.Logical));
    }

    [Fact]
    public async Task SkewIsCheckedPerIncarnationAgainstRealWallTimeBeforeAdvancing()
    {
        var store = new InMemoryHlcStore();
        var clock = new PersistentHlcClock(A, store);
        var future = new HlcTimestamp(60_101, 5, "remote");
        var other = B with { Incarnation = A.Incarnation };
        var error = await Assert.ThrowsAsync<ClockSkewException>(() => clock.ReceiveAsync(B, future, 100).AsTask());
        Assert.Equal(NoeErrorCode.ClockSkewQuarantined, error.Code);
        Assert.Equal(future, clock.Quarantines[B].Remote);
        Assert.False(clock.Quarantines.ContainsKey(other));
        Assert.Equal(100, (await new PersistentHlcClock(A, store).TickAsync(100)).PhysicalMs);
        var allowed = await clock.ReceiveAsync(other, future, 101);
        Assert.Equal(future.PhysicalMs, allowed.PhysicalMs);
        Assert.Equal(6u, allowed.Logical);
        await Assert.ThrowsAsync<ClockSkewException>(() =>
            clock.ReceiveAsync(other, new(long.MaxValue, 0, "remote"), 0).AsTask());
        Assert.Equal(2, clock.Quarantines.Count);
        var strict = new PersistentHlcClock(A, store, TimeSpan.Zero);
        await Assert.ThrowsAsync<ClockSkewException>(() => strict.ReceiveAsync(B, new(1, 0, "remote"), 0).AsTask());
        Assert.Equal(7u, (await strict.TickAsync(0)).Logical);
    }

    [Fact]
    public async Task SqliteReopensAndRestampsAfterRollbackWithoutPublishingFailedCommits()
    {
        string file = Path.Combine(Path.GetTempPath(), $"noe-hlc-{Guid.NewGuid():N}.db");
        try
        {
            var writer = new TestWriter(file);
            var original = new SqliteHlcStore(writer);
            await original.InitializeAsync();
            var first = new PersistentHlcClock(A, original);
            await first.TickAsync(1_000_000);
            var last = await first.ReceiveAsync(B, new(1_000_000, 42, "other"), 1_000_000);
            writer.FailCommit = true;
            await Assert.ThrowsAsync<IOException>(() => first.TickAsync(2_000_000).AsTask());

            var restored = A with { Incarnation = B.Incarnation };
            var store = new SqliteHlcStore(new TestWriter(file));
            var next = await new PersistentHlcClock(restored, store).TickAsync(1);
            Assert.True(next.CompareTo(last) > 0);
            Assert.Equal(last.PhysicalMs, next.PhysicalMs);
            Assert.Equal(last.Logical + 1, next.Logical);
            Assert.Equal($"{restored.PeerId}:{restored.Incarnation}", next.NodeId);
            Assert.Equal(1, (await new PersistentHlcClock(B, store).TickAsync(1)).PhysicalMs);
        }
        finally
        {
            File.Delete(file);
        }
    }

    [Fact]
    public async Task SqliteHlcStore_PersistsAndReloadsAgainstNoeDbInitializerSchema()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"noe-hlc-init-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        string dbPath = Path.Combine(dir, "noe.db");
        try
        {
            var init = await new NoeDbInitializer().InitializeAsync(dbPath, dir);
            Assert.True(File.Exists(dbPath));

            var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 21, 0, 0, TimeSpan.Zero));
            var writer = new TestWriter(dbPath);
            var store = new SqliteHlcStore(writer, time);

            var clock1 = new PersistentHlcClock(A, store);
            var t1 = await clock1.TickAsync(10_000);
            Assert.Equal(10_000, t1.PhysicalMs);
            Assert.Equal(0u, t1.Logical);
            Assert.Equal($"{A.PeerId}:{A.Incarnation}", t1.NodeId);

            time.Advance(TimeSpan.FromSeconds(5));
            var restored = A with { Incarnation = B.Incarnation };
            var reloadedStore = new SqliteHlcStore(new TestWriter(dbPath), time);
            var t2 = await new PersistentHlcClock(restored, reloadedStore).TickAsync(500);
            Assert.True(t2.CompareTo(t1) > 0);
            Assert.Equal(10_000, t2.PhysicalMs);
            Assert.Equal(1u, t2.Logical);
            Assert.Equal($"{restored.PeerId}:{restored.Incarnation}", t2.NodeId);

            // Verify raw row uses the migrated snake_case schema columns.
            using var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False");
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT peer_id, incarnation, physical_ms, logical, updated_at_ms FROM hlc_state WHERE peer_id = $peer";
            cmd.Parameters.AddWithValue("$peer", A.PeerId.Value);
            using var reader = cmd.ExecuteReader();
            Assert.True(reader.Read());
            Assert.Equal(A.PeerId.Value, reader.GetString(0));
            Assert.Equal(restored.Incarnation.Value, reader.GetString(1));
            Assert.Equal(10_000L, reader.GetInt64(2));
            Assert.Equal(1L, reader.GetInt64(3));
            Assert.Equal(time.GetUtcNow().ToUnixTimeMilliseconds(), reader.GetInt64(4));
        }
        finally
        {
            if (Directory.Exists(dir))
                Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task RegitcM2_SqliteHlcStore_MigratesLegacySchemaAndPreservesCounters()
    {
        string file = Path.Combine(Path.GetTempPath(), $"noe-hlc-legacy-{Guid.NewGuid():N}.db");
        try
        {
            // Seed exact legacy schema from the previous commit (peerId, physicalMs, logical, nodeId).
            using (var conn = new SqliteConnection($"Data Source={file};Pooling=False"))
            {
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = """
                    CREATE TABLE hlc_state (
                        peerId TEXT PRIMARY KEY,
                        physicalMs INTEGER NOT NULL CHECK (physicalMs >= 0),
                        logical INTEGER NOT NULL CHECK (logical BETWEEN 0 AND 4294967295),
                        nodeId TEXT NOT NULL
                    ) STRICT;
                    INSERT INTO hlc_state(peerId, physicalMs, logical, nodeId)
                    VALUES ($peer, 25000, 17, $node);
                    """;
                cmd.Parameters.AddWithValue("$peer", A.PeerId.Value);
                cmd.Parameters.AddWithValue("$node", $"{A.PeerId.Value}:{A.Incarnation.Value}");
                cmd.ExecuteNonQuery();
            }

            var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 22, 0, 0, TimeSpan.Zero));
            var store = new SqliteHlcStore(new TestWriter(file), time);
            await store.InitializeAsync();

            // Verify legacy row migrated intact with incarnation and counters preserved.
            using (var conn = new SqliteConnection($"Data Source={file};Pooling=False"))
            {
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT peer_id, incarnation, physical_ms, logical, updated_at_ms FROM hlc_state WHERE peer_id = $peer";
                cmd.Parameters.AddWithValue("$peer", A.PeerId.Value);
                using var reader = cmd.ExecuteReader();
                Assert.True(reader.Read());
                Assert.Equal(A.PeerId.Value, reader.GetString(0));
                Assert.Equal(A.Incarnation.Value, reader.GetString(1));
                Assert.Equal(25_000L, reader.GetInt64(2));
                Assert.Equal(17L, reader.GetInt64(3));
                Assert.Equal(time.GetUtcNow().ToUnixTimeMilliseconds(), reader.GetInt64(4));
            }

            // Advancing continues strictly from the preserved counter.
            var clock = new PersistentHlcClock(A, store);
            var next = await clock.TickAsync(1_000);
            Assert.Equal(25_000L, next.PhysicalMs);
            Assert.Equal(18u, next.Logical);
            Assert.Equal($"{A.PeerId.Value}:{A.Incarnation.Value}", next.NodeId);
        }
        finally
        {
            if (File.Exists(file))
                File.Delete(file);
        }
    }

    private sealed class TestWriter(string file) : ISqliteWriteExecutor
    {
        public bool FailCommit { get; set; }

        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            using var connection = new SqliteConnection($"Data Source={file};Pooling=False");
            connection.Open();
            using var transaction = connection.BeginTransaction();
            var unit = Substitute.For<IWriteUnit>();
            unit.Connection.Returns(connection);
            unit.Transaction.Returns(transaction);
            var result = await operation(unit, ct);
            if (FailCommit)
                throw new IOException("Simulated failure before commit");
            transaction.Commit();
            return result;
        }
    }

    [Fact]
    public void TrackerRejectsOldRegistrationsAndDeltasEvenWhenFreshRandomIdsSortLower()
    {
        var local = new PeerIncarnationTracker();
        var old = local.Mint(A.PeerId);
        var restored = local.Mint(A.PeerId);
        Assert.NotEqual(old.Origin, restored.Origin);
        Assert.Equal(old.Generation + 1, restored.Generation);
        Assert.False(local.Accepts(new(old.Origin, long.MaxValue)));
        Assert.True(local.Accepts(new(restored.Origin, 1)));

        var remote = new PeerIncarnationTracker();
        var high = new IncarnationRegistration(A with { Incarnation = B.Incarnation }, 1);
        var low = new IncarnationRegistration(A, 2);
        Assert.False(remote.Accepts(new(high.Origin, 1)));
        Assert.True(remote.TryObserve(high));
        Assert.True(remote.TryObserve(low));
        Assert.True(remote.TryObserve(RoundTrip(low)));
        Assert.False(remote.TryObserve(high));
        Assert.False(remote.TryObserve(new(high.Origin, 3)));
        Assert.False(remote.Accepts(new(high.Origin, 99)));
        Assert.True(remote.Accepts(new(low.Origin, 1)));
        Assert.Equal(low, remote.Highest(A.PeerId));
    }

    [Property(MaxTest = 512, Replay = "8191,67867967")]
    public void RegistrationReplayCannotRollBackAnyPeer(DoNotSize<int> seed)
    {
        var random = new Random(seed.Item);
        int count = random.Next(2, 6);
        var tracker = new PeerIncarnationTracker();
        var registrations = Enumerable.Range(0, count)
            .SelectMany(i => Enumerable.Range(1, 6).Select(generation =>
                new IncarnationRegistration(Peer(i) with { Incarnation = new($"{7 - generation:x16}") }, generation)))
            .ToArray();
        random.Shuffle(registrations);
        foreach (var entry in registrations.Concat(registrations))
        {
            long prior = tracker.Highest(entry.Origin.PeerId)?.Generation ?? 0;
            Assert.Equal(entry.Generation >= prior, tracker.TryObserve(entry));
            Assert.Equal(entry.Generation >= prior, tracker.Accepts(new(entry.Origin, 1)));
        }
        foreach (var entry in registrations)
            Assert.Equal(entry.Generation == 6, tracker.Accepts(new(entry.Origin, long.MaxValue)));
    }

    [Fact]
    public void CompareExchangePreservesBothRevisionsAndStableConflictIdentity()
    {
        var initial = new VersionCasDocument<string>(0, "base", Stamp, "author");
        var applied = RoundTrip(initial.TryApply(0, "first", Stamp, "one", initial.Digest));
        Assert.Equal(CasOutcome.Applied, applied.Outcome);
        Assert.Null(applied.CopyId);
        Assert.Equal(initial, applied.Previous);
        Assert.Equal(1, applied.Current.Version);
        Assert.Equal(Sha256Digest.Compute(Wire("first")), applied.Current.Digest);
        var conflict = applied.Current.TryApply(0, "second", Stamp, "two");
        Assert.Equal(CasOutcome.ConflictCopy, conflict.Outcome);
        Assert.NotNull(conflict.CopyId);
        Assert.Equal(applied.Current, conflict.Current);
        Assert.Equal("second", conflict.Proposed.Content);
        Assert.Equal("two", conflict.Proposed.Actor);
        Assert.Equal(conflict, RoundTrip(conflict));
        var advanced = applied.Current.TryApply(1, "third", Stamp, "three").Current;
        var retry = advanced.TryApply(0, "second", Stamp, "two");
        Assert.Equal(conflict.CopyId, retry.CopyId);
        Assert.Equal(CasOutcome.ConflictCopy,
            applied.Current.TryApply(1, "divergent", Stamp, "three", initial.Digest).Outcome);
    }

    [Fact]
    public void AppendIsContentAddressedAndCannotBeRewritten()
    {
        static AppendContent Entry(string json) => new(Sha256Digest.Compute(NoeJsonConventions.Canonicalize(json)),
            JsonSerializer.Deserialize<JsonElement>(json, NoeJsonConventions.Options));

        var first = Entry("""{"b":2,"a":1}""");
        var same = Entry("""{"a":1.0,"b":2}""");
        var left = new ImmutableAppend().Append(first);
        var right = new ImmutableAppend().Append(Entry("3")).Append(same);
        Assert.Same(left, left.Append(same));
        Assert.Single(left.Entries);
        Assert.Equal(2, left.Merge(right).Entries.Length);
        Assert.Equal(Wire(right.Merge(left)), Wire(RoundTrip(left.Merge(right))));
        Assert.Throws<JsonException>(() => left.Append(first with { Value = Entry("4").Value }));
    }

    private static CommittedCommand Unfreeze(long version)
    {
        var payload = JsonSerializer.SerializeToElement(new { policyVersion = version }, NoeJsonConventions.Options);
        var command = new AuthoritativeCommand(new("cmd"), RestrictiveWinsFlag.UnfreezeKind,
            Sha256Digest.Compute(NoeJsonConventions.Canonicalize(payload.GetRawText())), payload);
        return new(1, AuthorityTerm.New(), A.PeerId, command, 100);
    }

    [Fact]
    public void FreezeWinsUnlessLocalAuthorityLogCarriesAStrictlyNewerUnfreeze()
    {
        var open = new RestrictiveWinsFlag();
        var frozen = open.Freeze(7);
        Assert.True(frozen.Merge(open).IsFrozen);
        Assert.True(open.Merge(frozen).IsFrozen);
        Assert.True(frozen.ApplyUnfreeze(Unfreeze(6)).IsFrozen);
        Assert.True(frozen.ApplyUnfreeze(Unfreeze(7)).IsFrozen);
        var released = RoundTrip(frozen.ApplyUnfreeze(Unfreeze(8)));
        Assert.False(released.IsFrozen);
        Assert.False(released.Merge(frozen).IsFrozen);
        Assert.True(frozen.Merge(released).IsFrozen);
        Assert.True(released.Merge(open.Freeze(8)).IsFrozen);
        Assert.True(released.Freeze(9).ApplyUnfreeze(Unfreeze(8)).IsFrozen);
        var invalid = Unfreeze(10);
        Assert.Throws<ArgumentException>(() => frozen.ApplyUnfreeze(new(2, invalid.Term, A.PeerId,
            invalid.Command with { Kind = "other" }, 101)));
        Assert.Throws<ArgumentException>(() => frozen.ApplyUnfreeze(new(2, invalid.Term, A.PeerId,
            invalid.Command with { PayloadDigest = Sha256Digest.Compute("wrong") }, 101)));
    }
}
