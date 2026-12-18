using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Lib.Net.Http.WebPush;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Push;

namespace Noe.Web.Tests.Push;

public sealed class WebPushTests
{
    private const string ValidFcmEndpoint = "https://fcm.googleapis.com/fcm/send/example-token-12345";
    private const string ValidMozillaEndpoint = "https://updates.push.services.mozilla.com/wpush/v2/example-token-67890";
    private const string SampleP256dh = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
    private const string SampleAuth = "tBHItJI5svbpez7KI4CCXg";

    // -------------------------------------------------------------------------
    // VAPID key generation & options validation
    // -------------------------------------------------------------------------

    [Fact]
    public void VapidKeyGenerator_GeneratesValidNistP256Pair_AndRedactsPrivateKeyFromToString()
    {
        VapidKeyPair pair = VapidKeyGenerator.Generate();

        byte[] publicBytes = Base64Url.DecodeFromChars(pair.PublicKey);
        byte[] privateBytes = Base64Url.DecodeFromChars(pair.PrivateKey);

        Assert.Equal(65, publicBytes.Length);
        Assert.Equal(0x04, publicBytes[0]);
        Assert.Equal(32, privateBytes.Length);
        Assert.DoesNotContain('+', pair.PublicKey);
        Assert.DoesNotContain('/', pair.PublicKey);
        Assert.DoesNotContain('=', pair.PublicKey);
        Assert.DoesNotContain('+', pair.PrivateKey);
        Assert.DoesNotContain('/', pair.PrivateKey);
        Assert.DoesNotContain('=', pair.PrivateKey);

        Assert.True(VapidKeyGenerator.TryValidate(pair, out string? error), error);

        // Verify curve import + sign/verify works independently.
        using var ecdsa = ECDsa.Create(new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            Q = new ECPoint
            {
                X = publicBytes[1..33],
                Y = publicBytes[33..65]
            },
            D = privateBytes
        });
        byte[] data = Encoding.UTF8.GetBytes("noe-vapid-check");
        byte[] sig = ecdsa.SignData(data, HashAlgorithmName.SHA256);
        Assert.True(ecdsa.VerifyData(data, sig, HashAlgorithmName.SHA256));

        // Private key must never appear in ToString() output.
        Assert.DoesNotContain(pair.PrivateKey, pair.ToString(), StringComparison.Ordinal);
        Assert.Contains("[REDACTED]", pair.ToString(), StringComparison.Ordinal);

        var options = new WebPushOptions
        {
            Subject = "mailto:ops@noe.example",
            PublicKey = pair.PublicKey,
            PrivateKey = pair.PrivateKey
        };
        options.Validate();
        Assert.DoesNotContain(pair.PrivateKey, options.ToString(), StringComparison.Ordinal);

        var provider = new InMemoryVapidKeyProvider(pair);
        Assert.DoesNotContain(pair.PrivateKey, provider.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void VapidKeyGenerator_TryValidate_RejectsMismatchedAndMalformedKeys()
    {
        VapidKeyPair a = VapidKeyGenerator.Generate();
        VapidKeyPair b = VapidKeyGenerator.Generate();

        Assert.False(VapidKeyGenerator.TryValidate(new VapidKeyPair(a.PublicKey, b.PrivateKey), out _));
        Assert.False(VapidKeyGenerator.TryValidate(new VapidKeyPair("short", a.PrivateKey), out _));
        Assert.False(VapidKeyGenerator.TryValidate(
            new VapidKeyPair(a.PublicKey, Base64Url.EncodeToString(new byte[32])),
            out _));

        byte[] badPrefix = Base64Url.DecodeFromChars(a.PublicKey);
        badPrefix[0] = 0x02;
        Assert.False(VapidKeyGenerator.TryValidate(
            new VapidKeyPair(Base64Url.EncodeToString(badPrefix), a.PrivateKey),
            out _));
    }

    [Theory]
    [InlineData("mailto:admin@noe.dev", true)]
    [InlineData("https://noe.example.dev", true)]
    [InlineData("http://noe.example.dev", false)]
    [InlineData("mailto:not-an-email", false)]
    [InlineData("", false)]
    public void WebPushOptions_ValidatesSubjectAndDefaults(string subject, bool expectedValid)
    {
        var defaults = new WebPushOptions();
        Assert.Equal(180, defaults.EscalationDelaySeconds);
        Assert.Equal("notifications", defaults.QueueName.Value);
        Assert.Equal(3600, defaults.UrgentTtlSeconds);

        var options = new WebPushOptions { Subject = subject };
        if (expectedValid)
        {
            options.Validate();
        }
        else
        {
            Assert.Throws<ArgumentException>(() => options.Validate());
        }
    }

    // -------------------------------------------------------------------------
    // Subscription validation & secret redaction
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(ValidFcmEndpoint, SampleP256dh, SampleAuth, true)]
    [InlineData(ValidMozillaEndpoint, SampleP256dh, SampleAuth, true)]
    [InlineData("http://fcm.googleapis.com/fcm/send/abc", SampleP256dh, SampleAuth, false)]
    [InlineData("file:///etc/passwd", SampleP256dh, SampleAuth, false)]
    [InlineData("https://127.0.0.1/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://127.0.0.1:8443/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://localhost/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://sub.localhost/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://[::1]/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://[::ffff:127.0.0.1]/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://169.254.169.254/latest/meta-data/", SampleP256dh, SampleAuth, false)]
    [InlineData("https://10.0.0.1/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://172.16.0.4/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://192.168.1.5/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://100.64.0.1/push", SampleP256dh, SampleAuth, false)]
    [InlineData("https://metadata.google.internal/computeMetadata/v1/", SampleP256dh, SampleAuth, false)]
    [InlineData("https://user:pass@fcm.googleapis.com/push", SampleP256dh, SampleAuth, false)]
    [InlineData(ValidFcmEndpoint, "", SampleAuth, false)]
    [InlineData(ValidFcmEndpoint, SampleP256dh, "", false)]
    [InlineData(ValidFcmEndpoint, "   ", SampleAuth, false)]
    [InlineData(ValidFcmEndpoint, SampleP256dh, "invalid key with spaces", false)]
    public void PushSubscriptionValidator_EnforcesHttpsSsrfAndKeys(
        string endpoint,
        string p256dh,
        string auth,
        bool expectedValid)
    {
        var record = new PushSubscriptionRecord(UserId.New(), endpoint, p256dh, auth);
        PushSubscriptionValidationResult result = PushSubscriptionValidator.Validate(record);
        Assert.Equal(expectedValid, result.IsValid);
    }

