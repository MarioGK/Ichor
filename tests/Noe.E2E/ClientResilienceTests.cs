using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Playwright;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Stream;
using Noe.Web;
using Noe.Web.Blazor;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.E2E;

/// <summary>
/// Client resilience, Blazor SignalR realtime cursor replay, SQLite anchor restart recovery, idempotency,
/// secret redaction, PTY WebSocket ticket security, and optional Playwright Chromium E2E tests.
/// </summary>
public sealed class ClientResilienceTests
{
    private const string BotThread = "thr-noe-bot";
    private const string SecretSentinel = "sk-noe-sentinel-9876543210-never-echo";
    private static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(10);

    // -------------------------------------------------------------------------
    // 0. Blazor SignalR hub, version endpoint, and PWA manifest contracts
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BlazorAppEndpoints_ExposeSignalRHubVersionAndManifest_WithoutDatastar()
    {
        await using var host = await LoopbackWebHost.StartInMemoryAsync(serveStaticWebAssets: true);

        string pageHtml = await host.Client.GetStringAsync("/p/noe");
        Assert.Contains("_framework/blazor.web.js", pageHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/sse/app", pageHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-on:", pageHtml, StringComparison.OrdinalIgnoreCase);

        using (HttpResponseMessage versionResp = await host.Client.GetAsync("/_noe/version"))
        {
            Assert.Equal(HttpStatusCode.OK, versionResp.StatusCode);
            Assert.Contains("no-store", versionResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
            using JsonDocument versionJson = JsonDocument.Parse(await versionResp.Content.ReadAsStringAsync());
            Assert.Equal(JsonValueKind.Object, versionJson.RootElement.ValueKind);
        }

        using (HttpResponseMessage manifestResp = await host.Client.GetAsync("/manifest.webmanifest"))
        {
            Assert.Equal(HttpStatusCode.OK, manifestResp.StatusCode);
            using JsonDocument manifestJson = JsonDocument.Parse(await manifestResp.Content.ReadAsStringAsync());
            Assert.True(manifestJson.RootElement.TryGetProperty("icons", out JsonElement icons));
            Assert.Equal(JsonValueKind.Array, icons.ValueKind);
        }

        using HttpResponseMessage negotiateResp = await host.Client.PostAsync("/hubs/noe/negotiate?negotiateVersion=1", content: null);
        Assert.Equal(HttpStatusCode.OK, negotiateResp.StatusCode);
        using JsonDocument negotiateJson = JsonDocument.Parse(await negotiateResp.Content.ReadAsStringAsync());
        Assert.True(negotiateJson.RootElement.TryGetProperty("connectionId", out _));
        Assert.True(negotiateJson.RootElement.TryGetProperty("availableTransports", out _));
    }

    // -------------------------------------------------------------------------
    // 1. SignalR realtime broker disconnect & seamless cursor replay
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RealtimeBrokerDisconnect_ReplaysMissedEventsMonotonically_WithNoLossOrDuplicates()
    {
        await using var host = await LoopbackWebHost.StartInMemoryAsync();

        long seedSeq = await host.AppendSeedEventAsync();
        Assert.Equal(1, seedSeq);

        long lastSeenSeq;
        await using (RealtimeSubscriptionClient firstSub = await host.OpenRealtimeAsync(fromSequence: seedSeq))
        {
            for (int i = 1; i <= 3; i++)
            {
                using HttpResponseMessage resp = await host.PostJsonAsync(
                    $"/cmd/threads/{BotThread}/messages",
                    JsonSerializer.Serialize(new { text = $"before-drop-{i}", clientCommandId = $"cmd-before-{i}" }),
                    ("X-Noe-Csrf", "1"));
                Assert.Equal(HttpStatusCode.Accepted, resp.StatusCode);
            }

            IReadOnlyList<NoeRealtimeEvent> initialEvents = await firstSub.ReadUntilAsync(
                e => e.PayloadJson.Contains("before-drop-3", StringComparison.Ordinal),
                "initial events 1..3");

            List<NoeRealtimeEvent> committed = initialEvents.Where(e => e.Sequence > seedSeq).ToList();
            Assert.Equal(3, committed.Count);
            AssertStrictlyMonotonic(committed);
            Assert.Contains(committed, e => e.PayloadJson.Contains("before-drop-1", StringComparison.Ordinal));
            Assert.Contains(committed, e => e.PayloadJson.Contains("before-drop-2", StringComparison.Ordinal));
            Assert.Contains(committed, e => e.PayloadJson.Contains("before-drop-3", StringComparison.Ordinal));

            lastSeenSeq = committed[^1].Sequence;
        }

        // Publish 4 events while disconnected.
        for (int i = 1; i <= 4; i++)
        {
            using HttpResponseMessage resp = await host.PostJsonAsync(
                $"/cmd/threads/{BotThread}/messages",
                JsonSerializer.Serialize(new { text = $"missed-gap-{i}", clientCommandId = $"cmd-gap-{i}" }),
                ("X-Noe-Csrf", "1"));
            Assert.Equal(HttpStatusCode.Accepted, resp.StatusCode);
        }

        // Reconnect from the last received sequence.
        await using RealtimeSubscriptionClient reconnected = await host.OpenRealtimeAsync(fromSequence: lastSeenSeq);

        IReadOnlyList<NoeRealtimeEvent> replayEvents = await reconnected.ReadUntilAsync(
            e => e.PayloadJson.Contains("missed-gap-4", StringComparison.Ordinal),
            "replayed events N+1..N+4");

        Assert.Equal(4, replayEvents.Count);
        AssertStrictlyMonotonic(replayEvents);
        Assert.All(replayEvents, e => Assert.True(e.Sequence > lastSeenSeq, $"Expected seq > {lastSeenSeq}, got {e.Sequence}"));

        for (int i = 1; i <= 4; i++)
            Assert.Contains(replayEvents, e => e.PayloadJson.Contains($"missed-gap-{i}", StringComparison.Ordinal));

        for (int i = 1; i <= 3; i++)
            Assert.DoesNotContain(replayEvents, e => e.PayloadJson.Contains($"before-drop-{i}", StringComparison.Ordinal));

        // Verify live streaming continues seamlessly after replay.
        using (HttpResponseMessage liveResp = await host.PostJsonAsync(
            $"/cmd/threads/{BotThread}/messages",
            JsonSerializer.Serialize(new { text = "live-after-replay", clientCommandId = "cmd-live-after-replay" }),
            ("X-Noe-Csrf", "1")))
        {
            Assert.Equal(HttpStatusCode.Accepted, liveResp.StatusCode);
        }

        IReadOnlyList<NoeRealtimeEvent> liveEvents = await reconnected.ReadUntilAsync(
            e => e.PayloadJson.Contains("live-after-replay", StringComparison.Ordinal),
            "live event after replay");
        NoeRealtimeEvent liveEvent = Assert.Single(liveEvents, e => e.PayloadJson.Contains("live-after-replay", StringComparison.Ordinal));
        Assert.True(liveEvent.Sequence > replayEvents[^1].Sequence);
    }

    // -------------------------------------------------------------------------
    // 2. Anchor restart cursor replay (real SQLite noe-stream.db)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task AnchorRestart_RealSqliteEventStream_ReplaysPersistedCursorAndContinuesLive()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-e2e-restart-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);

        try
        {
            long lastSeenSeq;

            // --- Anchor #1 ---
            await using (LoopbackWebHost anchor1 = await LoopbackWebHost.StartSqliteAsync(tempDir, initializeSchema: true))
            {
                long seedSeq = await anchor1.AppendSeedEventAsync();
                Assert.Equal(1, seedSeq);

                await using (RealtimeSubscriptionClient sub1 = await anchor1.OpenRealtimeAsync(fromSequence: seedSeq))
                {
                    for (int i = 1; i <= 2; i++)
                    {
                        using HttpResponseMessage resp = await anchor1.PostJsonAsync(
                            $"/cmd/threads/{BotThread}/messages",
                            JsonSerializer.Serialize(new { text = $"anchor1-live-{i}", clientCommandId = $"cmd-a1-{i}" }),
                            ("X-Noe-Csrf", "1"));
                        Assert.Equal(HttpStatusCode.Accepted, resp.StatusCode);
                    }

                    IReadOnlyList<NoeRealtimeEvent> initial = await sub1.ReadUntilAsync(
                        e => e.PayloadJson.Contains("anchor1-live-2", StringComparison.Ordinal),
                        "anchor #1 initial messages");

                    List<NoeRealtimeEvent> committed = initial.Where(e => e.Sequence > seedSeq).ToList();
                    Assert.Equal(2, committed.Count);
                    AssertStrictlyMonotonic(committed);
                    lastSeenSeq = committed[^1].Sequence;
                }

                // Persist additional events into noe-stream.db after client disconnected, before anchor #1 shuts down.
                for (int i = 1; i <= 2; i++)
                {
                    using HttpResponseMessage resp = await anchor1.PostJsonAsync(
                        $"/cmd/threads/{BotThread}/messages",
                        JsonSerializer.Serialize(new { text = $"anchor1-persisted-gap-{i}", clientCommandId = $"cmd-a1-gap-{i}" }),
                        ("X-Noe-Csrf", "1"));
                    Assert.Equal(HttpStatusCode.Accepted, resp.StatusCode);
                }
            } // Anchor #1 completely stopped & disposed.

            Assert.True(File.Exists(Path.Combine(tempDir, NoeDataWritersServiceCollectionExtensions.StreamDatabase)));

            // --- Anchor #2 against the same temp-file SQLite noe-stream.db ---
            await using (LoopbackWebHost anchor2 = await LoopbackWebHost.StartSqliteAsync(tempDir, initializeSchema: false))
            {
                await using RealtimeSubscriptionClient sub2 = await anchor2.OpenRealtimeAsync(fromSequence: lastSeenSeq);

                IReadOnlyList<NoeRealtimeEvent> resumed = await sub2.ReadUntilAsync(
                    e => e.PayloadJson.Contains("anchor1-persisted-gap-2", StringComparison.Ordinal),
                    "anchor #2 persisted SQLite replay");

                Assert.Equal(2, resumed.Count);
                AssertStrictlyMonotonic(resumed);
                Assert.All(resumed, e => Assert.True(e.Sequence > lastSeenSeq));
                Assert.Contains(resumed, e => e.PayloadJson.Contains("anchor1-persisted-gap-1", StringComparison.Ordinal));
                Assert.Contains(resumed, e => e.PayloadJson.Contains("anchor1-persisted-gap-2", StringComparison.Ordinal));
                Assert.DoesNotContain(resumed, e => e.PayloadJson.Contains("anchor1-live-1", StringComparison.Ordinal));
                Assert.DoesNotContain(resumed, e => e.PayloadJson.Contains("anchor1-live-2", StringComparison.Ordinal));

                // Publish a fresh live event on Anchor #2 and confirm delivery without 500 or hang.
                using (HttpResponseMessage liveResp = await anchor2.PostJsonAsync(
                    $"/cmd/threads/{BotThread}/messages",
                    JsonSerializer.Serialize(new { text = "anchor2-new-live", clientCommandId = "cmd-a2-live" }),
                    ("X-Noe-Csrf", "1")))
                {
                    Assert.Equal(HttpStatusCode.Accepted, liveResp.StatusCode);
                }

                IReadOnlyList<NoeRealtimeEvent> liveEvents = await sub2.ReadUntilAsync(
                    e => e.PayloadJson.Contains("anchor2-new-live", StringComparison.Ordinal),
                    "anchor #2 live event");
                NoeRealtimeEvent liveEvent = Assert.Single(liveEvents, e => e.PayloadJson.Contains("anchor2-new-live", StringComparison.Ordinal));
                Assert.True(liveEvent.Sequence > resumed[^1].Sequence);
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            TryDeleteDirectory(tempDir);
        }
    }

    // -------------------------------------------------------------------------
    // 3. Stale cursor behind retention floor -> stream.resync + live continuation
    // -------------------------------------------------------------------------

    [Fact]
    public async Task StaleCursor_BehindRetentionFloor_EmitsStreamResyncAndContinuesLive()
    {
        // Bounded capacity of 5 forces RetentionFloor > 5 once 12 entries are appended.
        await using var host = await LoopbackWebHost.StartInMemoryAsync(inMemoryCapacity: 5);

        for (int i = 1; i <= 12; i++)
        {
            using HttpResponseMessage resp = await host.PostJsonAsync(
                $"/cmd/threads/{BotThread}/messages",
                JsonSerializer.Serialize(new { text = $"stale-history-{i}", clientCommandId = $"cmd-stale-{i}" }),
                ("X-Noe-Csrf", "1"));
            Assert.Equal(HttpStatusCode.Accepted, resp.StatusCode);
        }

        InMemoryNoeEventStream stream = host.InMemoryStream!;
        Assert.True(stream.RetentionFloor >= 6, $"Expected RetentionFloor >= 6, got {stream.RetentionFloor}");
        Assert.Equal(12, stream.HeadSeq);

        // Reconnect with stale cursor 1 (well behind RetentionFloor - 1).
        await using RealtimeSubscriptionClient sub = await host.OpenRealtimeAsync(fromSequence: 1);

        IReadOnlyList<NoeRealtimeEvent> resyncEvents = await sub.ReadUntilAsync(
            e => e.EventName == NoeRealtimeBroker.ResyncEventName,
            "stream.resync event");

        NoeRealtimeEvent resync = Assert.Single(resyncEvents, e => e.EventName == NoeRealtimeBroker.ResyncEventName);
        using JsonDocument payload = JsonDocument.Parse(resync.PayloadJson);
        Assert.Equal("behind_retention_floor", payload.RootElement.GetProperty("reason").GetString());

        // Ensure skipped individual events (seqs 2..11) were NOT replayed one-by-one.
        Assert.DoesNotContain(resyncEvents, e => e.EventName != NoeRealtimeBroker.ResyncEventName && e.Sequence is >= 2 and <= 11);

        // Live streaming continues cleanly after stream.resync.
        using (HttpResponseMessage liveResp = await host.PostJsonAsync(
            $"/cmd/threads/{BotThread}/messages",
            JsonSerializer.Serialize(new { text = "live-after-resync", clientCommandId = "cmd-after-resync" }),
            ("X-Noe-Csrf", "1")))
        {
            Assert.Equal(HttpStatusCode.Accepted, liveResp.StatusCode);
        }

        IReadOnlyList<NoeRealtimeEvent> afterResync = await sub.ReadUntilAsync(
            e => e.PayloadJson.Contains("live-after-resync", StringComparison.Ordinal),
            "live event after stream.resync");

        NoeRealtimeEvent liveEvent = Assert.Single(afterResync, e => e.PayloadJson.Contains("live-after-resync", StringComparison.Ordinal));
        Assert.Equal(13, liveEvent.Sequence);
    }

    // -------------------------------------------------------------------------
    // 4. Duplicate clientCommandId idempotency
    // -------------------------------------------------------------------------

    [Fact]
    public async Task DuplicateClientCommandId_ReplaysFirstOutcomeWithoutDuplicateMutationsOrEvents()
    {
        await using var host = await LoopbackWebHost.StartInMemoryAsync();
        long seedSeq = await host.AppendSeedEventAsync();

        await using RealtimeSubscriptionClient sub = await host.OpenRealtimeAsync(fromSequence: seedSeq);

        // 4a. Duplicate POST /cmd/threads/{id}/messages with identical clientCommandId.
        long headBeforeMessage = host.InMemoryStream!.HeadSeq;
        string msgPayload = JsonSerializer.Serialize(new
        {
            text = "idempotent-message-sentinel",
            clientCommandId = "cmd-dup-msg-001",
        });

        using HttpResponseMessage msg1 = await host.PostJsonAsync($"/cmd/threads/{BotThread}/messages", msgPayload, ("X-Noe-Csrf", "1"));
        string msg1Body = await msg1.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, msg1.StatusCode);
        Assert.Equal(headBeforeMessage + 1, host.InMemoryStream.HeadSeq);

        using HttpResponseMessage msg2 = await host.PostJsonAsync($"/cmd/threads/{BotThread}/messages", msgPayload, ("X-Noe-Csrf", "1"));
        string msg2Body = await msg2.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, msg2.StatusCode);
        Assert.Equal(msg1Body, msg2Body);
        Assert.Equal(headBeforeMessage + 1, host.InMemoryStream.HeadSeq);

