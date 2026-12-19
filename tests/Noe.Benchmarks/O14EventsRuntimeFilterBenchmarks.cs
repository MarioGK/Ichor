using System.Text.Json;
using System.Text.Json.Nodes;
using BenchmarkDotNet.Attributes;
using Noe.Events.Filtering;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O14EventsRuntimeFilterBenchmarks
{
    private JsonDocument _eventDoc = null!;
    private JsonPointerFilterEngine _filterEngine = null!;
    private CompiledFilterSet _singleHandlerMatch = null!;
    private CompiledFilterSet _singleHandlerMiss = null!;

    private CompiledEventScript _compiledScript = null!;
    private NoeEventRuntime _runtime = null!;
    private EventEnvelope _largeEnvelope = null!;
    private long _runSequence;

    private string _cleanPrBody4KiB = null!;

    [GlobalSetup]
    public void Setup()
    {
        var eventJson = BuildRealisticEventJson();
        _eventDoc = JsonDocument.Parse(eventJson);

        _filterEngine = new JsonPointerFilterEngine();
        for (var i = 0; i < 32; i++)
        {
            var matchesThisEvent = (i % 4) == 0;
            var rules = new List<ScalarFilterRule>
            {
                ScalarFilterRule.Exact("/payload/action", matchesThisEvent ? "synchronize" : (i % 2 == 0 ? "opened" : "synchronize")),
                ScalarFilterRule.Exact("/payload/draft", false),
                ScalarFilterRule.Exact("/payload/pull_request/base/ref", matchesThisEvent ? "main" : $"release/v{i}"),
                ScalarFilterRule.NotEqual("/payload/sender/login", "dependabot[bot]"),
                ScalarFilterRule.In("/payload/action", ["opened", "synchronize", "reopened", "ready_for_review"]),
                ScalarFilterRule.StartsWith("/payload/pull_request/head/ref", "feat/"),
                ScalarFilterRule.EndsWith("/payload/pull_request/changed_file", ".CSPROJ", StringComparison.OrdinalIgnoreCase),
                ScalarFilterRule.Exact("/payload/pull_request/labels/1/name", "security"),
                ScalarFilterRule.Exact("/payload/annotations/app~1tier", "control-plane"),
                ScalarFilterRule.Exact("/payload/pull_request/number", 4217),
            };

            _filterEngine.Register(
                $"handler-{i:D2}",
                rules,
                (i % 3) switch
                {
                    0 => EventRouteMode.React,
                    1 => EventRouteMode.Context,
                    _ => EventRouteMode.Ignore,
                });
        }

        _singleHandlerMatch = JsonPointerFilterEngine.Compile("single-match", [
            ScalarFilterRule.Exact("/payload/action", "synchronize"),
            ScalarFilterRule.Exact("/payload/draft", false),
            ScalarFilterRule.Exact("/payload/pull_request/number", 4217),
            ScalarFilterRule.Exact("/payload/pull_request/score", 99.5m),
            ScalarFilterRule.NotEqual("/payload/sender/login", "spam-bot"),
            ScalarFilterRule.In("/payload/action", ["opened", "synchronize", "reopened"]),
            ScalarFilterRule.StartsWith("/payload/pull_request/head/ref", "feat/"),
            ScalarFilterRule.EndsWith("/payload/pull_request/changed_file", ".csproj", StringComparison.OrdinalIgnoreCase),
            ScalarFilterRule.Exact("/payload/pull_request/labels/1/name", "security"),
            ScalarFilterRule.Exact("/payload/annotations/app~1tier", "control-plane"),
        ]);

        _singleHandlerMiss = JsonPointerFilterEngine.Compile("single-miss", [
            ScalarFilterRule.Exact("/payload/action", "closed"),
            ScalarFilterRule.Exact("/payload/draft", false),
            ScalarFilterRule.Exact("/payload/pull_request/base/ref", "main"),
        ]);

        const string scriptSource = """
            import { on } from "@noe/events";

            export const meta = {
              name: "o14-bench-handler",
              version: 3,
              description: "Benchmark handler with multiple registrations and metadata fields",
              capabilities: ["bot.postSummary", "ci.readStatus", "pr.comment"],
              tags: ["perf", "events", "o14"]
            };

            on("github.pr.opened", { routing: "react", filter: { "/payload/draft": false, "/payload/baseRef": "main" } }, async (ctx) => {
              return ctx.event.id;
            });

            on("github.pr.synchronize", { routing: "react", filter: { "/payload/draft": false, "/payload/action": { "in": ["opened", "synchronize"] } } }, async (ctx) => {
              return ctx.event.payload.pull_request.number;
            });

            on("github.pr.closed", { routing: "ignore", filter: { "/payload/merged": true } }, async (ctx) => {
              return ctx.run.handlerRunId;
            });
            """;

        _compiledScript = EventScriptCompiler.Compile(scriptSource);
        var ledger = new DurableCallLedger(new InMemoryCallStore());
        _runtime = new NoeEventRuntime(new NoOpBridge(), ledger);

        var payloadObj = JsonNode.Parse(BuildLargePayloadJson())!.AsObject();
        _largeEnvelope = new EventEnvelope(
            Id: "evt-o14-4217",
            Type: "github.pr.synchronize",
            OccurredAtMs: 1_766_050_200_000L,
            Payload: payloadObj);

        _cleanPrBody4KiB = string.Concat(Enumerable.Repeat(
            "Updated streaming filter path and verified RFC 6901 pointer evaluation against pull request events without allocating intermediate strings.\n",
            32));
    }

    [GlobalCleanup]
    public void Cleanup() => _eventDoc.Dispose();

    [Benchmark]
    public int FilterEngine_EvaluateAll_32Handlers_SharedPointers() =>
        _filterEngine.EvaluateAll(_eventDoc.RootElement).Count;

    [Benchmark]
    public bool FilterSet_Matches_SingleHandler_10Rules() =>
        _singleHandlerMatch.Matches(_eventDoc.RootElement);

    [Benchmark]
    public bool FilterSet_Matches_MissFast_EarlyFail() =>
        _singleHandlerMiss.Matches(_eventDoc.RootElement);

    [Benchmark]
    public async Task<HandlerRunStatus> Runtime_ExecuteAsync_NoOpHandler_LargePayload()
    {
        var seq = Interlocked.Increment(ref _runSequence);
        var result = await _runtime.ExecuteAsync(_compiledScript, new EventRunRequest
        {
            HandlerRunId = $"o14-run-{seq}",
            HandlerIndex = 1,
            Event = _largeEnvelope,
            Attempt = 1,
        }).ConfigureAwait(false);
        return result.Status;
    }

    [Benchmark]
    public int WebhookHygiene_NeutralizeCleanPayload_4KiB() =>
        WebhookPayloadHygiene.NeutralizeSpoofedMarkers(_cleanPrBody4KiB, isTrustedBotAuthor: false).Length;

    private sealed class NoOpBridge : IEventHostBridge
    {
        public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken) =>
            ValueTask.FromResult<JsonNode?>(null);
    }

    private static string BuildRealisticEventJson() =>
        """
        {
          "id": "evt-o14-4217",
          "type": "github.pr.synchronize",
          "occurredAtMs": 1766050200000,
          "payload": {
            "action": "synchronize",
            "draft": false,
            "milestone": null,
            "annotations": {
              "app/tier": "control-plane",
              "owner~team": "platform"
            },
            "sender": {
              "login": "alice",
              "id": 2042,
              "type": "User"
            },
            "repository": {
              "id": 55001,
              "full_name": "octo/noe",
              "default_branch": "main",
              "private": true
            },
            "pull_request": {
              "number": 4217,
              "score": 99.50,
              "state": "open",
              "title": "Optimize JSON-Pointer filtering and event runtime context serialization",
              "changed_file": "src/Noe.Events/Noe.Events.csproj",
              "base": {
                "ref": "main",
                "sha": "fedcba9876543210fedcba9876543210fedcba98"
              },
              "head": {
                "ref": "feat/o14-events-filter-perf",
                "sha": "0123456789abcdef0123456789abcdef01234567"
              },
              "labels": [
                { "id": 101, "name": "perf", "color": "0e8a16" },
                { "id": 102, "name": "security", "color": "d73a4a" },
                { "id": 103, "name": "events", "color": "1d76db" }
              ]
            }
          }
        }
        """;

    private static string BuildLargePayloadJson()
    {
        var files = string.Join(",", Enumerable.Range(0, 40).Select(static i =>
            $$"""{"filename":"src/Noe.Events/Module{{i}}/File{{i}}.cs","status":"modified","additions":{{20 + i}},"deletions":{{5 + (i % 7)}},"patch":"@@ -1,5 +1,8 @@\n+public sealed class Sample{{i}} { public int Value => {{i}}; }\n"}"""));

        return $$"""
        {
          "action": "synchronize",
          "draft": false,
          "repository": {
            "id": 55001,
            "name": "noe",
            "full_name": "octo/noe",
            "default_branch": "main",
            "private": true
          },
          "sender": {
            "login": "alice",
            "id": 2042,
            "type": "User"
          },
          "pull_request": {
            "number": 4217,
            "state": "open",
            "title": "Optimize JSON-Pointer filtering and event runtime context serialization",
            "body": "Detailed benchmark payload covering realistic GitHub pull_request webhook metadata and changed file diffs.",
            "base": { "ref": "main", "sha": "fedcba9876543210fedcba9876543210fedcba98" },
            "head": { "ref": "feat/o14-events-filter-perf", "sha": "0123456789abcdef0123456789abcdef01234567" },
            "labels": [
              { "id": 101, "name": "perf" },
              { "id": 102, "name": "security" }
            ],
            "files": [{{files}}]
          }
        }
        """;
    }
}
