using System.Net;
using System.Text;
using System.Text.Json;
using Noe.Host.Agents.Providers;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

public sealed class ClaudeUsageProbeTests : IDisposable
{
    // Recorded shape of GET /api/oauth/usage, matching the Quota Overview fixtures.
    private const string UsageJson = """
        {
          "five_hour": { "utilization": 26, "resets_at": "2026-11-25T19:00:00Z" },
          "seven_day": { "utilization": 68, "resets_at": "2026-11-29T12:00:00Z" },
          "seven_day_opus": null,
          "seven_day_sonnet": { "utilization": 12, "resets_at": "2026-11-29T12:00:00Z" },
          "iguana_necktie": { "utilization": 40, "resets_at": "2026-11-29T12:00:00Z" },
          "extra_usage": { "is_enabled": true, "monthly_limit": 5000, "used_credits": 420, "utilization": 8.4, "currency": "USD" },
          "cedar_ember": { "eligible": true, "grants": [{ "id": "g1", "label": "Weekly reset", "resets_total": 2, "resets_left": 1, "ends_at": "2026-12-01T00:00:00Z" }, { "id": "g0", "label": "Used", "resets_total": 1, "resets_left": 0 }] }
        }
        """;

    private const string Token = "sk-ant-oat01-team-a-access-token";
    private static readonly WorkspaceId s_teamA = new("team-a");
    private static readonly WorkspaceId s_teamB = new("team-b");

    private readonly DirectoryInfo _temporary = Directory.CreateTempSubdirectory("noe-claude-usage-");
    private readonly NativeCliAccountHomes _homes;
    private readonly TestClock _clock = new() { Now = new DateTimeOffset(2026, 11, 25, 15, 0, 0, TimeSpan.Zero) };

    public ClaudeUsageProbeTests() =>
        _homes = new NativeCliAccountHomes(workspace => Path.Combine(_temporary.FullName, workspace.Value));

    public void Dispose() => _temporary.Delete(recursive: true);

