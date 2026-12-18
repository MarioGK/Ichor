using System.Text.Json;
using Noe.Events.Filtering;

namespace Noe.Events.Tests.Filtering;

public sealed class JsonPointerFilterEngineTests
{
    private static JsonDocument ParseJson(string json) => JsonDocument.Parse(json);

    [Fact]
    public void ExactEquality_MatchesAllScalarTypes()
    {
        var engine = new JsonPointerFilterEngine();
        engine.Register("pr-handler", [
            ScalarFilterRule.Exact("/payload/baseRef", "main"),
            ScalarFilterRule.Exact("/payload/draft", false),
            ScalarFilterRule.Exact("/payload/merged", true),
            ScalarFilterRule.Exact("/payload/prNumber", 42),
            ScalarFilterRule.Exact("/payload/score", 99.5m),
            ScalarFilterRule.Exact("/payload/milestone", ScalarValue.Null),
        ]);

        using var matching = ParseJson("""
            {
              "payload": {
                "baseRef": "main",
                "draft": false,
                "merged": true,
                "prNumber": 42.0,
                "score": 99.50,
                "milestone": null
              }
            }
            """);

        Assert.True(engine.Matches("pr-handler", matching.RootElement));
    }

    [Fact]
    public void DefaultStructOperator_IsExactEquality()
    {
        var rule = new ScalarFilterRule("/payload/draft", ScalarValue.FromBoolean(false));
        Assert.Equal(ScalarFilterOperator.Equals, rule.Operator);
        Assert.Equal(StringComparison.Ordinal, rule.StringComparison);

        var compiled = JsonPointerFilterEngine.Compile("default-op", [rule]);

        using var matching = ParseJson("""{ "payload": { "draft": false } }""");
        using var nonMatching = ParseJson("""{ "payload": { "draft": true } }""");

        Assert.True(compiled.Matches(matching.RootElement));
        Assert.False(compiled.Matches(nonMatching.RootElement));
    }

    [Fact]
    public void ExactEquality_FailsOnTypeMismatchOrNonScalar()
    {
        var compiled = JsonPointerFilterEngine.Compile("strict-types", [
            ScalarFilterRule.Exact("/payload/count", 42),
        ]);

        using var stringNumber = ParseJson("""{ "payload": { "count": "42" } }""");
        using var objectVal = ParseJson("""{ "payload": { "count": { "v": 42 } } }""");
        using var arrayVal = ParseJson("""{ "payload": { "count": [42] } }""");

        Assert.False(compiled.Matches(stringNumber.RootElement));
        Assert.False(compiled.Matches(objectVal.RootElement));
        Assert.False(compiled.Matches(arrayVal.RootElement));
    }

    [Fact]
    public void MissingPaths_AlwaysEvaluateToFalse_ForAllOperators()
    {
        using var emptyDoc = ParseJson("""{ "payload": {} }""");

        var rules = new[]
        {
            ScalarFilterRule.Exact("/payload/missing", ScalarValue.Null),
            ScalarFilterRule.NotEqual("/payload/missing", "main"),
            ScalarFilterRule.In("/payload/missing", ["a", "b"]),
            ScalarFilterRule.StartsWith("/payload/missing", "feat/"),
            ScalarFilterRule.EndsWith("/payload/missing", ".cs"),
        };

        foreach (var rule in rules)
        {
            var compiled = JsonPointerFilterEngine.Compile($"missing-{rule.Operator}", [rule]);
            Assert.False(compiled.Matches(emptyDoc.RootElement));
        }
    }

    [Fact]
    public void NotEqualsOperator_MatchesDifferentScalarAndRejectsSameOrNonScalar()
    {
        var compiled = JsonPointerFilterEngine.Compile("neq-handler", [
            ScalarFilterRule.NotEqual("/payload/branch", "main"),
        ]);

        using var featureBranch = ParseJson("""{ "payload": { "branch": "feat/filters" } }""");
        using var mainBranch = ParseJson("""{ "payload": { "branch": "main" } }""");
        using var nullBranch = ParseJson("""{ "payload": { "branch": null } }""");
        using var objectBranch = ParseJson("""{ "payload": { "branch": { "name": "feat" } } }""");

        Assert.True(compiled.Matches(featureBranch.RootElement));
        Assert.False(compiled.Matches(mainBranch.RootElement));
        Assert.True(compiled.Matches(nullBranch.RootElement));
        Assert.False(compiled.Matches(objectBranch.RootElement));
    }

    [Fact]
    public void InOperator_MatchesStringArrayAndRejectsNonString()
    {
        var compiled = JsonPointerFilterEngine.Compile("in-handler", [
            ScalarFilterRule.In("/payload/action", ["opened", "synchronize", "reopened"]),
        ]);

        using var opened = ParseJson("""{ "payload": { "action": "opened" } }""");
        using var closed = ParseJson("""{ "payload": { "action": "closed" } }""");
        using var upperCase = ParseJson("""{ "payload": { "action": "OPENED" } }""");
        using var numericAction = ParseJson("""{ "payload": { "action": 1 } }""");

        Assert.True(compiled.Matches(opened.RootElement));
        Assert.False(compiled.Matches(closed.RootElement));
        Assert.False(compiled.Matches(upperCase.RootElement));
        Assert.False(compiled.Matches(numericAction.RootElement));
    }

