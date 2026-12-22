using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Noe.Host.Agents;

/// <summary>Reads CI results and the deployment status of a commit in a public GitHub repository, without credentials.</summary>
internal sealed partial class RepositoryChecks
{
    internal static RepositoryChecks Shared { get; } = new(new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(5) });

    private const int MaxErrorsPerCheck = 15;
    private const int MaxErrorChars = 600;
    private static readonly TimeSpan MaxWait = TimeSpan.FromMinutes(30);
    private readonly HttpClient _http;

    internal RepositoryChecks(HttpMessageHandler handler)
    {
        _http = new(handler) { BaseAddress = new("https://api.github.com/"), Timeout = TimeSpan.FromSeconds(20) };
        _http.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("noe", null));
        _http.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
    }

    internal sealed record Check(string Name, string Result, IReadOnlyList<string>? Errors = null);

    /// <param name="State">running, passed, failed, replaced or unavailable.</param>
    /// <param name="Deployment">success, pending or failure as the deployer reported it, or null before it did.</param>
    internal sealed record Report(string Revision, string State, string? Deployment = null,
        IReadOnlyList<Check>? Checks = null, string? Next = null)
    {
        internal bool IsFinal => State is not "running" && (State != "passed" || Deployment is "success" or "failure" or "error");
    }

    /// <summary>One reading, or with <paramref name="wait"/> readings until CI and the deployment have finished.</summary>
    internal async Task<Report> WaitAsync(string origin, string revision, bool wait, TimeSpan interval, Func<bool> interrupted,
        CancellationToken ct)
    {
        var started = TimeProvider.System.GetTimestamp();
        while (true)
        {
            var report = await ReadAsync(origin, revision, ct);
            if (!wait || report.IsFinal) return report;
            if (interrupted()) return report with { Next = "The user sent a message. Handle it, then wait again if you still need the result." };
            if (TimeProvider.System.GetElapsedTime(started) >= MaxWait) return report with { Next = "Still not finished. Wait again or report this to the user." };
            // Look for a steer more often than for a new result. Anonymous reads are limited to 60 an hour.
            for (var left = interval; left > TimeSpan.Zero && !interrupted(); left -= TimeSpan.FromSeconds(2))
                await Task.Delay(left < TimeSpan.FromSeconds(2) ? left : TimeSpan.FromSeconds(2), ct);
        }
    }

    internal async Task<Report> ReadAsync(string origin, string revision, CancellationToken ct)
    {
        if (GitHubRemote().Match(origin) is not { Success: true } remote)
            return new(revision, "unavailable", Next: "CI results can only be read for a GitHub repository.");
        var root = $"repos/{remote.Groups["owner"].Value}/{remote.Groups["repo"].Value}";
        try
        {
            using var runs = await GetAsync($"{root}/commits/{revision}/check-runs?per_page=50", ct);
            List<Check> checks = [];
            foreach (var run in runs.RootElement.GetProperty("check_runs").EnumerateArray())
            {
                var result = Text(run, "status") == "completed" ? Text(run, "conclusion") ?? "unknown" : "running";
                var errors = result is "failure" or "timed_out"
                    ? await ErrorsAsync($"{root}/check-runs/{run.GetProperty("id").GetInt64()}/annotations?per_page=50", ct) : null;
                checks.Add(new(Text(run, "name") ?? "check", result, errors));
            }
            if (checks.Any(c => c.Result is "failure" or "timed_out" or "action_required" or "startup_failure"))
                return new(revision, "failed", Checks: checks, Next: "Fix the reported errors and publish again. Main stays broken until then.");
            if (checks.Any(c => c.Result is "cancelled" or "stale"))
                return new(revision, "replaced", Checks: checks, Next: "A newer commit replaced this CI run. Read the status of the latest main instead.");
            if (checks.Count == 0 || checks.Any(c => c.Result == "running"))
                return new(revision, "running", Checks: checks);

            using var status = await GetAsync($"{root}/commits/{revision}/status", ct);
            var deployment = status.RootElement.GetProperty("statuses").EnumerateArray()
                .Where(s => Text(s, "context")?.StartsWith("deploy/", StringComparison.Ordinal) == true)
                .Select(s => Text(s, "state")).FirstOrDefault();
            return new(revision, "passed", deployment, checks, deployment switch
            {
                "success" => "This commit is live.",
                "failure" or "error" => "CI passed but the deployment failed. Tell the user.",
                _ => "CI passed. The deployment follows and restarts Noe.",
            });
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or KeyNotFoundException or InvalidOperationException ||
            ex is OperationCanceledException && !ct.IsCancellationRequested)
        {
            return new(revision, "unavailable", Next: "GitHub did not return the CI results. Try again later.");
        }
    }

    private async Task<IReadOnlyList<string>> ErrorsAsync(string path, CancellationToken ct)
    {
        using var annotations = await GetAsync(path, ct);
        return annotations.RootElement.EnumerateArray().Where(a => Text(a, "annotation_level") == "failure").Select(a =>
        {
            var message = Text(a, "message") ?? "";
            var line = a.TryGetProperty("start_line", out var n) && n.ValueKind == JsonValueKind.Number ? n.GetInt32() : 0;
            return $"{Text(a, "path")}:{line}: {(message.Length > MaxErrorChars ? message[..MaxErrorChars] + "…" : message)}";
        }).Distinct(StringComparer.Ordinal).Take(MaxErrorsPerCheck).ToArray();
    }

    private async Task<JsonDocument> GetAsync(string path, CancellationToken ct)
    {
        using var response = await _http.GetAsync(path, ct);
        response.EnsureSuccessStatusCode();
        return await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
    }

    private static string? Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    [GeneratedRegex(@"\A(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)(?<owner>[A-Za-z0-9-]+)/(?<repo>[A-Za-z0-9._-]+?)(?:\.git)?/?\z")]
    private static partial Regex GitHubRemote();
}
