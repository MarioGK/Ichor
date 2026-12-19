using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Voice;

namespace Noe.Web.Tests.Voice;

public sealed class VoiceCascadeEndToEndTests : IDisposable
{
    private const string SecretToken = "noe-e2e-homelab-secret-token-9f3a7c1d";
    private const string ExpectedModel = "whisper-large-v3-turbo";

    private readonly string _root = Directory.CreateTempSubdirectory("noe-voice-e2e-").FullName;

    public void Dispose()
    {
        if (Directory.Exists(_root))
            Directory.Delete(_root, recursive: true);
    }

    // -------------------------------------------------------------------------
    // 1. Priority 1 -> 2 -> 3 capability matrix
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(true, true, true, VoiceInputTier.ModelAudio)]
    [InlineData(true, true, false, VoiceInputTier.ModelAudio)]
    [InlineData(true, false, true, VoiceInputTier.ModelAudio)]
    [InlineData(true, false, false, VoiceInputTier.ModelAudio)]
    [InlineData(false, true, true, VoiceInputTier.BrowserStt)]
    [InlineData(false, true, false, VoiceInputTier.BrowserStt)]
    [InlineData(false, false, true, VoiceInputTier.HomeLabSttProxy)]
    [InlineData(false, false, false, VoiceInputTier.Unavailable)]
    public async Task Capabilities_EnforcesStrictPriorityMatrix(
        bool modelSupportsAudio,
        bool browserStt,
        bool proxyConfigured,
        VoiceInputTier expectedTier)
    {
        await using var proxy = proxyConfigured ? await FakeHomeLabSttProxyServer.StartAsync() : null;
        var options = proxyConfigured
            ? new VoiceOptions { BaseUrl = proxy!.BaseUrl, Token = SecretToken, Model = ExpectedModel }
            : new VoiceOptions { BaseUrl = null, Token = null, Model = ExpectedModel };

        await using var app = await StartWebAppAsync(
            options,
            resolveModel: (_, _) => Task.FromResult<(string?, string?, bool)>(
                ("google", modelSupportsAudio ? "gemini-2.5-pro" : "claude-sonnet-4", modelSupportsAudio)));

        using var client = CreateWorkspaceClient(app, "ws-matrix");
        using var response = await client.GetAsync($"/api/voice/capabilities?browserStt={browserStt.ToString().ToLowerInvariant()}");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.True(response.Headers.CacheControl is { Private: true, NoStore: true });

        var caps = await response.Content.ReadFromJsonAsync<VoiceCapabilitiesDto>();
        Assert.NotNull(caps);
        Assert.Equal(expectedTier, caps.RecommendedTier);
        Assert.Equal(modelSupportsAudio, caps.ModelSupportsAudio);
        Assert.Equal("google", caps.ActiveProviderId);
        Assert.Equal(modelSupportsAudio ? "gemini-2.5-pro" : "claude-sonnet-4", caps.ActiveModelId);
        Assert.Equal(proxyConfigured, caps.HomeLabProxyConfigured);
        Assert.Equal(proxyConfigured ? ExpectedModel : null, caps.HomeLabProxyModel);
        Assert.Equal(VoiceOptions.MaximumBytes, caps.MaxAudioBytes);
        Assert.Contains("audio/wav", caps.SupportedMediaTypes);
        Assert.Contains("audio/ogg", caps.SupportedMediaTypes);
        Assert.Contains("audio/webm", caps.SupportedMediaTypes);
    }

    [Fact]
    public async Task Capabilities_DefaultsBrowserSttToTrueAndScopesThreadVisibilityByWorkspace()
    {
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync();
        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };

        var alphaWorkspace = new WorkspaceId("ws-alpha");
        var betaWorkspace = new WorkspaceId("ws-beta");
        var alphaThread = new ThreadId("thread-audio-alpha");

        var projections = Substitute.For<INoeProjectionReader>();
        projections.GetSidebarAsync(alphaWorkspace, Arg.Any<CancellationToken>())
            .Returns(new SidebarProjection(
                [
                    new ProjectBotSummary(
                        new ProjectId("proj-alpha"), "alpha", "Alpha", "#38bdf8",
                        alphaThread, ThreadStatus.Idle, 0, 0, 0, false, 1, DateTimeOffset.UtcNow)
                ],
                [], 0, 0, 0, 0, 1));
        projections.GetSidebarAsync(betaWorkspace, Arg.Any<CancellationToken>())
            .Returns(new SidebarProjection([], [], 0, 0, 0, 0, 1));

        await using var app = await StartWebAppAsync(
            options,
            resolveModel: (threadId, _) => Task.FromResult<(string?, string?, bool)>(
                threadId == alphaThread
                    ? ("google", "gemini-2.5-pro", true)
                    : ("anthropic", "claude-sonnet-4", false)),
            projections: projections);

        using var alphaClient = CreateWorkspaceClient(app, alphaWorkspace.Value);
        using var betaClient = CreateWorkspaceClient(app, betaWorkspace.Value);

        // Omitting browserStt defaults to true -> BrowserStt when no audio model is resolved.
        var defaultCaps = await alphaClient.GetFromJsonAsync<VoiceCapabilitiesDto>("/api/voice/capabilities");
        Assert.NotNull(defaultCaps);
        Assert.False(defaultCaps.ModelSupportsAudio);
        Assert.Equal(VoiceInputTier.BrowserStt, defaultCaps.RecommendedTier);

        // Owner workspace resolving its audio-capable thread receives Tier 1 ModelAudio even with browserStt=false.
        var alphaThreadCaps = await alphaClient.GetFromJsonAsync<VoiceCapabilitiesDto>(
            $"/api/voice/capabilities?threadId={alphaThread.Value}&browserStt=false");
        Assert.NotNull(alphaThreadCaps);
        Assert.True(alphaThreadCaps.ModelSupportsAudio);
        Assert.Equal(VoiceInputTier.ModelAudio, alphaThreadCaps.RecommendedTier);

        // Another workspace passing alpha's threadId cannot inspect alpha's thread model and falls back to Tier 3 proxy.
        var betaThreadCaps = await betaClient.GetFromJsonAsync<VoiceCapabilitiesDto>(
            $"/api/voice/capabilities?threadId={alphaThread.Value}&browserStt=false");
        Assert.NotNull(betaThreadCaps);
        Assert.False(betaThreadCaps.ModelSupportsAudio);
        Assert.Equal(VoiceInputTier.HomeLabSttProxy, betaThreadCaps.RecommendedTier);

        // Invalid threadId format is rejected with 400.
        using var invalidThreadResponse = await alphaClient.GetAsync("/api/voice/capabilities?threadId=%20");
        Assert.Equal(HttpStatusCode.BadRequest, invalidThreadResponse.StatusCode);
    }

    // -------------------------------------------------------------------------
    // 2. Real audio container upload + playback + server-side proxy transcription
    // -------------------------------------------------------------------------

    [Fact]
    public async Task WavSnippet_UploadPlaybackCrossWorkspaceIsolationAndProxyTranscription_EndToEnd()
    {
        var wavBytes = CreateMinimalValidWav(sampleCount: 160);
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync((req, _) =>
            Task.FromResult(Results.Json(new
            {
                text = $"transcribed wav ({req.AudioBytes.Length} bytes)",
                language = req.Language ?? "en"
            })));

        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);

        using var alphaClient = CreateWorkspaceClient(app, "ws-alpha");
        using var betaClient = CreateWorkspaceClient(app, "ws-beta");

        // Upload valid WAV via POST /api/voice/snippets
        using var uploadContent = new ByteArrayContent(wavBytes)
        {
            Headers = { ContentType = new MediaTypeHeaderValue("audio/wav") }
        };
        using var uploadResponse = await alphaClient.PostAsync("/api/voice/snippets", uploadContent);
        Assert.Equal(HttpStatusCode.Created, uploadResponse.StatusCode);
        Assert.True(uploadResponse.Headers.CacheControl is { Private: true, NoStore: true });

        var snippet = await uploadResponse.Content.ReadFromJsonAsync<VoiceSnippetDto>();
        Assert.NotNull(snippet);
        Assert.Equal($"/api/voice/snippets/{snippet.SnippetId}", snippet.PlaybackUrl);
        Assert.Equal(snippet.PlaybackUrl, uploadResponse.Headers.Location?.OriginalString);
        Assert.Equal("audio/wav", snippet.MediaType);
        Assert.Equal(wavBytes.Length, snippet.SizeBytes);
        Assert.EndsWith(".wav", snippet.FileName, StringComparison.Ordinal);

        // Verify GET /api/voice/snippets/{id} returns exact bytes with no-store & nosniff
        using var playbackResponse = await alphaClient.GetAsync(snippet.PlaybackUrl);
        Assert.Equal(HttpStatusCode.OK, playbackResponse.StatusCode);
        Assert.Equal("audio/wav", playbackResponse.Content.Headers.ContentType?.MediaType);
        Assert.True(playbackResponse.Headers.CacheControl is { Private: true, NoStore: true });
        Assert.Equal("nosniff", playbackResponse.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("bytes", playbackResponse.Headers.AcceptRanges.Single());
        Assert.Equal(wavBytes, await playbackResponse.Content.ReadAsByteArrayAsync());

        // Cross-workspace playback & snippet transcription must return 404 without calling proxy
        using var crossPlayback = await betaClient.GetAsync(snippet.PlaybackUrl);
        Assert.Equal(HttpStatusCode.NotFound, crossPlayback.StatusCode);

        using var crossTranscribe = await betaClient.PostAsJsonAsync(
            "/api/voice/transcribe",
            new { snippetId = snippet.SnippetId, language = "en" });
        Assert.Equal(HttpStatusCode.NotFound, crossTranscribe.StatusCode);
        Assert.Empty(proxy.Requests);

        // Transcribe by {snippetId} against real local Kestrel fake stt-proxy
        using var snippetTranscribeResponse = await alphaClient.PostAsJsonAsync(
            "/api/voice/transcribe",
            new { snippetId = snippet.SnippetId, language = "en" });
        Assert.Equal(HttpStatusCode.OK, snippetTranscribeResponse.StatusCode);
        Assert.True(snippetTranscribeResponse.Headers.CacheControl is { Private: true, NoStore: true });

        var snippetTranscript = await snippetTranscribeResponse.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>();
        Assert.NotNull(snippetTranscript);
        Assert.Equal($"transcribed wav ({wavBytes.Length} bytes)", snippetTranscript.Text);
        Assert.Equal("en", snippetTranscript.DetectedLanguage);
        Assert.Equal("homelab", snippetTranscript.Source);
        Assert.True(snippetTranscript.ElapsedMs >= 0);

        Assert.True(proxy.Requests.TryDequeue(out var capturedSnippetReq));
        Assert.Equal("Bearer " + SecretToken, capturedSnippetReq.Authorization);
        Assert.Equal(ExpectedModel, capturedSnippetReq.Model);
        Assert.Equal("en", capturedSnippetReq.Language);
        Assert.Equal("voice.wav", capturedSnippetReq.FileName);
        Assert.Equal("audio/wav", capturedSnippetReq.MediaType);
        Assert.Equal(wavBytes, capturedSnippetReq.AudioBytes);

        // Transcribe via direct multipart upload against real local Kestrel fake stt-proxy
        using var multipart = new MultipartFormDataContent();
        var fileContent = new ByteArrayContent(wavBytes);
        fileContent.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
        multipart.Add(fileContent, "file", "recording.wav");
        multipart.Add(new StringContent("pt"), "language");

        using var multipartResponse = await alphaClient.PostAsync("/api/voice/transcribe", multipart);
        Assert.Equal(HttpStatusCode.OK, multipartResponse.StatusCode);

        var multipartTranscript = await multipartResponse.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>();
        Assert.NotNull(multipartTranscript);
        Assert.Equal($"transcribed wav ({wavBytes.Length} bytes)", multipartTranscript.Text);
        Assert.Equal("pt", multipartTranscript.DetectedLanguage);
        Assert.Equal("homelab", multipartTranscript.Source);

        Assert.True(proxy.Requests.TryDequeue(out var capturedMultipartReq));
        Assert.Equal("Bearer " + SecretToken, capturedMultipartReq.Authorization);
        Assert.Equal(ExpectedModel, capturedMultipartReq.Model);
        Assert.Equal("pt", capturedMultipartReq.Language);
        Assert.Equal("voice.wav", capturedMultipartReq.FileName);
        Assert.Equal("audio/wav", capturedMultipartReq.MediaType);
        Assert.Equal(wavBytes, capturedMultipartReq.AudioBytes);
    }

    [Fact]
    public async Task OggOpusSnippet_UploadPlaybackCrossWorkspaceIsolationAndProxyTranscription_EndToEnd()
    {
        var oggBytes = CreateMinimalValidOggOpus();
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync((req, _) =>
            Task.FromResult(Results.Json(new
            {
                text = $"transcribed ogg-opus ({req.AudioBytes.Length} bytes)",
                language = "en"
            })));

        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);

        using var alphaClient = CreateWorkspaceClient(app, "ws-alpha");
        using var betaClient = CreateWorkspaceClient(app, "ws-beta");

        // Upload valid Ogg/Opus via multipart POST /api/voice/snippets
        using var uploadForm = new MultipartFormDataContent();
        var oggPart = new ByteArrayContent(oggBytes);
        oggPart.Headers.ContentType = MediaTypeHeaderValue.Parse("audio/ogg; codecs=opus");
        uploadForm.Add(oggPart, "file", "memo.ogg");

        using var uploadResponse = await alphaClient.PostAsync("/api/voice/snippets", uploadForm);
        Assert.Equal(HttpStatusCode.Created, uploadResponse.StatusCode);

        var snippet = await uploadResponse.Content.ReadFromJsonAsync<VoiceSnippetDto>();
        Assert.NotNull(snippet);
        Assert.Equal("audio/ogg", snippet.MediaType);
        Assert.Equal(oggBytes.Length, snippet.SizeBytes);
        Assert.EndsWith(".ogg", snippet.FileName, StringComparison.Ordinal);

        // Playback returns exact Ogg/Opus bytes with no-store & nosniff
        using var playbackResponse = await alphaClient.GetAsync(snippet.PlaybackUrl);
        Assert.Equal(HttpStatusCode.OK, playbackResponse.StatusCode);
        Assert.Equal("audio/ogg", playbackResponse.Content.Headers.ContentType?.MediaType);
        Assert.True(playbackResponse.Headers.CacheControl is { Private: true, NoStore: true });
        Assert.Equal("nosniff", playbackResponse.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal(oggBytes, await playbackResponse.Content.ReadAsByteArrayAsync());

        // Cross-workspace playback returns 404
        using var crossPlayback = await betaClient.GetAsync(snippet.PlaybackUrl);
        Assert.Equal(HttpStatusCode.NotFound, crossPlayback.StatusCode);

        // Transcribe by {snippetId} (without optional language hint)
        using var snippetTranscribe = await alphaClient.PostAsJsonAsync(
            "/api/voice/transcribe",
            new { snippetId = snippet.SnippetId });
        Assert.Equal(HttpStatusCode.OK, snippetTranscribe.StatusCode);

        var snippetResult = await snippetTranscribe.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>();
        Assert.NotNull(snippetResult);
        Assert.Equal($"transcribed ogg-opus ({oggBytes.Length} bytes)", snippetResult.Text);
        Assert.Equal("homelab", snippetResult.Source);

        Assert.True(proxy.Requests.TryDequeue(out var capturedSnippetReq));
        Assert.Equal("Bearer " + SecretToken, capturedSnippetReq.Authorization);
        Assert.Equal(ExpectedModel, capturedSnippetReq.Model);
        Assert.Null(capturedSnippetReq.Language);
        Assert.Equal("voice.ogg", capturedSnippetReq.FileName);
        Assert.Equal("audio/ogg", capturedSnippetReq.MediaType);
        Assert.Equal(oggBytes, capturedSnippetReq.AudioBytes);

        // Transcribe via multipart Ogg/Opus
        using var transcribeForm = new MultipartFormDataContent();
        var transcribePart = new ByteArrayContent(oggBytes);
        transcribePart.Headers.ContentType = MediaTypeHeaderValue.Parse("audio/ogg; codecs=opus");
        transcribeForm.Add(transcribePart, "file", "live.ogg");

        using var multipartResponse = await alphaClient.PostAsync("/api/voice/transcribe", transcribeForm);
        Assert.Equal(HttpStatusCode.OK, multipartResponse.StatusCode);

        var multipartResult = await multipartResponse.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>();
        Assert.NotNull(multipartResult);
        Assert.Equal($"transcribed ogg-opus ({oggBytes.Length} bytes)", multipartResult.Text);
        Assert.Equal("homelab", multipartResult.Source);

        Assert.True(proxy.Requests.TryDequeue(out var capturedMultipartReq));
        Assert.Equal("Bearer " + SecretToken, capturedMultipartReq.Authorization);
        Assert.Equal(ExpectedModel, capturedMultipartReq.Model);
        Assert.Equal("voice.ogg", capturedMultipartReq.FileName);
        Assert.Equal("audio/ogg", capturedMultipartReq.MediaType);
        Assert.Equal(oggBytes, capturedMultipartReq.AudioBytes);
    }

    [Fact]
    public async Task ProxyHealthEndpoint_QueriesLocalProxyWithoutBearerAndMasksHost()
    {
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync();
        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);

        using var client = CreateWorkspaceClient(app, "ws-health");
        using var response = await client.PostAsync("/api/voice/proxy/test", content: null);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var status = await response.Content.ReadFromJsonAsync<VoiceProxyStatusDto>();
        Assert.NotNull(status);
        Assert.True(status.Configured);
        Assert.True(status.Healthy);
        Assert.Equal(ExpectedModel, status.Model);
        Assert.NotNull(status.LatencyMs);
        Assert.Null(status.Error);
        Assert.NotNull(status.EndpointDisplay);
        Assert.DoesNotContain("127.0.0.1", status.EndpointDisplay, StringComparison.Ordinal);
        Assert.DoesNotContain(SecretToken, JsonSerializer.Serialize(status), StringComparison.Ordinal);

        Assert.True(proxy.HealthRequests.TryDequeue(out var healthReq));
        Assert.True(string.IsNullOrEmpty(healthReq.Authorization));
    }

    // -------------------------------------------------------------------------
    // 3. Failure & security hardening
    // -------------------------------------------------------------------------

    [Fact]
    public async Task SpoofedAudioPayloads_AreRejectedWith400WithoutStoringOrForwarding()
    {
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync();
        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);

        using var client = CreateWorkspaceClient(app, "ws-security");
        var htmlPayload = Encoding.UTF8.GetBytes("<!doctype html><html><body><script>alert('xss')</script></body></html>");

        // Spoofed .wav multipart upload containing HTML -> 400
        using (var spoofedSnippetForm = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(htmlPayload);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            spoofedSnippetForm.Add(part, "file", "spoofed.wav");

            using var resp = await client.PostAsync("/api/voice/snippets", spoofedSnippetForm);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        }

        // Spoofed .wav multipart transcribe containing HTML -> 400
        using (var spoofedTranscribeForm = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(htmlPayload);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            spoofedTranscribeForm.Add(part, "file", "spoofed.wav");

            using var resp = await client.PostAsync("/api/voice/transcribe", spoofedTranscribeForm);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        }

        // Spoofed raw audio/wav containing plain text -> 400
        using (var rawText = new ByteArrayContent(Encoding.UTF8.GetBytes("plain text masquerading as wav audio")))
        {
            rawText.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            using var resp = await client.PostAsync("/api/voice/snippets", rawText);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        }

        // Spoofed .ogg containing HTML -> 400
        using (var spoofedOggForm = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(htmlPayload);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/ogg");
            spoofedOggForm.Add(part, "file", "spoofed.ogg");

            using var resp = await client.PostAsync("/api/voice/snippets", spoofedOggForm);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        }

        // Valid WAV bytes with mismatched extension (.html) -> 400
        using (var wrongExtForm = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(CreateMinimalValidWav(sampleCount: 32));
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            wrongExtForm.Add(part, "file", "payload.html");

            using var resp = await client.PostAsync("/api/voice/snippets", wrongExtForm);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        }

        // Nothing stored on disk and nothing forwarded to stt-proxy
        Assert.Empty(Directory.GetFileSystemEntries(_root));
        Assert.Empty(proxy.Requests);
    }

    [Fact]
    public async Task OversizedAudio_ExceedingMaxAudioBytes_IsRejectedWith413()
    {
        const long maxAudioBytes = 512;
        var oversizedWav = CreateMinimalValidWav(sampleCount: 512); // 44 + 1024 = 1068 bytes > 512
        Assert.True(oversizedWav.Length > maxAudioBytes);

        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync();
        var options = new VoiceOptions
        {
            BaseUrl = proxy.BaseUrl,
            Token = SecretToken,
            Model = ExpectedModel,
            MaxAudioBytes = maxAudioBytes
        };
        await using var app = await StartWebAppAsync(options);

        using var client = CreateWorkspaceClient(app, "ws-limit");

        // 1. Raw audio/wav with known Content-Length -> 413
        using (var rawKnown = new ByteArrayContent(oversizedWav))
        {
            rawKnown.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            using var resp = await client.PostAsync("/api/voice/snippets", rawKnown);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        }

        // 2. Raw audio/wav with unknown Content-Length (streaming body) -> 413
        using (var rawChunked = new UnknownLengthContent(oversizedWav, "audio/wav"))
        {
            using var resp = await client.PostAsync("/api/voice/snippets", rawChunked);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        }

        // 3. Multipart file to /api/voice/snippets -> 413
        using (var form = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(oversizedWav);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            form.Add(part, "file", "large.wav");
            using var resp = await client.PostAsync("/api/voice/snippets", form);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        }

        // 4. Multipart file to /api/voice/transcribe -> 413
        using (var form = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(oversizedWav);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            form.Add(part, "file", "large.wav");
            using var resp = await client.PostAsync("/api/voice/transcribe", form);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, resp.StatusCode);
        }

        Assert.Empty(Directory.GetFileSystemEntries(_root));
        Assert.Empty(proxy.Requests);
    }

    [Fact]
    public async Task Proxy429RateLimit_PropagatesRetryAfterWithoutLeakingBearerTokenInResponseOrLogs()
    {
        var wavBytes = CreateMinimalValidWav(sampleCount: 64);
        var logs = new LogCaptureProvider();

        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync((_, http) =>
        {
            http.Response.Headers.RetryAfter = "23";
            return Task.FromResult(Results.Text(
                $"rate limit exceeded for Authorization: Bearer {SecretToken}",
                contentType: "application/json",
                statusCode: StatusCodes.Status429TooManyRequests));
        });

        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options, logs: logs);

        using var client = CreateWorkspaceClient(app, "ws-ratelimit");

        // Upload a valid snippet first so we can test both {snippetId} and multipart 429 paths
        using var upload = new ByteArrayContent(wavBytes) { Headers = { ContentType = new MediaTypeHeaderValue("audio/wav") } };
        using var uploadResp = await client.PostAsync("/api/voice/snippets", upload);
        Assert.Equal(HttpStatusCode.Created, uploadResp.StatusCode);
        var snippet = (await uploadResp.Content.ReadFromJsonAsync<VoiceSnippetDto>())!;

        // 1. JSON {snippetId} transcribe -> 429 + Retry-After: 23 + clean error JSON
        using (var resp = await client.PostAsJsonAsync("/api/voice/transcribe", new { snippetId = snippet.SnippetId }))
        {
            Assert.Equal(HttpStatusCode.TooManyRequests, resp.StatusCode);
            Assert.Equal("23", resp.Headers.RetryAfter?.ToString());

            var body = await resp.Content.ReadAsStringAsync();
            Assert.DoesNotContain(SecretToken, body, StringComparison.Ordinal);
            using var doc = JsonDocument.Parse(body);
            Assert.Equal("proxy_rate_limited", doc.RootElement.GetProperty("error").GetString());
        }

        // 2. Multipart transcribe -> 429 + Retry-After: 23 + clean error JSON
        using (var form = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(wavBytes);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            form.Add(part, "file", "clip.wav");

            using var resp = await client.PostAsync("/api/voice/transcribe", form);
            Assert.Equal(HttpStatusCode.TooManyRequests, resp.StatusCode);
            Assert.Equal("23", resp.Headers.RetryAfter?.ToString());

            var body = await resp.Content.ReadAsStringAsync();
            Assert.DoesNotContain(SecretToken, body, StringComparison.Ordinal);
            using var doc = JsonDocument.Parse(body);
            Assert.Equal("proxy_rate_limited", doc.RootElement.GetProperty("error").GetString());
        }

        // Verify no log entry at any level leaked the bearer token
        Assert.All(logs.Entries, entry => Assert.DoesNotContain(SecretToken, entry, StringComparison.Ordinal));
    }

    [Fact]
    public async Task ProxyUpstreamErrorsAndTokenEcho_NeverLeakBearerTokenInResponseOrLogs()
    {
        var wavBytes = CreateMinimalValidWav(sampleCount: 64);
        var logs = new LogCaptureProvider();
        var failUpstream = true;

        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync((_, _) =>
            failUpstream
                ? Task.FromResult(Results.Text(
                    $"upstream crash involving Bearer {SecretToken}",
                    statusCode: StatusCodes.Status500InternalServerError))
                : Task.FromResult(Results.Json(new
                {
                    text = $"echoed {SecretToken} safely",
                    language = $"en-{SecretToken}"
                })));

        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options, logs: logs);
        using var client = CreateWorkspaceClient(app, "ws-redact");

        // Upstream 500 -> mapped to 502 with no secret leak
        using (var form = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(wavBytes);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            form.Add(part, "file", "clip.wav");

            using var resp = await client.PostAsync("/api/voice/transcribe", form);
            Assert.Equal(HttpStatusCode.BadGateway, resp.StatusCode);

            var body = await resp.Content.ReadAsStringAsync();
            Assert.DoesNotContain(SecretToken, body, StringComparison.Ordinal);
            using var doc = JsonDocument.Parse(body);
            Assert.Equal("proxy_error", doc.RootElement.GetProperty("error").GetString());
        }

        // Upstream 200 echoing token in transcript/language -> redacted in DTO
        failUpstream = false;
        using (var form = new MultipartFormDataContent())
        {
            var part = new ByteArrayContent(wavBytes);
            part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            form.Add(part, "file", "clip.wav");

            using var resp = await client.PostAsync("/api/voice/transcribe", form);
            Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

            var body = await resp.Content.ReadAsStringAsync();
            Assert.DoesNotContain(SecretToken, body, StringComparison.Ordinal);
            var dto = JsonSerializer.Deserialize<VoiceTranscribeResultDto>(body, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            Assert.NotNull(dto);
            Assert.Equal("echoed [redacted] safely", dto.Text);
            Assert.Equal("en-[redacted]", dto.DetectedLanguage);
            Assert.Equal("homelab", dto.Source);
        }

        Assert.All(logs.Entries, entry => Assert.DoesNotContain(SecretToken, entry, StringComparison.Ordinal));
    }

    [Fact]
    public async Task UnconfiguredProxy_Returns503ForTranscribeAndKeepsSnippetTierWorking()
    {
        var wavBytes = CreateMinimalValidWav(sampleCount: 64);
        var options = new VoiceOptions { BaseUrl = null, Token = null, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);
        using var client = CreateWorkspaceClient(app, "ws-noproxy");

        // Capabilities reports proxy unconfigured and Unavailable when browserStt=false
        var caps = await client.GetFromJsonAsync<VoiceCapabilitiesDto>("/api/voice/capabilities?browserStt=false");
        Assert.NotNull(caps);
        Assert.False(caps.HomeLabProxyConfigured);
        Assert.Null(caps.HomeLabProxyModel);
        Assert.Equal(VoiceInputTier.Unavailable, caps.RecommendedTier);

        // Tier 1 snippet upload + playback still works when proxy is unconfigured
        using var upload = new ByteArrayContent(wavBytes) { Headers = { ContentType = new MediaTypeHeaderValue("audio/wav") } };
        using var uploadResp = await client.PostAsync("/api/voice/snippets", upload);
        Assert.Equal(HttpStatusCode.Created, uploadResp.StatusCode);
        var snippet = (await uploadResp.Content.ReadFromJsonAsync<VoiceSnippetDto>())!;

        using var playResp = await client.GetAsync(snippet.PlaybackUrl);
        Assert.Equal(HttpStatusCode.OK, playResp.StatusCode);
        Assert.Equal(wavBytes, await playResp.Content.ReadAsByteArrayAsync());

        // Both JSON {snippetId} and multipart transcribe return 503 Service Unavailable
        using var jsonTranscribe = await client.PostAsJsonAsync("/api/voice/transcribe", new { snippetId = snippet.SnippetId });
        Assert.Equal(HttpStatusCode.ServiceUnavailable, jsonTranscribe.StatusCode);

        using var form = new MultipartFormDataContent();
        var part = new ByteArrayContent(wavBytes);
        part.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
        form.Add(part, "file", "clip.wav");
        using var multipartTranscribe = await client.PostAsync("/api/voice/transcribe", form);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, multipartTranscribe.StatusCode);

        // Health probe reports proxy_unconfigured cleanly
        using var healthResp = await client.PostAsync("/api/voice/proxy/test", content: null);
        Assert.Equal(HttpStatusCode.OK, healthResp.StatusCode);
        var health = await healthResp.Content.ReadFromJsonAsync<VoiceProxyStatusDto>();
        Assert.NotNull(health);
        Assert.False(health.Configured);
        Assert.False(health.Healthy);
        Assert.Equal("proxy_unconfigured", health.Error);
    }

    [Fact]
    public async Task AuthAndCsrfGuards_ProtectAllVoiceEndpoints()
    {
        await using var proxy = await FakeHomeLabSttProxyServer.StartAsync();
        var options = new VoiceOptions { BaseUrl = proxy.BaseUrl, Token = SecretToken, Model = ExpectedModel };
        await using var app = await StartWebAppAsync(options);

        // Unauthenticated client -> 401
        using var anon = app.GetTestClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync("/api/voice/capabilities")).StatusCode);
        using (var wav = new ByteArrayContent(CreateMinimalValidWav(32)) { Headers = { ContentType = new MediaTypeHeaderValue("audio/wav") } })
            Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsync("/api/voice/snippets", wav)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.PostAsJsonAsync("/api/voice/transcribe", new { snippetId = "00000000000000000000000000000000" })).StatusCode);

        // Authenticated client missing X-Noe-Csrf header -> 403 on writes, 200 on read
        using var noCsrf = app.GetTestClient();
        noCsrf.DefaultRequestHeaders.Add("X-Test-Workspace", "ws-csrf");
        Assert.Equal(HttpStatusCode.OK, (await noCsrf.GetAsync("/api/voice/capabilities")).StatusCode);
        using (var wav = new ByteArrayContent(CreateMinimalValidWav(32)) { Headers = { ContentType = new MediaTypeHeaderValue("audio/wav") } })
            Assert.Equal(HttpStatusCode.Forbidden, (await noCsrf.PostAsync("/api/voice/snippets", wav)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await noCsrf.PostAsJsonAsync("/api/voice/transcribe", new { snippetId = "00000000000000000000000000000000" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await noCsrf.PostAsync("/api/voice/proxy/test", null)).StatusCode);
    }

    // -------------------------------------------------------------------------
    // Test host & fake Kestrel HomeLab stt-proxy helpers
    // -------------------------------------------------------------------------

    private async Task<WebApplication> StartWebAppAsync(
        VoiceOptions options,
        Func<ThreadId?, CancellationToken, Task<(string? ProviderId, string? ModelId, bool SupportsAudio)>>? resolveModel = null,
        INoeProjectionReader? projections = null,
        LogCaptureProvider? logs = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        if (logs is not null)
        {
            builder.Logging.SetMinimumLevel(LogLevel.Trace);
            builder.Logging.AddProvider(logs);
        }

        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeWebVoice(_root, options);

        if (resolveModel is not null || projections is not null)
        {
            builder.Services.Replace(ServiceDescriptor.Scoped<INoeVoiceCapabilityService>(sp =>
                new VoiceCapabilityService(
                    sp.GetRequiredService<VoiceOptions>(),
                    sp.GetRequiredService<HomeLabSttProxyClient>(),
                    resolveModel,
                    projections)));
        }

        var app = builder.Build();
        var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        app.Use(async (context, next) =>
        {
            if (context.Request.Headers.TryGetValue("X-Test-Workspace", out var workspace))
            {
                var wsId = new WorkspaceId(workspace.ToString());
                var uid = new UserId("voice-e2e-user");
                context.Items[principalKey] = new Principal(
                    PrincipalKind.User, uid, WorkspaceRole.Collaborator, new SessionId("ses-voice"), WorkspaceId: wsId);
                context.User = new ClaimsPrincipal(new ClaimsIdentity(
                    [
                        new Claim("sub", uid.Value),
                        new Claim("noe:workspace", wsId.Value)
                    ],
                    authenticationType: "TestAuth"));
            }

            await next();
        });

        app.MapNoeVoiceEndpoints();
        await app.StartAsync();
        return app;
    }

    private static HttpClient CreateWorkspaceClient(WebApplication app, string workspaceId)
    {
        var client = app.GetTestClient();
        client.DefaultRequestHeaders.Add("X-Test-Workspace", workspaceId);
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return client;
    }

    /// <summary>
    /// Generates a valid minimal 16 kHz, 16-bit mono PCM WAV container with RIFF/WAVE/fmt/data chunks.
    /// </summary>
    private static byte[] CreateMinimalValidWav(int sampleCount)
    {
        const int sampleRate = 16_000;
        const short channels = 1;
        const short bitsPerSample = 16;
        const short blockAlign = channels * (bitsPerSample / 8);
        const int byteRate = sampleRate * blockAlign;

        var dataLength = sampleCount * blockAlign;
        var buffer = new byte[44 + dataLength];
        var span = buffer.AsSpan();

        "RIFF"u8.CopyTo(span[0..4]);
        BinaryPrimitives.WriteInt32LittleEndian(span[4..8], 36 + dataLength);
        "WAVE"u8.CopyTo(span[8..12]);
        "fmt "u8.CopyTo(span[12..16]);
        BinaryPrimitives.WriteInt32LittleEndian(span[16..20], 16);
        BinaryPrimitives.WriteInt16LittleEndian(span[20..22], 1); // PCM
        BinaryPrimitives.WriteInt16LittleEndian(span[22..24], channels);
        BinaryPrimitives.WriteInt32LittleEndian(span[24..28], sampleRate);
        BinaryPrimitives.WriteInt32LittleEndian(span[28..32], byteRate);
        BinaryPrimitives.WriteInt16LittleEndian(span[32..34], blockAlign);
        BinaryPrimitives.WriteInt16LittleEndian(span[34..36], bitsPerSample);
        "data"u8.CopyTo(span[36..40]);
        BinaryPrimitives.WriteInt32LittleEndian(span[40..44], dataLength);

        for (var i = 0; i < sampleCount; i++)
        {
            var sample = (short)(Math.Sin(2 * Math.PI * 440.0 * i / sampleRate) * 12_000);
            BinaryPrimitives.WriteInt16LittleEndian(span[(44 + i * 2)..(46 + i * 2)], sample);
        }

        return buffer;
    }

    /// <summary>
    /// Generates a valid minimal RFC 7845 Ogg/Opus bitstream (BOS OpusHead page + EOS OpusTags page with Ogg CRC-32).
    /// </summary>
    private static byte[] CreateMinimalValidOggOpus()
    {
        // RFC 7845 §5.1 Identification Header ("OpusHead", 19 bytes)
        var opusHead = new byte[19];
        "OpusHead"u8.CopyTo(opusHead.AsSpan(0, 8));
        opusHead[8] = 1; // version
        opusHead[9] = 1; // mono channel count
        BinaryPrimitives.WriteUInt16LittleEndian(opusHead.AsSpan(10, 2), 312); // pre-skip
        BinaryPrimitives.WriteUInt32LittleEndian(opusHead.AsSpan(12, 4), 48_000); // input sample rate
        BinaryPrimitives.WriteInt16LittleEndian(opusHead.AsSpan(16, 2), 0); // output gain
        opusHead[18] = 0; // channel mapping family

        // RFC 7845 §5.2 Comment Header ("OpusTags", 16 bytes)
        var opusTags = new byte[16];
        "OpusTags"u8.CopyTo(opusTags.AsSpan(0, 8));
        BinaryPrimitives.WriteUInt32LittleEndian(opusTags.AsSpan(8, 4), 0); // vendor string length
        BinaryPrimitives.WriteUInt32LittleEndian(opusTags.AsSpan(12, 4), 0); // user comment list length

        var bosPage = BuildOggPage(headerType: 0x02, granulePosition: 0, serial: 0x01020304, sequence: 0, opusHead);
        var eosPage = BuildOggPage(headerType: 0x04, granulePosition: 0, serial: 0x01020304, sequence: 1, opusTags);

        return [.. bosPage, .. eosPage];
    }

    private static byte[] BuildOggPage(byte headerType, ulong granulePosition, uint serial, uint sequence, byte[] packet)
    {
        var page = new byte[27 + 1 + packet.Length];
        var span = page.AsSpan();
        "OggS"u8.CopyTo(span[0..4]);
        span[4] = 0; // capture pattern version
        span[5] = headerType;
        BinaryPrimitives.WriteUInt64LittleEndian(span[6..14], granulePosition);
        BinaryPrimitives.WriteUInt32LittleEndian(span[14..18], serial);
        BinaryPrimitives.WriteUInt32LittleEndian(span[18..22], sequence);
        BinaryPrimitives.WriteUInt32LittleEndian(span[22..26], 0); // CRC placeholder
        span[26] = 1; // 1 segment
        span[27] = (byte)packet.Length;
        packet.CopyTo(span[28..]);

        BinaryPrimitives.WriteUInt32LittleEndian(span[22..26], ComputeOggCrc32(page));
        return page;
    }

    private static uint ComputeOggCrc32(ReadOnlySpan<byte> data)
    {
        const uint poly = 0x04C11DB7;
        uint crc = 0;
        foreach (var b in data)
        {
            crc ^= (uint)b << 24;
            for (var bit = 0; bit < 8; bit++)
                crc = (crc & 0x80000000) != 0 ? (crc << 1) ^ poly : crc << 1;
        }
        return crc;
    }

    private sealed record CapturedTranscriptionRequest(
        string Authorization,
        string Model,
        string? Language,
        string FileName,
        string MediaType,
        byte[] AudioBytes);

    private sealed record CapturedHealthRequest(string Authorization);

    private sealed class FakeHomeLabSttProxyServer : IAsyncDisposable
    {
        private readonly WebApplication _app;

        private FakeHomeLabSttProxyServer(
            WebApplication app,
            string baseUrl,
            ConcurrentQueue<CapturedTranscriptionRequest> requests,
            ConcurrentQueue<CapturedHealthRequest> healthRequests)
        {
            _app = app;
            BaseUrl = baseUrl;
            Requests = requests;
            HealthRequests = healthRequests;
        }

        public string BaseUrl { get; }
        public ConcurrentQueue<CapturedTranscriptionRequest> Requests { get; }
        public ConcurrentQueue<CapturedHealthRequest> HealthRequests { get; }

        public static async Task<FakeHomeLabSttProxyServer> StartAsync(
            Func<CapturedTranscriptionRequest, HttpContext, Task<IResult>>? onTranscribe = null)
        {
            var requests = new ConcurrentQueue<CapturedTranscriptionRequest>();
            var healthRequests = new ConcurrentQueue<CapturedHealthRequest>();

            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseKestrel();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();

            var app = builder.Build();

            app.MapGet("/health", (HttpContext http) =>
            {
                healthRequests.Enqueue(new CapturedHealthRequest(http.Request.Headers.Authorization.ToString()));
                return Results.Ok(new { status = "ok" });
            });

            app.MapPost("/v1/audio/transcriptions", async (HttpContext http) =>
            {
                var form = await http.Request.ReadFormAsync(http.RequestAborted);
                var file = form.Files["file"];
                byte[] audioBytes = [];
                if (file is not null)
                {
                    await using var ms = new MemoryStream();
                    await file.CopyToAsync(ms, http.RequestAborted);
                    audioBytes = ms.ToArray();
                }

                var captured = new CapturedTranscriptionRequest(
                    Authorization: http.Request.Headers.Authorization.ToString(),
                    Model: form["model"].ToString(),
                    Language: form.TryGetValue("language", out var lang) ? lang.ToString() : null,
                    FileName: file?.FileName ?? "",
                    MediaType: file?.ContentType ?? "",
                    AudioBytes: audioBytes);

                requests.Enqueue(captured);

                if (onTranscribe is not null)
                    return await onTranscribe(captured, http);

                return Results.Json(new { text = "ok", language = captured.Language ?? "en" });
            });

            await app.StartAsync();

            var server = app.Services.GetRequiredService<IServer>();
            var address = server.Features.Get<IServerAddressesFeature>()!.Addresses.Single();
            return new FakeHomeLabSttProxyServer(app, address.TrimEnd('/') + "/v1", requests, healthRequests);
        }

        public async ValueTask DisposeAsync()
        {
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
    }

    private sealed class UnknownLengthContent : HttpContent
    {
        private readonly byte[] _bytes;

        public UnknownLengthContent(byte[] bytes, string mediaType)
        {
            _bytes = bytes;
            Headers.ContentType = new MediaTypeHeaderValue(mediaType);
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
            => stream.WriteAsync(_bytes, 0, _bytes.Length);

        protected override bool TryComputeLength(out long length)
        {
            length = -1;
            return false;
        }
    }

    private sealed class LogCaptureProvider : ILoggerProvider
    {
        public ConcurrentQueue<string> Entries { get; } = new();

        public ILogger CreateLogger(string categoryName) => new CaptureLogger(categoryName, Entries);

        public void Dispose() { }

        private sealed class CaptureLogger(string category, ConcurrentQueue<string> entries) : ILogger
        {
            public IDisposable BeginScope<TState>(TState state) where TState : notnull => NullScope.Instance;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(
                LogLevel logLevel,
                Microsoft.Extensions.Logging.EventId eventId,
                TState state,
                Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                var message = formatter(state, exception);
                entries.Enqueue($"{logLevel} [{category}] {message} {exception}");
            }
        }

        private sealed class NullScope : IDisposable
        {
            public static readonly NullScope Instance = new();
            public void Dispose() { }
        }
    }
}