    [Fact]
    public void StoredPushSubscription_ToString_RedactsKeys()
    {
        var stored = new StoredPushSubscription
        {
            UserId = new UserId("u-1"),
            Endpoint = ValidFcmEndpoint,
            EndpointHash = PushSubscriptionValidator.ComputeEndpointHash(ValidFcmEndpoint),
            P256dh = SampleP256dh,
            Auth = SampleAuth,
            DeviceLabel = "iPhone"
        };

        string text = stored.ToString();
        Assert.DoesNotContain(SampleP256dh, text, StringComparison.Ordinal);
        Assert.DoesNotContain(SampleAuth, text, StringComparison.Ordinal);
        Assert.Contains("[REDACTED]", text, StringComparison.Ordinal);
    }

    [Fact]
    public void PushSubscriptionRecord_ToString_RedactsKeys()
    {
        var record = new PushSubscriptionRecord(
            new UserId("u-1"),
            ValidFcmEndpoint,
            SampleP256dh,
            SampleAuth,
            DeviceLabel: "iPhone");

        string text = record.ToString();
        Assert.DoesNotContain(SampleP256dh, text, StringComparison.Ordinal);
        Assert.DoesNotContain(SampleAuth, text, StringComparison.Ordinal);
        Assert.DoesNotContain("example-token-12345", text, StringComparison.Ordinal);
        Assert.Contains("P256dh = [REDACTED]", text, StringComparison.Ordinal);
        Assert.Contains("Auth = [REDACTED]", text, StringComparison.Ordinal);
        Assert.Contains("Origin = https://fcm.googleapis.com", text, StringComparison.Ordinal);
    }

    [Fact]
    public void PushSubscribeDtos_ToString_RedactsSecrets_AndPreservesJsonRoundTrip()
    {
        var keys = new PushSubscriptionKeysDto(SampleP256dh, SampleAuth);
        string keysText = keys.ToString();
        Assert.DoesNotContain(SampleP256dh, keysText, StringComparison.Ordinal);
        Assert.DoesNotContain(SampleAuth, keysText, StringComparison.Ordinal);
        Assert.Contains("P256dh = [REDACTED]", keysText, StringComparison.Ordinal);
        Assert.Contains("Auth = [REDACTED]", keysText, StringComparison.Ordinal);

        var nullKeys = new PushSubscriptionKeysDto(null, null);
        Assert.Contains("P256dh = null", nullKeys.ToString(), StringComparison.Ordinal);
        Assert.Contains("Auth = null", nullKeys.ToString(), StringComparison.Ordinal);

        var request = new PushSubscribeRequest(
            ValidFcmEndpoint,
            P256dh: SampleP256dh,
            Auth: SampleAuth,
            Keys: keys,
            DeviceLabel: "Phone");

        string reqText = request.ToString();
        Assert.DoesNotContain(SampleP256dh, reqText, StringComparison.Ordinal);
        Assert.DoesNotContain(SampleAuth, reqText, StringComparison.Ordinal);
        Assert.DoesNotContain("example-token-12345", reqText, StringComparison.Ordinal);
        Assert.Contains("P256dh = [REDACTED]", reqText, StringComparison.Ordinal);
        Assert.Contains("Auth = [REDACTED]", reqText, StringComparison.Ordinal);
        Assert.Contains("Keys = [REDACTED]", reqText, StringComparison.Ordinal);
        Assert.Contains("Origin = https://fcm.googleapis.com", reqText, StringComparison.Ordinal);

        var nullRequest = new PushSubscribeRequest(ValidFcmEndpoint);
        string nullReqText = nullRequest.ToString();
        Assert.Contains("P256dh = null", nullReqText, StringComparison.Ordinal);
        Assert.Contains("Auth = null", nullReqText, StringComparison.Ordinal);
        Assert.Contains("Keys = null", nullReqText, StringComparison.Ordinal);

        string json = JsonSerializer.Serialize(request, WebPushJsonContext.Default.PushSubscribeRequest);
        PushSubscribeRequest? roundTripped = JsonSerializer.Deserialize(json, WebPushJsonContext.Default.PushSubscribeRequest);
        Assert.NotNull(roundTripped);
        Assert.Equal(ValidFcmEndpoint, roundTripped.Endpoint);
        Assert.Equal(SampleP256dh, roundTripped.P256dh);
        Assert.Equal(SampleAuth, roundTripped.Auth);
        Assert.NotNull(roundTripped.Keys);
        Assert.Equal(SampleP256dh, roundTripped.Keys.P256dh);
        Assert.Equal(SampleAuth, roundTripped.Keys.Auth);
        Assert.Equal("Phone", roundTripped.DeviceLabel);
    }

    // -------------------------------------------------------------------------
    // Payload builder matching sw.js + URL safety + secret-free guarantee
    // -------------------------------------------------------------------------

