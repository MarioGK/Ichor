using System.Diagnostics;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>
/// Composable deterministic runner for <c>noe doctor</c> (§25).
/// Executes registered read-only <see cref="INoeDoctorProbe"/> instances concurrently while preserving
/// deterministic probe ordering in the returned report, guarantees secret redaction across every check,
/// and computes the overall status.
/// </summary>
public sealed class NoeDoctorService
{
    private readonly IReadOnlyList<INoeDoctorProbe> _probes;
    private readonly NoeConfig? _defaultConfig;
    private readonly NoePaths? _defaultPaths;
    private readonly IDoctorEnvironmentProbe _environmentProbe;
    private readonly TimeProvider _timeProvider;

    public NoeDoctorService(
        IEnumerable<INoeDoctorProbe> probes,
        NoeConfig? defaultConfig = null,
        NoePaths? defaultPaths = null,
        IDoctorEnvironmentProbe? environmentProbe = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(probes);
        _probes = probes
            .OrderBy(static p => p.Order)
            .ThenBy(static p => p.Id, StringComparer.Ordinal)
            .ToArray();
        _defaultConfig = defaultConfig;
        _defaultPaths = defaultPaths;
        _environmentProbe = environmentProbe ?? new DefaultDoctorEnvironmentProbe();
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public IReadOnlyList<INoeDoctorProbe> Probes => _probes;

    public async ValueTask<DoctorReport> RunAsync(
        DoctorRunOptions? options = null,
        CancellationToken ct = default)
    {
        options ??= new DoctorRunOptions();
        var generatedAtUtc = _timeProvider.GetUtcNow();

        var (config, paths, loadResult, resolvedConfigPath) = ResolveInputs(options);
        var context = new DoctorCheckContext(
            config,
            paths,
            _timeProvider,
            configPath: resolvedConfigPath,
            configLoadResult: loadResult,
            strict: options.Strict);

        ct.ThrowIfCancellationRequested();

        DoctorCheckResult[] results;
        if (_probes.Count == 0)
        {
            results = [];
        }
        else if (_probes.Count == 1)
        {
            results = [await ExecuteProbeAsync(_probes[0], context, ct).ConfigureAwait(false)];
        }
        else
        {
            var tasks = new Task<DoctorCheckResult>[_probes.Count];
            for (var i = 0; i < _probes.Count; i++)
            {
                tasks[i] = ExecuteProbeAsync(_probes[i], context, ct);
            }

            results = await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        var overall = AggregateOverallStatus(results);
        return new DoctorReport(generatedAtUtc, overall, results);
    }

    private static async Task<DoctorCheckResult> ExecuteProbeAsync(
        INoeDoctorProbe probe,
        DoctorCheckContext context,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var sw = Stopwatch.StartNew();
        DoctorCheckResult result;
        try
        {
            result = await probe.RunAsync(context, ct).ConfigureAwait(false);
            sw.Stop();
            if (result.DurationMs == 0 && sw.ElapsedMilliseconds > 0)
            {
                result = result with { DurationMs = sw.ElapsedMilliseconds };
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            sw.Stop();
            result = new DoctorCheckResult(
                Id: probe.Id,
                Category: probe.Category,
                Title: probe.Title,
                Status: DoctorCheckStatus.Fail,
                Summary: $"Probe threw {ex.GetType().Name}: {DoctorSecretRedactor.RedactText(ex.Message)}",
                Remediation: "Inspect local configuration and logs for the failing diagnostic check.",
                DurationMs: sw.ElapsedMilliseconds);
        }

        return DoctorSecretRedactor.SanitizeResult(result);
    }

    public static DoctorCheckStatus AggregateOverallStatus(IReadOnlyList<DoctorCheckResult> results)
    {
        ArgumentNullException.ThrowIfNull(results);
        if (results.Count == 0)
        {
            return DoctorCheckStatus.Skip;
        }

        bool hasWarn = false;
        bool hasPass = false;

        foreach (var result in results)
        {
            switch (result.Status)
            {
                case DoctorCheckStatus.Fail:
                    return DoctorCheckStatus.Fail;
                case DoctorCheckStatus.Warn:
                    hasWarn = true;
                    break;
                case DoctorCheckStatus.Pass:
                    hasPass = true;
                    break;
            }
        }

        if (hasWarn)
        {
            return DoctorCheckStatus.Warn;
        }

        return hasPass ? DoctorCheckStatus.Pass : DoctorCheckStatus.Skip;
    }

    public static int ComputeExitCode(DoctorReport report, bool strict)
    {
        ArgumentNullException.ThrowIfNull(report);
        if (report.OverallStatus == DoctorCheckStatus.Fail)
        {
            return 1;
        }

        if (strict && report.OverallStatus == DoctorCheckStatus.Warn)
        {
            return 1;
        }

        return 0;
    }

    private (NoeConfig Config, NoePaths Paths, NoeConfigLoadResult? LoadResult, string? ConfigPath) ResolveInputs(
        DoctorRunOptions options)
    {
        if (options.ConfigOverride is not null)
        {
            var dataDir = !string.IsNullOrWhiteSpace(options.DataDir)
                ? Path.GetFullPath(options.DataDir)
                : !string.IsNullOrWhiteSpace(options.ConfigOverride.Node.DataDir)
                    ? options.ConfigOverride.Node.DataDir
                    : _defaultPaths?.Root ?? NoePaths.ResolveHome(_environmentProbe.GetEnvironmentVariable);

            return (
                options.ConfigOverride,
                new NoePaths(dataDir),
                options.ConfigLoadResultOverride,
                options.ConfigPath);
        }

        if (!string.IsNullOrWhiteSpace(options.ConfigPath) || _defaultConfig is null)
        {
            var loader = new NoeConfigLoader(name =>
            {
                if (!string.IsNullOrWhiteSpace(options.DataDir) &&
                    string.Equals(name, NoePaths.HomeEnvironmentVariable, StringComparison.Ordinal))
                {
                    return Path.GetFullPath(options.DataDir);
                }

                return _environmentProbe.GetEnvironmentVariable(name);
            });

            var loadResult = loader.Load(options.ConfigPath);
            var resolvedDir = !string.IsNullOrWhiteSpace(options.DataDir)
                ? Path.GetFullPath(options.DataDir)
                : !string.IsNullOrWhiteSpace(loadResult.Config.Node.DataDir)
                    ? loadResult.Config.Node.DataDir
                    : NoePaths.ResolveHome(_environmentProbe.GetEnvironmentVariable);

            return (loadResult.Config, new NoePaths(resolvedDir), loadResult, loadResult.SourcePath ?? options.ConfigPath);
        }

        var fallbackDir = !string.IsNullOrWhiteSpace(options.DataDir)
            ? Path.GetFullPath(options.DataDir)
            : _defaultPaths?.Root ?? NoePaths.FromConfig(_defaultConfig).Root;

        return (_defaultConfig, new NoePaths(fallbackDir), options.ConfigLoadResultOverride, options.ConfigPath);
    }
}
