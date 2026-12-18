using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Primitives;

public sealed class ConventionTests
{
    [Fact]
    public void CanonicalArgumentsPreserveArrayOrderAndSortDecodedNamesRecursively()
    {
        const string json = """{ "z": [ {"b":true, "a":null}, 2.00, 1 ], "\u0041": "\u0061", "a":{} }""";
        const string expected = """{"A":"a","a":{},"z":[{"a":null,"b":true},2,1]}""";
        Assert.Equal(expected, NoeJsonConventions.Canonicalize(json));
        Assert.Equal(expected, NoeJsonConventions.Canonicalize(JsonNode.Parse(json)));
        Assert.Equal(expected, NoeJsonConventions.Canonicalize(expected));
        Assert.Equal("null", NoeJsonConventions.Canonicalize((JsonNode?)null));
        Assert.Equal(Sha256Digest.Compute(expected), Sha256Digest.Compute(NoeJsonConventions.Canonicalize(json)));
        Assert.NotEqual(expected, NoeJsonConventions.Canonicalize(expected.Replace("2,1", "1,2")));
    }

    [Theory]
    [InlineData("-0.000e-10", "0")]
    [InlineData("1.23000e+002", "123")]
    [InlineData("0.0000010", "0.000001")]
    [InlineData("-0.000000123", "-1.23e-7")]
    [InlineData("1.0E999", "1e999")]
    [InlineData("1000000000000000000000", "1e21")]
    [InlineData("9007199254740993.0", "9007199254740993")]
    [InlineData("0.1234567890123456789012345678901", "0.1234567890123456789012345678901")]
    public void NormalizationRetainsExactDecimalPrecision(string input, string canonical)
    {
        Assert.Equal(canonical, NoeJsonConventions.Canonicalize(input));
        Assert.Equal(canonical, NoeJsonConventions.Canonicalize(canonical));
    }

    [Theory]
    [InlineData("""{"a":1,"a":2}""")]
    [InlineData("""[{"a":1,"\u0061":2}]""")]
    [InlineData("[1,]")]
    [InlineData("NaN")]
    [InlineData("10e2147483647")]
    public void AmbiguousOrMalformedJsonHasNoDigest(string input) =>
        Assert.ThrowsAny<JsonException>(() => NoeJsonConventions.Canonicalize(input));

    [Fact]
    public void ProtocolUsesCamelCaseAndStableUtcFormatting()
    {
        var options = NoeJsonConventions.Options;
        Assert.True(options.IsReadOnly);
        Assert.Equal(1, NoeJsonConventions.ProtocolVersion);
        var error = new NoeError(NoeErrorCode.ClockSkewQuarantined, "ahead");
        string json = JsonSerializer.Serialize(error, options);
        Assert.Equal("""{"code":"clockSkewQuarantined","message":"ahead"}""", json);
        Assert.Equal(error, JsonSerializer.Deserialize<NoeError>(json, options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<WorkspaceRole>("0", options));
        Assert.Throws<JsonException>(() => JsonSerializer.Serialize((WorkspaceRole)42, options));
        var date = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.FromHours(3)).AddTicks(1);
        Assert.Equal("2025-12-31T21:00:00.0000001Z", NoeJsonConventions.UtcIso8601(date));
        Assert.Equal(NoeJsonConventions.UtcIso8601(date), NoeJsonConventions.UtcIso8601(date.UtcDateTime));
        Assert.Throws<ArgumentException>(() => NoeJsonConventions.UtcIso8601(date.DateTime));
    }

    [Fact]
    public void ResultsDistinguishSuccessWithDefaultValueFromFailure()
    {
        var success = NoeResult<int>.Success(0);
        Assert.True(success.IsSuccess);
        Assert.Null(success.Error);
        Assert.Equal(0, success.Value);
        Assert.Null(NoeResult<string?>.Success(null).Value);

        var failed = NoeResult<int>.Failure(NoeErrorCode.StaleTerm, "stale");
        Assert.False(failed.IsSuccess);
        Assert.Equal(new NoeError(NoeErrorCode.StaleTerm, "stale"), failed.Error);
        Assert.Throws<InvalidOperationException>(() => failed.Value);
        Assert.Throws<ArgumentNullException>(() => NoeResult<int>.Failure(null!));
    }
}
