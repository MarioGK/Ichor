using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

/// <summary>Codex extras, Antigravity and GLM limit readers, all on recorded payloads or fake executables.</summary>
public sealed class QuotaProviderReadersTests : IDisposable
{
    private static readonly WorkspaceId s_teamA = new("team-a");
    private static readonly WorkspaceId s_teamB = new("team-b");
    private static readonly DateTimeOffset s_now = new(2026, 12, 20, 18, 0, 0, TimeSpan.Zero);

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-quota-readers-");
    private readonly NativeCliAccountHomes _homes;

    public QuotaProviderReadersTests() =>
        _homes = new NativeCliAccountHomes(workspace => Path.Combine(_root.FullName, workspace.Value));

    public void Dispose() => _root.Delete(recursive: true);

    // ------------------------------------------------------------------ Codex

    // Recorded shape of the app-server's account/rateLimits/read result (codex 0.149), with ids replaced.
    private const string CodexResult = """
        {
          "ordinaryUsageAllowed": true,
          "rateLimits": {
            "limitId": "codex", "limitName": null,
            "primary": { "usedPercent": 13, "windowDurationMins": 10080, "resetsAt": 1798322319 },
            "secondary": null,
            "credits": { "hasCredits": true, "unlimited": false, "balance": "12.5" },
            "planType": "pro", "rateLimitReachedType": null
          },
          "rateLimitsByLimitId": {
            "codex": {
              "limitId": "codex",
              "primary": { "usedPercent": 13, "windowDurationMins": 10080, "resetsAt": 1798322319 },
              "secondary": null, "planType": "pro"
            }
          },
          "rateLimitResetCredits": {
            "availableCount": 2,
            "credits": [
              { "id": "c2", "resetType": "codex_rate_limits", "status": "available", "expiresAt": "2027-01-09T00:00:00Z" },
              { "id": "c1", "resetType": "codex_rate_limits", "status": "available", "expiresAt": "2026-12-29T12:00:00Z" },
              { "id": "c0", "resetType": "codex_rate_limits", "status": "used", "expiresAt": "2026-12-25T00:00:00Z" }
            ]
          },
          "accountId": "00000000-0000-0000-0000-000000000000"
        }
        """;

    [Fact]
    public void Codex_ReportsPlanCreditsResetCreditsAndRenewal()
    {
        using var doc = JsonDocument.Parse(CodexResult);
        var renewal = new DateTimeOffset(2027, 1, 11, 19, 38, 6, TimeSpan.Zero);
        var report = CodexWorkspaceRateLimits.ParseReport(doc.RootElement, s_now, renewal);

        var weekly = Assert.Single(report.Windows);
        Assert.Equal(("codex", "7 d", 13d, "Pro"), (weekly.Pool, weekly.Window, weekly.UsedPercent, weekly.Plan));
        Assert.Equal(TimeSpan.FromDays(7), weekly.Period);

        Assert.Collection(report.Notes,
            reset =>
            {
                Assert.Equal(("reset", "2 reset credits · exp Dec 29"), (reset.Kind, reset.Text));
                Assert.Equal("Credit 1 expires Dec 29, 12:00 UTC; Credit 2 expires Jan 9, 00:00 UTC", reset.Detail);
                Assert.Equal(new DateTimeOffset(2026, 12, 29, 12, 0, 0, TimeSpan.Zero), reset.At);
            },
            credits => Assert.Equal(("credits", "Credits $12.5"), (credits.Kind, credits.Text)),
            renews => Assert.Equal(("renewal", "Renews Jan 11", renewal), (renews.Kind, renews.Text, renews.At)));
        Assert.All(report.Notes, note => Assert.Equal(("codex", "codex"), (note.ProviderKey, note.Pool)));
    }

