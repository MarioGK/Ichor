using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Voice;

namespace Noe.Web.Tests.Voice;

public sealed class VoicePipelineTests : IDisposable
{
    private const string Secret = "private-test-token";
    private readonly string _root = Directory.CreateTempSubdirectory("noe-voice-").FullName;
    private static readonly byte[] Wav = Convert.FromHexString("524946462600000057415645666D74201000000001000100803E0000007D00000200100064617461020000000000");
    private static VoiceOptions Options => new() { BaseUrl = "http://stt-proxy.incus:5092/v1/", Token = Secret, Model = "whisper-large-v3-turbo" };

    public void Dispose() => Directory.Delete(_root, true);

    [Fact]
    public async Task WorkspaceAndPathAreBoundAcrossRestarts()
    {
        var store = new VoiceSnippetStore(_root, Options);
        var clip = await store.SaveAsync(new("a"), new MemoryStream(Wav), "../../foo.WAV", "audio/x-wav");
        Assert.Equal(clip.SnippetId + ".wav", clip.FileName);
        Assert.Equal("audio/wav", clip.MediaType);
        Assert.Equal(Wav.Length, clip.SizeBytes);
        store = new(_root, Options);
        Assert.True(store.TryResolvePath(new("a"), clip.SnippetId, out var path, out var metadata));
        Assert.Equal(clip, metadata);
        Assert.Equal(Path.Combine(_root, "voice-snippets", "a", clip.FileName), path);
        Assert.Equal(Wav, await File.ReadAllBytesAsync(path));
        Assert.False(store.TryResolvePath(new("b"), clip.SnippetId, out _, out _));
        Assert.False(store.TryResolvePath(new("b/../a"), clip.SnippetId, out _, out _));
        Assert.False(store.TryResolvePath(new("a"), "../a/" + clip.SnippetId, out _, out _));
    }