    [Fact]
    public void StartsWithAndEndsWithOperators_WorkWithExplicitOptIn()
    {
        var compiled = JsonPointerFilterEngine.Compile("prefix-suffix", [
            ScalarFilterRule.StartsWith("/payload/ref", "refs/heads/release/"),
            ScalarFilterRule.EndsWith("/payload/file", ".csproj", StringComparison.OrdinalIgnoreCase),
        ]);

        using var matching = ParseJson("""
            {
              "payload": {
                "ref": "refs/heads/release/v2",
                "file": "src/Noe.Events/Noe.Events.CSPROJ"
              }
            }
            """);

        using var wrongPrefix = ParseJson("""
            {
              "payload": {
                "ref": "refs/tags/v2",
                "file": "src/Noe.Events/Noe.Events.csproj"
              }
            }
            """);

        using var nonString = ParseJson("""
            {
              "payload": {
                "ref": 123,
                "file": "src/Noe.Events/Noe.Events.csproj"
              }
            }
            """);

        Assert.True(compiled.Matches(matching.RootElement));
        Assert.False(compiled.Matches(wrongPrefix.RootElement));
        Assert.False(compiled.Matches(nonString.RootElement));
    }

    [Fact]
    public void AllMustMatchSemantics_FailsIfAnySingleRuleFails()
    {
        var compiled = JsonPointerFilterEngine.Compile("and-handler", [
            ScalarFilterRule.Exact("/payload/baseRef", "main"),
            ScalarFilterRule.Exact("/payload/draft", false),
            ScalarFilterRule.StartsWith("/payload/headRef", "feat/"),
        ]);

        using var allMatch = ParseJson("""{ "payload": { "baseRef": "main", "draft": false, "headRef": "feat/v01" } }""");
        using var oneMismatch = ParseJson("""{ "payload": { "baseRef": "main", "draft": true, "headRef": "feat/v01" } }""");

        Assert.True(compiled.Matches(allMatch.RootElement));
        Assert.False(compiled.Matches(oneMismatch.RootElement));
    }

    [Fact]
    public void MaxFiltersLimit_Allows128AndRejects129OnRegistration()
    {
        var engine = new JsonPointerFilterEngine();

        var rules128 = Enumerable.Range(0, JsonPointerFilterEngine.MaxFiltersPerHandler)
            .Select(i => ScalarFilterRule.Exact($"/k{i}", i))
            .ToArray();

        var compiled = engine.Register("max-128", rules128);
        Assert.Equal(128, compiled.Count);

        var matchingJson = "{" + string.Join(",", Enumerable.Range(0, 128).Select(i => $"\"k{i}\":{i}")) + "}";
        using var doc = ParseJson(matchingJson);
        Assert.True(engine.Matches("max-128", doc.RootElement));

        var rules129 = Enumerable.Range(0, JsonPointerFilterEngine.MaxFiltersPerHandler + 1)
            .Select(i => ScalarFilterRule.Exact($"/k{i}", i))
            .ToArray();

        Assert.Throws<ArgumentOutOfRangeException>(() => engine.Register("too-many", rules129));
        Assert.False(engine.TryGetCompiled("too-many", out _));
    }

    [Fact]
    public void InvalidJsonPointer_RejectedOnRegistration()
    {
        var engine = new JsonPointerFilterEngine();

        Assert.Throws<ArgumentException>(() =>
            engine.Register("bad-ptr-1", [ScalarFilterRule.Exact("payload/draft", false)]));

        Assert.Throws<ArgumentException>(() =>
            engine.Register("bad-ptr-2", [ScalarFilterRule.Exact("/bad~2escape", "x")]));
    }

    [Fact]
    public void Rfc6901EscapingAndArrayIndex_PreCompiledPointersEvaluateCorrectly()
    {
        var compiled = JsonPointerFilterEngine.Compile("rfc6901", [
            ScalarFilterRule.Exact("/a~1b/c~0d", "escaped"),
            ScalarFilterRule.Exact("/labels/1/name", "security"),
        ]);

        using var doc = ParseJson("""
            {
              "a/b": { "c~d": "escaped" },
              "labels": [
                { "name": "bug" },
                { "name": "security" }
              ]
            }
            """);

        Assert.True(compiled.Matches(doc.RootElement));
    }

    [Fact]
    public void CompileFromJsonObject_ParsesExactAndOperatorSyntax_AndEnforces128Cap()
    {
        var engine = new JsonPointerFilterEngine();

        using var filterSpec = ParseJson("""
            {
              "/payload/draft": false,
              "/payload/baseRef": "main",
              "/payload/author": { "neq": "spam-bot" },
              "/payload/action": { "in": ["opened", "ready_for_review"] },
              "/payload/headRef": { "startsWith": "feat/" },
              "/payload/file": { "endsWith": ".ts" }
            }
            """);

        engine.RegisterFromJsonObject("json-spec", filterSpec.RootElement, EventRouteMode.Context);

        using var matching = ParseJson("""
            {
              "payload": {
                "draft": false,
                "baseRef": "main",
                "author": "alice",
                "action": "ready_for_review",
                "headRef": "feat/events",
                "file": "default-pr-flow.ts"
              }
            }
            """);

        var results = engine.EvaluateAll(matching.RootElement);
        var match = Assert.Single(results);
        Assert.Equal("json-spec", match.HandlerId);
        Assert.Equal(EventRouteMode.Context, match.RouteMode);

        var overLimitJson = "{" + string.Join(",", Enumerable.Range(0, 129).Select(i => $"\"/f{i}\":true")) + "}";
        using var overLimitDoc = ParseJson(overLimitJson);
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            engine.RegisterFromJsonObject("over-limit", overLimitDoc.RootElement));
    }
}
