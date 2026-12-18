using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// Specification for launching a managed <c>opencode serve</c> child process.
/// </summary>
public sealed record OpenCodeProcessLaunchSpec(
    string BinaryPath,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment,
    string ProviderInstanceId);

/// <summary>
/// Handle to a running managed <c>opencode serve</c> process.
/// </summary>
public interface IOpenCodeManagedProcess : IAsyncDisposable
{
    int Pid { get; }
    DateTimeOffset StartTimeUtc { get; }
    bool HasExited { get; }
    Task<int> ExitTask { get; }
    string? AnnouncedUrl { get; }

    /// <summary>
    /// Waits until the process announces its listening URL on stdout, exits prematurely, or times out.
    /// </summary>
    Task<string> WaitForListeningUrlAsync(TimeSpan timeout, CancellationToken cancellationToken = default);

    /// <summary>
    /// Stops the process gracefully with <c>SIGTERM</c>, escalating to <c>SIGKILL</c> after <paramref name="gracePeriod"/>.
    /// </summary>
    Task StopGracefullyAsync(TimeSpan gracePeriod, CancellationToken cancellationToken = default);
}

/// <summary>
/// Injectable launcher for managed <c>opencode serve</c> processes.
/// </summary>
public interface IOpenCodeProcessLauncher
{
    Task<IOpenCodeManagedProcess> StartAsync(
        OpenCodeProcessLaunchSpec spec,
        CancellationToken cancellationToken = default);
}

/// <summary>
/// Builds strictly isolated environment dictionaries per <c>ProviderInstanceId</c>, stripping ambient
/// credentials so multiple OpenCode accounts/instances cannot bleed secrets into one another.
/// </summary>
public static class OpenCodeEnvironmentBuilder
{
    /// <summary>
    /// Minimal non-secret runtime variables allowed through from the host process environment.
    /// </summary>
    private static readonly HashSet<string> SafeHostAllowlist = new(StringComparer.OrdinalIgnoreCase)
    {
        "PATH",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "TZ",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "USER",
        "LOGNAME",
    };