    [Theory]
    [InlineData("audio/webm;codecs=opus", ".webm", "\u001aEß£A_OPUS", true)]
    [InlineData("audio/webm", ".webm", "\u001aEß£A_OPUSV_VP9", false)]
    [InlineData("audio/webm", ".webm", "\u001aEß£A_OPUS\u0083\u0081\u0001", false)]
    [InlineData("audio/ogg", ".ogg", "OggS\0OpusHead", true)]
    [InlineData("audio/ogg", ".ogg", "OggS\0OpusHeadtheora", false)]
    [InlineData("audio/ogg", ".ogg", "OggS", false)]
    [InlineData("audio/mp4", ".m4a", "0000ftypM4A hdlr00000000soun", false)]
    [InlineData("audio/mp4", ".m4a", "0000ftypM4A hdlr00000000sounhdlr00000000vide", false)]
    [InlineData("audio/mp4", ".m4a", "0000ftypisom", false)]
    [InlineData("audio/mpeg", ".mp3", "ÿû\u0090\0", true)]
    [InlineData("audio/mp3", ".mp3", "ID3\u0004\0\0\0\0\0\0ÿû\u0090\0", true)]
    [InlineData("audio/mpeg", ".mp3", "ID3spoof", false)]
    [InlineData("audio/wav", ".wav", "RIFF0000AVI ", false)]
    [InlineData("audio/wav", ".wav", "OggSOpusHead", false)]
    [InlineData("audio/ogg", ".wav", "OggSOpusHead", false)]
    [InlineData("video/webm", ".webm", "\u001aEß£A_OPUS", false)]
    public async Task EnforcesSignaturesAndCanonicalFormats(string type, string extension, string content, bool valid)
    {
        var store = new VoiceSnippetStore(_root, Options);
        using var stream = new MemoryStream(Encoding.Latin1.GetBytes(content));
        var save = store.SaveAsync(new("a"), stream, "voice" + extension, type);
        if (valid) Assert.EndsWith(extension, (await save).FileName);
        else await Assert.ThrowsAsync<InvalidDataException>(() => save);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Mp4ChecksAllTrackHandlersAndSkipsSampleData(bool video)
    {
        static byte[] Box(string name, byte[] body) => [0, 0, 0, (byte)(8 + body.Length), .. Encoding.ASCII.GetBytes(name), .. body];
        static byte[] Track(string handler) => Box("trak", Box("mdia", Box("hdlr", [.. new byte[8], .. Encoding.ASCII.GetBytes(handler)])));
        byte[] tracks = video ? [.. Track("soun"), .. Track("vide")] : Track("soun");
        byte[] clip = [.. Box("ftyp", "M4A "u8.ToArray()), .. Box("mdat", "hdlr00000000vide"u8.ToArray()), .. Box("moov", tracks)];
        var store = new VoiceSnippetStore(_root, Options);
        var save = store.SaveAsync(new("a"), new MemoryStream(clip), "voice.m4a", "audio/mp4");
        if (video) await Assert.ThrowsAsync<InvalidDataException>(() => save);
        else Assert.Equal("audio/mp4", (await save).MediaType);
    }

    [Fact]
    public async Task LimitsUnknownLengthBeforeWritingOrSending()
    {
        var store = new VoiceSnippetStore(_root, new() { MaxAudioBytes = Wav.Length - 1 });
        await Assert.ThrowsAnyAsync<IOException>(() => store.SaveAsync(new("a"), new Pipe(Wav), null, "audio/wav"));
        Assert.Empty(Directory.GetFileSystemEntries(_root));
        Assert.Equal(25 * 1024 * 1024, Options.MaxAudioBytes);
    }

    [Theory]
    [InlineData(true, true, true, VoiceInputTier.ModelAudio)]
    [InlineData(true, false, true, VoiceInputTier.ModelAudio)]
    [InlineData(false, true, true, VoiceInputTier.BrowserStt)]
    [InlineData(false, false, true, VoiceInputTier.HomeLabSttProxy)]
    [InlineData(false, false, false, VoiceInputTier.Unavailable)]
    public void UsesStrictPriority(bool model, bool browser, bool proxy, VoiceInputTier expected)
        => Assert.Equal(expected, VoiceCapabilityService.Recommend(model, browser, proxy));

    [Theory]
    [InlineData(null)]
    [InlineData("pt")]
    public async Task MultipartUsesServerCredentialsAndOptionalHint(string? hint)
    {
        using var http = new HttpClient(new Handler(async request =>
        {
            Assert.Equal("http://stt-proxy.incus:5092/v1/audio/transcriptions", request.RequestUri!.AbsoluteUri);
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("Bearer " + Secret, request.Headers.Authorization!.ToString());
            var form = Assert.IsType<MultipartFormDataContent>(request.Content).ToDictionary(
                part => part.Headers.ContentDisposition!.Name!.Trim('"'));
            Assert.Equal(Wav, await form["file"].ReadAsByteArrayAsync());
            Assert.Equal("audio/wav", form["file"].Headers.ContentType!.MediaType);
            Assert.Equal("whisper-large-v3-turbo", await form["model"].ReadAsStringAsync());
            if (hint is null) Assert.False(form.ContainsKey("language"));
            else Assert.Equal(hint, await form["language"].ReadAsStringAsync());
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { text = "olá " + Secret, language = "pt" }) };
        }));
        var result = await new HomeLabSttProxyClient(http, Options).TranscribeAsync(new MemoryStream(Wav), "clip.wav", "audio/wav", hint);
        Assert.Equal("pt", result.DetectedLanguage);
        Assert.Equal("olá [redacted]", result.Text);
        Assert.DoesNotContain(Secret, JsonSerializer.Serialize(result));
    }

    [Theory]
    [InlineData(429, 429)]
    [InlineData(401, 502)]
    [InlineData(500, 502)]
    public async Task ErrorsNeverExposeUpstreamDetails(int upstream, int expected)
    {
        using var http = new HttpClient(new Handler(_ =>
        {
            var response = new HttpResponseMessage((HttpStatusCode)upstream) { Content = new StringContent(Secret), ReasonPhrase = Secret };
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(7));
            return Task.FromResult(response);
        }));
        var error = await Assert.ThrowsAsync<VoiceProxyException>(() =>
            new HomeLabSttProxyClient(http, Options).TranscribeAsync(new MemoryStream(Wav), "clip.wav", "audio/wav", null));
        Assert.Equal(expected, error.StatusCode);
        Assert.Equal(expected == 429 ? 7 : (int?)null, error.RetryAfterSeconds);
        Assert.DoesNotContain(Secret, error.ToString());
    }

    [Fact]
    public async Task HealthIsUnauthenticatedAndMasked()
    {
        using var http = new HttpClient(new Handler(request =>
        {
            Assert.Equal("http://stt-proxy.incus:5092/health", request.RequestUri!.AbsoluteUri);
            Assert.Equal(HttpMethod.Get, request.Method);
            Assert.Null(request.Headers.Authorization);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));
        }));
        var result = await new HomeLabSttProxyClient(http, Options).CheckHealthAsync();
        Assert.True(result.Healthy);
        Assert.NotNull(result.LatencyMs);
        Assert.DoesNotContain("stt-proxy", result.EndpointDisplay);
        Assert.DoesNotContain(Secret, JsonSerializer.Serialize(result));
    }

    [Fact]
    public async Task RoutesAuthenticateScopePlaybackAndSupportBothTranscriptionInputs()
    {
        await using var app = await StartAsync(Options);
        using var client = app.GetTestClient();
        const string path = "/api/voice/snippets";
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/voice/capabilities")).StatusCode);
        client.DefaultRequestHeaders.Add("workspace", "one");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsync(path, Audio())).StatusCode);
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var caps = await client.GetFromJsonAsync<VoiceCapabilitiesDto>("/api/voice/capabilities?browserStt=false");
        Assert.Equal(VoiceInputTier.HomeLabSttProxy, caps!.RecommendedTier);
        var upload = await client.PostAsync(path, Audio());
        Assert.Equal(HttpStatusCode.Created, upload.StatusCode);
        var clip = (await upload.Content.ReadFromJsonAsync<VoiceSnippetDto>())!;
        var play = await client.GetAsync(clip.PlaybackUrl);
        Assert.True(play.Headers.CacheControl is { Private: true, NoStore: true });
        Assert.Equal("nosniff", play.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal(Wav, await play.Content.ReadAsByteArrayAsync());
        const string transcribe = "/api/voice/transcribe";
        var body = new { clip.SnippetId, language = "en" };
        var transcript = await client.PostAsJsonAsync(transcribe, body);
        Assert.Equal("hello", (await transcript.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>())!.Text);
        using var form = new MultipartFormDataContent { { Audio(), "file", "clip.wav" } };
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync(transcribe, form)).StatusCode);
        Assert.Equal(HttpStatusCode.Created, (await client.PostAsync(path, form)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/voice/proxy/test", null)).StatusCode);
        client.DefaultRequestHeaders.Remove("workspace");
        client.DefaultRequestHeaders.Add("workspace", "two");
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(clip.PlaybackUrl)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync(transcribe, body)).StatusCode);
    }

    [Fact]
    public async Task RoutesRejectOversizeAndDisabledProxy()
    {
        await using var app = await StartAsync(new() { BaseUrl = null, Token = null, MaxAudioBytes = 12 });
        using var client = app.GetTestClient();
        client.DefaultRequestHeaders.Add("workspace", "one");
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await client.PostAsync("/api/voice/snippets", Audio())).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PostAsync("/api/voice/transcribe", null)).StatusCode);
    }

    private async Task<WebApplication> StartAsync(VoiceOptions options)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeWebVoice(_root, options);
        builder.Services.AddHttpClient<HomeLabSttProxyClient>().ConfigurePrimaryHttpMessageHandler(() =>
            new Handler(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { text = "hello" }) })));
        var app = builder.Build();
        var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        app.Use(async (context, next) =>
        {
            if (context.Request.Headers.TryGetValue("workspace", out var workspace))
            {
                var wsId = new WorkspaceId(workspace.ToString());
                var uid = new UserId("user");
                context.Items[principalKey] = new Principal(
                    PrincipalKind.User, uid, WorkspaceRole.Collaborator, new SessionId("ses-voice"), WorkspaceId: wsId);
                context.User = new(new ClaimsIdentity([new("sub", uid.Value), new("noe:workspace", wsId.Value)], "test"));
            }
            await next();
        });
        app.MapNoeVoiceEndpoints();
        await app.StartAsync();
        return app;
    }

    private static ByteArrayContent Audio() => new(Wav) { Headers = { ContentType = new("audio/wav") } };
    private sealed class Pipe(byte[] input) : MemoryStream(input) { public override bool CanSeek => false; }
    private sealed class Handler(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => send(request);
    }
}
