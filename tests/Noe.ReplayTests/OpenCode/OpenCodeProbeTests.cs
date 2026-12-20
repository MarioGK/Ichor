using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.ReplayTests.OpenCode;

public sealed class OpenCodeProbeTests
{
    private const string SpaHtmlBody =
        "<!doctype html>\n<html lang=\"en\"><body><div id=\"root\"></div></body></html>";

    [Fact]
    public async Task ProbeServer_V1SkipsHtmlApiInfoAndDetectsGlobalHealth()
    {
        var requestedPaths = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            requestedPaths.Add(path);

            return path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "text/html; charset=utf-8", SpaHtmlBody),
                "/global/health" => CreateResponse(
                    HttpStatusCode.OK,
                    "application/json; charset=utf-8",
                    """{"healthy":true,"version":"1.18.32"}"""),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            };
        });

        using var probe = new OpenCodeVersionProbe(handler);
        var result = await probe.ProbeServerAsync("http://127.0.0.1:4096/");

        Assert.True(result.IsSuccess);
        Assert.Equal(OpenCodeProbeStatus.Success, result.Status);
        Assert.Equal(OpenCodeGeneration.V1, result.Generation);
        Assert.Equal("1.18.32", result.RawVersion);
        Assert.Equal(new Version(1, 18, 32), result.Version!.Value.ToSystemVersion());
        Assert.Equal("/global/health", result.MatchedEndpoint);
        Assert.False(result.SupportsV2NativeBackgroundCompaction);
        Assert.Equal(["/api/info", "/global/health"], requestedPaths);
    }

    [Theory]
    [InlineData("2.2.0", false)]
    [InlineData("2.3.0", false)]
    [InlineData("2.3.1-beta.1", false)]
    [InlineData("2.3.1", true)]
    [InlineData("2.6.4", true)]
    [InlineData("3.0.0", true)]
    public async Task ProbeServer_V2DetectsApiInfoAndGatesNativeBackgroundCompaction(
        string version,
        bool expectedBackgroundCompaction)
    {
        var requestedPaths = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            requestedPaths.Add(path);

            return path switch
            {
                "/api/info" => CreateResponse(
                    HttpStatusCode.OK,
                    "application/json",
                    $$"""{"version":"{{version}}","pid":2393556,"urls":["http://127.0.0.1:48771"]}"""),
                "/global/health" => CreateResponse(HttpStatusCode.OK, "text/html", SpaHtmlBody),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            };
        });

        using var probe = new OpenCodeVersionProbe(handler);
        var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");

        Assert.True(result.IsSuccess);
        Assert.Equal(OpenCodeGeneration.V2, result.Generation);
        Assert.Equal(version, result.RawVersion);
        Assert.Equal(2393556, result.ServerPid);
        Assert.Equal("/api/info", result.MatchedEndpoint);
        Assert.Equal(expectedBackgroundCompaction, result.SupportsV2NativeBackgroundCompaction);
        // Must not fall through to /global/health once /api/info succeeds.
        Assert.Equal(["/api/info"], requestedPaths);
    }

    [Fact]
    public async Task ProbeServer_SendsUtf8BasicAuthAndStopsImmediatelyOn401()
    {
        const string password = "p@ss-wörd-✓";
        var expectedHeader = $"Basic {Convert.ToBase64String(Encoding.UTF8.GetBytes($"opencode:{password}"))}";
        string? observedAuth = null;
        var requestedPaths = new List<string>();

        var handler = new FakeHttpMessageHandler(request =>
        {
            requestedPaths.Add(request.RequestUri!.AbsolutePath);
            observedAuth = request.Headers.Authorization?.ToString();

            if (!string.Equals(observedAuth, expectedHeader, StringComparison.Ordinal))
            {
                return CreateResponse(HttpStatusCode.Unauthorized, "application/json", """{"_tag":"UnauthorizedError"}""");
            }

            return CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":4242}""");
        });

        using var probe = new OpenCodeVersionProbe(handler);

        var unauthorized = await probe.ProbeServerAsync(
            "http://127.0.0.1:4096",
            new OpenCodeProbeOptions { ServerPassword = "wrong-password" });
        Assert.False(unauthorized.IsSuccess);
        Assert.Equal(OpenCodeProbeStatus.Unauthorized, unauthorized.Status);
        Assert.Equal(OpenCodeGeneration.Unknown, unauthorized.Generation);
        Assert.Equal(["/api/info"], requestedPaths);

        requestedPaths.Clear();
        var authorized = await probe.ProbeServerAsync(
            "http://127.0.0.1:4096",
            new OpenCodeProbeOptions { ServerPassword = password });
        Assert.True(authorized.IsSuccess);
        Assert.Equal(expectedHeader, observedAuth);
        Assert.Equal(OpenCodeGeneration.V2, authorized.Generation);
        Assert.True(authorized.SupportsV2NativeBackgroundCompaction);
    }

    [Fact]
    public async Task ProbeServer_RejectsSpaHtml200OkTrapAndWrongContentTypes()
    {
        // Both endpoints return 200 OK with HTML SPA fallback.
        var spaHandler = new FakeHttpMessageHandler(_ =>
            CreateResponse(HttpStatusCode.OK, "text/html", SpaHtmlBody));

        using (var probe = new OpenCodeVersionProbe(spaHandler))
        {
            var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");
            Assert.False(result.IsSuccess);
            Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
            Assert.Equal(OpenCodeGeneration.Unknown, result.Generation);
            Assert.False(result.SupportsV2NativeBackgroundCompaction);
        }

        // Valid JSON body but served as text/html MUST still be rejected (Astra H15).
        var spoofedContentTypeHandler = new FakeHttpMessageHandler(request =>
            request.RequestUri!.AbsolutePath == "/api/info"
                ? CreateResponse(HttpStatusCode.OK, "text/html", """{"version":"2.6.4","pid":1234}""")
                : CreateResponse(HttpStatusCode.OK, "text/plain", """{"healthy":true,"version":"1.18.32"}"""));

        using (var probe = new OpenCodeVersionProbe(spoofedContentTypeHandler))
        {
            var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");
            Assert.False(result.IsSuccess);
            Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
            Assert.Equal(OpenCodeGeneration.Unknown, result.Generation);
        }

        // Missing Content-Type header MUST be rejected.
        var missingContentTypeHandler = new FakeHttpMessageHandler(_ =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(Encoding.UTF8.GetBytes("""{"version":"2.3.1","pid":100}""")),
            };
            return response;
        });

        using (var probe = new OpenCodeVersionProbe(missingContentTypeHandler))
        {
            var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");
            Assert.False(result.IsSuccess);
            Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
        }

        // Redirects (302) are rejected and default handler sets AllowAutoRedirect = false.
        using (var defaultHandler = OpenCodeVersionProbe.CreateDefaultHandler())
        {
            Assert.False(defaultHandler.AllowAutoRedirect);
        }

        var redirectHandler = new FakeHttpMessageHandler(_ =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.Found);
            response.Headers.Location = new Uri("http://127.0.0.1:4096/login");
            return response;
        });

        using (var probe = new OpenCodeVersionProbe(redirectHandler))
        {
            var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");
            Assert.False(result.IsSuccess);
            Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
        }
    }

    [Theory]
    [InlineData("{not valid json", "{also broken")]
    [InlineData("[]", "\"1.0.0\"")]
    [InlineData("""{"version":"2.3.1"}""", """{"healthy":false,"version":"1.18.32"}""")]
    [InlineData("""{"version":"2.3.1","pid":"not-an-int"}""", """{"healthy":"true","version":"1.18.32"}""")]
    [InlineData("""{"version":"dev-build","pid":123}""", """{"healthy":true,"version":"nightly"}""")]
    [InlineData("""{"version":"2.3.1","pid":0}""", """{"healthy":true}""")]
    public async Task ProbeServer_RejectsMalformedJsonAndInvalidPayloadShapes(
        string apiInfoBody,
        string globalHealthBody)
    {
        var handler = new FakeHttpMessageHandler(request =>
            request.RequestUri!.AbsolutePath == "/api/info"
                ? CreateResponse(HttpStatusCode.OK, "application/json", apiInfoBody)
                : CreateResponse(HttpStatusCode.OK, "application/json", globalHealthBody));

        using var probe = new OpenCodeVersionProbe(handler);
        var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");

        Assert.False(result.IsSuccess);
        Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
        Assert.Equal(OpenCodeGeneration.Unknown, result.Generation);
        Assert.False(result.SupportsV2NativeBackgroundCompaction);
    }

    [Fact]
    public async Task ProbeServer_NeverLeaksUrlOrCredentialsInErrorDetail()
    {
        const string secret = "super-secret-token-987";
        var refusingHandler = new FakeHttpMessageHandler(request =>
            throw new HttpRequestException($"Connection refused to {request.RequestUri}"));

        using var probe = new OpenCodeVersionProbe(refusingHandler);

        var invalidUrl = await probe.ProbeServerAsync($"127.0.0.1:4096?token={secret}");
        Assert.Equal(OpenCodeProbeStatus.InvalidUrl, invalidUrl.Status);
        Assert.DoesNotContain(secret, invalidUrl.ErrorDetail ?? string.Empty);

        var embeddedCreds = await probe.ProbeServerAsync(
            $"http://user:{secret}@10.20.30.40:4096/?token={secret}",
            new OpenCodeProbeOptions { ServerPassword = secret });
        Assert.Equal(OpenCodeProbeStatus.InvalidUrl, embeddedCreds.Status);
        Assert.DoesNotContain(secret, embeddedCreds.ErrorDetail ?? string.Empty);
        Assert.DoesNotContain("10.20.30.40", embeddedCreds.ErrorDetail ?? string.Empty);

        var unreachable = await probe.ProbeServerAsync(
            $"http://10.20.30.40:4096/?token={secret}",
            new OpenCodeProbeOptions { ServerPassword = secret });
        Assert.Equal(OpenCodeProbeStatus.Unreachable, unreachable.Status);
        Assert.DoesNotContain(secret, unreachable.ErrorDetail ?? string.Empty);
        Assert.DoesNotContain("10.20.30.40", unreachable.ErrorDetail ?? string.Empty);
    }

    [Fact]
    public void ClassifyCliVersionOutput_ParsesV1V2AndRejectsNonSemver()
    {
        var v1 = OpenCodeVersionProbe.ClassifyCliVersionOutput("1.18.32\n");
        Assert.True(v1.IsSuccess);
        Assert.Equal(OpenCodeGeneration.V1, v1.Generation);
        Assert.Equal("1.18.32", v1.RawVersion);
        Assert.False(v1.SupportsV2NativeBackgroundCompaction);

        var v2 = OpenCodeVersionProbe.ClassifyCliVersionOutput("opencode v2.3.1\n");
        Assert.True(v2.IsSuccess);
        Assert.Equal(OpenCodeGeneration.V2, v2.Generation);
        Assert.Equal("2.3.1", v2.RawVersion);
        Assert.True(v2.SupportsV2NativeBackgroundCompaction);

        var unknown = OpenCodeVersionProbe.ClassifyCliVersionOutput("opencode dev build\n");
        Assert.False(unknown.IsSuccess);
        Assert.Equal(OpenCodeGeneration.Unknown, unknown.Generation);
    }

    [Fact]
    public async Task ServerLedger_PersistsAtomicallyAndCleansDeadAndRecycledPidsWithoutKillingRecycled()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"noe-opencode-ledger-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var ledgerPath = Path.Combine(tempDir, "opencode-ledger.json");
            var baseTime = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

            var inspector = new FakeProcessInspector();
            // PID 1001: dead (not registered in inspector).
            // PID 1002: recycled! Live in OS, but started 45 minutes later than recorded.
            inspector.SetProcess(1002, baseTime.AddMinutes(45), isAlive: true);
            // PID 1003: live and matching start time, with live owner PID 9000.
            inspector.SetProcess(9000, baseTime.AddMinutes(-1), isAlive: true);
            inspector.SetProcess(1003, baseTime, isAlive: true);
            // PID 1004: orphaned live server (matching start time), owner PID 9001 is dead.
            inspector.SetProcess(1004, baseTime.AddSeconds(5), isAlive: true, exitOnTerminate: true);

            using var ledger = new OpenCodeServerLedger(ledgerPath, inspector);

            var deadEntry = new OpenCodeServerLedgerEntry(
                InstanceKey: "inst-dead",
                Pid: 1001,
                PidStartTimeUtc: baseTime,
                BaseUrl: "http://127.0.0.1:4101",
                Port: 4101,
                Generation: OpenCodeGeneration.V1,
                Version: "1.18.32",
                StartedAt: baseTime,
                WorkingDirectory: "/work/dead");

            var recycledEntry = new OpenCodeServerLedgerEntry(
                InstanceKey: "inst-recycled",
                Pid: 1002,
                PidStartTimeUtc: baseTime,
                BaseUrl: "http://127.0.0.1:4102",
                Port: 4102,
                Generation: OpenCodeGeneration.V2,
                Version: "2.3.1",
                StartedAt: baseTime,
                WorkingDirectory: "/work/recycled",
                OwnerPid: 9999,
                OwnerPidStartTimeUtc: baseTime);

            var liveEntry = new OpenCodeServerLedgerEntry(
                InstanceKey: "inst-live",
                Pid: 1003,
                PidStartTimeUtc: baseTime,
                BaseUrl: "http://127.0.0.1:4103",
                Port: 4103,
                Generation: OpenCodeGeneration.V2,
                Version: "2.6.4",
                StartedAt: baseTime,
                WorkingDirectory: "/work/live",
                OwnerPid: 9000,
                OwnerPidStartTimeUtc: baseTime.AddMinutes(-1));

            var orphanEntry = new OpenCodeServerLedgerEntry(
                InstanceKey: "inst-orphan",
                Pid: 1004,
                PidStartTimeUtc: baseTime.AddSeconds(5),
                BaseUrl: "http://127.0.0.1:4104",
                Port: 4104,
                Generation: OpenCodeGeneration.V2,
                Version: "2.3.1",
                StartedAt: baseTime.AddSeconds(5),
                WorkingDirectory: "/work/orphan",
                OwnerPid: 9001,
                OwnerPidStartTimeUtc: baseTime);

            await ledger.RecordAsync(deadEntry);
            await ledger.RecordAsync(recycledEntry);
            await ledger.RecordAsync(liveEntry);
            await ledger.RecordAsync(orphanEntry);

            // Verify atomic write left no stray temp files and wrote expected JSON fields.
            Assert.Single(Directory.GetFiles(tempDir));
            var rawJson = await File.ReadAllTextAsync(ledgerPath);
            using (var doc = JsonDocument.Parse(rawJson))
            {
                var first = doc.RootElement.GetProperty("entries")[0];
                Assert.True(first.TryGetProperty("instanceKey", out _));
                Assert.True(first.TryGetProperty("pid", out _));
                Assert.True(first.TryGetProperty("pidStartTimeUtc", out _));
                Assert.True(first.TryGetProperty("baseUrl", out _));
                Assert.True(first.TryGetProperty("port", out _));
                Assert.True(first.TryGetProperty("generation", out _));
                Assert.True(first.TryGetProperty("version", out _));
                Assert.True(first.TryGetProperty("startedAt", out _));
                Assert.True(first.TryGetProperty("workingDirectory", out _));
            }

            var cleanup = await ledger.CleanupStaleAsync(
                terminateOrphans: true,
                terminateGracePeriod: TimeSpan.FromMilliseconds(100));

            Assert.Single(cleanup.RemovedDeadEntries);
            Assert.Equal("inst-dead", cleanup.RemovedDeadEntries[0].InstanceKey);

            Assert.Single(cleanup.RemovedRecycledPidEntries);
            Assert.Equal("inst-recycled", cleanup.RemovedRecycledPidEntries[0].InstanceKey);

            Assert.Single(cleanup.TerminatedOrphanEntries);
            Assert.Equal("inst-orphan", cleanup.TerminatedOrphanEntries[0].InstanceKey);

            Assert.Single(cleanup.ActiveEntries);
            Assert.Equal("inst-live", cleanup.ActiveEntries[0].InstanceKey);

            // CRITICAL: Recycled PID 1002 and live PID 1003 MUST NOT be signaled; orphan PID 1004 WAS signaled SIGTERM.
            Assert.DoesNotContain(inspector.Signals, s => s.Pid == 1001);
            Assert.DoesNotContain(inspector.Signals, s => s.Pid == 1002);
            Assert.DoesNotContain(inspector.Signals, s => s.Pid == 1003);
            Assert.Contains(inspector.Signals, s => s.Pid == 1004 && s.Signal == ProcessSignal.Terminate);

            // Persisted file now only holds the active entry.
            var remaining = await ledger.ReadAllAsync();
            Assert.Single(remaining);
            Assert.Equal("inst-live", remaining[0].InstanceKey);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task ServerLedger_EscalatesToSigKillWhenOrphanIgnoresSigTerm()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"noe-opencode-sigkill-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var ledgerPath = Path.Combine(tempDir, "opencode-ledger.json");
            var startTime = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

            var inspector = new FakeProcessInspector();
            // Process ignores SIGTERM (exitOnTerminate: false) and only exits on SIGKILL.
            inspector.SetProcess(2001, startTime, isAlive: true, exitOnTerminate: false);

            using var ledger = new OpenCodeServerLedger(ledgerPath, inspector);
            await ledger.RecordAsync(new OpenCodeServerLedgerEntry(
                InstanceKey: "inst-stubborn",
                Pid: 2001,
                PidStartTimeUtc: startTime,
                BaseUrl: "http://127.0.0.1:4201",
                Port: 4201,
                Generation: OpenCodeGeneration.V2,
                Version: "2.3.1",
                StartedAt: startTime,
                WorkingDirectory: "/work/stubborn",
                OwnerPid: 9998,
                OwnerPidStartTimeUtc: startTime));

            var cleanup = await ledger.CleanupStaleAsync(
                terminateOrphans: true,
                terminateGracePeriod: TimeSpan.FromMilliseconds(80));

            Assert.Single(cleanup.TerminatedOrphanEntries);
            Assert.Empty(cleanup.ActiveEntries);
            Assert.Equal(
                [(2001, ProcessSignal.Terminate), (2001, ProcessSignal.Kill)],
                inspector.Signals);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task ServerOwner_RefCountsManagedProcessIsolatesEnvironmentAndUpdatesLedger()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"noe-opencode-owner-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var ledgerPath = Path.Combine(tempDir, "ledger.json");
            var probeHandler = new FakeHttpMessageHandler(request =>
                request.RequestUri!.AbsolutePath == "/api/info"
                    ? CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.6.4","pid":7777}""")
                    : CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));

            using var probe = new OpenCodeVersionProbe(probeHandler);
            using var ledger = new OpenCodeServerLedger(ledgerPath);
            var launcher = new FakeProcessLauncher();

            var ambientHostEnv = new Dictionary<string, string>
            {
                ["PATH"] = "/usr/bin:/bin",
                ["ANTHROPIC_API_KEY"] = "sk-ant-ambient-leak",
                ["OPENAI_API_KEY"] = "sk-openai-ambient-leak",
                ["OPENCODE_SERVER_PASSWORD"] = "ambient-password-leak",
                ["GH_TOKEN"] = "ghp_ambient_leak",
            };

            await using var owner = new OpenCodeServerOwner(
                new OpenCodeServerOwnerOptions
                {
                    ProviderInstanceId = "acct-alpha",
                    WorkingDirectory = tempDir,
                    InstanceStateDirectory = Path.Combine(tempDir, "instances"),
                    Port = 43210,
                    DisableV2BackgroundCompaction = true,
                    EnvironmentOverrides = new Dictionary<string, string>
                    {
                        ["CUSTOM_INSTANCE_FLAG"] = "enabled",
                    },
                },
                probe,
                launcher,
                ledger,
                hostEnvironment: ambientHostEnv);

            var lease1 = await owner.AcquireAsync();
            var lease2 = await owner.AcquireAsync();

            // Idempotent acquire reuses the exact same launched process.
            Assert.Single(launcher.LaunchSpecs);
            Assert.Equal(2, owner.ActiveLeaseCount);
            Assert.True(owner.IsRunning);
            Assert.Equal(lease1.BaseUrl, lease2.BaseUrl);
            Assert.Equal(OpenCodeGeneration.V2, lease1.Generation);
            Assert.Equal("2.6.4", lease1.Version.Raw);
            Assert.True(lease1.SupportsV2NativeBackgroundCompaction);
            Assert.False(lease1.IsExternal);

            var spec = launcher.LaunchSpecs[0];
            Assert.Equal(["serve", "--hostname", "127.0.0.1", "--port", "43210"], spec.Arguments);
            // Verify ambient credentials did NOT bleed into isolated child environment.
            Assert.False(spec.Environment.ContainsKey("ANTHROPIC_API_KEY"));
            Assert.False(spec.Environment.ContainsKey("OPENAI_API_KEY"));
            Assert.False(spec.Environment.ContainsKey("GH_TOKEN"));
            Assert.NotEqual("ambient-password-leak", spec.Environment["OPENCODE_SERVER_PASSWORD"]);
            Assert.Equal(spec.Environment["OPENCODE_SERVER_PASSWORD"], spec.Environment["OPENCODE_PASSWORD"]);
            Assert.Equal("acct-alpha", spec.Environment["NOE_PROVIDER_INSTANCE_ID"]);
            Assert.Equal("enabled", spec.Environment["CUSTOM_INSTANCE_FLAG"]);
            Assert.Contains("acct-alpha", spec.Environment["XDG_CONFIG_HOME"]);
            Assert.Contains("\"background\":false", spec.Environment["OPENCODE_CONFIG_CONTENT"]);

            // Ledger recorded the active server.
            var recorded = await ledger.ReadAllAsync();
            Assert.Single(recorded);
            Assert.Equal("acct-alpha", recorded[0].InstanceKey);
            Assert.Equal(43210, recorded[0].Port);

            // Disposing first lease keeps server alive.
            await lease1.DisposeAsync();
            Assert.Equal(1, owner.ActiveLeaseCount);
            Assert.True(owner.IsRunning);
            Assert.Equal(0, launcher.LastProcess!.StopCalls);

            // Disposing second (last) lease triggers graceful stop and cleans ledger.
            await lease2.DisposeAsync();
            Assert.Equal(0, owner.ActiveLeaseCount);
            Assert.False(owner.IsRunning);
            Assert.Equal(1, launcher.LastProcess.StopCalls);
            Assert.Empty(await ledger.ReadAllAsync());
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task ServerOwner_AttachesToExternalUrlWithoutLaunchingProcess()
    {
        var probeHandler = new FakeHttpMessageHandler(request =>
            request.RequestUri!.AbsolutePath == "/api/info"
                ? CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":8888}""")
                : CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));

        using var probe = new OpenCodeVersionProbe(probeHandler);
        var launcher = new FakeProcessLauncher();

        await using var owner = new OpenCodeServerOwner(
            new OpenCodeServerOwnerOptions
            {
                ProviderInstanceId = "external-opencode",
                ExternalServerUrl = "http://127.0.0.1:4999/",
                ServerPassword = "ext-password",
            },
            probe,
            launcher);

        await using var lease = await owner.AcquireAsync();
        Assert.Empty(launcher.LaunchSpecs);
        Assert.True(lease.IsExternal);
        Assert.Null(lease.Pid);
        Assert.Equal("http://127.0.0.1:4999", lease.BaseUrl);
        Assert.Equal(OpenCodeGeneration.V2, lease.Generation);
        Assert.True(lease.SupportsV2NativeBackgroundCompaction);
    }

    [Fact]
    public async Task SseReader_ParsesMultilineDataEventIdRetryAndHeartbeats()
    {
        var payload =
            ": heartbeat keepalive\n" +
            "id: evt-1\n" +
            "event: message.delta\n" +
            "retry: 1500\n" +
            "data: line 1\n" +
            "data: line 2\n" +
            "\n" +
            ": another comment\n" +
            "data: simple\n" +
            "\n";

        var handler = new FakeHttpMessageHandler(_ =>
            CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", payload));

        using var reader = new OpenCodeSseReader(handler);
        var frames = new List<OpenCodeSseFrame>();

        await foreach (var frame in reader.ReadAsync(new Uri("http://127.0.0.1:4096/api/event")))
        {
            frames.Add(frame);
        }

        Assert.Equal(2, frames.Count);

        Assert.Equal("message.delta", frames[0].Event);
        Assert.Equal("line 1\nline 2", frames[0].Data);
        Assert.Equal("evt-1", frames[0].Id);
        Assert.Equal(TimeSpan.FromMilliseconds(1500), frames[0].Retry);

        Assert.Null(frames[1].Event);
        Assert.Equal("simple", frames[1].Data);
        // Per WHATWG SSE spec, last event ID persists when subsequent events omit id:.
        Assert.Equal("evt-1", frames[1].Id);
        Assert.Null(frames[1].Retry);
    }

    [Fact]
    public async Task SseReader_DetectsSilentlyStalledStreamAndPreservesLastEventId()
    {
        var stream = new ControlledChunkStream();
        stream.EnqueueText("id: 77\nevent: session.busy\ndata: {\"busy\":true}\n\n");
        // Stream intentionally stays open with no further chunks or heartbeats -> silent stall!

        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(stream)
            {
                Headers = { ContentType = new MediaTypeHeaderValue("text/event-stream") },
            },
        });

        using var reader = new OpenCodeSseReader(handler);
        var received = new List<OpenCodeSseFrame>();

        var stallEx = await Assert.ThrowsAsync<OpenCodeSseStallException>(async () =>
        {
            await foreach (var frame in reader.ReadAsync(
                new Uri("http://127.0.0.1:4096/api/event"),
                new OpenCodeSseOptions { StallTimeout = TimeSpan.FromMilliseconds(120) }))
            {
                received.Add(frame);
            }
        });

        Assert.Single(received);
        Assert.Equal("77", received[0].Id);
        Assert.Equal("77", stallEx.LastEventId);
        Assert.Equal(TimeSpan.FromMilliseconds(120), stallEx.StallTimeout);
    }

    [Fact]
    public async Task SseReader_HeartbeatCommentsResetStallTimer()
    {
        var clock = new ReadClock();
        var stream = new ControlledChunkStream { BeforeRead = () => clock.Advance(TimeSpan.FromMilliseconds(40)) };
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(stream)
            {
                Headers = { ContentType = new MediaTypeHeaderValue("text/event-stream") },
            },
        });

        using var reader = new OpenCodeSseReader(handler, timeProvider: clock);

        // Three distinct 40 ms reads span more than the 110 ms stall budget.
        // Advance on each read so runner scheduling cannot delay a heartbeat.
        for (var i = 0; i < 3; i++)
            stream.EnqueueText(": keepalive\n");
        stream.EnqueueText("id: 88\ndata: still-alive\n\n");
        stream.Complete();

        var frames = new List<OpenCodeSseFrame>();
        await foreach (var frame in reader.ReadAsync(
            new Uri("http://127.0.0.1:4096/api/event"),
            new OpenCodeSseOptions { StallTimeout = TimeSpan.FromMilliseconds(110) }))
        {
            frames.Add(frame);
        }

        Assert.Single(frames);
        Assert.Equal("88", frames[0].Id);
        Assert.Equal("still-alive", frames[0].Data);
    }

    [Fact]
    public async Task SseReader_SubscribeBeforeDispatchAndReconnectsWithLastEventId()
    {
        var observedLastEventIds = new List<string?>();
        var requestCount = 0;
        var firstStream = new ControlledChunkStream();
        var secondStream = new ControlledChunkStream();

        var handler = new FakeHttpMessageHandler(request =>
        {
            requestCount++;
            var lastId = request.Headers.TryGetValues("Last-Event-ID", out var values)
                ? values.FirstOrDefault()
                : null;
            observedLastEventIds.Add(lastId);

            var stream = requestCount == 1 ? firstStream : secondStream;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(stream)
                {
                    Headers = { ContentType = new MediaTypeHeaderValue("text/event-stream") },
                },
            };
        });

        using var reader = new OpenCodeSseReader(handler);
        var reconnectEvents = new List<string?>();

        // 1. Subscribe BEFORE dispatching any command (headers already validated, stream live).
        await using var subscription = await reader.SubscribeAsync(
            new Uri("http://127.0.0.1:4096/api/event"),
            new OpenCodeSseOptions
            {
                StallTimeout = TimeSpan.FromSeconds(5),
                DefaultReconnectDelay = TimeSpan.FromMilliseconds(10),
                MaxReconnectAttempts = 1,
                OnReconnecting = id => reconnectEvents.Add(id),
            });

        Assert.Equal(1, requestCount);

        // 2. Simulate dispatching a turn after subscription is established; events arrive on stream 1, then EOF.
        firstStream.EnqueueText("id: 42\nretry: 15\nevent: turn.started\ndata: {\"turn\":1}\n\n");
        firstStream.Complete();

        // Stream 2 delivers post-reconnect event after receiving Last-Event-ID: 42.
        secondStream.EnqueueText("id: 43\nevent: turn.completed\ndata: {\"turn\":1}\n\n");
        secondStream.Complete();

        var frames = new List<OpenCodeSseFrame>();
        await foreach (var frame in subscription.ReadFramesAsync())
        {
            frames.Add(frame);
        }

        Assert.Equal(2, requestCount);
        Assert.Equal([null, "42"], observedLastEventIds);
        Assert.Equal(["42"], reconnectEvents);
        Assert.Equal("43", subscription.LastEventId);
        Assert.Equal(TimeSpan.FromMilliseconds(15), subscription.ReconnectDelay);
        Assert.Equal<string?>(["42", "43"], frames.Select(f => f.Id));
    }

    [Fact]
    public async Task SseReader_RejectsNonEventStreamHtmlResponse()
    {
        var handler = new FakeHttpMessageHandler(_ =>
            CreateResponse(HttpStatusCode.OK, "text/html", SpaHtmlBody));

        using var reader = new OpenCodeSseReader(handler);

        await Assert.ThrowsAsync<OpenCodeSseProtocolException>(() =>
            reader.SubscribeAsync(new Uri("http://127.0.0.1:4096/api/event")));
    }

    [Fact]
    public async Task Recheck_Low1_SseReader_ClampsExtremeRetryMillisecondsWithoutOverflow()
    {
        var payload =
            "retry: 922337203685477\ndata: exact-max\n\n" +
            "retry: 922337203685478\ndata: above-max\n\n" +
            "retry: 9223372036854775807\ndata: long-max\n\n" +
            "retry: 99999999999999999999\ndata: beyond-int64\n\n";

        var handler = new FakeHttpMessageHandler(_ =>
            CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", payload));

        using var reader = new OpenCodeSseReader(handler);
        await using var sub = await reader.SubscribeAsync(
            new Uri("http://127.0.0.1:4096/api/event"),
            new OpenCodeSseOptions { MaxReconnectDelay = TimeSpan.FromSeconds(5) });

        var frames = new List<OpenCodeSseFrame>();
        await foreach (var frame in sub.ReadFramesAsync())
        {
            frames.Add(frame);
        }

        Assert.Equal(4, frames.Count);
        Assert.Equal(TimeSpan.FromTicks(922_337_203_685_477L * TimeSpan.TicksPerMillisecond), frames[0].Retry);
        Assert.Equal(TimeSpan.MaxValue, frames[1].Retry);
        Assert.Equal(TimeSpan.MaxValue, frames[2].Retry);
        Assert.Null(frames[3].Retry);
        Assert.Equal(TimeSpan.FromSeconds(5), sub.ReconnectDelay);
    }

    [Theory]
    [InlineData("http://user:pass@127.0.0.1:4096")]
    [InlineData("https://token@127.0.0.1:4096")]
    public async Task Recheck_Low4_ProbeServer_DirectlyRejectsEmbeddedUserInfoWithoutHttpCall(string urlWithCreds)
    {
        var calls = 0;
        var handler = new FakeHttpMessageHandler(_ =>
        {
            Interlocked.Increment(ref calls);
            return CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":1}""");
        });

        using var probe = new OpenCodeVersionProbe(handler);
        var result = await probe.ProbeServerAsync(urlWithCreds);

        Assert.False(result.IsSuccess);
        Assert.Equal(OpenCodeProbeStatus.InvalidUrl, result.Status);
        Assert.Equal(0, calls);
    }

    private static HttpResponseMessage CreateResponse(HttpStatusCode statusCode, string contentType, string body)
    {
        var response = new HttpResponseMessage(statusCode)
        {
            Content = new StringContent(body, Encoding.UTF8),
        };
        response.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        return response;
    }

    private sealed class FakeHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return Task.FromResult(responder(request));
        }
    }

    private sealed class FakeProcessInspector : IProcessInspector
    {
        private readonly Dictionary<int, (ObservedProcessInfo Info, bool ExitOnTerminate)> _processes = [];
        public List<(int Pid, ProcessSignal Signal)> Signals { get; } = [];

        public void SetProcess(int pid, DateTimeOffset startTimeUtc, bool isAlive, bool exitOnTerminate = false)
        {
            _processes[pid] = (new ObservedProcessInfo(pid, startTimeUtc, isAlive), exitOnTerminate);
        }

        public ObservedProcessInfo? Inspect(int pid) =>
            _processes.TryGetValue(pid, out var entry) ? entry.Info : null;

        public bool TrySignal(int pid, ProcessSignal signal)
        {
            Signals.Add((pid, signal));
            if (_processes.TryGetValue(pid, out var entry))
            {
                if (signal == ProcessSignal.Kill || (signal == ProcessSignal.Terminate && entry.ExitOnTerminate))
                {
                    _processes.Remove(pid);
                }

                return true;
            }

            return false;
        }
    }

    private sealed class FakeProcessLauncher : IOpenCodeProcessLauncher
    {
        private int _nextPid = 5000;
        public List<OpenCodeProcessLaunchSpec> LaunchSpecs { get; } = [];
        public FakeManagedProcess? LastProcess { get; private set; }

        public Task<IOpenCodeManagedProcess> StartAsync(
            OpenCodeProcessLaunchSpec spec,
            CancellationToken cancellationToken = default)
        {
            LaunchSpecs.Add(spec);
            var portArgIndex = -1;
            for (var i = 0; i < spec.Arguments.Count - 1; i++)
            {
                if (spec.Arguments[i] == "--port")
                {
                    portArgIndex = i + 1;
                    break;
                }
            }

            var port = portArgIndex >= 0 ? spec.Arguments[portArgIndex] : "4096";
            var process = new FakeManagedProcess(Interlocked.Increment(ref _nextPid), $"http://127.0.0.1:{port}");
            LastProcess = process;
            return Task.FromResult<IOpenCodeManagedProcess>(process);
        }
    }

    private sealed class FakeManagedProcess(int pid, string listeningUrl) : IOpenCodeManagedProcess
    {
        private readonly TaskCompletionSource<int> _exitTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Pid { get; } = pid;
        public DateTimeOffset StartTimeUtc { get; } = DateTimeOffset.UtcNow;
        public bool HasExited => _exitTcs.Task.IsCompleted;
        public Task<int> ExitTask => _exitTcs.Task;
        public string? AnnouncedUrl { get; } = listeningUrl;
        public int StopCalls { get; private set; }

        public Task<string> WaitForListeningUrlAsync(TimeSpan timeout, CancellationToken cancellationToken = default) =>
            Task.FromResult(AnnouncedUrl!);

        public Task StopGracefullyAsync(TimeSpan gracePeriod, CancellationToken cancellationToken = default)
        {
            StopCalls++;
            _exitTcs.TrySetResult(0);
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _exitTcs.TrySetResult(0);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class ReadClock : TimeProvider
    {
        private long _ticks;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => _ticks;
        public void Advance(TimeSpan elapsed) => _ticks += elapsed.Ticks;
    }

    private sealed class ControlledChunkStream : Stream
    {
        public Action? BeforeRead { get; init; }
        private readonly Channel<byte[]> _chunks = Channel.CreateUnbounded<byte[]>();
        private byte[]? _current;
        private int _offset;

        public void EnqueueText(string text) => _chunks.Writer.TryWrite(Encoding.UTF8.GetBytes(text));

        public void Complete() => _chunks.Writer.TryComplete();

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override async ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default)
        {
            BeforeRead?.Invoke();
            while (_current is null || _offset >= _current.Length)
            {
                if (!await _chunks.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    return 0;
                }

                if (_chunks.Reader.TryRead(out var next) && next.Length > 0)
                {
                    _current = next;
                    _offset = 0;
                }
            }

            var toCopy = Math.Min(buffer.Length, _current.Length - _offset);
            _current.AsMemory(_offset, toCopy).CopyTo(buffer);
            _offset += toCopy;
            return toCopy;
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override int Read(byte[] buffer, int offset, int count) =>
            ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

        public override void Flush()
        {
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    [Fact]
    public void CreateDefaultHandler_DisablesCookiesAndRedirects()
    {
        using var handler = OpenCodeVersionProbe.CreateDefaultHandler();
        Assert.False(handler.AllowAutoRedirect);
        Assert.False(handler.UseCookies);
    }

    [Fact]
    public async Task ProbeServer_RejectsOversizedResponseBody()
    {
        var oversizedJson = $$"""{"version":"2.3.1","pid":123,"padding":"{{new string('a', OpenCodeVersionProbe.MaxProbeResponseBytes + 1024)}}"}""";
        var handler = new FakeHttpMessageHandler(_ =>
            CreateResponse(HttpStatusCode.OK, "application/json", oversizedJson));

        using var probe = new OpenCodeVersionProbe(handler);
        var result = await probe.ProbeServerAsync("http://127.0.0.1:4096");
        Assert.False(result.IsSuccess);
        Assert.Equal(OpenCodeProbeStatus.NotOpenCode, result.Status);
    }

    [Theory]
    [InlineData("<!doctype html><html>2.3.1</html>")]
    [InlineData("<div>opencode 2.3.1</div>")]
    [InlineData("curl/8.5.0")]
    [InlineData("opencode 2.3.1\nextra line")]
    public void SemanticVersion_TryExtractFromCliOutput_RejectsHtmlAndNonOpenCodeStrings(string raw)
    {
        Assert.False(OpenCodeSemanticVersion.TryExtractFromCliOutput(raw, out _));
        Assert.False(OpenCodeVersionProbe.ClassifyCliVersionOutput(raw).IsSuccess);
    }

    [Fact]
    public void OptionsToString_RedactsServerPasswordAndEnvironmentOverrides()
    {
        var probeOptions = new OpenCodeProbeOptions { ServerPassword = "secret-probe-password" };
        Assert.DoesNotContain("secret-probe-password", probeOptions.ToString(), StringComparison.Ordinal);
        Assert.Contains("ServerPassword = <redacted>", probeOptions.ToString(), StringComparison.Ordinal);

        var ownerOptions = new OpenCodeServerOwnerOptions
        {
            ProviderInstanceId = "oc-1",
            ServerPassword = "secret-owner-password",
            EnvironmentOverrides = new Dictionary<string, string> { ["API_KEY"] = "secret-env-val" },
        };
        var ownerText = ownerOptions.ToString();
        Assert.DoesNotContain("secret-owner-password", ownerText, StringComparison.Ordinal);
        Assert.DoesNotContain("secret-env-val", ownerText, StringComparison.Ordinal);
        Assert.Contains("ServerPassword = <redacted>", ownerText, StringComparison.Ordinal);
        Assert.Contains("API_KEY = <redacted>", ownerText, StringComparison.Ordinal);

        var sseOptions = new OpenCodeSseOptions { ServerPassword = "secret-sse-password" };
        Assert.DoesNotContain("secret-sse-password", sseOptions.ToString(), StringComparison.Ordinal);
        Assert.Contains("ServerPassword = <redacted>", sseOptions.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseReader_RejectsOversizedLineAndOversizedFrame()
    {
        using var reader = new OpenCodeSseReader();

        var oversizedLine = "data: " + new string('x', OpenCodeSseReader.MaxLineChars + 1) + "\n\n";
        using (var lineStream = new MemoryStream(Encoding.UTF8.GetBytes(oversizedLine)))
        {
            await Assert.ThrowsAsync<OpenCodeSseProtocolException>(async () =>
            {
                await foreach (var _ in reader.ReadStreamAsync(lineStream, TimeSpan.FromSeconds(5)))
                {
                }
            });
        }

        // Three 3 MiB lines are each < 4 MiB line limit, but together exceed the 8 MiB frame limit.
        var chunkLine = "data: " + new string('y', 3 * 1024 * 1024) + "\n";
        var oversizedFrame = chunkLine + chunkLine + chunkLine + "\n";
        using (var frameStream = new MemoryStream(Encoding.UTF8.GetBytes(oversizedFrame)))
        {
            await Assert.ThrowsAsync<OpenCodeSseProtocolException>(async () =>
            {
                await foreach (var _ in reader.ReadStreamAsync(frameStream, TimeSpan.FromSeconds(5)))
                {
                }
            });
        }
    }

    [Fact]
    public void OpenCodeEnvironmentBuilder_RejectsInvalidExplicitOverrideKeysAndValues()
    {
        Assert.Throws<ArgumentException>(() => OpenCodeEnvironmentBuilder.BuildIsolatedEnvironment(
            "oc-1",
            instanceStateDirectory: null,
            serverPassword: "pw",
            explicitOverrides: new Dictionary<string, string> { ["BAD=KEY"] = "val" },
            hostEnvironment: new Dictionary<string, string>()));
        Assert.Throws<ArgumentException>(() => OpenCodeEnvironmentBuilder.BuildIsolatedEnvironment(
            "oc-1",
            instanceStateDirectory: null,
            serverPassword: "pw",
            explicitOverrides: new Dictionary<string, string> { ["BAD\rKEY"] = "val" },
            hostEnvironment: new Dictionary<string, string>()));
        Assert.Throws<ArgumentException>(() => OpenCodeEnvironmentBuilder.BuildIsolatedEnvironment(
            "oc-1",
            instanceStateDirectory: null,
            serverPassword: "pw",
            explicitOverrides: new Dictionary<string, string> { ["GOOD_KEY"] = "bad\0val" },
            hostEnvironment: new Dictionary<string, string>()));
    }

    [Fact]
    public async Task ServerLedger_KeepsOrphanActiveWhenTerminateDoesNotKillProcess()
    {
        var tempFile = Path.Combine(Path.GetTempPath(), $"noe-oc-ledger-{Guid.NewGuid():N}.json");
        try
        {
            var start = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
            var inspector = new StubbornProcessInspector(3001, start);
            using var ledger = new OpenCodeServerLedger(tempFile, inspector);

            await ledger.RecordAsync(new OpenCodeServerLedgerEntry(
                InstanceKey: "oc-stubborn",
                Pid: 3001,
                PidStartTimeUtc: start,
                BaseUrl: "http://127.0.0.1:4096",
                Port: 4096,
                Generation: OpenCodeGeneration.V2,
                Version: "2.3.1",
                StartedAt: start,
                WorkingDirectory: "/tmp",
                OwnerPid: 9999,
                OwnerPidStartTimeUtc: start));

            var cleanup = await ledger.CleanupStaleAsync(terminateOrphans: true, terminateGracePeriod: TimeSpan.Zero);
            Assert.Empty(cleanup.TerminatedOrphanEntries);
            Assert.Single(cleanup.ActiveEntries);
            Assert.Equal("oc-stubborn", cleanup.ActiveEntries[0].InstanceKey);
            Assert.Contains(inspector.Signals, s => s.Pid == 3001 && s.Signal == ProcessSignal.Kill);
        }
        finally
        {
            try { File.Delete(tempFile); } catch { }
        }
    }

    private sealed class StubbornProcessInspector(int pid, DateTimeOffset startTimeUtc) : IProcessInspector
    {
        public List<(int Pid, ProcessSignal Signal)> Signals { get; } = [];

        public ObservedProcessInfo? Inspect(int candidatePid) =>
            candidatePid == pid ? new ObservedProcessInfo(pid, startTimeUtc, IsAlive: true) : null;

        public bool TrySignal(int candidatePid, ProcessSignal signal)
        {
            Signals.Add((candidatePid, signal));
            return false;
        }
    }
}
