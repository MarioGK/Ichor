using System.Collections.Concurrent;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Resolves subscription CLI executables with a bounded <c>PATH</c> cache so turns and probes do not re-scan every
/// directory on <c>PATH</c> on every call, and builds isolated CLI environments without constructing throwaway clients.
/// </summary>
internal static class NativeCliExecutableResolver
{
    private static readonly TimeSpan PositiveCacheTtl = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan NegativeCacheTtl = TimeSpan.FromSeconds(5);
    private static readonly string[] WindowsSuffixes = [".exe", ".cmd", ".bat", ""];
    private static readonly string[] UnixSuffixes = [""];

    private readonly record struct CacheEntry(string? Path, long CachedAtTickMs);

    private static readonly ConcurrentDictionary<(string Name, string PathEnv), CacheEntry> s_pathCache = new();

    internal static void Invalidate() => s_pathCache.Clear();

    public static string ExecutableSetting(NativeCliOptions? options, NativeCliKind kind)
    {
        var opt = options ?? new NativeCliOptions();
        return kind switch
        {
            NativeCliKind.Codex => opt.CodexExecutable,
            NativeCliKind.ClaudeCode => opt.ClaudeExecutable,
            NativeCliKind.Antigravity => opt.AntigravityExecutable,
            NativeCliKind.OpenCode => opt.OpenCodeExecutable,
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
    }

    public static string? Resolve(NativeCliOptions? options, NativeCliKind kind)
    {
        var opt = options ?? new NativeCliOptions();
        return Resolve(ExecutableSetting(opt, kind), opt.EnvironmentLookup);
    }

    public static string? Resolve(string? name, Func<string, string?> environmentLookup)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return null;
        }

        if (Path.IsPathRooted(name))
        {
            return File.Exists(name) ? name : null;
        }

        if (name.Contains(Path.DirectorySeparatorChar) || name.Contains(Path.AltDirectorySeparatorChar))
        {
            return null; // Relative paths would depend on the host's working directory.
        }

        var pathEnv = environmentLookup("PATH") ?? string.Empty;
        var key = (name, pathEnv);
        var nowTick = Environment.TickCount64;

        if (s_pathCache.TryGetValue(key, out var cached))
        {
            if (cached.Path is not null)
            {
                if (nowTick - cached.CachedAtTickMs < (long)PositiveCacheTtl.TotalMilliseconds &&
                    File.Exists(cached.Path))
                {
                    return cached.Path;
                }
            }
            else if (nowTick - cached.CachedAtTickMs < (long)NegativeCacheTtl.TotalMilliseconds)
            {
                return null;
            }
        }

        var resolved = ScanPath(name, pathEnv);
        if (s_pathCache.Count > 256)
        {
            s_pathCache.Clear();
        }

        s_pathCache[key] = new CacheEntry(resolved, nowTick);
        return resolved;
    }

    private static string? ScanPath(string name, string pathEnv)
    {
        var suffixes = OperatingSystem.IsWindows() ? WindowsSuffixes : UnixSuffixes;
        foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            if (!Path.IsPathRooted(dir))
            {
                continue;
            }

            foreach (var suffix in suffixes)
            {
                var candidate = Path.Combine(dir, name + suffix);
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
        }

        return null;
    }

    /// <summary>
    /// Clears the inherited environment and populates only the allowlisted host variables, the workspace's isolated
    /// home/XDG/temp directories, and any provider-specific variables.
    /// </summary>
    public static void BuildEnvironment(
        IDictionary<string, string?> env,
        NativeCliOptions? options,
        NativeCliKind kind,
        string home,
        string runDir,
        string? secret = null)
    {
        var opt = options ?? new NativeCliOptions();
        env.Clear();
        foreach (var name in opt.InheritedEnvironment)
        {
            if (opt.EnvironmentLookup(name) is { Length: > 0 } value)
            {
                env[name] = value;
            }
        }

        env["HOME"] = home;
        env["USERPROFILE"] = home;
        env["XDG_CONFIG_HOME"] = Path.Combine(home, ".config");
        env["XDG_DATA_HOME"] = Path.Combine(home, ".local", "share");
        env["XDG_STATE_HOME"] = Path.Combine(home, ".local", "state");
        env["XDG_CACHE_HOME"] = Path.Combine(home, ".cache");
        env["TMPDIR"] = runDir;
        env["TMP"] = runDir;
        env["TEMP"] = runDir;
        env["NO_COLOR"] = "1";
        env["CI"] = "1";

        switch (kind)
        {
            case NativeCliKind.Codex:
                env["CODEX_HOME"] = home;
                if (secret is not null)
                {
                    env["CODEX_API_KEY"] = secret;
                }
                break;
            case NativeCliKind.ClaudeCode:
                env["CLAUDE_CONFIG_DIR"] = home;
                env["DISABLE_AUTOUPDATER"] = "1";
                env["DISABLE_TELEMETRY"] = "1";
                env["DISABLE_ERROR_REPORTING"] = "1";
                env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
                if (secret is not null)
                {
                    env[secret.StartsWith("sk-ant-api", StringComparison.Ordinal) ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"] = secret;
                }
                break;
            case NativeCliKind.Antigravity:
            case NativeCliKind.OpenCode:
                break;
        }
    }
}
