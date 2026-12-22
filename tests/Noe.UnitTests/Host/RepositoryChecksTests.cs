using System.Net;
using Noe.Host.Agents;

namespace Noe.UnitTests.Host;

/// <summary>Recorded GitHub answers only. No request leaves the process.</summary>
public sealed class RepositoryChecksTests
{
    private const string Origin = "https://github.com/Owner/Repo.git";
    private static readonly string Revision = new('a', 64);

    private sealed class Recorded(Func<string, string?> answer) : HttpMessageHandler
    {
        public List<string> Paths { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Paths.Add(request.RequestUri!.PathAndQuery);
            Assert.Null(request.Headers.Authorization);
            return Task.FromResult(answer(request.RequestUri.AbsolutePath) is { } body
                ? new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body) }
                : new HttpResponseMessage(HttpStatusCode.Forbidden));
        }
    }

    private static string Runs(params string[] results) => $$"""{"check_runs":[{{string.Join(',', results.Select((r, i) =>
        r == "running" ? $$"""{"id":{{i}},"name":"c{{i}}","status":"in_progress","conclusion":null}"""
            : $$"""{"id":{{i}},"name":"c{{i}}","status":"completed","conclusion":"{{r}}"}"""))}}]}""";

    [Fact]
    public async Task AFailedCheckCarriesItsErrors()
    {
        var github = new Recorded(path => path.EndsWith("/annotations", StringComparison.Ordinal)
            ? """[{"path":"src/A.cs","start_line":7,"annotation_level":"failure","message":"CS1002: ; expected"},{"path":"x","start_line":1,"annotation_level":"warning","message":"old"}]"""
            : Runs("success", "failure"));
        var report = await new RepositoryChecks(github).ReadAsync(Origin, Revision, default);

        Assert.Equal("failed", report.State);
        Assert.Equal(["src/A.cs:7: CS1002: ; expected"], report.Checks![1].Errors!);
        Assert.Contains("/repos/Owner/Repo/check-runs/1/annotations?per_page=50", github.Paths);
    }

    [Theory]
    [InlineData("running", null, "running", false)]
    [InlineData("cancelled", null, "replaced", true)]
    [InlineData("success", """{"statuses":[]}""", "passed", false)]
    [InlineData("success", """{"statuses":[{"context":"deploy/alpha","state":"success"}]}""", "passed", true)]
    public async Task ACommitIsDoneOnlyAfterItsDeployment(string result, string? status, string state, bool final)
    {
        var github = new Recorded(path => path.EndsWith("/status", StringComparison.Ordinal) ? status : Runs(result));
        var report = await new RepositoryChecks(github).ReadAsync(Origin, Revision, default);
        Assert.Equal((state, final), (report.State, report.IsFinal));
    }

    [Fact]
    public async Task WaitingEndsWithTheDeploymentOrWithASteer()
    {
        var readings = 0;
        var github = new Recorded(path => path.EndsWith("/status", StringComparison.Ordinal)
            ? """{"statuses":[{"context":"deploy/alpha","state":"success"}]}"""
            : Runs(++readings < 3 ? "running" : "success"));
        var done = await new RepositoryChecks(github).WaitAsync(Origin, Revision, true, TimeSpan.FromMilliseconds(5), () => false, default);
        Assert.Equal(("passed", "success", 3), (done.State, done.Deployment, readings));

        var steered = await new RepositoryChecks(new Recorded(_ => Runs("running")))
            .WaitAsync(Origin, Revision, true, TimeSpan.FromHours(1), () => true, default);
        Assert.Contains("The user sent a message", steered.Next);
    }

    [Fact]
    public async Task RateLimitsAndOtherHostsAreReportedAsUnavailable()
    {
        Assert.Equal("unavailable", (await new RepositoryChecks(new Recorded(_ => null)).ReadAsync(Origin, Revision, default)).State);
        var github = new Recorded(_ => null);
        Assert.Equal("unavailable", (await new RepositoryChecks(github).ReadAsync("https://git.example.test/a/b.git", Revision, default)).State);
        Assert.Empty(github.Paths);
    }
}
