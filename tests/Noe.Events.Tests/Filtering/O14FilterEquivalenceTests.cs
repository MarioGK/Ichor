using System.Text.Json;
using System.Text.Json.Nodes;
using Json.Pointer;
using Noe.Events.Filtering;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Filtering;

public sealed class O14FilterEquivalenceTests
{
    private static JsonDocument Parse(string json) => JsonDocument.Parse(json);

    [Fact]
    public void Rfc6901_EscapingOrder_Root_EmptyKey_AndTrailingSlash()
    {
        using var doc = Parse("""
            {
              "a/b": "slash",
              "c~d": "tilde",
              "~1": "tilde-one",
              "/0": "slash-zero",
              "~/": "tilde-slash",
              "/~": "slash-tilde",
              "": {
                "": "double-empty"
              },
              "a": {
                "": "trailing-empty"
              }
            }
            """);

        var rules = new[]
        {
            ScalarFilterRule.Exact("/a~1b", "slash"),
            ScalarFilterRule.Exact("/c~0d", "tilde"),
            ScalarFilterRule.Exact("/~01", "tilde-one"),
            ScalarFilterRule.Exact("/~10", "slash-zero"),
            ScalarFilterRule.Exact("/~0~1", "tilde-slash"),
            ScalarFilterRule.Exact("/~1~0", "slash-tilde"),
            ScalarFilterRule.Exact("//", "double-empty"),
            ScalarFilterRule.Exact("/a/", "trailing-empty"),
        };

        var compiled = JsonPointerFilterEngine.Compile("rfc6901-escapes", rules);
        Assert.True(compiled.Matches(doc.RootElement));

        using var rootScalar = Parse("\"hello-root\"");
        var rootRule = JsonPointerFilterEngine.Compile("root-scalar", [ScalarFilterRule.Exact("", "hello-root")]);
        Assert.True(rootRule.Matches(rootScalar.RootElement));

        using var emptyKeyObj = Parse("""{ "": "empty-key-value" }""");
        var emptyKeyRule = JsonPointerFilterEngine.Compile("empty-key", [ScalarFilterRule.Exact("/", "empty-key-value")]);
        Assert.True(emptyKeyRule.Matches(emptyKeyObj.RootElement));
        Assert.False(emptyKeyRule.Matches(rootScalar.RootElement));

        // Root pointer on non-scalar object fails closed even for NotEquals.
        var rootNeq = JsonPointerFilterEngine.Compile("root-neq", [ScalarFilterRule.NotEqual("", "hello")]);
        Assert.False(rootNeq.Matches(doc.RootElement));
    }

    [Theory]
    [InlineData("no-leading-slash")]
    [InlineData("/bad~2escape")]
    [InlineData("/bad~aescape")]
    [InlineData("/trailing~")]
    [InlineData("#/uri/fragment")]
    public void Rfc6901_InvalidPointers_AreRejected(string invalidPointer)
    {
        Assert.Throws<ArgumentException>(() =>
            JsonPointerFilterEngine.Compile("invalid", [ScalarFilterRule.Exact(invalidPointer, "x")]));
    }

