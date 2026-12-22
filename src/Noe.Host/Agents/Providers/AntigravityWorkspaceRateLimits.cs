using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Antigravity plan limits for a workspace, read by asking its own CLI: <c>agy --print /usage --output-format json</c>
/// in each Antigravity account home. No model is called and Noe never reads the CLI's credentials.
/// Each model group (Gemini, Claude and GPT) is a pool with a 5-hour and a weekly window.
/// </summary>
internal sealed class AntigravityWorkspaceRateLimits(NativeCliAccountHomes homes, NativeCliOptions? options = null,
    ILogger<AntigravityWorkspaceRateLimits>? logger = null,
    INoeTeamSubscriptionService? teams = null,
    NoeAccountLoadBalancer? loadBalancer = null)
    : IWorkspaceRateLimits
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan KeepLastGoodFor = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(60); // A small server needs far longer than a laptop's 3 s.
    private const int MaxOutputChars = 512 * 1024;
    private const int MaxPools = 8;

    private readonly ConcurrentDictionary<(WorkspaceId, string), Account> _accounts = new();

    private sealed class Account
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Entry? Last { get; set; }
    }

    private sealed record Entry(DateTimeOffset FetchedAt, IReadOnlyList<WorkspaceRateWindow> Windows);

    internal TimeProvider Clock { get; init; } = TimeProvider.System;

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        var targets = await ResolveAccountsAsync(workspace, ct);
        if (targets.Count == 0)
            return await ReadAccountAsync(workspace, null, null, null, null, refresh, ct);

        var multi = targets.Count > 1;
        var reports = await Task.WhenAll(targets.Select(t =>
            ReadAccountAsync(workspace, t.AccountId, t.SubscriptionId, t.ProviderKey, multi ? t.Label : null, refresh, ct)));
        var windows = reports.SelectMany(r => r.Windows).ToArray();
        var notes = reports.SelectMany(r => r.Notes).ToArray();
        var issues = reports.SelectMany(r => r.AllIssues).ToArray();
        return new(windows, notes, windows.Length == 0 ? issues.FirstOrDefault() : null, issues.Length > 0 ? issues : null);
    }

    private async Task<IReadOnlyList<(string SubscriptionId, string ProviderKey, string? AccountId, string Label)>> ResolveAccountsAsync(
        WorkspaceId workspace, CancellationToken ct)
    {
        if (teams is null) return [];
        try
        {
            var providers = await teams.ResolveTeamProvidersAsync(workspace, ct);
            return providers
                .Where(p => p.Kind == TeamSubscriptionKind.AntigravityCli)
                .Select(p => (p.SubscriptionId, p.ProviderKey, p.AccountId, p.DisplayName ?? p.ProviderKey))
                .ToArray();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return [];
        }
    }

    private async Task<WorkspaceQuotaReport> ReadAccountAsync(WorkspaceId workspace, string? accountId,
        string? subscriptionId, string? providerKey, string? label, bool refresh, CancellationToken ct)
    {
        var requested = Clock.GetUtcNow();
        var account = _accounts.GetOrAdd((workspace, accountId ?? ""), static _ => new());
        var tagId = label is not null ? subscriptionId : null;
        await account.Gate.WaitAsync(ct);
        try
        {
            var home = homes.Home(workspace, NativeCliKind.Antigravity, accountId);
            var dir = new DirectoryInfo(home);
            if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                account.Last = null;
                return Missing("Not signed in", needsSignIn: true, tagId, label);
            }

            var now = Clock.GetUtcNow();
            if (account.Last is { } cached && now - cached.FetchedAt < CacheFor && (!refresh || cached.FetchedAt >= requested) &&
                !cached.Windows.Any(w => w.ResetsAt <= now))
            {
                if (subscriptionId is not null && providerKey is not null && cached.Windows.Count > 0)
                    loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, cached.Windows);
                return new(Tag(cached.Windows, tagId, label), []);
            }

            using var client = new AntigravityCliModelClient(homes, options);
            if (client.ResolveExecutable() is not { } executable)
                return LastGood(account, now, "The Antigravity CLI is not installed on this server", false, tagId, label);

            var run = await RunAsync(executable, home, ct);
            var observedAt = Clock.GetUtcNow();
            var windows = Parse(run.Output, observedAt);
            if (windows is null)
            {
                logger?.LogWarning("Antigravity usage check failed: exit {ExitCode}, {OutputLength} chars, signed out {SignedOut}, after {Seconds:0.0} s. Last error line: {Error}",
                    run.ExitCode, run.Output.Length, run.SignedOut, (observedAt - now).TotalSeconds, run.LastError);
                if (run.SignedOut)
                {
                    account.Last = null;
                    return Missing("The Antigravity sign-in expired", needsSignIn: true, tagId, label);
                }
                return run.ExitCode is null
                    ? LastGood(account, now, "Antigravity did not answer the usage check in time", false, tagId, label)
                    // The on-demand launcher exits without a word when a new Noe version needs a newer CLI: a sign-in installs it.
                    : run is { ExitCode: not 0, LastError: null }
                        ? LastGood(account, now, "The Antigravity CLI was updated and needs a new sign-in", needsSignIn: true, tagId, label)
                        : LastGood(account, now, "Antigravity could not read its limits", false, tagId, label);
            }

            account.Last = new(observedAt, windows);
            if (subscriptionId is not null && providerKey is not null && windows.Count > 0)
                loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, windows);
            return new(Tag(windows, tagId, label), []);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            logger?.LogWarning(ex, "Antigravity usage check could not start");
            return Missing("The Antigravity CLI could not start", false, tagId, label);
        }
        finally
        {
            account.Gate.Release();
        }
    }

    private static IReadOnlyList<WorkspaceRateWindow> Tag(IReadOnlyList<WorkspaceRateWindow> windows, string? accountId, string? label) =>
        accountId is null ? windows : windows.Select(w => w with { AccountId = accountId, AccountLabel = label }).ToArray();

    private static WorkspaceQuotaReport Missing(string text, bool needsSignIn = false, string? accountId = null, string? label = null) =>
        WorkspaceQuotaReport.Missing("antigravity", text, needsSignIn, accountId, label);

    private static WorkspaceQuotaReport LastGood(Account account, DateTimeOffset now, string issue, bool needsSignIn = false,
        string? accountId = null, string? label = null) =>
        account.Last is { } last && now - last.FetchedAt < KeepLastGoodFor
            ? new(Tag(last.Windows, accountId, label), [])
            : Missing(issue, needsSignIn, accountId, label);

    /// <param name="ExitCode"><see langword="null"/> when the CLI had to be stopped.</param>
    private sealed record Run(string Output, bool SignedOut, int? ExitCode, string? LastError);

    private static async Task<Run> RunAsync(string executable, string home, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Deadline);
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = home,
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        NativeCliAccountHomes.BuildAntigravityEnvironment(start.Environment, home);
        foreach (var argument in new[] { "--print", "/usage", "--output-format", "json" })
            start.ArgumentList.Add(argument);

        using var process = Process.Start(start);
        if (process is null) return new("", false, null, null);
        process.StandardInput.Close();
        var signedOut = false;
        string? lastError = null;
        var errors = Task.Run(async () =>
        {
            // A signed-out CLI asks for a sign-in nobody answers, so stop it as soon as it says so.
            while (await process.StandardError.ReadLineAsync(deadline.Token) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line)) lastError = line.Length > 300 ? line[..300] : line;
                if (!LooksSignedOut(line)) continue;
                signedOut = true;
                Kill(process);
                return;
            }
        }, CancellationToken.None);
        try
        {
            var output = new StringBuilder();
            var buffer = new char[8192];
            int read;
            while ((read = await process.StandardOutput.ReadAsync(buffer, deadline.Token)) > 0)
            {
                if (output.Length + read > MaxOutputChars)
                {
                    Kill(process);
                    return new("", false, null, lastError);
                }
                output.Append(buffer, 0, read);
            }
            await process.WaitForExitAsync(deadline.Token);
            try { await errors; }
            catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
            return new(output.ToString(), signedOut, process.ExitCode, lastError);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Kill(process);
            return new("", signedOut, null, lastError);
        }
        catch
        {
            Kill(process);
            throw;
        }
    }

    private static void Kill(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception) { }
    }

    internal static bool LooksSignedOut(string text) =>
        text.Contains("sign in", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("authentication required", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("visit the url to log in", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("not logged into antigravity", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Maps the <c>/usage</c> answer to windows, or <see langword="null"/> when it is not one. A bucket gives the fraction
    /// left (0 to 1) and when it starts over; an unused window has no reset time.
    /// </summary>
    internal static IReadOnlyList<WorkspaceRateWindow>? Parse(string output, DateTimeOffset observedAt)
    {
        if (string.IsNullOrWhiteSpace(output) || !output.Contains("\"groups\"", StringComparison.Ordinal)) return null;
        JsonDocument doc;
        try { doc = JsonDocument.Parse(output); }
        catch (JsonException) { return null; }
        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object ||
                !doc.RootElement.TryGetProperty("command", out var command) || command.ValueKind != JsonValueKind.Object ||
                !command.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object ||
                !data.TryGetProperty("groups", out var groups) || groups.ValueKind != JsonValueKind.Array)
                return null;

            var windows = new List<WorkspaceRateWindow>();
            var pools = new HashSet<string>(StringComparer.Ordinal);
            var index = 0;
            foreach (var group in groups.EnumerateArray())
            {
                index++;
                if (pools.Count >= MaxPools) break;
                if (group.ValueKind != JsonValueKind.Object || !group.TryGetProperty("buckets", out var buckets) ||
                    buckets.ValueKind != JsonValueKind.Array) continue;
                var pool = PoolName(Text(group, "name"), index);
                if (!pools.Add(pool)) continue;
                foreach (var bucket in buckets.EnumerateArray().Take(8))
                {
                    if (bucket.ValueKind != JsonValueKind.Object ||
                        !bucket.TryGetProperty("remaining_fraction", out var fraction) || fraction.ValueKind != JsonValueKind.Number ||
                        !fraction.TryGetDouble(out var left) || !double.IsFinite(left)) continue;
                    var (label, period) = WindowOf(Text(bucket, "window"));
                    var remaining = Math.Floor(Math.Clamp(left, 0, 1) * 100 + 0.5);
                    DateTimeOffset? resets = Text(bucket, "reset_time") is { } text &&
                        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) &&
                        at > observedAt ? at.ToUniversalTime() : null;
                    windows.Add(new("antigravity", pool, label, 100 - remaining, resets, observedAt, period));
                }
            }
            return windows
                .OrderBy(w => w.Period ?? TimeSpan.MaxValue)
                .ToArray();
        }
    }

    /// <summary>"Gemini Models" becomes "Gemini"; "Claude and GPT models" becomes "Claude & GPT".</summary>
    internal static string PoolName(string? name, int index)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Any(char.IsControl)) return "Group " + index.ToString(CultureInfo.InvariantCulture);
        var text = name.Trim();
        if (text.EndsWith(" models", StringComparison.OrdinalIgnoreCase)) text = text[..^" models".Length].TrimEnd();
        text = text.Replace(" and ", " & ", StringComparison.OrdinalIgnoreCase);
        return text.Length is 0 or > 40 ? "Group " + index.ToString(CultureInfo.InvariantCulture) : text;
    }

    private static (string Label, TimeSpan? Period) WindowOf(string? window) => window?.Trim().ToLowerInvariant() switch
    {
        "5h" or "five_hour" or "five-hour" => ("5-hour", TimeSpan.FromHours(5)),
        "daily" or "day" or "24h" or "1d" => ("1-day", TimeSpan.FromDays(1)),
        "weekly" or "week" or "7d" => ("7-day", TimeSpan.FromDays(7)),
        { Length: > 0 and <= 20 } other when other.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_') => (other, null),
        _ => ("Limit", null)
    };

    private static string? Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String &&
        !string.IsNullOrWhiteSpace(value.GetString()) ? value.GetString()!.Trim() : null;
}