    private string SignIn(WorkspaceId workspace, string token = Token, DateTimeOffset? expires = null)
    {
        var home = _homes.EnsureHome(workspace, NativeCliKind.ClaudeCode);
        var path = Path.Combine(home, NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode));
        var expiresAt = (expires ?? _clock.Now.AddHours(8)).ToUnixTimeMilliseconds();
        File.WriteAllText(path, $$$"""
            {"claudeAiOauth":{"accessToken":"{{{token}}}","refreshToken":"sk-ant-ort01-refresh","expiresAt":{{{expiresAt}}},
              "scopes":["user:inference","user:profile"],"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}
            """);
        return path;
    }

    [Fact]
    public async Task ReadsOnlyThisWorkspaceTokenAndParsesUsageWindows()
    {
        SignIn(s_teamA);
        var handler = new RecordingHandler(_ => Json(UsageJson));
        var limits = new ClaudeWorkspaceRateLimits(_homes, _clock, new ClaudeUsageProbe(_homes, handler, _clock));

        var report = await limits.ReadReportAsync(s_teamA, refresh: false, default);
        var windows = report.Windows;
        var grant = Assert.Single(report.Notes);
        Assert.Equal(("claude", "All models", "reset", "1 reset grant"), (grant.ProviderKey, grant.Pool, grant.Kind, grant.Text));
        Assert.Equal("Weekly reset: 1 of 2 left, ends Dec 1, 00:00 UTC", grant.Detail);

        var request = Assert.Single(handler.Requests);
        Assert.Equal(ClaudeUsageProbe.UsageUri, request.Uri);
        Assert.Equal("Bearer " + Token, request.Authorization);
        Assert.Equal(ClaudeUsageProbe.OAuthBeta, request.Beta);
        Assert.Contains("application/json", request.Accept);

        Assert.Equal(4, windows.Count);
        var five = Assert.Single(windows, w => w.Window == "5-hour");
        Assert.Equal(("claude", "All models", 26d), (five.ProviderKey, five.Pool, five.UsedPercent));
        Assert.Equal(TimeSpan.FromHours(5), five.Period);
        Assert.Equal(new DateTimeOffset(2026, 11, 25, 19, 0, 0, TimeSpan.Zero), five.ResetsAt);
        Assert.Contains(windows, w => w.Pool == "All models" && w.Window == "7-day" && w.UsedPercent == 68 && w.Period == TimeSpan.FromDays(7));
        Assert.Contains(windows, w => w.Pool == "Sonnet" && w.UsedPercent == 12);
        var extra = Assert.Single(windows, w => w.Pool == "Extra usage");
        Assert.Equal("Overage ($4.20 of $50.00)", extra.Window);
        Assert.Equal(8.4, extra.UsedPercent);
        Assert.Null(extra.Period);
        Assert.DoesNotContain(windows, w => w.UsedPercent == 40);
        Assert.All(windows, w => Assert.Equal("Max 20x", w.Plan));

        Assert.Empty(await limits.ReadAsync(s_teamB, refresh: true, default));
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task CachesForAMinuteAndRefreshesOnRequest()
    {
        SignIn(s_teamA);
        var handler = new RecordingHandler(_ => Json(UsageJson));
        var probe = new ClaudeUsageProbe(_homes, handler, _clock);

        await probe.ReadAsync(s_teamA, false, default);
        await probe.ReadAsync(s_teamA, false, default);
        Assert.Single(handler.Requests);

        _clock.Now += TimeSpan.FromSeconds(5);
        await probe.ReadAsync(s_teamA, refresh: true, default);
        Assert.Equal(2, handler.Requests.Count);

        _clock.Now += TimeSpan.FromSeconds(61);
        await probe.ReadAsync(s_teamA, false, default);
        Assert.Equal(3, handler.Requests.Count);
    }

    [Fact]
    public async Task SkipsExpiredOrMissingTokensWithoutCallingTheApi()
    {
        var handler = new RecordingHandler(_ => Json(UsageJson));
        var probe = new ClaudeUsageProbe(_homes, handler, _clock);

        Assert.Empty((await probe.ReadAsync(s_teamA, false, default)).Windows);
        SignIn(s_teamA, expires: _clock.Now.AddSeconds(10));
        Assert.Empty((await probe.ReadAsync(s_teamA, false, default)).Windows);
        SignIn(s_teamA, token: "short");
        Assert.Empty((await probe.ReadAsync(s_teamA, true, default)).Windows);
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task RenewsAnExpiredSignInThroughTheCliOnceAndThenReadsLimits()
    {
        SignIn(s_teamA, expires: _clock.Now.AddHours(-3));
        var handler = new RecordingHandler(_ => Json(UsageJson));
        var renewals = 0;
        var works = false;
        var probe = new ClaudeUsageProbe(_homes, handler, _clock, (workspace, _) =>
        {
            renewals++;
            if (works) File.SetLastWriteTimeUtc(SignIn(workspace, "sk-ant-oat01-renewed-access-token"), DateTime.UtcNow.AddMinutes(1));
            return Task.CompletedTask;
        });

        var failed = await probe.ReadAsync(s_teamA, false, default);
        Assert.Empty(failed.Windows);
        Assert.True(failed.Issue!.NeedsSignIn);
        await probe.ReadAsync(s_teamA, true, default);
        Assert.Equal(1, renewals); // A sign-in that cannot be renewed is not retried on every refresh.
        Assert.Empty(handler.Requests);

        works = true;
        _clock.Now += TimeSpan.FromMinutes(6);
        var report = await probe.ReadAsync(s_teamA, false, default);
        Assert.Equal(4, report.Windows.Count);
        Assert.Null(report.Issue);
        Assert.Equal("Bearer sk-ant-oat01-renewed-access-token", Assert.Single(handler.Requests).Authorization);
    }

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests, false)]
    [InlineData(HttpStatusCode.Forbidden, true)]
    [InlineData(HttpStatusCode.InternalServerError, false)]
    public async Task SaysWhyLimitsAreMissing(HttpStatusCode status, bool needsSignIn)
    {
        var probe = new ClaudeUsageProbe(_homes, new RecordingHandler(_ => new HttpResponseMessage(status)), _clock);
        var limits = new ClaudeWorkspaceRateLimits(_homes, _clock, probe);
        Assert.Equal("Not signed in", (await limits.ReadReportAsync(s_teamA, false, default)).Issue!.Text);
        SignIn(s_teamA);
        var issue = (await limits.ReadReportAsync(s_teamA, true, default)).Issue!;
        Assert.Equal(("claude", needsSignIn), (issue.ProviderKey, issue.NeedsSignIn));
    }

    [Fact]
    public void ReadsLimitRowsForWindowsWithoutAFieldOfTheirOwn()
    {
        using var usage = JsonDocument.Parse("""
            {"five_hour":null,"seven_day":{"utilization":7,"resets_at":"2026-11-30T00:00:00Z"},
             "limits":[
              {"kind":"session","group":"session","percent":3,"resets_at":"2026-11-25T19:00:00Z","scope":null},
              {"kind":"weekly_all","group":"weekly","percent":99,"resets_at":"2026-11-30T00:00:00Z","scope":null},
              {"kind":"weekly_scoped","group":"weekly","percent":21,"resets_at":"2026-11-30T00:00:00Z","scope":{"model":{"id":null,"display_name":"Fable"},"surface":null}},
              {"kind":"something_new","percent":50}]}
            """);
        var windows = ClaudeUsageProbe.Parse(usage.RootElement, _clock.Now, null)!.Windows.Values;
        Assert.Equal([("All models", 3d), ("All models", 7d), ("Fable", 21d)],
            windows.Select(w => (w.Pool, w.UsedPercent)).OrderBy(w => w.UsedPercent));
    }

    [Fact]
    public async Task KeepsTheLastGoodReportWhenAProbeFailsAndDropsItWhenTheSignInChanges()
    {
        var login = SignIn(s_teamA);
        var status = HttpStatusCode.OK;
        var handler = new RecordingHandler(_ => status == HttpStatusCode.OK ? Json(UsageJson) : new HttpResponseMessage(status));
        var probe = new ClaudeUsageProbe(_homes, handler, _clock);

        Assert.Equal(4, (await probe.ReadAsync(s_teamA, false, default)).Windows.Count);

        status = HttpStatusCode.TooManyRequests;
        _clock.Now += TimeSpan.FromMinutes(2);
        Assert.Equal(4, (await probe.ReadAsync(s_teamA, false, default)).Windows.Count);

        _clock.Now += TimeSpan.FromMinutes(31);
        Assert.Empty((await probe.ReadAsync(s_teamA, false, default)).Windows);

        status = HttpStatusCode.OK;
        Assert.Equal(4, (await probe.ReadAsync(s_teamA, true, default)).Windows.Count);
        status = HttpStatusCode.Unauthorized;
        File.SetLastWriteTimeUtc(login, File.GetLastWriteTimeUtc(login).AddSeconds(5));
        Assert.Empty((await probe.ReadAsync(s_teamA, false, default)).Windows);
    }

    [Fact]
    public async Task NewerCliStreamReportsOverrideTheProbe()
    {
        SignIn(s_teamA);
        var handler = new RecordingHandler(_ => Json(UsageJson));
        var limits = new ClaudeWorkspaceRateLimits(_homes, _clock, new ClaudeUsageProbe(_homes, handler, _clock));
        await limits.ReadAsync(s_teamA, false, default);

        _clock.Now += TimeSpan.FromSeconds(10);
        var observe = Assert.IsType<Action<JsonElement>>(limits.Observe(s_teamA));
        using var update = JsonDocument.Parse("""
            {"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.5,"resetsAt":1795633200}}
            """);
        observe(update.RootElement);

        var windows = await limits.ReadAsync(s_teamA, false, default);
        var five = Assert.Single(windows, w => w.Window == "5-hour");
        Assert.Equal(50d, five.UsedPercent);
        Assert.Equal("Max 20x", five.Plan);
        Assert.Contains(windows, w => w.Window == "7-day" && w.UsedPercent == 68);
    }

    [Theory]
    [InlineData("max", "default_claude_max_20x", "Max 20x")]
    [InlineData("max", "default_claude_max_5x", "Max 5x")]
    [InlineData("max", null, "Max")]
    [InlineData("pro", "default_claude_ai", "Pro")]
    [InlineData("team", null, "Team")]
    [InlineData(null, null, null)]
    public void MapsPlanFromCredentials(string? subscription, string? tier, string? plan) =>
        Assert.Equal(plan, ClaudeUsageProbe.Plan(subscription, tier));

    [Fact]
    public void RejectsUnrecognizedPayloads()
    {
        using var empty = JsonDocument.Parse("""{"error":{"type":"permission_error"}}""");
        Assert.Null(ClaudeUsageProbe.Parse(empty.RootElement, _clock.Now, null));
        using var idle = JsonDocument.Parse("""{"five_hour":null,"seven_day":{"utilization":5,"resets_at":"2026-11-30T00:00:00Z"}}""");
        var window = Assert.Single(ClaudeUsageProbe.Parse(idle.RootElement, _clock.Now, null)!.Windows.Values);
        Assert.Equal(5, window.UsedPercent);
    }

    private static HttpResponseMessage Json(string body) =>
        new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private sealed record Captured(Uri? Uri, string? Authorization, string? Beta, string Accept);

    private sealed class RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<Captured> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(new(request.RequestUri, request.Headers.Authorization?.ToString(),
                request.Headers.TryGetValues("anthropic-beta", out var beta) ? string.Join(",", beta) : null,
                request.Headers.Accept.ToString()));
            return Task.FromResult(respond(request));
        }
    }

    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; }
        public override DateTimeOffset GetUtcNow() => Now;
    }
}
