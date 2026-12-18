using System.Text.Json;
using Noe.Primitives;

namespace Noe.UnitTests.Primitives;

public sealed class ClockTests
{
    private static readonly TimeSpan Limit = TimeSpan.FromMinutes(5);

    [Fact]
    public void TickSurvivesRollbackAndPersistedRestart()
    {
        var clock = new HybridLogicalClock("node");
        Assert.Equal(new HlcTimestamp(50, 0, "node"), clock.Tick(50, Limit));
        Assert.Equal(new HlcTimestamp(50, 1, "node"), clock.Tick(50, Limit));
        Assert.Equal(new HlcTimestamp(50, 2, "node"), clock.Tick(45, Limit));
        var restored = new HybridLogicalClock(HlcTimestamp.Parse(clock.Current.ToString()));
        Assert.Equal(new HlcTimestamp(50, 3, "node"), restored.Tick(50, Limit));
        Assert.Equal(new HlcTimestamp(51, 0, "node"), restored.Tick(51, Limit));
    }

    [Theory]
    [InlineData(10, 3, 10, 7, 10, 10, 8)]
    [InlineData(10, 7, 10, 3, 10, 10, 8)]
    [InlineData(10, 3, 20, 1, 15, 20, 2)]
    [InlineData(20, 3, 10, 8, 15, 20, 4)]
    [InlineData(10, 9, 15, 3, 25, 25, 0)]
    public void ReceiveDominatesBothInputsAndKeepsLocalNode(
        long localMs, uint localCount, long remoteMs, uint remoteCount, long now, long expectedMs, uint expectedCount)
    {
        var local = new HlcTimestamp(localMs, localCount, "a");
        var remote = new HlcTimestamp(remoteMs, remoteCount, "z");
        var clock = new HybridLogicalClock(local);
        var result = clock.Receive(remote, now, Limit);
        Assert.Equal(new HlcTimestamp(expectedMs, expectedCount, "a"), result);
        Assert.True(result.CompareTo(local) > 0);
        Assert.True(result.CompareTo(remote) > 0);
    }

    [Fact]
    public void ExcessiveFutureSkewDoesNotPoisonSubsequentTicks()
    {
        var clock = new HybridLogicalClock("local");
        var start = clock.Tick(100, Limit);
        Assert.Equal(Limit, HybridLogicalClock.DefaultMaxSkew);
        var error = Assert.Throws<ClockSkewException>(() => clock.Receive(new(300101, 1, "remote"), 100, Limit));
        Assert.Equal(NoeErrorCode.ClockSkewQuarantined, error.Code);
        Assert.Equal(start, clock.Current);
        Assert.Equal(new HlcTimestamp(101, 0, "local"), clock.Tick(101, Limit));
        Assert.Equal(new HlcTimestamp(300101, 2, "local"), clock.Receive(new(300101, 1, "remote"), 101, Limit));
        Assert.Throws<ClockSkewException>(() => clock.Tick(100, Limit));
        Assert.Throws<ClockSkewException>(() => clock.Receive(new(long.MaxValue, 0, "remote"), 101, Limit));
        Assert.Equal(new HlcTimestamp(300101, 2, "local"), clock.Current);
        Assert.Equal(long.MaxValue, clock.Tick(long.MaxValue, Limit).PhysicalMs);
    }

    [Fact]
    public void InvalidInputsAndOverflowLeaveStateIntact()
    {
        var start = new HlcTimestamp(100, uint.MaxValue, "a");
        var clock = new HybridLogicalClock(start);
        Assert.Throws<OverflowException>(() => clock.Tick(100, Limit));
        Assert.Throws<OverflowException>(() => clock.Receive(new(101, uint.MaxValue, "b"), 101, Limit));
        Assert.Throws<ArgumentOutOfRangeException>(() => clock.Tick(100, TimeSpan.FromTicks(-1)));
        Assert.Throws<ArgumentOutOfRangeException>(() => clock.Tick(-1, Limit));
        Assert.Throws<ArgumentNullException>(() => clock.Receive(default, 100, Limit));
        Assert.Equal(start, clock.Current);
        Assert.Equal(new HlcTimestamp(101, 0, "a"), clock.Tick(101, Limit));
    }

    [Fact]
    public void CanonicalTextPreservesTupleOrderIncludingNodeTieBreak()
    {
        HlcTimestamp[] sorted =
        [
            new(0, 0, "a"), new(9, 9, "a"), new(9, 10, "A"), new(9, 10, "a"),
            new(9, 10, "a:1"), new(10, 0, "a"), new(long.MaxValue, uint.MaxValue, "z")
        ];
        Assert.Equal("0000000000000000009:0000000010:a:1", sorted[4].ToString());
        Assert.Equal(sorted, sorted.Reverse().Order());
        Assert.Equal(sorted.Select(x => x.ToString()), sorted.Reverse().Select(x => x.ToString()).Order(StringComparer.Ordinal));
        foreach (var timestamp in sorted)
        {
            string text = timestamp.ToString();
            Assert.Equal(timestamp, HlcTimestamp.Parse(text.AsSpan()));
            Assert.Equal(JsonSerializer.Serialize(text), JsonSerializer.Serialize(timestamp));
            Assert.Equal(timestamp, JsonSerializer.Deserialize<HlcTimestamp>(JsonSerializer.Serialize(text)));
        }
        foreach (string invalid in new[] { "1:1:a", "0000000000000000001:0000000000:", "9999999999999999999:0000000001:a",
            "0000000000000000001:4294967296:a", "0000000000000000001:0000000000:bad node" })
            Assert.False(HlcTimestamp.TryParse(invalid, out _));
    }

    [Fact]
    public void ConcurrentTicksAreUnique()
    {
        var clock = new HybridLogicalClock(new PeerId("a"), new PeerIncarnationId("0123456789abcdef"));
        var results = new HlcTimestamp[1000];
        Parallel.For(0, results.Length, i => results[i] = clock.Tick(1, Limit));
        Assert.Equal(results.Length, results.Distinct().Count());
        Assert.Equal(new HlcTimestamp(1, 999, "a:0123456789abcdef"), clock.Current);
    }
}