    [Fact]
    public void PushPayload_SerializesExactSwJsFields_AndTruncatesSafely()
    {
        string longTitle = new string('A', 200);
        string longBody = string.Concat(Enumerable.Repeat("🔒", 150)); // 300 UTF-16 chars

        var payload = PushPayload.Create(
            title: longTitle,
            body: longBody,
            url: "/projects/noe/threads/t-1?view=needs-you#card",
            tag: "needs-you:req-1",
            urgent: true,
            badgeCount: 4);

        Assert.True(payload.Title.Length <= PushPayload.MaxTitleLength);
        Assert.True(payload.Body.Length <= PushPayload.MaxBodyLength);
        Assert.True(char.IsHighSurrogate(payload.Body[^1]) == false);

        string json = payload.ToJson();
        Assert.True(Encoding.UTF8.GetByteCount(json) < 4096);

        using JsonDocument doc = JsonDocument.Parse(json);
        JsonElement root = doc.RootElement;
        Assert.True(root.TryGetProperty("title", out JsonElement titleProp));
        Assert.True(root.TryGetProperty("body", out JsonElement bodyProp));
        Assert.True(root.TryGetProperty("url", out JsonElement urlProp));
        Assert.True(root.TryGetProperty("tag", out JsonElement tagProp));
        Assert.True(root.TryGetProperty("urgent", out JsonElement urgentProp));
        Assert.True(root.TryGetProperty("badgeCount", out JsonElement badgeProp));

        Assert.Equal(payload.Title, titleProp.GetString());
        Assert.Equal(payload.Body, bodyProp.GetString());
        Assert.Equal("/projects/noe/threads/t-1?view=needs-you#card", urlProp.GetString());
        Assert.Equal("needs-you:req-1", tagProp.GetString());
        Assert.True(urgentProp.GetBoolean());
        Assert.Equal(4, badgeProp.GetInt32());
    }

    [Theory]
    [InlineData("https://evil.com/phish", "/")]
    [InlineData("http://evil.com", "/")]
    [InlineData("//evil.com/steal", "/")]
    [InlineData("javascript:alert(1)", "/")]
    [InlineData("/\\evil.com", "/")]
    [InlineData("", "/")]
    [InlineData(null, "/")]
    [InlineData("/projects/noe", "/projects/noe")]
    [InlineData("/projects/noe?tab=diffs#h1", "/projects/noe?tab=diffs#h1")]
    public void PushPayload_NormalizesUnsafeUrlsToRoot(string? rawUrl, string expected)
    {
        Assert.Equal(expected, PushPayload.NormalizeSameOriginUrl(rawUrl));
    }

    [Fact]
    public void PushPayload_ForSecretKind_NeverEmbedsPromptOrSecretContent()
    {
        var reqId = new RequestId("req-secret-42");
        var message = new PushNotificationMessage(
            Title: "Provide super-secret-token-xyz",
            Body: "Paste API key sk-live-9999999999999 for OpenAI",
            Url: "/needs-you/req-secret-42",
            Kind: NeedsYouKind.Secret,
            RequestId: reqId,
            Urgent: true);

        PushPayload payload = PushPayload.FromMessage(message, projectName: "Noe");
        string json = payload.ToJson();

        Assert.Equal("Secret requested for Noe — open Noe to provide", payload.Body);
        Assert.Equal("Secret requested", payload.Title);
        Assert.Equal("needs-you:req-secret-42", payload.Tag);
        Assert.DoesNotContain("super-secret-token-xyz", json, StringComparison.Ordinal);
        Assert.DoesNotContain("sk-live-9999999999999", json, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // 3-minute escalation, active-tab suppression, cancel on answer
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Escalation_SchedulesAtNowPlus180s_SuppressesImmediateForActiveTab_AndCancelsByKey()
    {
        var start = new DateTimeOffset(2026, 12, 18, 17, 0, 0, TimeSpan.Zero);
        var clock = new ManualTimeProvider(start);
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var sender = new FakeWebPushSender();
        var activeUsers = new HashSet<UserId>();
        var viewerChecker = new DelegateActiveViewerChecker(u => activeUsers.Contains(u));

        var service = new WebPushNotificationService(
            store,
            sender,
            queue,
            new WebPushOptions(),
            viewerChecker,
            AlwaysOpenNeedsYouStatusChecker.Instance,
            clock);

        var activeUser = new UserId("u-active");
        var offlineUser = new UserId("u-offline");
        activeUsers.Add(activeUser);

        await service.SubscribeAsync(new PushSubscriptionRecord(activeUser, ValidFcmEndpoint, SampleP256dh, SampleAuth));
        await service.SubscribeAsync(new PushSubscriptionRecord(offlineUser, ValidMozillaEndpoint, SampleP256dh, SampleAuth));

        var requestId = new RequestId("req-esc-1");
        var payload = PushPayload.Create("Approval needed", "Merge PR #42?", "/needs-you/req-esc-1");

        EnqueueResult? enqueued = await service.ScheduleNeedsYouEscalationAsync(
            requestId,
            [activeUser, offlineUser],
            payload);

        Assert.NotNull(enqueued);
        Assert.Equal("notifications", enqueued.Queue.Value);
        Assert.Equal(EnqueueStatus.Enqueued, enqueued.Status);

        // Immediate push sent ONLY to offline user; suppressed for active user.
        PushSendRequest immediate = Assert.Single(sender.SentRequests);
        Assert.Equal(offlineUser, immediate.Subscription.UserId);
        Assert.False(immediate.Urgent);

        // Escalation item queued at now + 180s with exact idempotency key.
        FakeQueueEntry entry = Assert.Single(queue.Entries);
        Assert.Equal("notifications", entry.Queue.Value);
        Assert.Equal("push-escalate:req-esc-1", entry.Request.IdempotencyKey);
        Assert.Equal(start.AddSeconds(180), entry.Request.NotBefore);

        // Answering cancels the escalation before it fires.
        Assert.True(await service.CancelNeedsYouEscalationAsync(requestId));
        Assert.True(entry.Cancelled);
        Assert.False(await service.CancelNeedsYouEscalationAsync(requestId));
    }

    [Fact]
    public async Task TopicConnectionActiveViewerChecker_DetectsFocusedUserTopic()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 17, 0, 0, TimeSpan.Zero));
        using var manager = new TopicConnectionManager(clock);
        var checker = new TopicConnectionActiveViewerChecker(manager, clock);

