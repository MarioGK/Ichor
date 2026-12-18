using Noe.Host.Config;

namespace Noe.Host.Cli.Core;

/// <summary>Standard exit codes returned by Noe CLI commands.</summary>
public static class NoeCliExitCodes
{
    public const int Success = 0;
    public const int Error = 1;
    public const int UsageOrValidation = 2;
}

/// <summary>
/// Injectable execution environment for Noe CLI commands so <c>Program.cs</c> binds real console I/O
/// while tests run isolated without touching process globals or user home directories.
/// </summary>
public sealed class NoeCliContext
{
    private readonly TextWriter? _out;
    private readonly TextWriter? _error;
    private readonly TextReader? _in;

    public NoeCliContext(
        TextWriter? output = null,
        TextWriter? error = null,
        TextReader? input = null,
        string? defaultDataDir = null,
        string? defaultConfigPath = null,
        IReadOnlyDictionary<string, string?>? environment = null,
        TimeProvider? timeProvider = null,
        string? userHome = null)
    {
        _out = output;
        _error = error;
        _in = input;
        DefaultDataDir = defaultDataDir;
        DefaultConfigPath = defaultConfigPath;
        Environment = environment ?? SnapshotProcessEnvironment();
        TimeProvider = timeProvider ?? TimeProvider.System;
        UserHome = userHome;
    }

    public TextWriter Out => _out ?? Console.Out;

    public TextWriter Error => _error ?? Console.Error;

    public TextReader In => _in ?? Console.In;

    public string? DefaultDataDir { get; }

    public string? DefaultConfigPath { get; }

    public IReadOnlyDictionary<string, string?> Environment { get; }

    public TimeProvider TimeProvider { get; }

    public string? UserHome { get; }

    public static NoeCliContext CreateDefault(TimeProvider? timeProvider = null) =>
        new(timeProvider: timeProvider);

    public string? GetEnvironmentVariable(string name)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        return Environment.TryGetValue(name, out var value) ? value : null;
    }

    public string ResolveUserHome()
    {
        if (!string.IsNullOrWhiteSpace(UserHome))
        {
            return UserHome;
        }

        if (Environment.TryGetValue("HOME", out var home) && !string.IsNullOrWhiteSpace(home))
        {
            return home;
        }

        if (Environment.TryGetValue("USERPROFILE", out var profile) && !string.IsNullOrWhiteSpace(profile))
        {
            return profile;
        }

        return System.Environment.GetFolderPath(System.Environment.SpecialFolder.UserProfile);
    }

    public string ResolveDataDir(string? explicitDataDir = null)
    {
        var userHome = ResolveUserHome();
        if (!string.IsNullOrWhiteSpace(explicitDataDir))
        {
            return Path.GetFullPath(NoePaths.ExpandHome(explicitDataDir.Trim(), userHome));
        }

        if (!string.IsNullOrWhiteSpace(DefaultDataDir))
        {
            return Path.GetFullPath(NoePaths.ExpandHome(DefaultDataDir.Trim(), userHome));
        }

        return NoePaths.ResolveHome(GetEnvironmentVariable, userHome);
    }

    public string ResolveConfigPath(string? explicitConfigPath = null, string? explicitDataDir = null)
    {
        var userHome = ResolveUserHome();
        if (!string.IsNullOrWhiteSpace(explicitConfigPath))
        {
            return Path.GetFullPath(NoePaths.ExpandHome(explicitConfigPath.Trim(), userHome));
        }

        if (!string.IsNullOrWhiteSpace(explicitDataDir))
        {
            return Path.Combine(ResolveDataDir(explicitDataDir), NoePaths.ConfigFileName);
        }

        if (!string.IsNullOrWhiteSpace(DefaultConfigPath))
        {
            return Path.GetFullPath(NoePaths.ExpandHome(DefaultConfigPath.Trim(), userHome));
        }

        return Path.Combine(ResolveDataDir(), NoePaths.ConfigFileName);
    }

    public NoeConfigLoader CreateConfigLoader() => new(GetEnvironmentVariable, ResolveUserHome());

    private static IReadOnlyDictionary<string, string?> SnapshotProcessEnvironment()
    {
        var result = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in System.Environment.GetEnvironmentVariables())
        {
            if (entry.Key is string key)
            {
                result[key] = entry.Value as string;
            }
        }

        return result;
    }
}

/// <summary>Validated launch options passed by <c>noe up</c> to <see cref="INoeServerRunner"/>.</summary>
public sealed record NoeUpOptions
{
    public string? ConfigPath { get; init; }

    public string? DataDir { get; init; }

    public bool Demo { get; init; }

    public string? Bind { get; init; }

    public int? Port { get; init; }

    public int? PublicPort { get; init; }

    public string? Role { get; init; }

    public bool OpenBrowser { get; init; }

    public bool Foreground { get; init; }

    public bool NoPidFile { get; init; }
}

/// <summary>Aggregated injectable seams for the core CLI command group.</summary>
public sealed class CoreCliServices
{
    public CoreCliServices(
        NoeCliContext context,
        INoeServerRunner serverRunner,
        INoeDaemonController daemonController,
        INoeJoinCoordinator joinCoordinator,
        INoeAuthorityCliService authorityService,
        INoePeerCliService peerService)
    {
        Context = context ?? throw new ArgumentNullException(nameof(context));
        ServerRunner = serverRunner ?? throw new ArgumentNullException(nameof(serverRunner));
        DaemonController = daemonController ?? throw new ArgumentNullException(nameof(daemonController));
        JoinCoordinator = joinCoordinator ?? throw new ArgumentNullException(nameof(joinCoordinator));
        AuthorityService = authorityService ?? throw new ArgumentNullException(nameof(authorityService));
        PeerService = peerService ?? throw new ArgumentNullException(nameof(peerService));
    }

    public NoeCliContext Context { get; }

    public INoeServerRunner ServerRunner { get; }

    public INoeDaemonController DaemonController { get; }

    public INoeJoinCoordinator JoinCoordinator { get; }

    public INoeAuthorityCliService AuthorityService { get; }

    public INoePeerCliService PeerService { get; }
}