        var chat = await host.Services.GetRequiredService<INoeProjectionReader>()
            .GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, limit: 100);
        Assert.NotNull(chat);
        Assert.Single(chat.Blocks, b => b.ContentMarkdown.Contains("idempotent-message-sentinel", StringComparison.Ordinal));

        // Publish a distinct marker message to prove only one realtime event was emitted for the duplicate message command.
        using (HttpResponseMessage marker = await host.PostJsonAsync(
            $"/cmd/threads/{BotThread}/messages",
            JsonSerializer.Serialize(new { text = "idempotent-barrier-marker", clientCommandId = "cmd-dup-barrier" }),
            ("X-Noe-Csrf", "1")))
        {
            Assert.Equal(HttpStatusCode.Accepted, marker.StatusCode);
        }

        IReadOnlyList<NoeRealtimeEvent> streamed = await sub.ReadUntilAsync(
            e => e.PayloadJson.Contains("idempotent-barrier-marker", StringComparison.Ordinal),
            "barrier message over realtime broker");
        Assert.Equal(1, streamed.Count(e => e.PayloadJson.Contains("idempotent-message-sentinel", StringComparison.Ordinal)));

        // 4b. Duplicate POST /cmd/needs-you/{id}/claim (without idempotency, second claim would fail or emit a second event).
        long headBeforeClaim = host.InMemoryStream.HeadSeq;
        string claimPayload = JsonSerializer.Serialize(new { clientCommandId = "cmd-dup-claim-001" });

        using HttpResponseMessage claim1 = await host.PostJsonAsync(
            $"/cmd/needs-you/{SeededIds.NeedsYouOpenDecision.Value}/claim", claimPayload, ("X-Noe-Csrf", "1"));
        string claim1Body = await claim1.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, claim1.StatusCode);
        Assert.Contains("\"state\":\"claimed\"", claim1Body, StringComparison.Ordinal);
        Assert.Equal(headBeforeClaim + 1, host.InMemoryStream.HeadSeq);

        using HttpResponseMessage claim2 = await host.PostJsonAsync(
            $"/cmd/needs-you/{SeededIds.NeedsYouOpenDecision.Value}/claim", claimPayload, ("X-Noe-Csrf", "1"));
        string claim2Body = await claim2.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, claim2.StatusCode);
        Assert.Equal(claim1Body, claim2Body);
        Assert.Equal(headBeforeClaim + 1, host.InMemoryStream.HeadSeq);

        // 4c. Duplicate POST /cmd/settings/theme with identical clientCommandId.
        string themePayload = JsonSerializer.Serialize(new { theme = "light", clientCommandId = "cmd-dup-theme-001" });
        using HttpResponseMessage theme1 = await host.PostJsonAsync("/cmd/settings/theme", themePayload, ("X-Noe-Csrf", "1"));
        string theme1Body = await theme1.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.OK, theme1.StatusCode);
        Assert.Equal("{\"theme\":\"light\"}", theme1Body);

        using HttpResponseMessage theme2 = await host.PostJsonAsync("/cmd/settings/theme", themePayload, ("X-Noe-Csrf", "1"));
        string theme2Body = await theme2.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.OK, theme2.StatusCode);
        Assert.Equal(theme1Body, theme2Body);

        // 4d. Duplicate POST of a simulated demo operation with identical clientCommandId; unknown command routes are 404.
        string cancelPayload = JsonSerializer.Serialize(new { clientCommandId = "cmd-dup-cancel-001" });
        using HttpResponseMessage cancel1 = await host.PostJsonAsync($"/cmd/threads/{BotThread}/swarm/cancel", cancelPayload, ("X-Noe-Csrf", "1"));
        string cancel1Body = await cancel1.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, cancel1.StatusCode);

        using HttpResponseMessage cancel2 = await host.PostJsonAsync($"/cmd/threads/{BotThread}/swarm/cancel", cancelPayload, ("X-Noe-Csrf", "1"));
        string cancel2Body = await cancel2.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.Accepted, cancel2.StatusCode);
        Assert.Equal(cancel1Body, cancel2Body);

        using HttpResponseMessage unknown = await host.PostJsonAsync($"/cmd/threads/{BotThread}/cancel", "{}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
    }

    // -------------------------------------------------------------------------
    // 5. Connection loss / retry during request_secret (no secret echo)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task SecretFulfillment_AndRetryAfterDisconnect_NeverEchoPlaintextSecret()
    {
        var vault = new RecordingVault();
        var multiplayer = new RecordingMultiplayer();
        var requests = new Noe.Identity.Multiplayer.InMemoryMultiplayerStore();
        await using var host = await LoopbackWebHost.StartInMemoryAsync(configure: services =>
        {
            services.AddSingleton<Noe.Abstractions.Policy.IVaultService>(vault);
            services.AddSingleton<Noe.Abstractions.Policy.IMultiplayerService>(multiplayer);
            services.AddSingleton<Noe.Identity.Multiplayer.IMultiplayerStore>(requests);
        });
        long seedSeq = await host.AppendSeedEventAsync();

        // A genuine secret request (kind Secret, claimed by the demo viewer), not a decision.
        var secretRequest = RequestId.New();
        DateTimeOffset now = DateTimeOffset.UtcNow;
        await requests.UpsertNeedsYouRequestAsync(new Noe.Identity.Multiplayer.NeedsYouRequestRecord(
            secretRequest, SeededIds.Workspace, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot,
            NeedsYouKind.Secret, NeedsYouState.Claimed, "E2E provider key", 3,
            new AuthorityTerm(1), now, now, ClaimedByUserId: SeededIds.UserMario), CancellationToken.None);

        long lastSeenSeq;
        await using (RealtimeSubscriptionClient sub = await host.OpenRealtimeAsync(fromSequence: seedSeq))
        {
            // Fulfill a Needs-You secret request via /cmd/secrets/request-fulfill.
            string fulfillUrl = $"/cmd/secrets/request-fulfill?requestId={secretRequest.Value}";
            string fulfillPayload = JsonSerializer.Serialize(new
            {
                secretValue = SecretSentinel,
                clientCommandId = "cmd-secret-fulfill-001",
            });

            using HttpResponseMessage fulfill1 = await host.PostJsonAsync(fulfillUrl, fulfillPayload, ("X-Noe-Csrf", "1"));
            string fulfill1Body = await fulfill1.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.Accepted, fulfill1.StatusCode);
            Assert.Contains("\"state\":\"answered\"", fulfill1Body, StringComparison.Ordinal);
            AssertResponseNeverContainsSecret(fulfill1, fulfill1Body, SecretSentinel);

            // Simulate client retry after connection loss with the exact same clientCommandId.
            long headAfterFulfill = host.InMemoryStream!.HeadSeq;
            using HttpResponseMessage fulfillRetry = await host.PostJsonAsync(fulfillUrl, fulfillPayload, ("X-Noe-Csrf", "1"));
            string fulfillRetryBody = await fulfillRetry.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.Accepted, fulfillRetry.StatusCode);
            Assert.Equal(fulfill1Body, fulfillRetryBody);
            Assert.Equal(headAfterFulfill, host.InMemoryStream.HeadSeq);
            AssertResponseNeverContainsSecret(fulfillRetry, fulfillRetryBody, SecretSentinel);

            // The value went to the vault exactly once; the request was answered with an opaque reference only.
            Assert.Equal([SecretSentinel], vault.BoundValues);
            string answer = Assert.Single(multiplayer.Answers);
            Assert.StartsWith("secret_ref:", answer, StringComparison.Ordinal);
            Assert.DoesNotContain(SecretSentinel, answer, StringComparison.Ordinal);

            // Also submit and retry /cmd/secrets/set with the same sentinel secret.
            string setPayload = JsonSerializer.Serialize(new
            {
                name = "NOE_E2E_VAULT_SECRET",
                value = SecretSentinel,
                clientCommandId = "cmd-secret-set-001",
            });

            using HttpResponseMessage set1 = await host.PostJsonAsync("/cmd/secrets/set", setPayload, ("X-Noe-Csrf", "1"));
            string set1Body = await set1.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.Accepted, set1.StatusCode);
            Assert.Contains("NOE_E2E_VAULT_SECRET", set1Body, StringComparison.Ordinal);
            AssertResponseNeverContainsSecret(set1, set1Body, SecretSentinel);

            using HttpResponseMessage setRetry = await host.PostJsonAsync("/cmd/secrets/set", setPayload, ("X-Noe-Csrf", "1"));
            string setRetryBody = await setRetry.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.Accepted, setRetry.StatusCode);
            Assert.Equal(set1Body, setRetryBody);
            AssertResponseNeverContainsSecret(setRetry, setRetryBody, SecretSentinel);

            // Wait for realtime events for the secret mutations and verify no secret ever crossed the wire.
            long expectedHead = host.InMemoryStream.HeadSeq;
            IReadOnlyList<NoeRealtimeEvent> liveEvents = await sub.ReadUntilAsync(
                e => e.Sequence >= expectedHead,
                "realtime events for secret commands");

            Assert.NotEmpty(liveEvents);
            Assert.All(liveEvents, e => Assert.DoesNotContain(SecretSentinel, e.PayloadJson, StringComparison.Ordinal));
            lastSeenSeq = liveEvents[^1].Sequence;
        }

        // Reconnect from before the secret commands (fromSequence: 1) and verify replayed events never contain the secret.
        await using (RealtimeSubscriptionClient replayedSub = await host.OpenRealtimeAsync(fromSequence: 1))
        {
            IReadOnlyList<NoeRealtimeEvent> replayedEvents = await replayedSub.ReadUntilAsync(
                e => e.Sequence >= lastSeenSeq,
                "replayed realtime events after reconnect");
            Assert.All(replayedEvents, e => Assert.DoesNotContain(SecretSentinel, e.PayloadJson, StringComparison.Ordinal));
        }

        // Verify persisted stream snapshot and rendered vault page never contain the plaintext sentinel.
        Assert.DoesNotContain(host.InMemoryStream!.Snapshot(), e => e.PayloadJson.Contains(SecretSentinel, StringComparison.Ordinal));
        string vaultPage = await host.Client.GetStringAsync("/settings/vault");
        Assert.DoesNotContain(SecretSentinel, vaultPage, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // 6. PTY WebSocket ticket security, read-only enforcement & teardown
    // -------------------------------------------------------------------------

    [Fact]
    public async Task PtyWebSocket_EnforcesPreUpgrade401_SingleUse_AbruptTeardown_AndFragmentLimit()
    {
        var clock = new ControllableTimeProvider(new DateTimeOffset(2026, 12, 18, 18, 0, 0, TimeSpan.Zero));
        var bridge = new SpyPtySessionBridge();

        await using var host = await LoopbackPtyHost.StartAsync(
            bridge,
            clock,
            configureOptions: o => o.TicketTtl = TimeSpan.FromSeconds(5));

        PtyTicketService tickets = host.Services.GetRequiredService<PtyTicketService>();

        // 6a. Invalid ticket fails pre-upgrade with HTTP 401.
        await AssertPreUpgradeUnauthorizedAsync(host.BuildWsUri("sb-e2e", "pty-1", "invalid-ticket-value"), host.Origin);
        Assert.Equal(0, bridge.AttachCount);

        // 6b. Expired ticket fails pre-upgrade with HTTP 401.
        PtyTicketIssueResult expiring = await tickets.IssueAsync(
            SeededIds.UserMario, SeededIds.Workspace, "sb-e2e", "pty-exp", readOnly: false);
        Assert.True(expiring.Succeeded);
        clock.Advance(TimeSpan.FromSeconds(6));

        await AssertPreUpgradeUnauthorizedAsync(host.BuildWsUri("sb-e2e", "pty-exp", expiring.Ticket!.Ticket), host.Origin);
        Assert.Equal(0, bridge.AttachCount);

        // 6c. Valid single-use ticket connects, exchanges frames, tears down cleanly, and replay fails pre-upgrade with 401.
        PtyTicketIssueResult valid = await tickets.IssueAsync(
            SeededIds.UserMario, SeededIds.Workspace, "sb-e2e", "pty-live", readOnly: false);
        Assert.True(valid.Succeeded);
        Uri liveUri = host.BuildWsUri("sb-e2e", "pty-live", valid.Ticket!.Ticket);

        SpyPtySession liveSession;
        using (var ws = new ClientWebSocket())
        {
            ws.Options.SetRequestHeader("Origin", host.Origin);
            await ws.ConnectAsync(liveUri, CancellationToken.None);
            Assert.Equal(WebSocketState.Open, ws.State);

            liveSession = await bridge.WaitForNextSessionAsync(DefaultTimeout);
            liveSession.EnqueueOutput("pty-ready\r\n");

            (WebSocketMessageType outType, byte[] outBytes) = await ReceiveFullWsMessageAsync(ws);
            Assert.Equal(WebSocketMessageType.Binary, outType);
            Assert.Equal("pty-ready\r\n", Encoding.UTF8.GetString(outBytes));

            await SendWsTextAsync(ws, """{"type":"resize","cols":132,"rows":42}""");
            (int cols, int rows) = await liveSession.WaitForResizeAsync(DefaultTimeout);
            Assert.Equal((132, 42), (cols, rows));

            await SendWsTextAsync(ws, "pwd\n");
            string receivedInput = await liveSession.WaitForInputAsync(DefaultTimeout);
            Assert.Equal("pwd\n", receivedInput);

            await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        }

        await liveSession.DisposedTask.WaitAsync(DefaultTimeout);
        Assert.Equal(1, liveSession.DisposeCount);

        int attachesBeforeReplay = bridge.AttachCount;
        await AssertPreUpgradeUnauthorizedAsync(liveUri, host.Origin);
        Assert.Equal(attachesBeforeReplay, bridge.AttachCount);

        // 6d. Abruptly aborted WebSocket cleans up backend session without hanging or leaking.
        PtyTicketIssueResult abortTicket = await tickets.IssueAsync(
            SeededIds.UserMario, SeededIds.Workspace, "sb-e2e", "pty-abort", readOnly: false);
        Assert.True(abortTicket.Succeeded);

        SpyPtySession abortedSession;
        using (var abruptWs = new ClientWebSocket())
        {
            abruptWs.Options.SetRequestHeader("Origin", host.Origin);
            await abruptWs.ConnectAsync(host.BuildWsUri("sb-e2e", "pty-abort", abortTicket.Ticket!.Ticket), CancellationToken.None);
            abortedSession = await bridge.WaitForNextSessionAsync(DefaultTimeout);
            abortedSession.EnqueueOutput("before-abort");
            await ReceiveFullWsMessageAsync(abruptWs);

            // Simulate abrupt TCP reset / client crash without WebSocket close handshake.
            abruptWs.Abort();
        }

        await abortedSession.DisposedTask.WaitAsync(DefaultTimeout);
        Assert.Equal(1, abortedSession.DisposeCount);

        // 6e. > 64 multi-fragment message is rejected with WebSocket close 1009 (MessageTooBig).
        PtyTicketIssueResult fragTicket = await tickets.IssueAsync(
            SeededIds.UserMario, SeededIds.Workspace, "sb-e2e", "pty-frag", readOnly: false);
        Assert.True(fragTicket.Succeeded);

        SpyPtySession fragSession;
        using (var fragWs = new ClientWebSocket())
        {
            fragWs.Options.SetRequestHeader("Origin", host.Origin);
            await fragWs.ConnectAsync(host.BuildWsUri("sb-e2e", "pty-frag", fragTicket.Ticket!.Ticket), CancellationToken.None);
            fragSession = await bridge.WaitForNextSessionAsync(DefaultTimeout);

            byte[] tinyFragment = "a"u8.ToArray();
            for (int i = 0; i <= PtyEndpoints.MaxFragmentsPerMessage; i++)
            {
                if (fragWs.State != WebSocketState.Open)
                    break;

                try
                {
                    await fragWs.SendAsync(tinyFragment, WebSocketMessageType.Text, endOfMessage: false, CancellationToken.None);
                }
                catch (WebSocketException)
                {
                    break;
                }
            }

            WebSocketReceiveResult closeResult = await ReceiveWsCloseFrameAsync(fragWs);
            Assert.Equal(WebSocketMessageType.Close, closeResult.MessageType);
            Assert.Equal(WebSocketCloseStatus.MessageTooBig, closeResult.CloseStatus);
            Assert.Equal(1009, (int)closeResult.CloseStatus!.Value);
        }

        Assert.Empty(fragSession.ReceivedInputs);
        await fragSession.DisposedTask.WaitAsync(DefaultTimeout);
        Assert.Equal(1, fragSession.DisposeCount);
    }

    [Fact]
    public async Task PtyWebSocket_DemoAndForceReadOnly_BlocksResizeAndWriteInput()
    {
        // 6f-1. Real AddNoeDemoWebPty() issues forced readOnly=true ticket and streams deterministic ANSI banner.
        await using (LoopbackPtyHost demoHost = await LoopbackPtyHost.StartDemoAsync())
        {
            using HttpResponseMessage ticketResp = await demoHost.HttpClient.PostAsJsonAsync(
                PtyEndpoints.IssueTicketRoute,
                new { sandboxId = "sb-demo", ptyId = "pty-demo", readOnly = false });

            Assert.Equal(HttpStatusCode.OK, ticketResp.StatusCode);
            Assert.Contains("no-store", ticketResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

            PtyTicketIssueResponse? issued = await ticketResp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>();
            Assert.NotNull(issued);
            Assert.True(issued!.ReadOnly);

            using var ws = new ClientWebSocket();
            ws.Options.SetRequestHeader("Origin", demoHost.Origin);
            await ws.ConnectAsync(demoHost.BuildWsUri("sb-demo", "pty-demo", issued.Ticket), CancellationToken.None);

            (WebSocketMessageType type, byte[] bannerBytes) = await ReceiveFullWsMessageAsync(ws);
            Assert.Equal(WebSocketMessageType.Binary, type);
            string banner = Encoding.UTF8.GetString(bannerBytes);
            Assert.Contains("Demo Terminal", banner, StringComparison.Ordinal);
            Assert.Contains("read-only", banner, StringComparison.OrdinalIgnoreCase);

            await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        }

        // 6f-2. ForceReadOnly = true with spying backend verifies resize AND input NEVER reach the backend session.
        var spyBridge = new SpyPtySessionBridge();
        await using (LoopbackPtyHost readOnlyHost = await LoopbackPtyHost.StartAsync(
            spyBridge,
            new ControllableTimeProvider(new DateTimeOffset(2026, 12, 18, 18, 0, 0, TimeSpan.Zero)),
            configureOptions: o =>
            {
                o.AllowAnonymousLoopbackDemo = true;
                o.ForceReadOnly = true;
            }))
        {
            using HttpResponseMessage ticketResp = await readOnlyHost.HttpClient.PostAsJsonAsync(
                PtyEndpoints.IssueTicketRoute,
                new { sandboxId = "sb-ro", ptyId = "pty-ro", readOnly = false });
            Assert.Equal(HttpStatusCode.OK, ticketResp.StatusCode);

            PtyTicketIssueResponse? issued = await ticketResp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>();
            Assert.NotNull(issued);
            Assert.True(issued!.ReadOnly);

            SpyPtySession session;
            using (var ws = new ClientWebSocket())
            {
                ws.Options.SetRequestHeader("Origin", readOnlyHost.Origin);
                await ws.ConnectAsync(readOnlyHost.BuildWsUri("sb-ro", "pty-ro", issued.Ticket), CancellationToken.None);
                session = await spyBridge.WaitForNextSessionAsync(DefaultTimeout);

                await SendWsTextAsync(ws, """{"type":"resize","cols":120,"rows":40}""");
                await SendWsTextAsync(ws, "rm -rf /\n");
                await ws.SendAsync("binary-write"u8.ToArray(), WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

                session.EnqueueOutput("still-readable");
                (WebSocketMessageType outType, byte[] outBytes) = await ReceiveFullWsMessageAsync(ws);
                Assert.Equal(WebSocketMessageType.Binary, outType);
                Assert.Equal("still-readable", Encoding.UTF8.GetString(outBytes));

                await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
            }

            await session.DisposedTask.WaitAsync(DefaultTimeout);
            Assert.Empty(session.ReceivedResizes);
            Assert.Empty(session.ReceivedInputs);
        }
    }

    // -------------------------------------------------------------------------
    // 7. Playwright Chromium browser checks (honestly skipped when absent/not opted-in)
    // -------------------------------------------------------------------------

    [Fact]
    public void PlaywrightFact_SkipsHonestlyWhenOptInOrBrowserIsMissing()
    {
        string? missingOptIn = PlaywrightFactAttribute.EvaluateSkipReason(
            getEnvironmentVariable: _ => null,
            findChromiumExecutable: () => "/usr/bin/chromium");
        Assert.Equal(PlaywrightFactAttribute.DefaultSkipReason, missingOptIn);

        string? missingBrowser = PlaywrightFactAttribute.EvaluateSkipReason(
            getEnvironmentVariable: name => name == PlaywrightFactAttribute.OptInEnvVar ? "1" : null,
            findChromiumExecutable: () => null);
        Assert.Equal(PlaywrightFactAttribute.DefaultSkipReason, missingBrowser);

        string? ready = PlaywrightFactAttribute.EvaluateSkipReason(
            getEnvironmentVariable: name => name == PlaywrightFactAttribute.OptInEnvVar ? "1" : null,
            findChromiumExecutable: () => "/usr/bin/chromium");
        Assert.Null(ready);
    }

    [PlaywrightFact]
    public async Task Playwright_ProjectPage_RendersBlazorAppWithZeroConsoleErrors()
    {
        await using var host = await LoopbackWebHost.StartInMemoryAsync(serveStaticWebAssets: true);
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);

        IBrowserContext context = await browser.NewContextAsync();
        IPage page = await context.NewPageAsync();
        var consoleErrors = new List<string>();
        var pageErrors = new List<string>();

        page.Console += (_, msg) =>
        {
            if (string.Equals(msg.Type, "error", StringComparison.OrdinalIgnoreCase))
                consoleErrors.Add(msg.Text);
        };
        page.PageError += (_, err) => pageErrors.Add(err);

        IResponse? response = await page.GotoAsync(
            new Uri(host.BaseUri, "/p/noe").ToString(),
            new PageGotoOptions { WaitUntil = WaitUntilState.DOMContentLoaded });

        Assert.NotNull(response);
        Assert.Equal(200, response!.Status);

        Assert.Equal(0, await page.Locator("#noe-sse").CountAsync());
        Assert.True(await page.Locator("#noe-main").IsVisibleAsync());
        Assert.Empty(consoleErrors);
        Assert.Empty(pageErrors);
    }

    [PlaywrightFact]
    public async Task Playwright_SharedSnapshot_RendersReadOnlyWithZeroScriptTags()
    {
        await using var host = await LoopbackWebHost.StartInMemoryAsync(serveStaticWebAssets: true);
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);

        IBrowserContext context = await browser.NewContextAsync();
        IPage page = await context.NewPageAsync();

        IResponse? response = await page.GotoAsync(
            new Uri(host.BaseUri, "/s/demo").ToString(),
            new PageGotoOptions { WaitUntil = WaitUntilState.DOMContentLoaded });

        Assert.NotNull(response);
        Assert.Equal(200, response!.Status);
        Assert.Equal(0, await page.Locator("script").CountAsync());
        Assert.Equal(0, await page.Locator("noe-composer").CountAsync());
        Assert.Equal(0, await page.Locator("#noe-sse").CountAsync());
        string bodyText = await page.Locator("body").InnerTextAsync();
        Assert.False(string.IsNullOrWhiteSpace(bodyText));
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static Task<IBrowser> LaunchChromiumAsync(IPlaywright playwright)
    {
        var options = new BrowserTypeLaunchOptions { Headless = true };
        string? discovered = PlaywrightFactAttribute.FindChromiumExecutable();
        if (!string.IsNullOrWhiteSpace(discovered))
            options.ExecutablePath = discovered;

        return playwright.Chromium.LaunchAsync(options);
    }

    private static void AssertStrictlyMonotonic(IReadOnlyList<NoeRealtimeEvent> events)
    {
        long prev = long.MinValue;
        foreach (NoeRealtimeEvent evt in events)
        {
            Assert.True(evt.Sequence > prev, $"Expected strictly monotonic event sequences, got {evt.Sequence} after {prev}.");
            prev = evt.Sequence;
        }
    }

    private static void AssertResponseNeverContainsSecret(HttpResponseMessage response, string body, string sentinel)
    {
        Assert.DoesNotContain(sentinel, body, StringComparison.Ordinal);
        foreach (var header in response.Headers)
            Assert.All(header.Value, v => Assert.DoesNotContain(sentinel, v, StringComparison.Ordinal));
        foreach (var header in response.Content.Headers)
            Assert.All(header.Value, v => Assert.DoesNotContain(sentinel, v, StringComparison.Ordinal));
    }

    private static async Task AssertPreUpgradeUnauthorizedAsync(Uri wsUri, string origin)
    {
        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", origin);
        ws.Options.CollectHttpResponseDetails = true;

        WebSocketException ex = await Assert.ThrowsAsync<WebSocketException>(() =>
            ws.ConnectAsync(wsUri, CancellationToken.None));

        Assert.Equal(HttpStatusCode.Unauthorized, ws.HttpStatusCode);
        Assert.Contains("401", ex.Message, StringComparison.Ordinal);
        Assert.NotEqual(WebSocketState.Open, ws.State);
    }

    private static Task SendWsTextAsync(ClientWebSocket ws, string text) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);

    private static async Task<(WebSocketMessageType Type, byte[] Payload)> ReceiveFullWsMessageAsync(ClientWebSocket ws)
    {
        using var cts = new CancellationTokenSource(DefaultTimeout);
        using var ms = new MemoryStream();
        byte[] buffer = new byte[4096];
        WebSocketMessageType type;
        while (true)
        {
            WebSocketReceiveResult result = await ws.ReceiveAsync(buffer, cts.Token);
            type = result.MessageType;
            if (result.Count > 0)
                ms.Write(buffer, 0, result.Count);

            if (result.EndOfMessage || result.MessageType == WebSocketMessageType.Close)
                return (type, ms.ToArray());
        }
    }

    private static async Task<WebSocketReceiveResult> ReceiveWsCloseFrameAsync(ClientWebSocket ws)
    {
        using var cts = new CancellationTokenSource(DefaultTimeout);
        byte[] buffer = new byte[256];
        while (true)
        {
            WebSocketReceiveResult result = await ws.ReceiveAsync(buffer, cts.Token);
            if (result.MessageType == WebSocketMessageType.Close)
                return result;
        }
    }

    private static void TryDeleteDirectory(string path)
    {
        if (!Directory.Exists(path))
            return;

        for (int attempt = 0; attempt < 5; attempt++)
        {
            try
            {
                Directory.Delete(path, recursive: true);
                return;
            }
            catch (IOException) when (attempt < 4)
            {
                Thread.Sleep(25);
            }
            catch (UnauthorizedAccessException) when (attempt < 4)
            {
                Thread.Sleep(25);
            }
        }
    }

    private static string? FindWebWwwroot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            string candidate = Path.Combine(dir.FullName, "src", "Noe.Web", "wwwroot");
            if (Directory.Exists(candidate))
                return candidate;
            dir = dir.Parent;
        }

        return null;
    }

    // -------------------------------------------------------------------------
    // Self-contained ephemeral-port Kestrel test hosts
    // -------------------------------------------------------------------------

    /// <summary>A vault that records what was bound (to prove the value reached only the vault) and answers opaquely.</summary>
    private sealed class RecordingVault : Noe.Abstractions.Policy.IVaultService
    {
        private readonly ConcurrentQueue<string> _bound = new();

        public IReadOnlyList<string> BoundValues => [.. _bound];

        public ValueTask<NoeResult<SecretRequestBinding>> BindSecretRequestAsync(
            Principal actor, RequestId request, long expectedVersion, ReadOnlyMemory<byte> value, CancellationToken ct)
        {
            _bound.Enqueue(Encoding.UTF8.GetString(value.Span));
            var binding = new SecretRequestBinding(Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)),
                request, SessionId.New(), SeededIds.ProjectNoe, "e2e", "e2e-consumer", PeerId.New(), DateTimeOffset.UtcNow.AddMinutes(5));
            return ValueTask.FromResult(NoeResult<SecretRequestBinding>.Success(binding));
        }

        public ValueTask<NoeResult<SecretMetadata>> WriteAsync(
            Principal actor, SecretScope scope, string? scopeId, string name, ReadOnlyMemory<byte> value, CancellationToken ct) =>
            ValueTask.FromResult(NoeResult<SecretMetadata>.Success(new(SecretId.New(), scope, scopeId, name, 1, VaultKeyId.New(), DateTimeOffset.UtcNow)));

        public ValueTask<NoeResult<IReadOnlyList<SecretMetadata>>> ListAsync(Principal actor, SecretScope scope, string? scopeId, CancellationToken ct) =>
            ValueTask.FromResult(NoeResult<IReadOnlyList<SecretMetadata>>.Success([]));

        public ValueTask<NoeResult<SecretMetadata>> ReadAsync(
            Principal actor, SecretScope scope, string? scopeId, SecretId secret, Action<ReadOnlySpan<byte>> consume, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<VaultKeyId>> RotateGenerationAsync(Principal actor, TimeSpan overlap, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<long>> RevokePeerGrantsAsync(Principal actor, PeerId peer, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<bool>> ConsumeSecretRequestAsync(
            Principal consumer, SecretRequestBinding binding, Action<ReadOnlySpan<byte>> consume, CancellationToken ct) =>
            throw new NotSupportedException();
    }

    /// <summary>Records the answers given to Needs-you requests; everything else is out of scope for these tests.</summary>
    private sealed class RecordingMultiplayer : Noe.Abstractions.Policy.IMultiplayerService
    {
        private readonly ConcurrentQueue<string> _answers = new();

        public IReadOnlyList<string> Answers => [.. _answers];

        public ValueTask<NoeResult<NeedsYouClaimResult>> AnswerAsync(
            Principal actor, RequestId request, long expectedVersion, string responseJson, CancellationToken ct)
        {
            _answers.Enqueue(responseJson);
            return ValueTask.FromResult(NoeResult<NeedsYouClaimResult>.Success(
                new(request, NeedsYouState.Answered, expectedVersion + 1, actor.UserId, null, null)));
        }

        public ValueTask<NoeResult<ActorAttribution>> ResolveRunAsAsync(
            Principal actor, WorkspaceId workspace, ProviderInstanceId provider, RunAsPolicy policy, GrantId? grant, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<Noe.Primitives.EventId>> PostAsideAsync(Principal actor, ThreadId thread, string text, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<Noe.Primitives.EventId>> PromoteAsideAsync(Principal actor, ThreadId thread, Noe.Primitives.EventId aside, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<NeedsYouClaimResult>> ClaimAsync(Principal actor, RequestId request, long expectedVersion, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<NeedsYouClaimResult>> ReleaseAsync(Principal actor, RequestId request, long expectedVersion, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<DriveLearningProposal>> ProposeLearningAsync(
            Principal actor, ProjectId project, string path, long baseVersion, string patch, ThreadId? sourceThread, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<DriveLearningProposal>> DecideLearningAsync(Principal actor, string proposalId, bool approve, CancellationToken ct) =>
            throw new NotSupportedException();

        public ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(AuditLogEntry entry, CancellationToken ct) =>
            throw new NotSupportedException();

        public IAsyncEnumerable<AuditLogEntry> ReadAuditAsync(Principal actor, WorkspaceId workspace, string? afterAuditId, CancellationToken ct) =>
            throw new NotSupportedException();
    }

    private sealed class LoopbackWebHost : IAsyncDisposable
    {
        private LoopbackWebHost(WebApplication app, Uri baseUri)
        {
            App = app;
            BaseUri = baseUri;
            Client = new HttpClient { BaseAddress = baseUri, Timeout = DefaultTimeout };
        }

        public WebApplication App { get; }
        public Uri BaseUri { get; }
        public HttpClient Client { get; }
        public IServiceProvider Services => App.Services;
        public InMemoryNoeEventStream? InMemoryStream => Services.GetService<InMemoryNoeEventStream>();
        public INoeRealtimeBroker Broker => Services.GetRequiredService<INoeRealtimeBroker>();

        public static async Task<LoopbackWebHost> StartInMemoryAsync(
            int inMemoryCapacity = InMemoryNoeEventStream.DefaultCapacity,
            bool serveStaticWebAssets = false,
            Action<IServiceCollection>? configure = null)
        {
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");

            builder.Services.AddRazorComponents().AddInteractiveServerComponents();
            builder.Services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = true;
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
                o.RendererPoolSize = 2;
            });
            builder.Services.AddNoeSeededProjections();
            builder.Services.TryAddSingleton<INoeRichProjectionReader>(static sp =>
                sp.GetRequiredService<SeededNoeProjectionReader>());
            builder.Services.AddNoeInMemoryEventStream(inMemoryCapacity);
            builder.Services.AddNoeWebStreaming();
            builder.Services.AddNoeRealtime();
            builder.Services.AddNoeBlazorUi();
            configure?.Invoke(builder.Services);

            WebApplication app = builder.Build();
            string runtimeManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.runtime.json");
            if (File.Exists(runtimeManifest))
            {
                app.Configuration[WebHostDefaults.StaticWebAssetsKey] = runtimeManifest;
                Microsoft.AspNetCore.Hosting.StaticWebAssets.StaticWebAssetsLoader.UseStaticWebAssets(app.Environment, app.Configuration);
            }
            if (serveStaticWebAssets && FindWebWwwroot() is { } wwwroot)
            {
                app.UseStaticFiles(new StaticFileOptions
                {
                    FileProvider = new PhysicalFileProvider(wwwroot),
                });
            }
            string endpointsManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.endpoints.json");
            if (File.Exists(endpointsManifest))
            {
                app.MapStaticAssets(endpointsManifest);
            }

            app.UseAntiforgery();
            app.MapNoeWebCore();
            app.MapNoeAppPagesAndCommands();
            app.MapNoeVersionEndpoints();
            app.MapNoeRealtimeHub();
            app.MapRazorComponents<App>().AddInteractiveServerRenderMode();
            await app.StartAsync();

            Uri baseUri = GetBoundUri(app);
            return new LoopbackWebHost(app, baseUri);
        }

        public static async Task<LoopbackWebHost> StartSqliteAsync(
            string dataDirectory,
            bool initializeSchema,
            StreamEngineOptions? streamOptions = null)
        {
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");

            builder.Services.AddNoeSqliteWriters(dataDirectory, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero });
            builder.Services.AddNoeEventStream(streamOptions ?? new StreamEngineOptions { InMemoryRingCapacity = 128 });
            builder.Services.AddRazorComponents().AddInteractiveServerComponents();
            builder.Services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = true;
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
                o.RendererPoolSize = 2;
            });
            builder.Services.AddNoeSeededProjections();
            builder.Services.TryAddSingleton<INoeRichProjectionReader>(static sp =>
                sp.GetRequiredService<SeededNoeProjectionReader>());
            builder.Services.AddNoeWebStreaming();
            builder.Services.AddNoeRealtime();
            builder.Services.AddNoeBlazorUi();

            WebApplication app = builder.Build();
            app.UseAntiforgery();
            app.MapNoeWebCore();
            app.MapNoeAppPagesAndCommands();
            app.MapNoeVersionEndpoints();
            app.MapNoeRealtimeHub();
            app.MapRazorComponents<App>().AddInteractiveServerRenderMode();

            if (initializeSchema)
            {
                IStreamWriteExecutor streamWriter = app.Services.GetRequiredService<IStreamWriteExecutor>();
                await streamWriter.ExecuteAsync(async (unit, ct) =>
                {
                    await using var cmd = unit.Connection.CreateCommand();
                    cmd.Transaction = unit.Transaction;
                    cmd.CommandText = StreamSchemaSql.StreamDbSql;
                    await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                    return 0;
                }, CancellationToken.None);
            }

            await app.Services.GetRequiredService<SqliteEventStream>().InitializeAsync(CancellationToken.None);
            await app.StartAsync();

            Uri baseUri = GetBoundUri(app);
            return new LoopbackWebHost(app, baseUri);
        }

        public ValueTask<long> AppendSeedEventAsync() =>
            Services.GetRequiredService<IEventStream>().AppendAsync(
                new StreamAppend(NoeTopics.Workspace(SeededIds.Workspace), SeededIds.Workspace, "test.seed", "{}", DateTimeOffset.UnixEpoch),
                CancellationToken.None);

        public Task<HttpResponseMessage> PostJsonAsync(string url, string json, params (string Name, string Value)[] headers)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Content = new StringContent(json, Encoding.UTF8, "application/json"),
            };
            foreach (var (name, value) in headers)
                request.Headers.TryAddWithoutValidation(name, value);
            return Client.SendAsync(request);
        }

        public async Task<RealtimeSubscriptionClient> OpenRealtimeAsync(long? fromSequence = null)
        {
            INoeRealtimeSubscription sub = await Broker.SubscribeAsync(
                new NoeRealtimeSubscriptionFilter(
                    SeededIds.Workspace,
                    SeededIds.UserMario,
                    FocusedProjectId: SeededIds.ProjectNoe,
                    FocusedThreadId: SeededIds.ThreadNoeBot,
                    FromSequence: fromSequence),
                CancellationToken.None);
            return new RealtimeSubscriptionClient(sub);
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            await App.StopAsync();
            await App.DisposeAsync();
        }

        private static Uri GetBoundUri(WebApplication app)
        {
            IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
            return new Uri(addresses.Addresses.Single());
        }
    }

    private sealed class LoopbackPtyHost : IAsyncDisposable
    {
        private readonly WebApplication _app;

        private LoopbackPtyHost(WebApplication app, Uri baseUri)
        {
            _app = app;
            Port = baseUri.Port;
            Origin = $"http://127.0.0.1:{Port}";
            HttpClient = new HttpClient { BaseAddress = baseUri, Timeout = DefaultTimeout };
        }

        public IServiceProvider Services => _app.Services;
        public HttpClient HttpClient { get; }
        public int Port { get; }
        public string Origin { get; }

        public Uri BuildWsUri(string sandboxId, string ptyId, string ticket) =>
            new($"ws://127.0.0.1:{Port}/ws/pty/{Uri.EscapeDataString(sandboxId)}/{Uri.EscapeDataString(ptyId)}?ticket={Uri.EscapeDataString(ticket)}");

        public static async Task<LoopbackPtyHost> StartAsync(
            IPtySessionBridge bridge,
            TimeProvider clock,
            Action<PtyTicketOptions>? configureOptions = null)
        {
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");

            builder.Services.AddSingleton(clock);
            builder.Services.AddSingleton(bridge);
            builder.Services.AddNoeWebPty(configureOptions);

            WebApplication app = builder.Build();
            app.UseWebSockets();
            app.MapNoePtyEndpoints();
            await app.StartAsync();

            IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
            return new LoopbackPtyHost(app, new Uri(addresses.Addresses.Single()));
        }

        public static async Task<LoopbackPtyHost> StartDemoAsync()
        {
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");

            builder.Services.AddNoeDemoWebPty();

            WebApplication app = builder.Build();
            app.UseWebSockets();
            app.MapNoePtyEndpoints();
            await app.StartAsync();

            IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
            return new LoopbackPtyHost(app, new Uri(addresses.Addresses.Single()));
        }

        public async ValueTask DisposeAsync()
        {
            HttpClient.Dispose();
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
    }

    // -------------------------------------------------------------------------
    // Realtime broker subscription reader & PTY fakes
    // -------------------------------------------------------------------------

    private sealed class RealtimeSubscriptionClient : IAsyncDisposable
    {
        private readonly INoeRealtimeSubscription _subscription;
        private readonly CancellationTokenSource _cts = new();
        private readonly IAsyncEnumerator<NoeRealtimeEvent> _enumerator;
        private readonly List<NoeRealtimeEvent> _received = [];
        private Task<bool>? _pendingMove;
        private bool _disposed;

        public RealtimeSubscriptionClient(INoeRealtimeSubscription subscription)
        {
            _subscription = subscription;
            _enumerator = subscription.ReadAllAsync(_cts.Token).GetAsyncEnumerator(_cts.Token);
        }

        public async Task<IReadOnlyList<NoeRealtimeEvent>> ReadUntilAsync(
            Func<NoeRealtimeEvent, bool> predicate,
            string because,
            TimeSpan? timeout = null)
        {
            foreach (NoeRealtimeEvent existing in _received)
            {
                if (predicate(existing))
                    return _received.ToArray();
            }

            using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
            waitCts.CancelAfter(timeout ?? DefaultTimeout);
            try
            {
                while (true)
                {
                    Task<bool> next = _pendingMove ??= _enumerator.MoveNextAsync().AsTask();
                    bool hasNext = await next.WaitAsync(waitCts.Token);
                    _pendingMove = null;
                    if (!hasNext)
                        Assert.Fail($"Realtime stream ended before {because}. Events received: {_received.Count}");

                    NoeRealtimeEvent evt = _enumerator.Current;
                    _received.Add(evt);
                    if (predicate(evt))
                        return _received.ToArray();
                }
            }
            catch (OperationCanceledException) when (waitCts.IsCancellationRequested)
            {
                Assert.Fail($"Timed out waiting for {because}. Events received: {_received.Count}");
                return [];
            }
        }

        public async ValueTask DisposeAsync()
        {
            if (_disposed)
                return;
            _disposed = true;
            _cts.Cancel();
            if (_pendingMove is { } pending)
            {
                try
                {
                    await pending;
                }
                catch (OperationCanceledException)
                {
                }
                _pendingMove = null;
            }
            try
            {
                await _enumerator.DisposeAsync();
            }
            catch (Exception ex) when (ex is OperationCanceledException or NotSupportedException)
            {
            }
            await _subscription.DisposeAsync();
            _cts.Dispose();
        }
    }

    private sealed class SpyPtySessionBridge : IPtySessionBridge
    {
        private readonly Channel<SpyPtySession> _attached = Channel.CreateUnbounded<SpyPtySession>();
        private int _attachCount;

        public int AttachCount => Volatile.Read(ref _attachCount);

        public async Task<SpyPtySession> WaitForNextSessionAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            return await _attached.Reader.ReadAsync(cts.Token);
        }

        public ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _attachCount);
            var session = new SpyPtySession();
            _attached.Writer.TryWrite(session);
            return ValueTask.FromResult<IPtySession>(session);
        }
    }

    private sealed class SpyPtySession : IPtySession
    {
        private readonly Channel<ReadOnlyMemory<byte>> _output = Channel.CreateUnbounded<ReadOnlyMemory<byte>>();
        private readonly Channel<string> _inputs = Channel.CreateUnbounded<string>();
        private readonly Channel<(int Cols, int Rows)> _resizes = Channel.CreateUnbounded<(int, int)>();
        private readonly TaskCompletionSource _disposedTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _disposeCount;

        public ConcurrentQueue<string> ReceivedInputs { get; } = new();
        public ConcurrentQueue<(int Cols, int Rows)> ReceivedResizes { get; } = new();
        public int DisposeCount => Volatile.Read(ref _disposeCount);
        public Task DisposedTask => _disposedTcs.Task;

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadOutputAsync(CancellationToken.None);

        public void EnqueueOutput(string text) => _output.Writer.TryWrite(Encoding.UTF8.GetBytes(text));

        public async Task<string> WaitForInputAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            return await _inputs.Reader.ReadAsync(cts.Token);
        }

        public async Task<(int Cols, int Rows)> WaitForResizeAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            return await _resizes.Reader.ReadAsync(cts.Token);
        }

        public ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            string text = Encoding.UTF8.GetString(data.Span);
            ReceivedInputs.Enqueue(text);
            _inputs.Writer.TryWrite(text);
            return ValueTask.CompletedTask;
        }

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            ReceivedResizes.Enqueue((cols, rows));
            _resizes.Writer.TryWrite((cols, rows));
            return ValueTask.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref _disposeCount);
            _output.Writer.TryComplete();
            _disposedTcs.TrySetResult();
            return ValueTask.CompletedTask;
        }

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadOutputAsync([EnumeratorCancellation] CancellationToken ct)
        {
            while (await _output.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                while (_output.Reader.TryRead(out ReadOnlyMemory<byte> chunk))
                    yield return chunk;
            }
        }
    }

    private sealed class ControllableTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _utcNow = initialUtc;

        public override DateTimeOffset GetUtcNow() => _utcNow;

        public void Advance(TimeSpan delta) => _utcNow += delta;
    }
}
