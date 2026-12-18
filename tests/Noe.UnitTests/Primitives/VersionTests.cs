using System.Text.Json;
using Noe.Primitives;

namespace Noe.UnitTests.Primitives;

public sealed class VersionTests
{
    [Fact]
    public void VersionsIncrementWithoutWrappingOrGoingNegative()
    {
        var term = new AuthorityTerm(99);
        Assert.True(term < term.Next());
        Assert.Equal(new AuthorityTerm(100), term.Next());
        var epoch = new OwnerEpoch(67);
        Assert.True(epoch.Next() > epoch);
        Assert.Equal(new OwnerEpoch(68), epoch.Next());
        Assert.Equal(new JournalGeneration(2), JournalGeneration.New().Next());
        Assert.Throws<ArgumentOutOfRangeException>(() => new AuthorityTerm(-1));
        Assert.Throws<ArgumentOutOfRangeException>(() => new OwnerEpoch(-1));
        Assert.Throws<ArgumentOutOfRangeException>(() => new JournalGeneration(-1));
        Assert.Throws<OverflowException>(() => new AuthorityTerm(long.MaxValue).Next());
        Assert.Throws<OverflowException>(() => new OwnerEpoch(long.MaxValue).Next());
        Assert.Throws<OverflowException>(() => new JournalGeneration(long.MaxValue).Next());
    }

    [Fact]
    public void VersionsAreJsonNumbersWithStrictInvariantParsing()
    {
        Check(AuthorityTerm.New());
        Check(OwnerEpoch.New());
        Check(JournalGeneration.New());
    }

    private static void Check<T>(T one) where T : struct, IComparable<T>, ISpanParsable<T>
    {
        Assert.True(one.CompareTo(default) > 0);
        Assert.False(T.TryParse("1\0", null, out _));
        Assert.Equal(one, T.Parse("1".AsSpan(), null));
        Assert.Equal("1", JsonSerializer.Serialize(one));
        Assert.Equal(one, JsonSerializer.Deserialize<T>("1"));
        Assert.Equal(T.Parse("9223372036854775807", null), JsonSerializer.Deserialize<T>("9223372036854775807"));
        var map = JsonSerializer.Deserialize<Dictionary<T, bool>>("""{"1":true}""");
        Assert.True(map![one]);
        foreach (string invalid in new[] { "-1", "1.0", "9223372036854775808", "\"1\"", "null" })
        {
            Assert.False(T.TryParse(invalid, null, out _));
            Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<T>(invalid));
        }
    }
}