    [Fact]
    public void Codex_LeavesOutZeroBalanceNoCreditsAndPastRenewal()
    {
        using var doc = JsonDocument.Parse(CodexResult
            .Replace("\"balance\": \"12.5\"", "\"balance\": \"0\"")
            .Replace("\"availableCount\": 2", "\"availableCount\": 0")
            .Replace("\"status\": \"available\"", "\"status\": \"used\""));
        var report = CodexWorkspaceRateLimits.ParseReport(doc.RootElement, s_now, s_now.AddDays(-1));
        Assert.Single(report.Windows);
        Assert.Empty(report.Notes);

        using var unlimited = JsonDocument.Parse(CodexResult.Replace("\"unlimited\": false", "\"unlimited\": true"));
        Assert.Contains(CodexWorkspaceRateLimits.ParseReport(unlimited.RootElement, s_now).Notes, n => n.Text == "Credits unlimited");
    }

    [Theory]
    [InlineData("pro", "Pro")]
    [InlineData("plus", "Plus")]
    [InlineData("prolite", "Pro Lite")]
    [InlineData("self_serve_business_prolite", "Business")]
    [InlineData("new_tier", "New tier")]
    [InlineData("bad tier!", null)]
    public void Codex_MapsPlanTypes(string planType, string? label) =>
        Assert.Equal(label, CodexWorkspaceRateLimits.PlanLabel(planType));

    [Fact]
    public void Codex_ReadsRenewalFromTheLocalIdTokenOnly()
    {
        var path = Path.Combine(_root.FullName, "auth.json");
        var claims = """{"https://api.openai.com/auth":{"chatgpt_plan_type":"pro","chatgpt_subscription_active_until":"2027-01-11T19:38:06+00:00"}}""";
        var jwt = "eyJhbGciOiJub25lIn0." + Convert.ToBase64String(Encoding.UTF8.GetBytes(claims)).TrimEnd('=').Replace('+', '-').Replace('/', '_') + ".sig";
        File.WriteAllText(path, $$$"""{"auth_mode":"chatgpt","tokens":{"id_token":"{{{jwt}}}","access_token":"x","account_id":"a"}}""");
        Assert.Equal(new DateTimeOffset(2027, 1, 11, 19, 38, 6, TimeSpan.Zero), CodexWorkspaceRateLimits.ReadSubscriptionUntil(path));

        File.WriteAllText(path, """{"tokens":{"id_token":"not-a-jwt"}}""");
        Assert.Null(CodexWorkspaceRateLimits.ReadSubscriptionUntil(path));
        Assert.Null(CodexWorkspaceRateLimits.ReadSubscriptionUntil(Path.Combine(_root.FullName, "missing.json")));
    }

    // ------------------------------------------------------------- Antigravity

    // Recorded `agy --print /usage --output-format json` (agy 1.6.1), descriptions shortened.
    private const string AgyUsage = """
        {"conversation_id":"","status":"SUCCESS","response":"","duration_seconds":0,"num_turns":0,
         "usage":{"input_tokens":0,"output_tokens":0},
         "command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit.",
          "groups":[
           {"name":"Gemini Models","description":"Models within this group: Gemini Neon",
            "buckets":[
             {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.9889155030250549,"reset_time":"2026-12-26T21:51:32Z"},
             {"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.6,"reset_time":"2026-12-20T20:47:57Z"}]},
           {"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5",
            "buckets":[
             {"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1},
             {"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1}]}]}}}
        """;

    [Fact]
    public void Antigravity_ParsesGroupsAsPoolsWithSessionAndWeeklyWindows()
    {
        var windows = AntigravityWorkspaceRateLimits.Parse(AgyUsage, s_now)!;
        Assert.Equal(4, windows.Count);
        var gemini5h = Assert.Single(windows, w => w.Pool == "Gemini" && w.Window == "5-hour");
        Assert.Equal(("antigravity", 40d, TimeSpan.FromHours(5)), (gemini5h.ProviderKey, gemini5h.UsedPercent, gemini5h.Period));
        Assert.Equal(new DateTimeOffset(2026, 12, 20, 20, 47, 57, TimeSpan.Zero), gemini5h.ResetsAt);
        var geminiWeek = Assert.Single(windows, w => w.Pool == "Gemini" && w.Window == "7-day");
        Assert.Equal(1d, geminiWeek.UsedPercent);
        Assert.Equal(TimeSpan.FromDays(7), geminiWeek.Period);
        Assert.All(windows.Where(w => w.Pool == "Claude & GPT"), w => Assert.Equal((0d, (DateTimeOffset?)null), (w.UsedPercent, w.ResetsAt)));

        Assert.Null(AntigravityWorkspaceRateLimits.Parse("Please sign in to continue", s_now));
        Assert.Null(AntigravityWorkspaceRateLimits.Parse("""{"command":{"name":"usage"}}""", s_now));
        Assert.Equal("Group 3", AntigravityWorkspaceRateLimits.PoolName(null, 3));
    }