    /// <summary>
    /// Generates a cryptographically strong URL-safe server password for managed instances.
    /// </summary>
    public static string GenerateServerPassword()
    {
        Span<byte> bytes = stackalloc byte[32];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToBase64String(bytes)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    /// <summary>
    /// Builds an isolated child environment for <paramref name="providerInstanceId"/>.
    /// Ambient provider/API credentials (e.g. <c>ANTHROPIC_API_KEY</c>, <c>OPENAI_API_KEY</c>,
    /// <c>OPENCODE_SERVER_PASSWORD</c>, <c>OPENCODE_PASSWORD</c>, <c>GH_TOKEN</c>) are never inherited.
    /// </summary>
    public static IReadOnlyDictionary<string, string> BuildIsolatedEnvironment(
        string providerInstanceId,
        string? instanceStateDirectory,
        string serverPassword,
        bool disableV2BackgroundCompaction = false,
        IReadOnlyDictionary<string, string>? explicitOverrides = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(serverPassword);

        var env = new Dictionary<string, string>(StringComparer.Ordinal);

        if (hostEnvironment is not null)
        {
            foreach (var (key, value) in hostEnvironment)
            {
                if (SafeHostAllowlist.Contains(key) && !string.IsNullOrEmpty(value))
                {
                    env[key] = value;
                }
            }
        }
        else
        {
            foreach (var key in SafeHostAllowlist)
            {
                var value = Environment.GetEnvironmentVariable(key);
                if (!string.IsNullOrEmpty(value))
                {
                    env[key] = value;
                }
            }
        }

        // Isolate per-instance directories when a state directory is provided.
        if (!string.IsNullOrWhiteSpace(instanceStateDirectory))
        {
            var sanitizedInstance = SanitizeInstanceSegment(providerInstanceId);
            var instanceRoot = Path.Combine(Path.GetFullPath(instanceStateDirectory), sanitizedInstance);
            env["HOME"] = instanceRoot;
            env["XDG_CONFIG_HOME"] = Path.Combine(instanceRoot, "config");
            env["XDG_DATA_HOME"] = Path.Combine(instanceRoot, "data");
            env["XDG_CACHE_HOME"] = Path.Combine(instanceRoot, "cache");
            env["XDG_STATE_HOME"] = Path.Combine(instanceRoot, "state");
            env["OPENCODE_CONFIG_DIR"] = Path.Combine(instanceRoot, "config", "opencode");
        }

        // Apply caller-supplied per-instance overrides ONLY (never ambient credentials).
        if (explicitOverrides is not null)
        {
            foreach (var (key, value) in explicitOverrides)
            {
                if (string.IsNullOrWhiteSpace(key))
                {
                    continue;
                }

                if (key.IndexOfAny(['\0', '\r', '\n', '=']) >= 0)
                {
                    throw new ArgumentException($"Environment override key '{key}' contains disallowed characters.", nameof(explicitOverrides));
                }

                if (value is null || value.Contains('\0'))
                {
                    throw new ArgumentException($"Environment override value for key '{key}' must not be null or contain NUL.", nameof(explicitOverrides));
                }

                env[key] = value;
            }
        }

        env["NOE_PROVIDER_INSTANCE_ID"] = providerInstanceId;
        // Support both OpenCode 1.x (OPENCODE_SERVER_PASSWORD) and 2.x (OPENCODE_PASSWORD).
        env["OPENCODE_SERVER_PASSWORD"] = serverPassword;
        env["OPENCODE_PASSWORD"] = serverPassword;

        if (disableV2BackgroundCompaction)
        {
            env["OPENCODE_CONFIG_CONTENT"] = MergeDisableBackgroundCompaction(
                env.TryGetValue("OPENCODE_CONFIG_CONTENT", out var existingConfig) ? existingConfig : null);
        }
        else if (!env.ContainsKey("OPENCODE_CONFIG_CONTENT"))
        {
            env["OPENCODE_CONFIG_CONTENT"] = "{}";
        }

        return env;
    }

    private static string MergeDisableBackgroundCompaction(string? existingJson)
    {
        JsonObject root;
        if (string.IsNullOrWhiteSpace(existingJson))
        {
            root = new JsonObject();
        }
        else
        {
            try
            {
                if (JsonNode.Parse(existingJson) is JsonObject parsed)
                {
                    root = parsed;
                }
                else
                {
                    // Never clobber unrecognized non-object inline config (matches t3code).
                    return existingJson;
                }
            }
            catch (JsonException)
            {
                return existingJson;
            }
        }

        if (root["compaction"] is null)
        {
            root["compaction"] = new JsonObject { ["background"] = false };
        }
        else if (root["compaction"] is JsonObject compactionObj)
        {
            compactionObj["background"] = false;
        }
        else
        {
            return existingJson ?? "{}";
        }

        return root.ToJsonString();
    }

    private static string SanitizeInstanceSegment(string providerInstanceId)
    {
        var sb = new StringBuilder(providerInstanceId.Length);
        foreach (var ch in providerInstanceId)
        {
            sb.Append(char.IsLetterOrDigit(ch) || ch is '-' or '_' ? ch : '_');
        }

        return sb.Length > 0 ? sb.ToString() : "default";
    }
}

/// <summary>
/// OS process launcher for managed <c>opencode serve</c> processes.
/// </summary>
public sealed partial class SystemOpenCodeProcessLauncher : IOpenCodeProcessLauncher
{
    private readonly IProcessInspector _processInspector;
    private readonly TimeProvider _timeProvider;

