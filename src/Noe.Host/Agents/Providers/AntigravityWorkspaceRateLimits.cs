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
internal sealed class AntigravityWorkspaceRateLimits(
    NativeCliAccountHomes homes,
    NativeCliOptions? options = null,
    ILogger<AntigravityWorkspaceRateLimits>? logger = null,
    INoeTeamSubscriptionService? teams = null,
    NoeAccountLoadBalancer? loadBalancer = null)
    : IWorkspaceRateLimits, IDisposable
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan KeepLastGoodFor = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(60); // A small server needs far longer than a laptop's 3 s.
    private const int MaxOutputChars = 512 * 1024;
    private const int MaxPools = 8;

    private TimeProvider _clock = TimeProvider.System;
    private WorkspaceQuotaCache<bool, WorkspaceQuotaReport>? _cache;

    internal TimeProvider Clock
    {
        get => _clock;
        init => _clock = value ?? TimeProvider.System;
    }

    private WorkspaceQuotaCache<bool, WorkspaceQuotaReport> Cache =>
        LazyInitializer.EnsureInitialized(ref _cache, () => new WorkspaceQuotaCache<bool, WorkspaceQuotaReport>(
            _clock,
            CacheFor,
            KeepLastGoodFor,
            WorkspaceQuotaReport.Empty,
            static (report, now) => report.Windows.Any(w => w.ResetsAt <= now)));

    public void Dispose() => _cache?.Dispose();

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct).ConfigureAwait(false)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        var targets = await ResolveAccountsAsync(workspace, ct).ConfigureAwait(false);
        if (targets.Count == 0)
            return await ReadAccountAsync(workspace, null, null, null, null, refresh, ct).ConfigureAwait(false);

        var multi = targets.Count > 1;
        var reports = await Task.WhenAll(targets.Select(t =>
            ReadAccountAsync(workspace, t.AccountId, t.SubscriptionId, t.ProviderKey, multi ? t.Label : null, refresh, ct))).ConfigureAwait(false);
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
            var providers = await teams.ResolveTeamProvidersAsync(workspace, ct).ConfigureAwait(false);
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
        var tagId = label is not null ? subscriptionId : null;
        var home = homes.Home(workspace, NativeCliKind.Antigravity, accountId);
        try
        {
            var result = await Cache.GetOrFetchResultAsync(
                workspace,
                refresh,
                _ =>
                {
                    var dir = new DirectoryInfo(home);
                    var present = dir.Exists && (dir.Attributes & FileAttributes.ReparsePoint) == 0;
                    return ValueTask.FromResult((present, present));
                },
                async (_, now, token) =>
                {
                    if (NativeCliExecutableResolver.Resolve(options, NativeCliKind.Antigravity) is not { } executable)
                        return QuotaFetchOutcome<WorkspaceQuotaReport>.Failed(
                            Missing("The Antigravity CLI is not installed on this server", false));

                    var run = await RunAsync(executable, home, options, token).ConfigureAwait(false);
                    var observedAt = _clock.GetUtcNow();
                    var windows = Parse(run.Output, observedAt);
                    if (windows is null)
                    {
                        logger?.LogWarning("Antigravity usage check failed: exit {ExitCode}, {OutputLength} chars, signed out {SignedOut}, after {Seconds:0.0} s. Last error line: {Error}",
                            run.ExitCode, run.Output.Length, run.SignedOut, (observedAt - now).TotalSeconds, run.LastError);
                        if (run.SignedOut)
                            return QuotaFetchOutcome<WorkspaceQuotaReport>.Cleared(
                                Missing("The Antigravity sign-in expired", needsSignIn: true));

                        if (run.ExitCode is null)
                            return QuotaFetchOutcome<WorkspaceQuotaReport>.Failed(
                                Missing("Antigravity did not answer the usage check in time", false));

                        // The on-demand launcher exits without a word when a new Noe version needs a newer CLI: a sign-in installs it.
                        return run is { ExitCode: not 0, LastError: null }
                            ? QuotaFetchOutcome<WorkspaceQuotaReport>.Failed(
                                Missing("The Antigravity CLI was updated and needs a new sign-in", needsSignIn: true))
                            : QuotaFetchOutcome<WorkspaceQuotaReport>.Failed(
                                Missing("Antigravity could not read its limits", false));
                    }

                    return QuotaFetchOutcome<WorkspaceQuotaReport>.Ok(new(windows, []));
                },
                ct,
                accountId: accountId,
                hasMissingValue: true,
                missingValue: Missing("Not signed in", needsSignIn: true)).ConfigureAwait(false);

            if (result.IsFresh && subscriptionId is not null && providerKey is not null && result.Value.Windows.Count > 0)
                loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, result.Value.Windows);
            return Tag(result.Value, tagId, label);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            logger?.LogWarning(ex, "Antigravity usage check could not start");
            return Missing("The Antigravity CLI could not start", false, tagId, label);
        }
    }

    /// <summary>Renews the sign-in in <paramref name="home"/>: the CLI does that by itself when it reads the plan limits.</summary>
    internal static Task RenewSignInAsync(string executable, string home, NativeCliOptions? options, CancellationToken ct) =>
        RunAsync(executable, home, options, ct);

    private static WorkspaceQuotaReport Tag(WorkspaceQuotaReport report, string? accountId, string? label) =>
        accountId is null ? report : new(
            report.Windows.Select(w => w with { AccountId = accountId, AccountLabel = label }).ToArray(),
            report.Notes.Select(n => n with { AccountId = accountId, AccountLabel = label }).ToArray(),
            report.Issue is null ? null : report.Issue with { AccountId = accountId, AccountLabel = label });

    private static WorkspaceQuotaReport Missing(string text, bool needsSignIn = false, string? accountId = null, string? label = null) =>
        WorkspaceQuotaReport.Missing("antigravity", text, needsSignIn, accountId, label);

    /// <param name="ExitCode"><see langword="null"/> when the CLI had to be stopped.</param>
    private sealed record Run(string Output, bool SignedOut, int? ExitCode, string? LastError);

    private static async Task<Run> RunAsync(string executable, string home, NativeCliOptions? options, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Deadline);
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = home,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        NativeCliAccountHomes.BuildAntigravityEnvironment(start.Environment, home, options);
        foreach (var argument in new[] { "--print", "/usage", "--output-format", "json" })
            start.ArgumentList.Add(argument);

        using var process = Process.Start(start);
        if (process is null) return new("", false, null, null);
        process.StandardInput.Close();
        int signedOut = 0;
        string? lastError = null;
        var errors = Task.Run(async () =>
        {
            // A signed-out CLI asks for a sign-in nobody answers, so stop it as soon as it says so.
            while (await process.StandardError.ReadLineAsync(deadline.Token).ConfigureAwait(false) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line))
                    Volatile.Write(ref lastError, line.Length > 300 ? line[..300] : line);
                if (!LooksSignedOut(line)) continue;
                Volatile.Write(ref signedOut, 1);
                NativeCliProcessRunner.Kill(process);
                return;
            }
        }, CancellationToken.None);
        bool completedNormally = false;
        bool errorsAwaited = false;
        try
        {
            var output = new StringBuilder();
            var buffer = new char[8192];
            int read;
            while ((read = await process.StandardOutput.ReadAsync(buffer, deadline.Token).ConfigureAwait(false)) > 0)
            {
                if (output.Length + read > MaxOutputChars)
                {
                    NativeCliProcessRunner.Kill(process);
                    return new("", false, null, Volatile.Read(ref lastError));
                }
                output.Append(buffer, 0, read);
            }
            await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false);
            completedNormally = true;
            errorsAwaited = true;
            try { await errors.ConfigureAwait(false); }
            catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
            return new(output.ToString(), Volatile.Read(ref signedOut) != 0, process.ExitCode, Volatile.Read(ref lastError));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            NativeCliProcessRunner.Kill(process);
            return new("", Volatile.Read(ref signedOut) != 0, null, Volatile.Read(ref lastError));
        }
        catch
        {
            NativeCliProcessRunner.Kill(process);
            throw;
        }
        finally
        {
            if (!completedNormally)
            {
                await deadline.CancelAsync().ConfigureAwait(false);
                NativeCliProcessRunner.Kill(process);
            }

            if (!errorsAwaited)
            {
                try { await errors.ConfigureAwait(false); }
                catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
            }
        }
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
            var data = ProviderJson.Obj(ProviderJson.Obj(doc.RootElement, "command"), "data");
            if (data.ValueKind != JsonValueKind.Object ||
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
                var pool = PoolName(ProviderJson.Text(group, "name"), index);
                if (!pools.Add(pool)) continue;
                foreach (var bucket in buckets.EnumerateArray().Take(8))
                {
                    if (ProviderJson.Double(bucket, "remaining_fraction") is not { } left) continue;
                    var (label, period) = WindowOf(ProviderJson.Text(bucket, "window"));
                    var remaining = Math.Floor(Math.Clamp(left, 0, 1) * 100 + 0.5);
                    DateTimeOffset? resets = ProviderJson.Time(bucket, "reset_time") is { } at && at > observedAt ? at : null;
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
}