    [Fact]
    public async Task Antigravity_AsksTheCliInTheWorkspaceHomeAndCachesTheAnswer()
    {
        if (OperatingSystem.IsWindows()) return;
        var home = _homes.EnsureHome(s_teamA, NativeCliKind.Antigravity);
        var usage = Path.Combine(_root.FullName, "usage.json");
        File.WriteAllText(usage, AgyUsage);
        var agy = Script("agy", $$"""
            #!/bin/sh
            set -eu
            test "$*" = "--print /usage --output-format json"
            test "$HOME" = "$(pwd)"
            echo read >> "$HOME/reads"
            cat '{{usage}}'
            """);
        var limits = new AntigravityWorkspaceRateLimits(_homes, new NativeCliOptions { AntigravityExecutable = agy });

        var reads = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => limits.ReadAsync(s_teamA, false, default)));
        Assert.All(reads, r => Assert.Same(reads[0], r));
        Assert.Equal(4, reads[0].Count);
        Assert.Single(File.ReadAllLines(Path.Combine(home, "reads")));

        await limits.ReadAsync(s_teamA, refresh: true, default);
        Assert.Equal(2, File.ReadAllLines(Path.Combine(home, "reads")).Length);

        // No Antigravity home in the other workspace: nothing runs and nothing shows.
        Assert.Empty(await limits.ReadAsync(s_teamB, true, default));
    }

    [Fact]
    public async Task Antigravity_StopsASignedOutCliAndShowsNothing()
    {
        if (OperatingSystem.IsWindows()) return;
        _homes.EnsureHome(s_teamA, NativeCliKind.Antigravity);
        var agy = Script("agy-signed-out", """
            #!/bin/sh
            echo "Please sign in: visit the URL to log in" >&2
            sleep 30
            """);
        var limits = new AntigravityWorkspaceRateLimits(_homes, new NativeCliOptions { AntigravityExecutable = agy });
        var started = DateTime.UtcNow;
        var report = await limits.ReadReportAsync(s_teamA, true, default);
        Assert.Empty(report.Windows);
        Assert.Equal(("antigravity", true), (report.Issue!.ProviderKey, report.Issue.NeedsSignIn));
        Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(15));
        Assert.True((await limits.ReadReportAsync(s_teamB, true, default)).Issue!.NeedsSignIn);
    }

    [Fact]
    public async Task Antigravity_SaysWhenTheLauncherNeedsASignInToInstallTheCli()
    {
        if (OperatingSystem.IsWindows()) return;
        _homes.EnsureHome(s_teamA, NativeCliKind.Antigravity);
        var limits = new AntigravityWorkspaceRateLimits(_homes, new NativeCliOptions { AntigravityExecutable = Script("agy-missing", "#!/bin/sh\nexit 1\n") });
        Assert.True((await limits.ReadReportAsync(s_teamA, true, default)).Issue!.NeedsSignIn);
        limits = new AntigravityWorkspaceRateLimits(_homes, new NativeCliOptions { AntigravityExecutable = Script("agy-broken", "#!/bin/sh\necho boom >&2\nexit 2\n") });
        Assert.False((await limits.ReadReportAsync(s_teamA, true, default)).Issue!.NeedsSignIn);
    }

    [Fact]
    public async Task Claude_RenewalRunsTheLocalUsageCommandInTheWorkspaceHome()
    {
        if (OperatingSystem.IsWindows()) return;
        var home = _homes.EnsureHome(s_teamA, NativeCliKind.ClaudeCode);
        var claude = Script("claude", """
            #!/bin/sh
            printf '%s %s %s' "$1" "$2" "$CLAUDE_CONFIG_DIR" > "$HOME/call"
            """);
        await new ClaudeSignInRenewal(_homes, new NativeCliOptions { ClaudeExecutable = claude }).RenewAsync(s_teamA, default);
        Assert.Equal($"-p /usage {home}", File.ReadAllText(Path.Combine(home, "call")));
    }

    // -------------------------------------------------------------------- GLM

    private const string ZaiQuota = """
        {"code":200,"msg":"Operation successful","success":true,
         "data":{"level":"max","limits":[
          {"type":"TIME_LIMIT","unit":5,"number":1,"usage":4000,"currentValue":10,"remaining":3990,"percentage":0,"nextResetTime":1798915665999,
           "usageDetails":[{"modelCode":"search-prime","usage":10},{"modelCode":"web-reader","usage":0}]},
          {"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":2,"nextResetTime":1798317600000},
          {"type":"TOKENS_LIMIT","unit":6,"number":1,"percentage":15,"nextResetTime":1798750000000}]}}
        """;

    private const string ZaiPlans = """
        {"code":200,"success":true,"data":[
          {"productName":"GLM Coding Lite","status":"EXPIRED","inCurrentPeriod":false,"nextRenewTime":"2026-01-03"},
          {"productName":"GLM Coding Max","status":"VALID","inCurrentPeriod":true,"nextRenewTime":"2027-01-03","billingCycle":"annually",
           "customerId":"42191767379522087","orderNo":"secret","actualPrice":288}]}
        """;

    [Fact]
    public async Task Glm_ReadsTheMonitorOnTheConfiguredHostWithTheWorkspaceKey()
    {
        var handler = new RecordingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            GlmWorkspaceRateLimits.QuotaPath => Json(ZaiQuota),
            GlmWorkspaceRateLimits.SubscriptionPath => Json(ZaiPlans),
            _ => new HttpResponseMessage(HttpStatusCode.NotFound),
        });
        var teams = Teams(workspace => workspace == s_teamA
            ?
            [
                Provider("openai", TeamSubscriptionKind.ApiKey, "sk-openai", null),
                Provider("glm", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "zai-key-a", "https://api.z.ai/api/coding/paas/v4"),
            ]
            : [Provider("other", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "other-key", "https://example.com/v1")]);
        var clock = new TestClock { Now = s_now };
        var limits = new GlmWorkspaceRateLimits(teams, handler, clock);

        var report = await limits.ReadReportAsync(s_teamA, false, default);

        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r =>
        {
            Assert.Equal("api.z.ai", r.Uri.Host);
            Assert.Equal("zai-key-a", r.Authorization);
        });
        Assert.Equal(3, report.Windows.Count);
        var session = Assert.Single(report.Windows, w => w.Window == "5-hour");
        Assert.Equal(("zai", "zai", 2d, "GLM Coding Max"), (session.ProviderKey, session.Pool, session.UsedPercent, session.Plan));
        Assert.Equal(TimeSpan.FromHours(5), session.Period);
        Assert.Equal(DateTimeOffset.FromUnixTimeMilliseconds(1798317600000), session.ResetsAt);
        Assert.Contains(report.Windows, w => w.Window == "7-day" && w.UsedPercent == 15 && w.Period == TimeSpan.FromDays(7));
        var mcp = Assert.Single(report.Windows, w => w.Period is null);
        Assert.Equal("MCP tools (10/4000)", mcp.Window);
        var renewal = Assert.Single(report.Notes);
        Assert.Equal(("renewal", "Renews Jan 3"), (renewal.Kind, renewal.Text));
        Assert.Equal("Coding Plan renews Jan 3, 2027 · annually", renewal.Detail);
        Assert.DoesNotContain("42191767379522087", JsonSerializer.Serialize(report));

        await limits.ReadReportAsync(s_teamA, false, default);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Empty((await limits.ReadReportAsync(s_teamB, true, default)).Windows);
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task Glm_TriesBearerOnlyAfterARejectedRawKeyAndKeepsTheLastGoodReport()
    {
        var calls = 0;
        var failing = false;
        var handler = new RecordingHandler(request =>
        {
            calls++;
            if (failing) return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            if (request.Headers.Authorization?.Scheme != "Bearer") return new HttpResponseMessage(HttpStatusCode.Unauthorized);
            return request.RequestUri!.AbsolutePath == GlmWorkspaceRateLimits.QuotaPath ? Json(ZaiQuota) : Json(ZaiPlans);
        });
        var clock = new TestClock { Now = s_now };
        var limits = new GlmWorkspaceRateLimits(
            Teams(_ => [Provider("glm", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "zai-key-a", "https://open.bigmodel.cn/api/paas/v4")]),
            handler, clock);

        Assert.Equal(3, (await limits.ReadReportAsync(s_teamA, false, default)).Windows.Count);
        Assert.Equal(["zai-key-a", "Bearer zai-key-a", "zai-key-a", "Bearer zai-key-a"], handler.Requests.Select(r => r.Authorization));
        Assert.All(handler.Requests, r => Assert.Equal("open.bigmodel.cn", r.Uri.Host));

        failing = true;
        clock.Now += TimeSpan.FromMinutes(2);
        Assert.Equal(3, (await limits.ReadReportAsync(s_teamA, false, default)).Windows.Count);
        clock.Now += TimeSpan.FromMinutes(31);
        Assert.Empty((await limits.ReadReportAsync(s_teamA, false, default)).Windows);
    }

    [Fact]
    public async Task Glm_IgnoresHttpAndUnknownHosts()
    {
        var handler = new RecordingHandler(_ => Json(ZaiQuota));
        var limits = new GlmWorkspaceRateLimits(Teams(_ =>
        [
            Provider("a", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "k", "http://api.z.ai/api/paas/v4"),
            Provider("b", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "k", "https://api.z.ai.evil.example/v4"),
            Provider("c", TeamSubscriptionKind.OpenAiCompatibleEndpoint, null, "https://api.z.ai/api/paas/v4"),
        ]), handler, new TestClock { Now = s_now });
        Assert.Empty((await limits.ReadReportAsync(s_teamA, true, default)).Windows);
        Assert.Empty(handler.Requests);
    }

    // ---------------------------------------------------------------- helpers

    private string Script(string name, string body)
    {
        var path = Path.Combine(_root.FullName, name);
        File.WriteAllText(path, body.Replace("\r\n", "\n") + "\n");
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return path;
    }

    private static ResolvedTeamProviderConfig Provider(string key, TeamSubscriptionKind kind, string? secret, string? url) =>
        new("sub-" + key, s_teamA, key, "openai-chat", kind, secret, url, "glm-5", ["glm-5"]);

    private static INoeTeamSubscriptionService Teams(Func<WorkspaceId, IReadOnlyList<ResolvedTeamProviderConfig>> resolve)
    {
        var proxy = DispatchProxy.Create<INoeTeamSubscriptionService, TeamsProxy>();
        ((TeamsProxy)(object)proxy).Resolve = resolve;
        return proxy;
    }

    public class TeamsProxy : DispatchProxy
    {
        public Func<WorkspaceId, IReadOnlyList<ResolvedTeamProviderConfig>> Resolve { get; set; } = _ => [];

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            targetMethod?.Name == nameof(INoeTeamSubscriptionService.ResolveTeamProvidersAsync)
                ? Task.FromResult(Resolve((WorkspaceId)args![0]!))
                : throw new NotSupportedException(targetMethod?.Name);
    }

    private static HttpResponseMessage Json(string body) =>
        new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private sealed record Captured(Uri Uri, string? Authorization);

    private sealed class RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<Captured> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(new(request.RequestUri!, request.Headers.TryGetValues("Authorization", out var auth) ? string.Join(",", auth) : null));
            return Task.FromResult(respond(request));
        }
    }

    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; }
        public override DateTimeOffset GetUtcNow() => Now;
    }
}