    public SystemOpenCodeProcessLauncher(
        IProcessInspector? processInspector = null,
        TimeProvider? timeProvider = null)
    {
        _processInspector = processInspector ?? SystemProcessInspector.Shared;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Parses a listening URL from OpenCode stdout output (<c>server listening on http://127.0.0.1:4096</c>).
    /// </summary>
    public static string? TryParseListeningUrl(string line)
    {
        if (string.IsNullOrWhiteSpace(line))
        {
            return null;
        }

        var match = ListeningUrlRegex().Match(line);
        return match.Success ? match.Groups["url"].Value : null;
    }

    public Task<IOpenCodeManagedProcess> StartAsync(
        OpenCodeProcessLaunchSpec spec,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(spec);
        cancellationToken.ThrowIfCancellationRequested();

        var startInfo = new ProcessStartInfo
        {
            FileName = spec.BinaryPath,
            WorkingDirectory = spec.WorkingDirectory,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };

        foreach (var arg in spec.Arguments)
        {
            startInfo.ArgumentList.Add(arg);
        }

        // Clear all inherited ambient environment variables before populating isolated env.
        startInfo.Environment.Clear();
        foreach (var (key, value) in spec.Environment)
        {
            startInfo.Environment[key] = value;
        }

        var process = new Process
        {
            StartInfo = startInfo,
            EnableRaisingEvents = true,
        };

        if (!process.Start())
        {
            process.Dispose();
            throw new InvalidOperationException($"Failed to start OpenCode process '{spec.BinaryPath}'.");
        }

        // Close stdin so child never blocks waiting on terminal input.
        try
        {
            process.StandardInput.Close();
        }
        catch (IOException)
        {
            // Ignore if already closed.
        }

        var startTimeUtc = TryGetStartTimeUtc(process) ?? _timeProvider.GetUtcNow();
        IOpenCodeManagedProcess managed = new SystemManagedProcess(
            process,
            startTimeUtc,
            _processInspector,
            _timeProvider);
        return Task.FromResult(managed);
    }

    private static DateTimeOffset? TryGetStartTimeUtc(Process process)
    {
        try
        {
            return new DateTimeOffset(process.StartTime.ToUniversalTime(), TimeSpan.Zero);
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    [GeneratedRegex(@"server listening on\s+(?<url>https?://[^\s]+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ListeningUrlRegex();

    private sealed class SystemManagedProcess : IOpenCodeManagedProcess
    {
        private const int MaxCapturedDiagnosticsChars = 32 * 1024;
        private const int MaxStdoutLineChars = 4 * 1024 * 1024;

        private readonly Process _process;
        private readonly IProcessInspector _inspector;
        private readonly TimeProvider _timeProvider;
        private readonly TaskCompletionSource<string> _listeningUrlTcs =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<int> _exitTcs =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly StringBuilder _stderr = new();
        private readonly Lock _diagnosticsLock = new();
        private readonly Lock _lifecycleLock = new();
        private readonly Task _stdoutPump;
        private readonly Task _stderrPump;
        private volatile string? _announcedUrl;
        private Task? _disposeTask;

        public SystemManagedProcess(
            Process process,
            DateTimeOffset startTimeUtc,
            IProcessInspector inspector,
            TimeProvider timeProvider)
        {
            _process = process;
            Pid = process.Id;
            StartTimeUtc = startTimeUtc;
            _inspector = inspector;
            _timeProvider = timeProvider;

            _process.Exited += OnProcessExited;
            _stdoutPump = PumpStdoutAsync();
            _stderrPump = PumpStderrAsync();

            if (_process.HasExited)
            {
                OnProcessExited(_process, EventArgs.Empty);
            }
        }

        public int Pid { get; }
        public DateTimeOffset StartTimeUtc { get; }
        public bool HasExited => _exitTcs.Task.IsCompleted;
        public Task<int> ExitTask => _exitTcs.Task;
        public string? AnnouncedUrl => _announcedUrl;

        public async Task<string> WaitForListeningUrlAsync(TimeSpan timeout, CancellationToken cancellationToken = default)
        {
            using var timeoutCts = new CancellationTokenSource(timeout, _timeProvider);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

            try
            {
                return await _listeningUrlTcs.Task.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCts.IsCancellationRequested)
            {
                throw new TimeoutException($"Timed out after {timeout.TotalSeconds:F1}s waiting for OpenCode server to announce listening URL.");
            }
        }

        public async Task StopGracefullyAsync(TimeSpan gracePeriod, CancellationToken cancellationToken = default)
        {
            if (HasExited)
            {
                return;
            }

            _inspector.TrySignal(Pid, ProcessSignal.Terminate);

            if (gracePeriod > TimeSpan.Zero)
            {
                try
                {
                    await _exitTcs.Task.WaitAsync(gracePeriod, _timeProvider, cancellationToken).ConfigureAwait(false);
                    return;
                }
                catch (TimeoutException)
                {
                    // Fall through to SIGKILL.
                }
                catch (OperationCanceledException)
                {
                    // Escalate to SIGKILL so child never leaks.
                }
            }

            if (!HasExited)
            {
                TryKillProcessTree();
                try
                {
                    await _exitTcs.Task.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None)
                        .ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    // Best-effort wait after SIGKILL.
                }
            }
        }

        private void TryKillProcessTree()
        {
            try
            {
                if (!_process.HasExited)
                {
                    _process.Kill(entireProcessTree: true);
                    return;
                }
            }
            catch (InvalidOperationException)
            {
            }
            catch (System.ComponentModel.Win32Exception)
            {
            }

            if (!HasExited)
            {
                _inspector.TrySignal(Pid, ProcessSignal.Kill);
            }
        }

        public ValueTask DisposeAsync()
        {
            Task disposeTask;
            lock (_lifecycleLock)
            {
                disposeTask = _disposeTask ??= DisposeCoreAsync();
            }

            return new ValueTask(disposeTask);
        }

        private async Task DisposeCoreAsync()
        {
            try
            {
                await StopGracefullyAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch
            {
                // Best effort during dispose.
            }

            try
            {
                await Task.WhenAll(_stdoutPump, _stderrPump).WaitAsync(TimeSpan.FromMilliseconds(500)).ConfigureAwait(false);
            }
            catch
            {
                // Ignore stream drain failures on teardown.
            }

            _process.Exited -= OnProcessExited;
            _process.Dispose();
        }

        private async Task PumpStdoutAsync()
        {
            var buffer = new char[4096];
            var lineBuilder = new StringBuilder();
            var skippingOversizedLine = false;
            var skipNextLf = false;

            try
            {
                while (true)
                {
                    var read = await _process.StandardOutput.ReadAsync(buffer.AsMemory(), CancellationToken.None)
                        .ConfigureAwait(false);
                    if (read == 0)
                    {
                        break;
                    }

                    var pos = 0;
                    while (pos < read)
                    {
                        if (skipNextLf)
                        {
                            skipNextLf = false;
                            if (buffer[pos] == '\n')
                            {
                                pos++;
                                continue;
                            }
                        }

                        var span = buffer.AsSpan(pos, read - pos);
                        var nlIdx = span.IndexOfAny('\r', '\n');
                        if (nlIdx >= 0)
                        {
                            if (!skippingOversizedLine)
                            {
                                var segment = span[..nlIdx];
                                if ((long)lineBuilder.Length + segment.Length <= MaxStdoutLineChars)
                                {
                                    lineBuilder.Append(segment);
                                    if (_announcedUrl is null && TryParseListeningUrl(lineBuilder.ToString()) is { } url)
                                    {
                                        _announcedUrl = url;
                                        _listeningUrlTcs.TrySetResult(url);
                                    }
                                }
                            }

                            lineBuilder.Clear();
                            skippingOversizedLine = false;
                            var ch = span[nlIdx];
                            pos += nlIdx + 1;
                            if (ch == '\r')
                            {
                                if (pos < read && buffer[pos] == '\n')
                                {
                                    pos++;
                                }
                                else if (pos >= read)
                                {
                                    skipNextLf = true;
                                }
                            }
                        }
                        else
                        {
                            if (!skippingOversizedLine)
                            {
                                if ((long)lineBuilder.Length + span.Length <= MaxStdoutLineChars)
                                {
                                    lineBuilder.Append(span);
                                }
                                else
                                {
                                    lineBuilder.Clear();
                                    skippingOversizedLine = true;
                                }
                            }

                            pos = read;
                        }
                    }
                }

                if (!skippingOversizedLine && lineBuilder.Length > 0 && _announcedUrl is null &&
                    TryParseListeningUrl(lineBuilder.ToString()) is { } finalUrl)
                {
                    _announcedUrl = finalUrl;
                    _listeningUrlTcs.TrySetResult(finalUrl);
                }
            }
            catch (IOException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private async Task PumpStderrAsync()
        {
            var buffer = new char[4096];
            try
            {
                while (true)
                {
                    var read = await _process.StandardError.ReadAsync(buffer.AsMemory(), CancellationToken.None)
                        .ConfigureAwait(false);
                    if (read == 0)
                    {
                        break;
                    }

                    lock (_diagnosticsLock)
                    {
                        var remaining = MaxCapturedDiagnosticsChars - _stderr.Length;
                        if (remaining <= 0)
                        {
                            continue;
                        }

                        var toCopy = Math.Min(read, remaining);
                        _stderr.Append(buffer.AsSpan(0, toCopy));
                    }
                }
            }
            catch (IOException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private void OnProcessExited(object? sender, EventArgs e)
        {
            int code;
            try
            {
                code = _process.ExitCode;
            }
            catch (InvalidOperationException)
            {
                code = -1;
            }

            _exitTcs.TrySetResult(code);

            string stderrText;
            lock (_diagnosticsLock)
            {
                stderrText = _stderr.ToString();
            }

            var detail = string.IsNullOrWhiteSpace(stderrText)
                ? $"OpenCode server exited before startup completed (exit code {code})."
                : $"OpenCode server exited before startup completed (exit code {code}): {stderrText}";
            _listeningUrlTcs.TrySetException(new InvalidOperationException(detail));
        }
    }
}
