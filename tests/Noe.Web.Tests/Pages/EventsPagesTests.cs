using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Events;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class EventsPagesTests
{
    [Fact]
    public async Task EventsWebhooksView_HandlersTab_RendersSeededHandlersCapabilitiesBreakersAndEmitDialog()
    {
        var reader = new SeededNoeProjectionReader();
        var projection = await reader.GetEventsPageAsync(SeededIds.Workspace);
        var details = reader.GetEventHandlerDetails();
        var deliveries = reader.GetWebhookDeliveries();

        var metadata = new Dictionary<HandlerId, EventHandlerUiMetadata>
        {
            [details[0].HandlerId] = new(RunsLastDay: 82)
        };

        var html = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["HandlerDetails"] = details,
            ["HandlerMetadata"] = metadata,
            ["Deliveries"] = deliveries,
            ["ActiveTab"] = "handlers",
            ["EmitDialogOpen"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoCronInputs(decoded);

        // Header & tabs
        Assert.Contains("Events & Automation", decoded, StringComparison.Ordinal);
        Assert.Contains("zero recurring cron", decoded, StringComparison.Ordinal);
        Assert.Contains("@noe/events", decoded, StringComparison.Ordinal);
        Assert.Contains("Jint 4.18.2", decoded, StringComparison.Ordinal);
        Assert.Contains("Emit custom.* event", decoded, StringComparison.Ordinal);
        Assert.Contains("id=\"emit-custom-event-dialog\"", html, StringComparison.Ordinal);
        Assert.Contains("data-on:click=\"@post('/cmd/events/emit')\"", decoded, StringComparison.Ordinal);
        Assert.Contains("emitEventType:'custom.release.candidate'", decoded, StringComparison.Ordinal);
        Assert.Contains("emitPayload:'", decoded, StringComparison.Ordinal);
        Assert.Contains("emitReason:''", decoded, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"emitEventType\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"emitPayload\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"emitReason\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-bind=\"_emit", html, StringComparison.Ordinal);
        Assert.Contains("Open Debugger", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/events/debugger')", decoded, StringComparison.Ordinal);
        Assert.Contains("Handlers", decoded, StringComparison.Ordinal);
        Assert.Contains("Deliveries & Bus", decoded, StringComparison.Ordinal);
        Assert.Contains("Replay & Dry-Run", decoded, StringComparison.Ordinal);
        Assert.Contains("Webhooks", decoded, StringComparison.Ordinal);

        // Seeded handlers & capabilities
        Assert.Contains("default-pr-flow.ts", decoded, StringComparison.Ordinal);
        Assert.Contains("check-failure-triage.ts", decoded, StringComparison.Ordinal);
        Assert.Contains("merge-queue-restack.ts", decoded, StringComparison.Ordinal);
        Assert.Contains("Active", decoded, StringComparison.Ordinal);
        Assert.Contains("Inactive · needs approval", decoded, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"thread:spawn\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"checks:read\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"pow:submit\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"needs_you:create\"", html, StringComparison.Ordinal);
        Assert.Contains("1/128 filters", decoded, StringComparison.Ordinal);
        Assert.Contains("14/60 · 82/500", decoded, StringComparison.Ordinal);
        Assert.Contains("Approve", decoded, StringComparison.Ordinal);
        Assert.Contains("Disable", decoded, StringComparison.Ordinal);
        Assert.Contains("Dry-run", decoded, StringComparison.Ordinal);
        Assert.Contains("data-preserve-attr=\"open\"", html, StringComparison.Ordinal);
        Assert.Contains("gates.run", decoded, StringComparison.Ordinal);
        Assert.Contains("merge.request", decoded, StringComparison.Ordinal);
        Assert.Contains("emit:custom.release.*", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/handlers/hdl-merge-queue-restack/approve')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/handlers/hdl-default-pr-flow/disable')", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/events/debugger?handler=hdl-default-pr-flow')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EventsWebhooksView_HandlersTab_RendersAutoDisabledAndManifestCapabilityChipsAndEmptyState()
    {
        var handlerId = new HandlerId("hdl-auto-disabled");
        var versionId = new HandlerVersionId("hv-auto-disabled-1");
        var summary = new EventHandlerDescriptorSummary(
            handlerId, versionId, "release-gate.ts", 1,
            EventHandlerSource.Bot, EventHandlerStatus.AutoDisabled,
            TypeChecked: false, ConsecutiveFailures: 10, RunsLastHour: 0, DateTimeOffset.UtcNow);
        var detail = new SeededEventHandlerDetail(
            handlerId, versionId, "release-gate.ts", "Release Gate", 1,
            EventHandlerSource.Bot, EventHandlerStatus.AutoDisabled,
            ["gates.run", "dispatch:qa", "merge.request", "bot.askUser", "emit:custom.release.*"],
            [new("/payload/draft", "false")],
            0, 10, "Auto-disabled after 10 consecutive failures.");

        var html = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = new EventsPageProjection(null, [summary], [], DeadLetterCount: 2, AutoDisabledCount: 1, Revision: 9),
            ["HandlerDetails"] = new[] { detail },
            ["ActiveTab"] = "handlers"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        Assert.Contains("Auto-disabled", decoded, StringComparison.Ordinal);
        Assert.Contains("transpiled (not type-checked)", decoded, StringComparison.Ordinal);
        Assert.Contains("10/10 fails", decoded, StringComparison.Ordinal);
        Assert.Contains("noe-replay-mismatch", html, StringComparison.Ordinal);
        Assert.Contains("Enable", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/handlers/hdl-auto-disabled/enable')", decoded, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"gates.run\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"dispatch:qa\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"merge.request\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"bot.askUser\"", html, StringComparison.Ordinal);
        Assert.Contains("data-capability=\"emit:custom.release.*\"", html, StringComparison.Ordinal);

        var emptyHtml = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = new EventsPageProjection(null, [], [], 0, 0, 1),
            ["ActiveTab"] = "handlers"
        });
        Assert.Contains("noe-empty", emptyHtml, StringComparison.Ordinal);
        Assert.Contains("No event handlers registered", emptyHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EventsWebhooksView_DeliveriesTab_RendersReceiptsHmacRoutingSkipReasonAndCoalescing()
    {
        var reader = new SeededNoeProjectionReader();
        var projection = await reader.GetEventsPageAsync(SeededIds.Workspace);
        var deliveries = reader.GetWebhookDeliveries();
        var deliveryMeta = new Dictionary<string, DeliveryUiMetadata>(StringComparer.Ordinal)
        {
            [deliveries[0].DeliveryId] = new(
                Routing: EventRouting.React,
                SkipReason: "self-feedback",
                CoalesceBucket: "pr:MarioGK/Noe:142",
                CoalesceSecondsRemaining: 42,
                CoalesceMaxDelaySeconds: 120),
            [deliveries[1].DeliveryId] = new(
                Routing: EventRouting.Context,
                IsTerminal: true)
        };

        var html = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["Deliveries"] = deliveries,
            ["DeliveryMetadata"] = deliveryMeta,
            ["ActiveTab"] = "deliveries"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoCronInputs(decoded);
        Assert.Contains("inbox_receipts", decoded, StringComparison.Ordinal);
        Assert.Contains("25 MB", decoded, StringComparison.Ordinal);
        Assert.Contains("HMAC verified", decoded, StringComparison.Ordinal);
        Assert.Contains("18.0 KiB", decoded, StringComparison.Ordinal);
        Assert.Contains("React", decoded, StringComparison.Ordinal);
        Assert.Contains("Context", decoded, StringComparison.Ordinal);
        Assert.Contains("Ignore", decoded, StringComparison.Ordinal);
        Assert.Contains("skip:self-feedback", decoded, StringComparison.Ordinal);
        Assert.Contains("flush in 42s · max 120s", decoded, StringComparison.Ordinal);
        Assert.Contains("terminal · immediate", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/events/debugger?deliveryId=", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/replay?deliveryId=", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/webhooks/reconcile')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EventsWebhooksView_DebuggerTab_EmbedsEventDebuggerWithoutDuplicateStandaloneHeader()
    {
        var reader = new SeededNoeProjectionReader();
        var projection = await reader.GetEventsPageAsync(SeededIds.Workspace);
        var details = reader.GetEventHandlerDetails();
        var deliveries = reader.GetWebhookDeliveries();
        var trace = reader.GetEventReplayTrace();

        var html = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["HandlerDetails"] = details,
            ["Deliveries"] = deliveries,
            ["ReplayTrace"] = trace,
            ["ActiveTab"] = "debugger"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoCronInputs(decoded);
        Assert.Contains("data-view=\"event-debugger\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Back to Events", decoded, StringComparison.Ordinal);
        Assert.Contains("default-pr-flow.ts", decoded, StringComparison.Ordinal);
        Assert.Contains("CallIdentity", decoded, StringComparison.Ordinal);
        Assert.Contains("StoredValidation", decoded, StringComparison.Ordinal);
        Assert.Contains("Run Dry-Run (0 side effects)", decoded, StringComparison.Ordinal);
        Assert.Contains("Replay from Ledger", decoded, StringComparison.Ordinal);
        Assert.Contains("data-on:click=\"@post('/cmd/events/dry-run')\"", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/replay')", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgHandlerId:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgDeliveryId:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgPayload:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgRunId:'", decoded, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgHandlerId\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgDeliveryId\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgPayload\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgRunId\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-bind=\"_dbg", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EventsWebhooksView_WebhooksTab_RendersListenerSeparationMetadataOnlyAndReconcileButton()
    {
        var reader = new SeededNoeProjectionReader();
        var projection = await reader.GetEventsPageAsync(SeededIds.Workspace);

        var html = await RazorTestHarness.RenderAsync<EventsWebhooksView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["ActiveTab"] = "webhooks"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoCronInputs(decoded);
        Assert.Contains("public_listen", decoded, StringComparison.Ordinal);
        Assert.Contains("/hooks/github", decoded, StringComparison.Ordinal);
        Assert.Contains("private_listen", decoded, StringComparison.Ordinal);
        Assert.Contains("Secret-free creation", decoded, StringComparison.Ordinal);
        Assert.Contains("GITHUB_WEBHOOK_SECRET", decoded, StringComparison.Ordinal);
        Assert.Contains("AGENT37_WEBHOOK_SECRET", decoded, StringComparison.Ordinal);
        Assert.Contains("Configured · masked", decoded, StringComparison.Ordinal);
        Assert.Contains("Standard Webhooks", decoded, StringComparison.Ordinal);
        Assert.Contains("5m window", decoded, StringComparison.Ordinal);
        Assert.Contains("Reconcile gaps", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/webhooks/reconcile')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EventDebuggerView_RendersAllValidationBadgesDivergenceBannerAndDetails()
    {
        var reader = new SeededNoeProjectionReader();
        var details = reader.GetEventHandlerDetails();
        var deliveries = reader.GetWebhookDeliveries();
        var runId = new HandlerRunId("hrn-replay-divergence-9");

        var trace = new SeededEventReplayTrace(
            runId,
            "default-pr-flow.ts",
            HandlerVersion: 4,
            DeliveryId: deliveries[0].DeliveryId,
            DryRun: false,
            Routing: EventRouting.React,
            CoalesceBucket: "pr:MarioGK/Noe:142",
            FilterTrace:
            [
                new("/payload/draft", "false", Matched: true),
                new("/payload/baseRef", "dev", Matched: false)
            ],
            Calls:
            [
                new("step-matched", "pr-142", CallIdentity.Create(runId, "step-matched", "pr-142"), Sha256Digest.Compute("m1"), "Matched", "gates.run", "All gates passed"),
                new("step-diverged", "pr-142", CallIdentity.Create(runId, "step-diverged", "pr-142"), Sha256Digest.Compute("d1"), "Diverged (policy mismatch)", "merge.request", "Halted by ReplayMismatchError"),
                new("step-new", "pr-142", CallIdentity.Create(runId, "step-new", "pr-142"), Sha256Digest.Compute("n1"), "New (dry-run stub)", "emit", "Simulated custom.release.candidate"),
                new("step-suspended", "pr-142", CallIdentity.Create(runId, "step-suspended", "pr-142"), Sha256Digest.Compute("s1"), "Suspended (waiting)", "events.waitFor", "Engine disposed until event arrival")
            ],
            Diagnostics:
            [
                "Transpiled and type-checked."
            ]);

        var callMeta = new Dictionary<string, DebuggerCallMetadata>(StringComparer.Ordinal)
        {
            ["step-matched"] = new(CapabilityGranted: true, CapabilityName: "gates.run", DurationMs: 14),
            ["step-diverged"] = new(CapabilityGranted: false, CapabilityName: "merge.request", DurationMs: 3)
        };

        var divergence = new ReplayDivergenceInfo(
            ChangedDigestKind: "policy",
            ExpectedDigestPrefix: "pol-v13-91ab",
            ActualDigestPrefix: "pol-v14-2c7e",
            StepKey: "step-diverged");

        var html = await RazorTestHarness.RenderAsync<EventDebuggerView>(new Dictionary<string, object?>
        {
            ["HandlerDetails"] = details,
            ["Deliveries"] = deliveries,
            ["Trace"] = trace,
            ["CallMetadataByStepKey"] = callMeta,
            ["ReplayDivergence"] = divergence,
            ["DeterminismSeed"] = "0xdeadbeef",
            ["ShowStandaloneHeader"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoCronInputs(decoded);
        Assert.Contains("Back to Events", decoded, StringComparison.Ordinal);
        Assert.Contains("noe-replay-split", html, StringComparison.Ordinal);
        Assert.Contains("pr.opened", decoded, StringComparison.Ordinal);
        Assert.Contains("Run Dry-Run (0 side effects)", decoded, StringComparison.Ordinal);
        Assert.Contains("Replay from Ledger", decoded, StringComparison.Ordinal);
        Assert.Contains("data-on:click=\"@post('/cmd/events/dry-run')\"", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/events/replay')", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgHandlerId:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgDeliveryId:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgPayload:'", decoded, StringComparison.Ordinal);
        Assert.Contains("dbgRunId:'hrn-replay-divergence-9'", decoded, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgHandlerId\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgDeliveryId\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgPayload\"", html, StringComparison.Ordinal);
        Assert.Contains("data-bind=\"dbgRunId\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-bind=\"_dbg", html, StringComparison.Ordinal);
        Assert.Contains("data-replay-divergence=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("data-divergence-kind=\"policy\"", html, StringComparison.Ordinal);
        Assert.Contains("policy digest changed", decoded, StringComparison.Ordinal);
        Assert.Contains("script: ok", decoded, StringComparison.Ordinal);
        Assert.Contains("input: ok", decoded, StringComparison.Ordinal);
        Assert.Contains("policy: changed", decoded, StringComparison.Ordinal);
        Assert.Contains("op: ok", decoded, StringComparison.Ordinal);
        Assert.Contains("StoredValidation: Matched", decoded, StringComparison.Ordinal);
        Assert.Contains("StoredValidation: Diverged", decoded, StringComparison.Ordinal);
        Assert.Contains("StoredValidation: New", decoded, StringComparison.Ordinal);
        Assert.Contains("StoredValidation: Suspended", decoded, StringComparison.Ordinal);
        Assert.Contains("cap ok · gates.run", decoded, StringComparison.Ordinal);
        Assert.Contains("cap denied · merge.request", decoded, StringComparison.Ordinal);
        Assert.Contains("14 ms", decoded, StringComparison.Ordinal);
        Assert.Contains("seed:0xdeadbeef", decoded, StringComparison.Ordinal);
        Assert.Contains("<details data-preserve-attr=\"open\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public void EventsPagesSource_HasNoForbiddenPatternsAndAllIconsExistInSpriteSvg()
    {
        var root = FindRepoRoot();
        var eventsDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Events");
        Assert.True(Directory.Exists(eventsDir));

        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");
        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var availableSymbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var files = Directory.EnumerateFiles(eventsDir, "*.*", SearchOption.AllDirectories)
            .Where(f => f.EndsWith(".razor", StringComparison.OrdinalIgnoreCase) || f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            .ToArray();
        Assert.True(files.Length >= 4);

        var missing = new List<string>();
        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@page ", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\n", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\r", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
            AssertNoForbiddenSecretPrefixes(text);

            foreach (Match m in SpriteHrefRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match m in IconAttrRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }
        }

        Assert.True(missing.Count == 0, $"Missing sprite.svg symbols in Pages/Events: {string.Join(", ", missing)}");
    }

    private static void AssertCleanStaticSsr(string rawHtml, string decodedHtml)
    {
        Assert.DoesNotContain("blazor.web.js", rawHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@rendermode", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@onclick", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@get(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@post(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@patch(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@delete(", decodedHtml, StringComparison.Ordinal);
    }

    private static void AssertNoCronInputs(string html)
    {
        Assert.False(CronInputRegex().IsMatch(html), "Rendered HTML must never contain cron-scheduling inputs.");
    }

    private static void AssertNoForbiddenSecretPrefixes(string text)
    {
        string[] prefixes =
        [
            string.Concat("sk", "-ant-"),
            string.Concat("sk", "-proj-"),
            string.Concat("gh", "p_"),
            string.Concat("github", "_pat_"),
            string.Concat("xox", "b-"),
            string.Concat("AK", "IA")
        ];

        foreach (var prefix in prefixes)
        {
            Assert.DoesNotContain(prefix, text, StringComparison.Ordinal);
        }

        Assert.False(OpenAiStyleKeyRegex().IsMatch(text), "Output matched forbidden token prefix pattern.");
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate repository root containing Noe.slnx.");
    }

    [GeneratedRegex(@"sprite\.svg#icon-([a-z0-9-]+)")]
    private static partial Regex SpriteHrefRegex();

    [GeneratedRegex(@"(?:<NoeIcon[^>]*\bName|\bIcon|\bEmptyIcon)\s*=\s*""([a-z0-9-]+)""")]
    private static partial Regex IconAttrRegex();

    [GeneratedRegex(@"<(?:input|select|textarea)[^>]*\bcron\b", RegexOptions.IgnoreCase)]
    private static partial Regex CronInputRegex();

    [GeneratedRegex(@"\bsk-[A-Za-z0-9]{16,}\b")]
    private static partial Regex OpenAiStyleKeyRegex();
}