    [Fact]
    public void Rfc6901_ArrayIndexRules_AndObjectNumericKeyFallback()
    {
        using var arrayDoc = Parse("""{ "items": ["zero", "one", "two"] }""");

        Assert.True(JsonPointerFilterEngine.Compile("a0", [ScalarFilterRule.Exact("/items/0", "zero")]).Matches(arrayDoc.RootElement));
        Assert.True(JsonPointerFilterEngine.Compile("a2", [ScalarFilterRule.Exact("/items/2", "two")]).Matches(arrayDoc.RootElement));

        // Leading zeros, '-', negative, '+', whitespace, out of range, overflow MUST fail on arrays.
        string[] invalidArrayPointers =
        [
            "/items/00",
            "/items/01",
            "/items/-",
            "/items/-1",
            "/items/+0",
            "/items/ 0",
            "/items/3",
            "/items/99999999999999999999",
        ];

        foreach (var ptr in invalidArrayPointers)
        {
            var compiled = JsonPointerFilterEngine.Compile("bad-idx", [ScalarFilterRule.Exact(ptr, "zero")]);
            Assert.False(compiled.Matches(arrayDoc.RootElement));

            var neq = JsonPointerFilterEngine.Compile("bad-idx-neq", [ScalarFilterRule.NotEqual(ptr, "anything")]);
            Assert.False(neq.Matches(arrayDoc.RootElement));
        }

        // Exact same tokens MUST match object properties when target is a JSON object.
        using var objDoc = Parse("""
            {
              "map": {
                "0": "obj-zero",
                "00": "obj-00",
                "01": "obj-01",
                "-": "obj-dash",
                "-1": "obj-neg1",
                "+0": "obj-plus0",
                "99999999999999999999": "obj-huge"
              },
              "mixed": [
                { "01": "nested-obj-01" }
              ]
            }
            """);

        var objRules = JsonPointerFilterEngine.Compile("obj-numeric-keys", [
            ScalarFilterRule.Exact("/map/0", "obj-zero"),
            ScalarFilterRule.Exact("/map/00", "obj-00"),
            ScalarFilterRule.Exact("/map/01", "obj-01"),
            ScalarFilterRule.Exact("/map/-", "obj-dash"),
            ScalarFilterRule.Exact("/map/-1", "obj-neg1"),
            ScalarFilterRule.Exact("/map/+0", "obj-plus0"),
            ScalarFilterRule.Exact("/map/99999999999999999999", "obj-huge"),
            ScalarFilterRule.Exact("/mixed/0/01", "nested-obj-01"),
        ]);

        Assert.True(objRules.Matches(objDoc.RootElement));
    }

