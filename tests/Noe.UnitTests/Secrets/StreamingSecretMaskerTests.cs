using Noe.Secrets.Masking;

namespace Noe.UnitTests.Secrets;

public class StreamingSecretMaskerTests
{
    [Fact]
    public void SplitTokenNeverAppearsInAnyChunk()
    {
        var masker = new StreamingSecretMasker(["sk_live_abc123"]);
        Assert.Empty(masker.ProcessChunk("sk_li"));
        Assert.Empty(masker.ProcessChunk(""));
        Assert.Equal("***", masker.ProcessChunk("ve_abc123"));
        Assert.Empty(masker.Flush());
        Assert.Empty(masker.Flush());
    }

    [Theory]
    [InlineData("xsk_live_abc123!", "x***!")]
    [InlineData("sk_live sk_live_abc123", "*** ***")]
    [InlineData("abcdabcd", "******")]
    [InlineData("xxabcdefgh!", "xx***!")]
    [InlineData("abc abcD ABCD", "abc abcD ABCD")]
    [InlineData("🔑abcd🔑", "🔑***🔑")]
    [InlineData("sk_li", "sk_li")]
    [InlineData("abcde", "***e")]
    public void LongestAndOverlappingMatchesSurviveEverySplitAndSingleCharacterChunks(
        string input, string expected)
    {
        string[] secrets = ["abc", "abcd", "sk_live", "cdefgh", "sk_live_abc123", "abcd"];
        for (var i = 0; i <= input.Length; i++)
        {
            var masker = new StreamingSecretMasker(secrets);
            var output = masker.ProcessChunk(input.AsSpan(0, i)) + masker.ProcessChunk(input.AsSpan(i)) + masker.Flush();
            Assert.Equal(expected, output);
        }

        var streaming = new StreamingSecretMasker(secrets);
        var characters = string.Concat(input.Select(c => streaming.ProcessChunk(c.ToString())));
        Assert.Equal(expected, characters + streaming.Flush());
    }

    [Fact]
    public void DelaysOnlyTheNecessaryWindowAndFlushesTheTailOnce()
    {
        var masker = new StreamingSecretMasker(["abcd"]);
        Assert.Equal("012", masker.ProcessChunk("012345"));
        Assert.Equal("345", masker.Flush());
        Assert.Empty(masker.Flush());
        Assert.Equal("***", masker.ProcessChunk("abcd"));
        Assert.Empty(masker.Flush());
    }

    [Fact]
    public void NoEligibleSecretsPassThroughWithoutDelay()
    {
        var masker = new StreamingSecretMasker(["", "abc"]);
        Assert.Equal("abc", masker.ProcessChunk("abc"));
        Assert.Empty(masker.Flush());
    }
}
