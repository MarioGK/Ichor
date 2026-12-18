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
        // The carry window spans the longest encoded form, so the mask may arrive with the flush.
        var rest = masker.ProcessChunk("ve_abc123");
        Assert.DoesNotContain("ve_abc", rest, StringComparison.Ordinal);
        Assert.Equal("***", rest + masker.Flush());
        Assert.Empty(masker.Flush());
    }

    [Theory]
    [InlineData("json")]
    [InlineData("json-relaxed")]
    [InlineData("base64")]
    [InlineData("base64-unpadded")]
    [InlineData("base64url")]
    [InlineData("url")]
    [InlineData("form-url")]
    public void EncodedFormsOfASecretAreMasked(string form)
    {
        const string secret = "s3cr\"t/+=?&é<x>value";
        var bytes = System.Text.Encoding.UTF8.GetBytes(secret);
        var encoded = form switch
        {
            "json" => System.Text.Json.JsonEncodedText.Encode(secret).Value,
            "json-relaxed" => System.Text.Json.JsonEncodedText.Encode(secret,
                System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping).Value,
            "base64" => Convert.ToBase64String(bytes),
            "base64-unpadded" => Convert.ToBase64String(bytes).TrimEnd('='),
            "base64url" => System.Buffers.Text.Base64Url.EncodeToString(bytes),
            "url" => Uri.EscapeDataString(secret),
            "form-url" => System.Net.WebUtility.UrlEncode(secret),
            _ => throw new ArgumentOutOfRangeException(nameof(form)),
        };
        Assert.NotEqual(secret, encoded);

        var masker = new StreamingSecretMasker([secret]);
        var output = string.Concat($"before {encoded} after".Select(c => masker.ProcessChunk(c.ToString()))) + masker.Flush();

        Assert.Equal("before *** after", output);
    }

    [Theory]
    [InlineData("tok%2fa%2bb%3cc")]
    [InlineData("tok%2Fa%2Bb%3Cc")]
    [InlineData("tok\\/a+b<c")]
    [InlineData("tok/a+b\\u003cc")]
    [InlineData("tok/a+b\\u003Cc")]
    [InlineData("tok\\/a+b\\u003cc")]
    [InlineData("tok/a\\u002bb\\u003cc")]
    [InlineData("tok\\/a\\u002Bb\\u003Cc")]
    public void RRet15aM4_LowercaseHexAndEscapedSlashFormsAreMasked(string encoded)
    {
        const string secret = "tok/a+b<c";
        var masker = new StreamingSecretMasker([secret]);
        var output = string.Concat($"[{encoded}]".Select(c => masker.ProcessChunk(c.ToString()))) + masker.Flush();

        Assert.Equal("[***]", output);
    }

    [Fact]
    public void RRet15aM4_LowercasingTouchesOnlyEscapeDigits()
    {
        // An escaped backslash followed by literal "u00AB" text is not a unicode escape and must keep its case.
        var forms = StreamingSecretMasker.WithEncodedForms("A\\u00ABz%2Fq");
        Assert.Contains("A\\\\u00ABz%2Fq", forms);
        Assert.DoesNotContain("A\\\\u00abz%2Fq", forms);
        Assert.Contains("A%5Cu00ABz%252Fq", forms);
        // Only the digits of each %XX escape change case: the literal "2Fq" after "%25" stays as written.
        Assert.Contains("A%5cu00ABz%252Fq", forms);
        Assert.DoesNotContain("A%5cu00ABz%252fq", forms);
    }

    [Fact]
    public void ShortSecretsGetNoEncodedForms()
    {
        Assert.Equal(["abcde"], StreamingSecretMasker.WithEncodedForms("abcde"));
        var masker = new StreamingSecretMasker(["abcde"]);
        var base64 = Convert.ToBase64String("abcde"u8.ToArray());
        Assert.Equal(base64, masker.ProcessChunk(base64) + masker.Flush());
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
