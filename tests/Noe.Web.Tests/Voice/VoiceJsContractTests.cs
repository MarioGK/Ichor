using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Claims;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Voice;

namespace Noe.Web.Tests.Voice;

public sealed class VoiceJsContractTests
{
    [Fact]
    public async Task VoiceModulePassesNodeSyntaxCheck()
        => await RunNodeAsync("--check", "wwwroot/js/noe-voice.js");

    [Fact]
    public async Task ComposerBridgeUsesVoiceModuleForAllTiersAndAutomaticStops()
    {
        await RunNodeAsync("--input-type=module", "--eval", """
            import assert from "node:assert/strict";
            import { readFileSync } from "node:fs";
            import { registerHooks } from "node:module";

            // Resolve the bridge's browser-root import against wwwroot, without rewriting either module.
            registerHooks({
                resolve(specifier, context, next) {
                    return next(specifier === "/js/noe-voice.js" ? "./noe-voice.js" : specifier, context);
                }
            });
            globalThis.window = globalThis;
            globalThis.isSecureContext = true;
            let tick, measure;
            globalThis.requestAnimationFrame = callback => { tick = callback; return 1; };
            globalThis.cancelAnimationFrame = () => {};
            globalThis.setInterval = callback => { measure = callback; return 1; };
            globalThis.AudioContext = class {
                createAnalyser() { return { fftSize: 2, getFloatTimeDomainData: samples => samples.fill(0.5) }; }
                createMediaStreamSource() { return { connect() {} }; }
                async resume() {}
                async close() {}
            };
            const ui = await import("./wwwroot/js/noe-ui.js");
            const voice = await import("./wwwroot/js/noe-voice.js");
            const razor = readFileSync("Blazor/Components/VoiceComposer.razor", "utf8");
            const calls = [...razor.matchAll(/"\/js\/noe-ui\.js",\s*"(\w+)"/g)].map(m => m[1]);
            assert.ok(calls.includes("voiceStart"));
            for (const method of calls) assert.equal(typeof ui[method], "function", method);
            for (const method of [...calls.filter(name => !["openBotPicker", "closeBotPicker"].includes(name)), "getBrowserCapabilities", "startRecording", "stopRecording", "cancelRecording"]) {
                assert.equal(typeof voice[method], "function", method);
                assert.equal(window.noeVoice[method], voice[method]);
            }

            let recorder;
            navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
            globalThis.MediaRecorder = class {
                mimeType = "audio/webm;codecs=opus";
                start() { recorder = this; this.state = "recording"; }
                chunk() { this.ondataavailable({ data: new Blob(["clip"]) }); }
                stop() { this.state = "inactive"; this.chunk(); this.onstop(); }
            };
            globalThis.SpeechRecognition = class {
                start() {}
                stop() {
                    this.onresult({ results: [{ isFinal: true, 0: { transcript: "local" } }] });
                    this.onend();
                }
                abort() {}
            };
            const uploads = [];
            globalThis.fetch = async (url, { body, headers }) => {
                uploads.push([url, body.get("threadId"), body.get("file").type, headers["X-Noe-Csrf"]]);
                return Response.json(url.endsWith("/snippets")
                    ? { snippetId: "clip", playbackUrl: "/play", mediaType: "audio/webm", sizeBytes: 4 }
                    : { text: "proxy" });
            };
            const callbacks = [];
            const ref = { async invokeMethodAsync(...args) { callbacks.push(args); } };
            assert.deepEqual(await ui.voiceProbe(), { mediaRecorder: true, speechRecognition: true, secureContext: true });
            const levels = [];
            const meter = { style: { setProperty: (...args) => levels.push(args), removeProperty() {} } };
            const start = (tier, maxBytes = 100) => ui.voiceStart(ref, { tier, threadId: "thread", maxBytes, meter });
            assert.equal(await start(1), true);
            measure();
            tick();
            assert.deepEqual(levels, [["--noe-level", "50%"]]);
            const clip = await ui.voiceStop();
            assert.deepEqual([clip.kind, clip.tier, clip.snippetId, clip.playbackUrl, clip.mediaType, clip.sizeBytes],
                ["audio", 1, "clip", "/play", "audio/webm", 4]);
            for (const [tier, expected] of [[2, "local"], [3, "proxy"]]) {
                assert.equal(await start(tier), true);
                const result = await ui.voiceStop();
                assert.deepEqual([result.kind, result.tier, result.text], ["text", tier, expected]);
            }
            assert.equal(await start(1), true);
            await ui.voiceCancel();
            assert.equal(await ui.voiceStop(), null);
            assert.deepEqual(callbacks, []);
            assert.equal(await start(1, 2), true);
            recorder.chunk();
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(callbacks, [["OnVoiceEnded", { kind: "none", tier: 1, error: "audio_too_large" }]]);
            assert.deepEqual(uploads, [
                ["/api/voice/snippets", "thread", "audio/webm", "1"],
                ["/api/voice/transcribe", "thread", "audio/webm", "1"]
            ]);
            """);
    }