        var user = new UserId("u-tab");
        Assert.False(checker.HasActiveVisibleTab(user));

        manager.Register("cid-1", new WorkspaceId("ws-1"), user, TopicSet.From(new TopicKey($"user:{user.Value}")), 1);
        Assert.True(checker.HasActiveVisibleTab(user));

        manager.Unregister("cid-1");
        Assert.False(checker.HasActiveVisibleTab(user));
    }

    [Fact]
    public async Task ProcessEscalation_SkipsWhenAlreadyResolved_AndSendsUrgentWhenOpen()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 17, 0, 0, TimeSpan.Zero));
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var sender = new FakeWebPushSender();
        var openRequests = new HashSet<RequestId>();

        var service = new WebPushNotificationService(
            store,
            sender,
            queue,
            new WebPushOptions(),
            NoActiveViewerChecker.Instance,
            new DelegateStatusChecker(id => openRequests.Contains(id)),
            clock);

        var user = new UserId("u-1");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));

        var resolvedReq = new RequestId("req-resolved");
        await service.ScheduleNeedsYouEscalationAsync(
            resolvedReq,
            [user],
            PushPayload.Create("Resolved", "Already handled", "/needs-you/req-resolved"));
        sender.SentRequests.Clear();

        QueueLease resolvedLease = queue.LeaseLast();
        PushEscalationProcessResult skipped = await service.ProcessEscalationAsync(resolvedLease);
        Assert.Equal(PushEscalationOutcome.SkippedAlreadyResolved, skipped.Outcome);
        Assert.Empty(sender.SentRequests);
        Assert.Contains(resolvedLease.Id, queue.AckedIds);

        var openReq = new RequestId("req-open");
        openRequests.Add(openReq);
        await service.ScheduleNeedsYouEscalationAsync(
            openReq,
            [user],
            PushPayload.Create("Still open", "Needs decision", "/needs-you/req-open"));
        sender.SentRequests.Clear();

        QueueLease openLease = queue.LeaseLast();
        PushEscalationProcessResult sent = await service.ProcessEscalationAsync(openLease);
        Assert.Equal(PushEscalationOutcome.Sent, sent.Outcome);
        Assert.Equal(1, sent.Batch.Sent);
        Assert.Contains(openLease.Id, queue.AckedIds);

        PushSendRequest urgentSend = Assert.Single(sender.SentRequests);
        Assert.True(urgentSend.Urgent);
        Assert.Equal(3600, urgentSend.TimeToLiveSeconds);
        using JsonDocument doc = JsonDocument.Parse(urgentSend.PayloadJson);
        Assert.True(doc.RootElement.GetProperty("urgent").GetBoolean());
    }

    // -------------------------------------------------------------------------
    // 404/410 automatic cleanup & 429/503 retryable behavior
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(HttpStatusCode.NotFound)]
    [InlineData(HttpStatusCode.Gone)]
    public async Task ExpiredSubscription_404Or410_IsAutomaticallyDeleted(HttpStatusCode statusCode)
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var sender = new FakeWebPushSender(_ => PushDeliveryResult.Expired(statusCode));

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-exp");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));
        Assert.Equal(1, store.Count);

        PushBatchResult result = await service.SendToUsersAsync([user], PushPayload.Create("Test", "Body", "/"));

        Assert.Equal(0, result.Sent);
        Assert.Equal(1, result.ExpiredRemoved);
        Assert.Equal(0, store.Count);
    }

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests)]
    [InlineData(HttpStatusCode.ServiceUnavailable)]
    public async Task RetryableFailure_429Or503_NacksRetryablyWithoutDeletingSubscription(HttpStatusCode statusCode)
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var retryAfter = TimeSpan.FromSeconds(15);
        var sender = new FakeWebPushSender(_ => PushDeliveryResult.Retryable(statusCode, retryAfter, "Retry later"));

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-retry");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));

        var item = new PushEscalationItem
        {
            RequestId = "req-retry-1",
            TargetUserIds = [user.Value],
            Payload = PushPayload.Create("Alert", "Check status", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);

        QueueLease lease = queue.LeaseLast();
        PushEscalationProcessResult result = await service.ProcessEscalationAsync(lease);

        Assert.Equal(PushEscalationOutcome.RetryableFailure, result.Outcome);
        Assert.Equal(1, result.Batch.RetryableFailures);
        Assert.Equal(0, result.Batch.ExpiredRemoved);
        Assert.Equal(1, store.Count);

        (long id, QueueFailure failure) = Assert.Single(queue.Nacked);
        Assert.Equal(lease.Id, id);
        Assert.False(failure.Permanent);
        Assert.Equal(retryAfter, failure.RetryAfter);
    }

    [Fact]
    public async Task PartialRetry_SkipsAlreadyDeliveredSubscriptions_AndClearsStateOnSuccess()
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var attempt = 0;
        var sender = new FakeWebPushSender(req =>
        {
            if (req.Subscription.Endpoint == ValidFcmEndpoint)
            {
                return PushDeliveryResult.Sent();
            }

            // Second endpoint fails transiently on first attempt, succeeds on retry.
            return Volatile.Read(ref attempt) == 0
                ? PushDeliveryResult.Retryable(HttpStatusCode.ServiceUnavailable, TimeSpan.FromSeconds(5))
                : PushDeliveryResult.Sent();
        });

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-partial");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidMozillaEndpoint, SampleP256dh, SampleAuth));

        var item = new PushEscalationItem
        {
            RequestId = "req-partial-1",
            TargetUserIds = [user.Value],
            Payload = PushPayload.Create("Partial", "Test retry", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);

        QueueLease lease = queue.LeaseLast();
        PushEscalationProcessResult first = await service.ProcessEscalationAsync(lease);
        Assert.Equal(PushEscalationOutcome.RetryableFailure, first.Outcome);
        Assert.Equal(1, first.Batch.Sent);
        Assert.Equal(1, first.Batch.RetryableFailures);
        Assert.Equal(2, sender.SentRequests.Count);

        sender.SentRequests.Clear();
        Volatile.Write(ref attempt, 1);

        PushEscalationProcessResult second = await service.ProcessEscalationAsync(lease);
        Assert.Equal(PushEscalationOutcome.Sent, second.Outcome);
        Assert.Equal(1, second.Batch.Sent);
        Assert.Equal(0, second.Batch.RetryableFailures);

        // Only the previously failed endpoint should be attempted on retry.
        PushSendRequest retried = Assert.Single(sender.SentRequests);
        Assert.Equal(ValidMozillaEndpoint, retried.Subscription.Endpoint);
        Assert.Contains(lease.Id, queue.AckedIds);
    }

    [Fact]
    public async Task AllPermanentFailure_ReturnsPermanentFailureAndDeadLettersQueueItem()
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        var sender = new FakeWebPushSender(_ => PushDeliveryResult.Permanent(HttpStatusCode.BadRequest, "bad payload"));

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-perm");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));

        var item = new PushEscalationItem
        {
            RequestId = "req-perm-1",
            TargetUserIds = [user.Value],
            Payload = PushPayload.Create("Alert", "Permanent fail", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);

        QueueLease lease = queue.LeaseLast();
        PushEscalationProcessResult result = await service.ProcessEscalationAsync(lease);

        Assert.Equal(PushEscalationOutcome.PermanentFailure, result.Outcome);
        Assert.Equal(0, result.Batch.Sent);
        Assert.Equal(1, result.Batch.PermanentFailures);
        Assert.Equal(NackOutcome.DeadLettered, result.NackOutcome);
        Assert.DoesNotContain(lease.Id, queue.AckedIds);

        (long id, QueueFailure failure) = Assert.Single(queue.Nacked);
        Assert.Equal(lease.Id, id);
        Assert.True(failure.Permanent);
    }

    [Fact]
    public async Task MidBatchCancellation_PreservesEarlierEndpointReceiptOnRetry()
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        int sendCalls = 0;
        var sender = new FakeWebPushSender(_ =>
        {
            int call = Interlocked.Increment(ref sendCalls);
            if (call == 2)
            {
                throw new OperationCanceledException("Simulated mid-batch cancellation");
            }

            return PushDeliveryResult.Sent();
        });

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-cancel");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidMozillaEndpoint, SampleP256dh, SampleAuth));

        var item = new PushEscalationItem
        {
            RequestId = "req-cancel-1",
            TargetUserIds = [user.Value],
            Payload = PushPayload.Create("Cancel", "Mid-batch", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);

        QueueLease lease = queue.LeaseLast();
        await Assert.ThrowsAsync<OperationCanceledException>(async () => await service.ProcessEscalationAsync(lease));
        Assert.Equal(2, sender.SentRequests.Count);
        string firstEndpoint = sender.SentRequests[0].Subscription.Endpoint;
        string secondEndpoint = sender.SentRequests[1].Subscription.Endpoint;

        sender.SentRequests.Clear();
        PushEscalationProcessResult retry = await service.ProcessEscalationAsync(lease);
        Assert.Equal(PushEscalationOutcome.Sent, retry.Outcome);
        Assert.Equal(1, retry.Batch.Sent);
        PushSendRequest retried = Assert.Single(sender.SentRequests);
        Assert.Equal(secondEndpoint, retried.Subscription.Endpoint);
        Assert.NotEqual(firstEndpoint, retried.Subscription.Endpoint);
        Assert.Contains(lease.Id, queue.AckedIds);
    }

    [Fact]
    public async Task FailedAck_RetainsDeliveryReceiptsAcrossRedelivery()
    {
        var queue = new FakeNoeQueue { AckResult = false };
        var store = new InMemoryPushSubscriptionStore();
        var sender = new FakeWebPushSender(_ => PushDeliveryResult.Sent());

        var service = new WebPushNotificationService(store, sender, queue);
        var user = new UserId("u-ack-fail");
        await service.SubscribeAsync(new PushSubscriptionRecord(user, ValidFcmEndpoint, SampleP256dh, SampleAuth));

        var item = new PushEscalationItem
        {
            RequestId = "req-ack-fail-1",
            TargetUserIds = [user.Value],
            Payload = PushPayload.Create("Ack", "Fail then succeed", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);

        QueueLease lease = queue.LeaseLast();
        PushEscalationProcessResult first = await service.ProcessEscalationAsync(lease);
        Assert.Equal(PushEscalationOutcome.Sent, first.Outcome);
        Assert.Single(sender.SentRequests);

        // Redelivery after failed AckAsync(false) must skip the already-delivered endpoint.
        sender.SentRequests.Clear();
        queue.AckResult = true;
        PushEscalationProcessResult second = await service.ProcessEscalationAsync(lease);
        Assert.Equal(PushEscalationOutcome.Sent, second.Outcome);
        Assert.Equal(0, second.Batch.Sent);
        Assert.Empty(sender.SentRequests);
    }

    [Fact]
    public async Task SharedRequestId_TwoQueueItemsStayIsolatedIncludingPermanentFailure()
    {
        var queue = new FakeNoeQueue();
        var store = new InMemoryPushSubscriptionStore();
        int itemBAttempts = 0;
        bool failRetryableOnA = true;
        var sender = new FakeWebPushSender(req =>
        {
            if (req.Subscription.UserId.Value == "u-b")
            {
                Interlocked.Increment(ref itemBAttempts);
                return PushDeliveryResult.Permanent(HttpStatusCode.BadRequest, "bad sub");
            }

            if (req.Subscription.Endpoint == ValidMozillaEndpoint && failRetryableOnA)
            {
                return PushDeliveryResult.Retryable(HttpStatusCode.ServiceUnavailable, TimeSpan.FromSeconds(5));
            }

            return PushDeliveryResult.Sent();
        });

        var service = new WebPushNotificationService(store, sender, queue);
        var userA = new UserId("u-a");
        var userB = new UserId("u-b");
        await service.SubscribeAsync(new PushSubscriptionRecord(userA, ValidFcmEndpoint, SampleP256dh, SampleAuth));
        await service.SubscribeAsync(new PushSubscriptionRecord(userA, ValidMozillaEndpoint, SampleP256dh, SampleAuth));
        await service.SubscribeAsync(new PushSubscriptionRecord(userB, "https://fcm.googleapis.com/fcm/send/user-b-token", SampleP256dh, SampleAuth));

        const string SharedRequestId = "req-shared-recipient";
        var itemA = new PushEscalationItem
        {
            RequestId = SharedRequestId,
            TargetUserIds = [userA.Value],
            Payload = PushPayload.Create("Shared", "Recipient A", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };
        var itemB = new PushEscalationItem
        {
            RequestId = SharedRequestId,
            TargetUserIds = [userB.Value],
            Payload = PushPayload.Create("Shared", "Recipient B", "/"),
            ScheduledAt = DateTimeOffset.UtcNow
        };

        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(itemA, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);
        QueueLease leaseA = queue.LeaseLast();

        await queue.EnqueueAsync(
            new QueueName("notifications"),
            new EnqueueRequest { PayloadJson = JsonSerializer.Serialize(itemB, WebPushJsonContext.Default.PushEscalationItem) },
            CancellationToken.None);
        QueueLease leaseB = queue.LeaseLast();

        // Item A delivers to ValidFcmEndpoint and fails retryably on ValidMozillaEndpoint.
        PushEscalationProcessResult firstA = await service.ProcessEscalationAsync(leaseA);
        Assert.Equal(PushEscalationOutcome.RetryableFailure, firstA.Outcome);
        Assert.Equal(1, firstA.Batch.Sent);
        Assert.Equal(1, firstA.Batch.RetryableFailures);

        // Item B shares the same RequestId and dead-letters with all-permanent failure.
        PushEscalationProcessResult resultB = await service.ProcessEscalationAsync(leaseB);
        Assert.Equal(PushEscalationOutcome.PermanentFailure, resultB.Outcome);
        Assert.Equal(NackOutcome.DeadLettered, resultB.NackOutcome);
        Assert.Equal(1, itemBAttempts);

        // Item A retry must still skip ValidFcmEndpoint — item B must never clear item A's receipts.
        sender.SentRequests.Clear();
        failRetryableOnA = false;
        PushEscalationProcessResult secondA = await service.ProcessEscalationAsync(leaseA);
        Assert.Equal(PushEscalationOutcome.Sent, secondA.Outcome);
        Assert.Equal(1, secondA.Batch.Sent);
        PushSendRequest retried = Assert.Single(sender.SentRequests);
        Assert.Equal(ValidMozillaEndpoint, retried.Subscription.Endpoint);
    }

    [Fact]
    public void LibNetWebPushSender_ClassifyException_MapsStatusCodesAccurately()
    {
        Assert.Equal(
            PushDeliveryStatus.Expired,
            LibNetWebPushSender.ClassifyException(new PushServiceClientException("gone", HttpStatusCode.Gone)).Status);
        Assert.Equal(
            PushDeliveryStatus.Expired,
            LibNetWebPushSender.ClassifyException(new PushServiceClientException("not found", HttpStatusCode.NotFound)).Status);
        Assert.Equal(
            PushDeliveryStatus.RetryableFailure,
            LibNetWebPushSender.ClassifyException(new PushServiceClientException("rate", HttpStatusCode.TooManyRequests)).Status);
        Assert.Equal(
            PushDeliveryStatus.RetryableFailure,
            LibNetWebPushSender.ClassifyException(new PushServiceClientException("err", HttpStatusCode.ServiceUnavailable)).Status);
        Assert.Equal(
            PushDeliveryStatus.PermanentFailure,
            LibNetWebPushSender.ClassifyException(new PushServiceClientException("bad", HttpStatusCode.BadRequest)).Status);
    }

    // -------------------------------------------------------------------------
    // DI registration & minimal API endpoints
    // -------------------------------------------------------------------------

    [Fact]
    public void AddNoeWebPush_RegistersAllServices()
    {
        var services = new ServiceCollection();
        services.AddSingleton<INoeQueue>(new FakeNoeQueue());
        services.AddNoeWebPush(opts => opts.Subject = "mailto:ops@noe.example");

        using ServiceProvider provider = services.BuildServiceProvider();
        var concrete = provider.GetRequiredService<WebPushNotificationService>();
        Assert.Same(concrete, provider.GetRequiredService<IPushNotificationService>());
        Assert.NotNull(provider.GetRequiredService<IVapidKeyProvider>());
        Assert.NotNull(provider.GetRequiredService<IPushSubscriptionStore>());
        Assert.NotNull(provider.GetRequiredService<IWebPushSender>());
    }

    [Fact]
    public async Task PushEndpoints_ServePublicKey_RequireAuth_ValidateSsrf_AndManageSubscriptions()
    {
        WebApplicationBuilder builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddAuthentication("Test")
            .AddScheme<AuthenticationSchemeOptions, TestAuthHandler>("Test", _ => { });
        builder.Services.AddAuthorization();
        builder.Services.AddSingleton<INoeQueue>(new FakeNoeQueue());
        builder.Services.AddSingleton<IWebPushSender>(new FakeWebPushSender());
        builder.Services.AddNoeWebPush(opts => opts.Subject = "mailto:ops@noe.example");

        await using WebApplication app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapNoePushEndpoints();
        await app.StartAsync();

        HttpClient client = app.GetTestClient();

        // Public key endpoint works without exposing private key.
        VapidPublicKeyResponse? keyResp = await client.GetFromJsonAsync<VapidPublicKeyResponse>(PushEndpoints.VapidPublicKeyRoute);
        Assert.NotNull(keyResp);
        Assert.Equal(65, Base64Url.DecodeFromChars(keyResp.PublicKey).Length);

        // Unauthenticated subscribe returns 401.
        HttpResponseMessage unauth = await client.PostAsJsonAsync(PushEndpoints.SubscribeRoute, new
        {
            endpoint = ValidFcmEndpoint,
            keys = new { p256dh = SampleP256dh, auth = SampleAuth }
        });
        Assert.Equal(HttpStatusCode.Unauthorized, unauth.StatusCode);

        // Authenticated SSRF endpoint rejected with 400.
        using var ssrfReq = new HttpRequestMessage(HttpMethod.Post, PushEndpoints.SubscribeRoute)
        {
            Content = JsonContent.Create(new
            {
                endpoint = "https://169.254.169.254/latest/meta-data/",
                keys = new { p256dh = SampleP256dh, auth = SampleAuth }
            })
        };
        ssrfReq.Headers.Add("X-Test-User", "user-42");
        HttpResponseMessage ssrfResp = await client.SendAsync(ssrfReq);
        Assert.Equal(HttpStatusCode.BadRequest, ssrfResp.StatusCode);

        // Authenticated valid subscription succeeds (browser PushSubscription.toJSON() shape).
        using var subReq = new HttpRequestMessage(HttpMethod.Post, PushEndpoints.SubscribeRoute)
        {
            Content = JsonContent.Create(new
            {
                endpoint = ValidFcmEndpoint,
                keys = new { p256dh = SampleP256dh, auth = SampleAuth },
                deviceLabel = "Phone"
            })
        };
        subReq.Headers.Add("X-Test-User", "user-42");
        HttpResponseMessage subResp = await client.SendAsync(subReq);
        Assert.Equal(HttpStatusCode.OK, subResp.StatusCode);
        PushSubscribeResponse? subBody = await subResp.Content.ReadFromJsonAsync<PushSubscribeResponse>();
        Assert.NotNull(subBody);
        Assert.True(subBody.Subscribed);

        // Delete removes subscription.
        using var delReq = new HttpRequestMessage(
            HttpMethod.Delete,
            $"{PushEndpoints.UnsubscribeRoute}?endpoint={Uri.EscapeDataString(ValidFcmEndpoint)}");
        delReq.Headers.Add("X-Test-User", "user-42");
        HttpResponseMessage delResp = await client.SendAsync(delReq);
        Assert.Equal(HttpStatusCode.OK, delResp.StatusCode);
        PushUnsubscribeResponse? delBody = await delResp.Content.ReadFromJsonAsync<PushUnsubscribeResponse>();
        Assert.NotNull(delBody);
        Assert.True(delBody.Removed);
    }

    [Fact]
    public async Task PushEndpoints_Unsubscribe_SupportsChunkedJsonBodyWithNullContentLength_AndRejectsInvalidBody()
    {
        WebApplicationBuilder builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddAuthentication("Test")
            .AddScheme<AuthenticationSchemeOptions, TestAuthHandler>("Test", _ => { });
        builder.Services.AddAuthorization();
        builder.Services.AddSingleton<INoeQueue>(new FakeNoeQueue());
        builder.Services.AddSingleton<IWebPushSender>(new FakeWebPushSender());
        builder.Services.AddNoeWebPush(opts => opts.Subject = "mailto:ops@noe.example");

        await using WebApplication app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapNoePushEndpoints();
        await app.StartAsync();

        HttpClient client = app.GetTestClient();

        // Subscribe first.
        using var subReq = new HttpRequestMessage(HttpMethod.Post, PushEndpoints.SubscribeRoute)
        {
            Content = JsonContent.Create(new
            {
                endpoint = ValidFcmEndpoint,
                keys = new { p256dh = SampleP256dh, auth = SampleAuth }
            })
        };
        subReq.Headers.Add("X-Test-User", "user-chunked");
        Assert.Equal(HttpStatusCode.OK, (await client.SendAsync(subReq)).StatusCode);

        // DELETE with chunked JSON body (ContentLength == null) must deserialize and remove subscription.
        var chunkedContent = new UnknownLengthJsonContent(
            JsonSerializer.Serialize(new { endpoint = ValidFcmEndpoint }));
        Assert.Null(chunkedContent.Headers.ContentLength);

        using var delReq = new HttpRequestMessage(HttpMethod.Delete, PushEndpoints.UnsubscribeRoute)
        {
            Content = chunkedContent
        };
        delReq.Headers.TransferEncodingChunked = true;
        delReq.Headers.Add("X-Test-User", "user-chunked");
        HttpResponseMessage delResp = await client.SendAsync(delReq);
        Assert.Equal(HttpStatusCode.OK, delResp.StatusCode);
        PushUnsubscribeResponse? delBody = await delResp.Content.ReadFromJsonAsync<PushUnsubscribeResponse>();
        Assert.NotNull(delBody);
        Assert.True(delBody.Removed);

        // Empty chunked body returns 400 (never 500).
        using var emptyReq = new HttpRequestMessage(HttpMethod.Delete, PushEndpoints.UnsubscribeRoute)
        {
            Content = new UnknownLengthJsonContent(string.Empty)
        };
        emptyReq.Headers.TransferEncodingChunked = true;
        emptyReq.Headers.Add("X-Test-User", "user-chunked");
        HttpResponseMessage emptyResp = await client.SendAsync(emptyReq);
        Assert.Equal(HttpStatusCode.BadRequest, emptyResp.StatusCode);

        // Malformed chunked JSON body returns 400 (never 500).
        using var badReq = new HttpRequestMessage(HttpMethod.Delete, PushEndpoints.UnsubscribeRoute)
        {
            Content = new UnknownLengthJsonContent("{not-json")
        };
        badReq.Headers.TransferEncodingChunked = true;
        badReq.Headers.Add("X-Test-User", "user-chunked");
        HttpResponseMessage badResp = await client.SendAsync(badReq);
        Assert.Equal(HttpStatusCode.BadRequest, badResp.StatusCode);
    }

    private sealed class UnknownLengthJsonContent(string payload) : HttpContent
    {
        private readonly byte[] _bytes = Encoding.UTF8.GetBytes(payload);

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            stream.WriteAsync(_bytes, 0, _bytes.Length);

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    // -------------------------------------------------------------------------
    // Test fakes
    // -------------------------------------------------------------------------

    private sealed class ManualTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _utcNow = initialUtc;
        public override DateTimeOffset GetUtcNow() => _utcNow;
        public void Advance(TimeSpan delta) => _utcNow += delta;
    }

    private sealed class DelegateActiveViewerChecker(Func<UserId, bool> predicate) : IActiveViewerChecker
    {
        public bool HasActiveVisibleTab(UserId userId) => predicate(userId);
    }

    private sealed class DelegateStatusChecker(Func<RequestId, bool> predicate) : INeedsYouStatusChecker
    {
        public ValueTask<bool> IsStillOpenAsync(RequestId requestId, CancellationToken ct = default) =>
            ValueTask.FromResult(predicate(requestId));
    }

    private sealed class FakeWebPushSender(Func<PushSendRequest, PushDeliveryResult>? handler = null) : IWebPushSender
    {
        public List<PushSendRequest> SentRequests { get; } = new();

        public ValueTask<PushDeliveryResult> SendAsync(PushSendRequest request, CancellationToken ct = default)
        {
            SentRequests.Add(request);
            return ValueTask.FromResult(handler?.Invoke(request) ?? PushDeliveryResult.Sent());
        }
    }

    private sealed class FakeQueueEntry
    {
        public required long Id { get; init; }
        public required QueueName Queue { get; init; }
        public required EnqueueRequest Request { get; init; }
        public bool Cancelled { get; set; }
        public bool Acked { get; set; }
    }

    private sealed class FakeNoeQueue : INoeQueue
    {
        private long _nextId;
        public List<FakeQueueEntry> Entries { get; } = new();
        public List<long> AckedIds { get; } = new();
        public List<(long Id, QueueFailure Failure)> Nacked { get; } = new();

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct)
        {
            if (request.IdempotencyKey is not null)
            {
                FakeQueueEntry? existing = Entries.FirstOrDefault(
                    e => e.Queue == queue && !e.Cancelled && e.Request.IdempotencyKey == request.IdempotencyKey);
                if (existing is not null)
                {
                    return ValueTask.FromResult(new EnqueueResult(
                        existing.Id,
                        existing.Id,
                        queue,
                        request.Lane,
                        Sha256Digest.Compute(request.PayloadJson),
                        EnqueueStatus.Deduplicated));
                }
            }

            long id = Interlocked.Increment(ref _nextId);
            Entries.Add(new FakeQueueEntry { Id = id, Queue = queue, Request = request });
            return ValueTask.FromResult(new EnqueueResult(
                id,
                id,
                queue,
                request.Lane,
                Sha256Digest.Compute(request.PayloadJson),
                EnqueueStatus.Enqueued));
        }

        public async ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct)
        {
            var results = new List<EnqueueResult>(batch.Count);
            foreach (EnqueueRequest req in batch)
            {
                results.Add(await EnqueueAsync(queue, req, ct));
            }
            return results;
        }

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) =>
            throw new NotSupportedException();

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            ValueTask.FromResult<IReadOnlyList<QueueLease>>(Array.Empty<QueueLease>());

        public IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct) =>
            throw new NotSupportedException();

        public bool AckResult { get; set; } = true;

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct)
        {
            if (!AckResult)
            {
                return ValueTask.FromResult(false);
            }

            AckedIds.Add(lease.Id);
            FakeQueueEntry? entry = Entries.FirstOrDefault(e => e.Id == lease.Id);
            if (entry is not null)
            {
                entry.Acked = true;
            }
            return ValueTask.FromResult(true);
        }

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct)
        {
            Nacked.Add((lease.Id, failure));
            return ValueTask.FromResult(failure.Permanent ? NackOutcome.DeadLettered : NackOutcome.Requeued);
        }

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) =>
            ValueTask.FromResult(true);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct)
        {
            FakeQueueEntry? entry = Entries.FirstOrDefault(
                e => e.Queue == queue && !e.Cancelled && !e.Acked && e.Request.IdempotencyKey == idempotencyKey);
            if (entry is null)
            {
                return ValueTask.FromResult(false);
            }

            entry.Cancelled = true;
            return ValueTask.FromResult(true);
        }

        public QueueLease LeaseLast()
        {
            FakeQueueEntry entry = Entries[^1];
            return new QueueLease(
                entry.Id,
                entry.Id,
                entry.Queue,
                entry.Request.Lane,
                entry.Request.PayloadJson,
                Sha256Digest.Compute(entry.Request.PayloadJson),
                Attempt: 1,
                MaxAttempts: entry.Request.MaxAttempts,
                LeaseToken: 1,
                LeaseOwner: "test-worker",
                LeaseExpiresAt: DateTimeOffset.UtcNow.AddSeconds(30),
                OrderingKey: entry.Request.OrderingKey,
                IdempotencyKey: entry.Request.IdempotencyKey);
        }
    }

    private sealed class TestAuthHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger,
        UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            if (!Request.Headers.TryGetValue("X-Test-User", out var values) || string.IsNullOrWhiteSpace(values.ToString()))
            {
                return Task.FromResult(AuthenticateResult.NoResult());
            }

            var claims = new[] { new Claim(ClaimTypes.NameIdentifier, values.ToString()) };
            var identity = new ClaimsIdentity(claims, Scheme.Name);
            var principal = new ClaimsPrincipal(identity);
            var ticket = new AuthenticationTicket(principal, Scheme.Name);
            return Task.FromResult(AuthenticateResult.Success(ticket));
        }
    }
}