    [Fact]
    public void EscapedJsonPropertyNamesAndStrings_MatchAcrossAllOperators()
    {
        using var doc = Parse("""
            {
              "a\/b": "feat\/o14\u002dtest\nline",
              "caf\u00e9": "caf\u00e9-Latte",
              "x\u0000y": "nul\u0000byte",
              "quote\"key": "hello \"world\"",
              "back\\slash": "dir\\sub\\file.CS",
              "\ud83d\ude00": "\ud83d\ude00rocket\ud83d\ude00"
            }
            """);

        var compiled = JsonPointerFilterEngine.Compile("escaped-all", [
            ScalarFilterRule.Exact("/a~1b", "feat/o14-test\nline"),
            ScalarFilterRule.StartsWith("/a~1b", "feat/o14-test"),
            ScalarFilterRule.EndsWith("/a~1b", "\nline"),
            ScalarFilterRule.In("/a~1b", ["other", "feat/o14-test\nline"]),
            ScalarFilterRule.Exact("/café", "CAFÉ-LATTE", StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.StartsWith("/café", "CAFÉ", StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.EndsWith("/café", "-latte", StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.In("/café", ["mocha", "CAFÉ-LATTE"], StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.Exact("/x\0y", "nul\0byte"),
            ScalarFilterRule.StartsWith("/x\0y", "nul\0"),
            ScalarFilterRule.EndsWith("/x\0y", "\0byte"),
            ScalarFilterRule.Exact("/quote\"key", "hello \"world\""),
            ScalarFilterRule.EndsWith("/back\\slash", "\\file.cs", StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.Exact("/😀", "😀rocket😀"),
            ScalarFilterRule.StartsWith("/😀", "😀rock"),
            ScalarFilterRule.EndsWith("/😀", "ket😀"),
        ]);

        Assert.True(compiled.Matches(doc.RootElement));
    }

    [Fact]
    public void UnicodeAndLargeStringComparisons_MatchSystemStringExactly()
    {
        var longValue = new string('a', 300) + "-suffix";
        var manyValues = Enumerable.Range(0, 20).Select(i => $"val-{i:D2}").Append(longValue).ToArray();

        using var doc = Parse(JsonSerializer.Serialize(new
        {
            kelvin = "\u212A",
            longS = "\u017F",
            dottedI = "\u0130",
            dotlessI = "\u0131",
            accentEnd = "café",
            accentPrefixAsciiEnd = "éa",
            longStr = longValue,
            mediumHit = "VAL-15",
        }));

        // Verify OrdinalIgnoreCase matches .NET string semantics on tricky Unicode code points.
        Assert.Equal(
            string.Equals("\u212A", "k", StringComparison.OrdinalIgnoreCase),
            JsonPointerFilterEngine.Compile("k", [ScalarFilterRule.Exact("/kelvin", "k", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.Equal(
            string.Equals("\u017F", "s", StringComparison.OrdinalIgnoreCase),
            JsonPointerFilterEngine.Compile("s", [ScalarFilterRule.Exact("/longS", "s", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.Equal(
            string.Equals("\u0130", "i", StringComparison.OrdinalIgnoreCase),
            JsonPointerFilterEngine.Compile("di", [ScalarFilterRule.Exact("/dottedI", "i", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.Equal(
            string.Equals("\u0131", "i", StringComparison.OrdinalIgnoreCase),
            JsonPointerFilterEngine.Compile("li", [ScalarFilterRule.Exact("/dotlessI", "i", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));

        Assert.True(JsonPointerFilterEngine.Compile("ae1", [ScalarFilterRule.EndsWith("/accentEnd", "É", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.False(JsonPointerFilterEngine.Compile("ae2", [ScalarFilterRule.EndsWith("/accentEnd", "ab", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.True(JsonPointerFilterEngine.Compile("ae3", [ScalarFilterRule.EndsWith("/accentPrefixAsciiEnd", "A", StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));

        // Large In set (> 8 items) and strings > 256 bytes (exercises fallback paths cleanly).
        Assert.True(JsonPointerFilterEngine.Compile("in-long", [ScalarFilterRule.In("/longStr", manyValues)]).Matches(doc.RootElement));
        Assert.True(JsonPointerFilterEngine.Compile("in-ci-20", [ScalarFilterRule.In("/mediumHit", manyValues, StringComparison.OrdinalIgnoreCase)]).Matches(doc.RootElement));
        Assert.False(JsonPointerFilterEngine.Compile("in-empty", [ScalarFilterRule.In("/mediumHit", Array.Empty<string>())]).Matches(doc.RootElement));

        // Empty prefix/suffix matches any string, rejects missing/non-string.
        Assert.True(JsonPointerFilterEngine.Compile("sw-empty", [ScalarFilterRule.StartsWith("/accentEnd", "")]).Matches(doc.RootElement));
        Assert.True(JsonPointerFilterEngine.Compile("ew-empty", [ScalarFilterRule.EndsWith("/accentEnd", "")]).Matches(doc.RootElement));
        Assert.False(JsonPointerFilterEngine.Compile("sw-missing", [ScalarFilterRule.StartsWith("/missing", "")]).Matches(doc.RootElement));

        // Numbers: int/float/scientific/large double beyond decimal range.
        using var numDoc = Parse("""{ "i": 42, "f": 42.0, "sci": 4.2e1, "negZero": -0.0, "huge": 1e100 }""");
        var numRules = JsonPointerFilterEngine.Compile("nums", [
            ScalarFilterRule.Exact("/i", 42),
            ScalarFilterRule.Exact("/f", 42),
            ScalarFilterRule.Exact("/sci", 42),
            ScalarFilterRule.Exact("/negZero", 0),
            ScalarFilterRule.Exact("/huge", ScalarValue.FromDouble(1e100)),
        ]);
        Assert.True(numRules.Matches(numDoc.RootElement));
    }

    [Fact]
    public void EvaluateAll_Over64UniquePointers_DeepChain_AndSnapshotInvalidation()
    {
        var engine = new JsonPointerFilterEngine();

        // Empty engine returns empty list.
        using var emptyDoc = Parse("""{}""");
        Assert.Empty(engine.EvaluateAll(emptyDoc.RootElement));

        // Build > 64 unique pointer nodes to exercise the ArrayPool cache path, plus a 75-segment deep chain.
        var deepSegments = Enumerable.Range(0, 75).Select(i => $"n{i}").ToArray();
        var deepPointer = "/" + string.Join("/", deepSegments);

        JsonNode deepNode = JsonValue.Create("leaf-ok")!;
        for (var i = deepSegments.Length - 1; i >= 0; i--)
        {
            deepNode = new JsonObject { [deepSegments[i]] = deepNode };
        }

        var rootObj = (JsonObject)deepNode;
        for (var i = 0; i < 80; i++)
        {
            rootObj[$"k{i}"] = i;
        }

        using var bigDoc = JsonDocument.Parse(
            rootObj.ToJsonString(new JsonSerializerOptions { MaxDepth = 128 }),
            new JsonDocumentOptions { MaxDepth = 128 });

        // Register out of sorted order to verify deterministic ordinal ordering.
        engine.Register("z-deep", [ScalarFilterRule.Exact(deepPointer, "leaf-ok")], EventRouteMode.Context);
        for (var i = 79; i >= 0; i--)
        {
            engine.Register($"h-{i:D2}", [ScalarFilterRule.Exact($"/k{i}", i)], EventRouteMode.React);
        }

        var first = engine.EvaluateAll(bigDoc.RootElement);
        Assert.Equal(81, first.Count);
        Assert.Equal("h-00", first[0].HandlerId);
        Assert.Equal("h-79", first[79].HandlerId);
        Assert.Equal("z-deep", first[80].HandlerId);
        Assert.Equal(EventRouteMode.Context, first[80].RouteMode);

        // Replace and unregister invalidate snapshot immediately.
        engine.Register("z-deep", [ScalarFilterRule.Exact(deepPointer, "wrong")], EventRouteMode.Ignore);
        Assert.True(engine.Unregister("h-00"));

        var second = engine.EvaluateAll(bigDoc.RootElement);
        Assert.Equal(79, second.Count);
        Assert.Equal("h-01", second[0].HandlerId);
        Assert.Equal("h-79", second[78].HandlerId);
    }

    [Fact]
    public void ReferenceOracleEquivalence_MatchesJsonPointerNetAcrossMatrix()
    {
        using var doc = Parse("""
            {
              "payload": {
                "action": "opened",
                "draft": false,
                "count": 10.0,
                "empty": "",
                "nil": null,
                "nested": { "a/b": "v~1", "0": "zero-prop" },
                "arr": [ { "x": "first" }, { "x": "second" } ]
              }
            }
            """);

        var testRules = new[]
        {
            ScalarFilterRule.Exact("/payload/action", "opened"),
            ScalarFilterRule.Exact("/payload/action", "closed"),
            ScalarFilterRule.NotEqual("/payload/action", "closed"),
            ScalarFilterRule.NotEqual("/payload/action", "opened"),
            ScalarFilterRule.NotEqual("/payload/nested", "anything"),
            ScalarFilterRule.NotEqual("/payload/missing", "anything"),
            ScalarFilterRule.Exact("/payload/draft", false),
            ScalarFilterRule.Exact("/payload/draft", true),
            ScalarFilterRule.Exact("/payload/count", 10),
            ScalarFilterRule.Exact("/payload/empty", ""),
            ScalarFilterRule.Exact("/payload/nil", ScalarValue.Null),
            ScalarFilterRule.Exact("/payload/missing", ScalarValue.Null),
            ScalarFilterRule.Exact("/payload/nested/a~1b", "v~1"),
            ScalarFilterRule.Exact("/payload/nested/0", "zero-prop"),
            ScalarFilterRule.Exact("/payload/arr/1/x", "second"),
            ScalarFilterRule.Exact("/payload/arr/01/x", "second"),
            ScalarFilterRule.Exact("/payload/arr/-/x", "second"),
            ScalarFilterRule.In("/payload/action", ["opened", "reopened"]),
            ScalarFilterRule.In("/payload/action", ["OPENED"], StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.StartsWith("/payload/action", "open"),
            ScalarFilterRule.EndsWith("/payload/action", "ED", StringComparison.OrdinalIgnoreCase),
        };

        foreach (var rule in testRules)
        {
            var compiled = JsonPointerFilterEngine.Compile("oracle", [rule]);
            var actual = compiled.Matches(doc.RootElement);
            var expected = ReferenceEvaluate(rule, doc.RootElement);
            Assert.Equal(expected, actual);
        }
    }

    [Fact]
    public async Task NoeEventRuntime_ContextJsonAndManifestDigest_PreserveExactSemantics()
    {
        const string source = """
            import { on, bot } from "@noe/events";

            export const meta = {
              zField: "last",
              aField: 123,
              name: "o14-ctx-test",
              version: 2,
              capabilities: ["bot.postSummary"]
            };

            on("test.evt", { routing: "react", filter: { "/payload/ok": true } }, async (ctx) => {
              await bot.postSummary({
                stepKey: "echo",
                eventId: ctx.event.id,
                eventType: ctx.event.type,
                occurredAtMs: ctx.event.occurredAtMs,
                html: ctx.event.payload.html,
                unicode: ctx.event.payload.unicode,
                nested: ctx.event.payload.nested.value,
                runId: ctx.run.handlerRunId,
                attempt: ctx.run.attempt
              });
            });
            """;

        var script = EventScriptCompiler.Compile(source);
        var store = new InMemoryCallStore();
        var ledger = new DurableCallLedger(store);
        var captured = new List<HostCall>();
        var bridge = new CaptureBridge(captured);
        var runtime = new NoeEventRuntime(bridge, ledger);

        var payload = new JsonObject
        {
            ["ok"] = true,
            ["html"] = "<script>alert(\"x&y\")</script>",
            ["unicode"] = "café 😀 \u0000 \\slash",
            ["nested"] = new JsonObject { ["value"] = 42.5 },
        };
        var payloadBefore = payload.ToJsonString();

        var result = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = "o14-ctx-run-1",
            HandlerIndex = 0,
            Event = new EventEnvelope("evt-99", "test.evt", 1_700_000_000_000L, payload),
            Attempt = 1,
        });

        Assert.Equal(HandlerRunStatus.Completed, result.Status);
        Assert.Equal(payloadBefore, payload.ToJsonString());

        var call = Assert.Single(captured);
        Assert.Equal("evt-99", call.Arguments["eventId"]!.GetValue<string>());
        Assert.Equal("test.evt", call.Arguments["eventType"]!.GetValue<string>());
        Assert.Equal(1_700_000_000_000L, call.Arguments["occurredAtMs"]!.GetValue<long>());
        Assert.Equal("<script>alert(\"x&y\")</script>", call.Arguments["html"]!.GetValue<string>());
        Assert.Equal("café 😀 \u0000 \\slash", call.Arguments["unicode"]!.GetValue<string>());
        Assert.Equal(42.5, call.Arguments["nested"]!.GetValue<double>());
        Assert.Equal("o14-ctx-run-1", call.Arguments["runId"]!.GetValue<string>());
        Assert.Equal(1, call.Arguments["attempt"]!.GetValue<int>());

        // Verify manifest digest matches Hashing.Sha256Hex(Hashing.CanonicalJson(script.Meta.Raw)).
        var expectedDigest1 = Hashing.Sha256Hex(Hashing.CanonicalJson(script.Meta.Raw));
        var pinned1 = await store.GetOrPinRunAsync(new PinnedRunVersion("o14-ctx-run-1", "unused", null, null, null), CancellationToken.None);
        Assert.Equal(expectedDigest1, pinned1.ManifestDigest);

        // Verify mutating script.Meta.Raw is never masked by an unsafe stale cache.
        script.Meta.Raw["mutated"] = "yes";
        var expectedDigest2 = Hashing.Sha256Hex(Hashing.CanonicalJson(script.Meta.Raw));
        Assert.NotEqual(expectedDigest1, expectedDigest2);

        var result2 = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = "o14-ctx-run-2",
            HandlerIndex = 0,
            Event = new EventEnvelope("evt-100", "test.evt", 1_700_000_000_000L, payload),
            Attempt = 1,
        });
        Assert.Equal(HandlerRunStatus.Completed, result2.Status);
        var pinned2 = await store.GetOrPinRunAsync(new PinnedRunVersion("o14-ctx-run-2", "unused", null, null, null), CancellationToken.None);
        Assert.Equal(expectedDigest2, pinned2.ManifestDigest);

        // Verify out-of-range and mismatched HandlerIndex still fail with ArgumentException.
        var badIndex = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = "o14-ctx-run-3",
            HandlerIndex = 5,
            Event = new EventEnvelope("evt-101", "test.evt", 1_700_000_000_000L, payload),
            Attempt = 1,
        });
        Assert.Equal(HandlerRunStatus.Failed, badIndex.Status);
        Assert.IsType<ArgumentException>(badIndex.Error);

        var wrongType = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = "o14-ctx-run-4",
            HandlerIndex = 0,
            Event = new EventEnvelope("evt-102", "other.evt", 1_700_000_000_000L, payload),
            Attempt = 1,
        });
        Assert.Equal(HandlerRunStatus.Failed, wrongType.Status);
        Assert.IsType<ArgumentException>(wrongType.Error);
    }

    private static bool ReferenceEvaluate(ScalarFilterRule rule, JsonElement document)
    {
        var pointer = JsonPointer.Parse(rule.Pointer);
        var evaluated = pointer.Evaluate(document);
        if (evaluated is not { } target)
        {
            return false;
        }

        if (target.ValueKind is not (JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null))
        {
            return false;
        }

        static bool ScalarMatches(ScalarValue value, JsonElement el, StringComparison cmp) => value.Kind switch
        {
            ScalarKind.Null => el.ValueKind == JsonValueKind.Null,
            ScalarKind.Boolean => (value.BoolValue && el.ValueKind == JsonValueKind.True)
                                  || (!value.BoolValue && el.ValueKind == JsonValueKind.False),
            ScalarKind.String => el.ValueKind == JsonValueKind.String && string.Equals(el.GetString(), value.StringValue, cmp),
            ScalarKind.Number => el.ValueKind == JsonValueKind.Number
                                 && ((value.DecimalValue.HasValue && el.TryGetDecimal(out var d) && d == value.DecimalValue.Value)
                                     || (el.TryGetDouble(out var dbl) && double.IsFinite(dbl) && dbl == value.DoubleValue)),
            _ => false,
        };

        return rule.Operator switch
        {
            ScalarFilterOperator.Equals => ScalarMatches(rule.Value, target, rule.StringComparison),
            ScalarFilterOperator.NotEquals => !ScalarMatches(rule.Value, target, rule.StringComparison),
            ScalarFilterOperator.In => target.ValueKind == JsonValueKind.String
                                       && rule.InValues.Any(v => string.Equals(v, target.GetString(), rule.StringComparison)),
            ScalarFilterOperator.StartsWith => target.ValueKind == JsonValueKind.String
                                               && target.GetString()!.StartsWith(rule.Value.StringValue!, rule.StringComparison),
            ScalarFilterOperator.EndsWith => target.ValueKind == JsonValueKind.String
                                             && target.GetString()!.EndsWith(rule.Value.StringValue!, rule.StringComparison),
            _ => false,
        };
    }

    [Fact]
    public void DuplicateKeys_LoneSurrogatePointer_AndInvalidUtf8Bytes_MatchContract()
    {
        // M1: last-wins matches JS JSON.parse and ExecutionModels debugger Actual agrees with Matched.
        using (var dupDoc = JsonDocument.Parse("{\"a\":\"first\",\"a\":\"last\"}"u8.ToArray()))
        {
            var lastRule = ScalarFilterRule.Exact("/a", "last");
            var firstRule = ScalarFilterRule.Exact("/a", "first");
            var compiledLast = JsonPointerFilterEngine.Compile("h-last", [lastRule]);
            var compiledFirst = JsonPointerFilterEngine.Compile("h-first", [firstRule]);
            Assert.True(compiledLast.Matches(dupDoc.RootElement));
            Assert.False(compiledFirst.Matches(dupDoc.RootElement));
        }

        // L2: pointer containing a lone UTF-16 surrogate returns false rather than throwing.
        using (var doc = JsonDocument.Parse("{\"a\":\"ok\"}"u8.ToArray()))
        {
            var compiled = JsonPointerFilterEngine.Compile("h-surr", [ScalarFilterRule.Exact("/\uD800", "ok")]);
            Assert.False(compiled.Matches(doc.RootElement));
        }

        // L3: invalid raw UTF-8 string bytes throw instead of silently passing NotEqual/EndsWith/In/OrdinalIgnoreCase.
        byte[] invalid = [.. "{\"a\":\""u8, 0xFF, .. "x\"}"u8];
        using var badDoc = JsonDocument.Parse(invalid);
        Assert.ThrowsAny<InvalidOperationException>(() =>
            JsonPointerFilterEngine.Compile("h-ne", [ScalarFilterRule.NotEqual("/a", "zz")]).Matches(badDoc.RootElement));
        Assert.ThrowsAny<InvalidOperationException>(() =>
            JsonPointerFilterEngine.Compile("h-ew", [ScalarFilterRule.EndsWith("/a", "x")]).Matches(badDoc.RootElement));
        Assert.ThrowsAny<InvalidOperationException>(() =>
            JsonPointerFilterEngine.Compile("h-in", [ScalarFilterRule.In("/a", ["\uFFFDx"], StringComparison.OrdinalIgnoreCase)]).Matches(badDoc.RootElement));
        Assert.ThrowsAny<InvalidOperationException>(() =>
            JsonPointerFilterEngine.Compile("h-ic", [ScalarFilterRule.Exact("/a", "\uFFFDx", StringComparison.OrdinalIgnoreCase)]).Matches(badDoc.RootElement));
    }

    private sealed class CaptureBridge(List<HostCall> calls) : IEventHostBridge
    {
        public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
        {
            calls.Add(call);
            return ValueTask.FromResult<JsonNode?>(new JsonObject { ["ok"] = true });
        }
    }
}