    private static async Task RunNodeAsync(params string[] arguments)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Noe.slnx")))
            root = root.Parent;
        Assert.NotNull(root);
        var start = new ProcessStartInfo("node")
        {
            WorkingDirectory = Path.Combine(root.FullName, "src", "Noe.Web"),
            UseShellExecute = false,
            RedirectStandardError = true
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var process = Process.Start(start)!;
        var errors = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        Assert.True(process.ExitCode == 0, await errors);
    }

    [Theory]
    [InlineData("file")]
    [InlineData("audio")]
    public async Task BothRoutesAcceptOneAudioFileUnderEitherName(string field)
    {
        var root = Directory.CreateTempSubdirectory("noe-voice-contract-");
        try
        {
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseTestServer();
            builder.Services.AddNoeWebCore();
            builder.Services.AddNoeWebVoice(root.FullName, new VoiceOptions { BaseUrl = "https://stt.invalid/v1", Token = "test-token" });
            builder.Services.AddHttpClient<HomeLabSttProxyClient>().ConfigurePrimaryHttpMessageHandler(() => new ProxyHandler());
            await using var app = builder.Build();
            var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
            app.Use(async (context, next) =>
            {
                var wsId = new WorkspaceId("one");
                var uid = new UserId("user");
                context.Items[principalKey] = new Principal(
                    PrincipalKind.User, uid, WorkspaceRole.Collaborator, new SessionId("ses-voice"), WorkspaceId: wsId);
                context.User = new(new ClaimsIdentity([new("sub", uid.Value), new("noe:workspace", wsId.Value)], "test"));
                await next();
            });
            app.MapNoeVoiceEndpoints();
            await app.StartAsync();
            using var client = app.GetTestClient();
            client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
            byte[] wav = Convert.FromHexString("524946462600000057415645666D74201000000001000100803E0000007D00000200100064617461020000000000");
            ByteArrayContent Audio() => new(wav) { Headers = { ContentType = new("audio/wav") } };
            using var form = new MultipartFormDataContent
            {
                { Audio(), field, "clip.wav" },
                { new StringContent("thread"), "threadId" },
                { new StringContent("pt"), "language" }
            };
            using var upload = await client.PostAsync("/api/voice/snippets", form);
            Assert.Equal(HttpStatusCode.Created, upload.StatusCode);
            var clip = await upload.Content.ReadFromJsonAsync<VoiceSnippetDto>();
            Assert.Equal(wav, await client.GetByteArrayAsync(clip!.PlaybackUrl));
            using var transcript = await client.PostAsync("/api/voice/transcribe", form);
            Assert.Equal(HttpStatusCode.OK, transcript.StatusCode);
            Assert.Equal("olá", (await transcript.Content.ReadFromJsonAsync<VoiceTranscribeResultDto>())!.Text);

            using var both = new MultipartFormDataContent
            {
                { Audio(), "file", "first.wav" },
                { Audio(), "audio", "second.wav" }
            };
            foreach (var route in new[] { "/api/voice/snippets", "/api/voice/transcribe" })
            {
                using var duplicate = await client.PostAsync(route, both);
                Assert.Equal(HttpStatusCode.BadRequest, duplicate.StatusCode);
            }
        }
        finally { root.Delete(true); }
    }

    private sealed class ProxyHandler : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var parts = Assert.IsType<MultipartFormDataContent>(request.Content)
                .ToDictionary(part => part.Headers.ContentDisposition!.Name!.Trim('"'));
            Assert.Equal("audio/wav", parts["file"].Headers.ContentType!.MediaType);
            Assert.Equal("pt", await parts["language"].ReadAsStringAsync(cancellationToken));
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { text = "olá" }) };
        }
    }
}
