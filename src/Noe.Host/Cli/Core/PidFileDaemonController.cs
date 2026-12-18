using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Noe.Host.Config;

namespace Noe.Host.Cli.Core;

/// <summary>Result of probing a PID with <c>kill(pid, 0)</c> and optional metadata verification.</summary>
public enum ProcessProbeStatus
{
    Running,
    NotRunning,
    PermissionDenied,
    Mismatch,
}

/// <summary>Optional extension for <see cref="INoeProcessControl"/> implementations that distinguish <c>EPERM</c> from <c>ESRCH</c>.</summary>
public interface INoeProcessProbe
{
    ProcessProbeStatus ProbeProcess(PidFileMetadata metadata);
}

/// <summary>
/// Manages local Noe daemon inspection and graceful shutdown via a PID file strictly contained within <c>dataDir</c>.
/// Rejects corrupt, non-numeric, non-positive, PID 1, self, missing, or path-escaping PID files.
/// </summary>
public sealed class PidFileDaemonController : INoeDaemonController
{
    public const string PidFileName = "noe.pid";
    private const int MaxPidFileBytes = 4096;

    private readonly INoeProcessControl _processControl;
    private readonly TimeProvider _timeProvider;
    private readonly string? _allowedDataDir;

    public PidFileDaemonController(
        INoeProcessControl? processControl = null,
        TimeProvider? timeProvider = null,
        string? allowedDataDir = null)
    {
        _processControl = processControl ?? new SystemProcessControl();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _allowedDataDir = string.IsNullOrWhiteSpace(allowedDataDir) ? null : NormalizeDirectoryPath(allowedDataDir);
    }

    public static string GetPidFilePath(NoePaths paths)
    {
        ArgumentNullException.ThrowIfNull(paths);
        return Path.Combine(paths.Root, PidFileName);
    }

    /// <summary>Verifies <paramref name="pidFilePath"/> is an absolute path strictly inside <paramref name="dataDir"/> and does not escape via symlinks.</summary>
    public static bool IsPathWithinDataDir(string pidFilePath, string dataDir, [NotNullWhen(false)] out string? error)
    {
        if (string.IsNullOrWhiteSpace(pidFilePath))
        {
            error = "PID file path is empty.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(dataDir))
        {
            error = "Data directory path is empty.";
            return false;
        }

        if (!Path.IsPathFullyQualified(pidFilePath))
        {
            error = $"PID file path '{pidFilePath}' must be an absolute path.";
            return false;
        }

        if (!Path.IsPathFullyQualified(dataDir))
        {
            error = $"Data directory '{dataDir}' must be an absolute path.";
            return false;
        }

        var normalizedDataDir = NormalizeDirectoryPath(dataDir);
        var normalizedPidFile = Path.GetFullPath(pidFilePath);
        if (!IsChildPath(normalizedPidFile, normalizedDataDir))
        {
            error = $"PID file '{pidFilePath}' is outside data directory '{normalizedDataDir}'.";
            return false;
        }

        // Reject any PID file that is itself a symlink or reparse point (including dangling symlinks).
        try
        {
            var pidInfo = new FileInfo(normalizedPidFile);
            if (pidInfo.LinkTarget is not null
                || (pidInfo.Exists && (pidInfo.Attributes & FileAttributes.ReparsePoint) != 0))
            {
                error = $"PID file '{pidFilePath}' must not be a symbolic link or reparse point.";
                return false;
            }
        }
        catch (IOException ex)
        {
            error = $"Cannot inspect PID file '{pidFilePath}': {ex.Message}";
            return false;
        }
        catch (UnauthorizedAccessException ex)
        {
            error = $"Cannot inspect PID file '{pidFilePath}': {ex.Message}";
            return false;
        }

        // Resolve real paths for both dataDir and the PID file's parent directory so symlinked
        // parent components cannot escape dataDir.
        var parentDir = Path.GetDirectoryName(normalizedPidFile);
        if (string.IsNullOrWhiteSpace(parentDir))
        {
            error = $"PID file '{pidFilePath}' has no valid parent directory.";
            return false;
        }

        if (!TryResolveRealDirectoryPath(normalizedDataDir, out var resolvedDataDir, out error))
        {
            return false;
        }

        if (!TryResolveRealDirectoryPath(parentDir, out var resolvedParentDir, out error))
        {
            return false;
        }

        if (!IsSameOrChildDirectory(resolvedParentDir, resolvedDataDir))
        {
            error = $"PID file parent directory '{parentDir}' escapes data directory '{resolvedDataDir}'.";
            return false;
        }

        var resolvedPidFile = Path.Combine(resolvedParentDir, Path.GetFileName(normalizedPidFile));
        if (!IsChildPath(resolvedPidFile, resolvedDataDir))
        {
            error = $"PID file '{pidFilePath}' escapes data directory '{resolvedDataDir}'.";
            return false;
        }

        error = null;
        return true;
    }

    /// <summary>
    /// Parses a PID file containing either a single integer PID or <c>key=value</c> metadata lines
    /// (<c>pid</c>, optional <c>nonce</c>, <c>started_at</c>, <c>process_name</c>).
    /// Rejects empty, corrupt, non-numeric, non-positive, and PID 1 entries.
    /// </summary>
    public static bool TryParsePidFile(string content, [NotNullWhen(true)] out PidFileMetadata? metadata, [NotNullWhen(false)] out string? error)
    {
        metadata = null;
        if (string.IsNullOrWhiteSpace(content))
        {
            error = "PID file is empty.";
            return false;
        }

        int? pid = null;
        string? nonce = null;
        DateTimeOffset? startedAt = null;
        string? processName = null;

        var lines = content.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (lines.Length == 0)
        {
            error = "PID file is empty.";
            return false;
        }

        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i];
            var eq = line.IndexOf('=');
            if (eq < 0)
            {
                if (i == 0 && pid is null)
                {
                    if (!TryParseSafePid(line, out var parsedPid, out error))
                    {
                        return false;
                    }

                    pid = parsedPid;
                    continue;
                }

                error = $"PID file contains corrupt line '{line}'.";
                return false;
            }

            var key = line[..eq].Trim();
            var value = line[(eq + 1)..].Trim();
            switch (key)
            {
                case "pid":
                    if (pid is not null)
                    {
                        error = "PID file contains duplicate 'pid' entries.";
                        return false;
                    }

                    if (!TryParseSafePid(value, out var kvPid, out error))
                    {
                        return false;
                    }

                    pid = kvPid;
                    break;
                case "nonce":
                    if (string.IsNullOrEmpty(value))
                    {
                        error = "PID file 'nonce' must not be empty.";
                        return false;
                    }

                    nonce = value;
                    break;
                case "started_at":
                case "started_at_utc":
                    if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsedTime))
                    {
                        error = $"PID file has invalid timestamp '{value}'.";
                        return false;
                    }

                    startedAt = parsedTime;
                    break;
                case "process_name":
                    processName = value;
                    break;
                default:
                    error = $"PID file contains unknown metadata key '{key}'.";
                    return false;
            }
        }

        if (pid is not { } validPid)
        {
            error = "PID file does not contain a PID.";
            return false;
        }

        metadata = new PidFileMetadata(validPid, nonce, startedAt, processName);
        error = null;
        return true;
    }

    public static bool TryParseSafePid(string text, out int pid, [NotNullWhen(false)] out string? error)
    {
        pid = 0;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = "PID value is empty.";
            return false;
        }

        if (!int.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var parsed))
        {
            error = $"PID '{text}' is not a valid integer.";
            return false;
        }

        if (parsed <= 0)
        {
            error = $"PID {parsed.ToString(CultureInfo.InvariantCulture)} is non-positive and refused for safety.";
            return false;
        }

        if (parsed == 1)
        {
            error = "PID 1 (init/system process) is refused for safety.";
            return false;
        }

        if (parsed == Environment.ProcessId)
        {
            error = $"PID {parsed.ToString(CultureInfo.InvariantCulture)} matches the current CLI process and is refused.";
            return false;
        }

        pid = parsed;
        error = null;
        return true;
    }

    public Task<DaemonStopResult> StopAsync(NoePaths paths, TimeSpan timeout, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(paths);
        var effectiveDataDir = _allowedDataDir ?? paths.Root;
        return StopWithinDataDirAsync(GetPidFilePath(paths), effectiveDataDir, timeout, ct);
    }

    public Task<DaemonStopResult> StopAsync(string pidFilePath, TimeSpan timeout, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(_allowedDataDir))
        {
            return Task.FromResult(new DaemonStopResult(
                DaemonStopStatus.PathOutsideDataDir,
                Success: false,
                Pid: null,
                Message: $"Refusing to derive data directory from arbitrary PID file path '{pidFilePath}'. Configure allowedDataDir or use StopAsync(NoePaths, ...)."));
        }

        return StopWithinDataDirAsync(pidFilePath, _allowedDataDir, timeout, ct);
    }

    public Task<DaemonStatusSnapshot> GetStatusAsync(NoePaths paths, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(paths);
        ct.ThrowIfCancellationRequested();

        var pidFilePath = GetPidFilePath(paths);
        var effectiveDataDir = _allowedDataDir ?? paths.Root;
        if (!IsPathWithinDataDir(pidFilePath, effectiveDataDir, out var pathError))
        {
            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.InvalidPidFile,
                IsRunning: false,
                Pid: null,
                StartedAtUtc: null,
                Uptime: null,
                PidFilePath: pidFilePath,
                Error: pathError));
        }

        if (!File.Exists(pidFilePath))
        {
            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.Stopped,
                IsRunning: false,
                Pid: null,
                StartedAtUtc: null,
                Uptime: null,
                PidFilePath: pidFilePath));
        }

        if (!TryReadPidFile(pidFilePath, out var metadata, out var parseError))
        {
            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.InvalidPidFile,
                IsRunning: false,
                Pid: null,
                StartedAtUtc: null,
                Uptime: null,
                PidFilePath: pidFilePath,
                Error: parseError));
        }

        var probe = ProbeProcess(_processControl, metadata);
        if (probe == ProcessProbeStatus.PermissionDenied)
        {
            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.Running,
                IsRunning: true,
                Pid: metadata.Pid,
                StartedAtUtc: metadata.StartedAtUtc,
                Uptime: null,
                PidFilePath: pidFilePath,
                Error: $"Permission denied inspecting PID {metadata.Pid.ToString(CultureInfo.InvariantCulture)}; process may be running as another user."));
        }

        if (probe != ProcessProbeStatus.Running)
        {
            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.StalePidFile,
                IsRunning: false,
                Pid: metadata.Pid,
                StartedAtUtc: metadata.StartedAtUtc,
                Uptime: null,
                PidFilePath: pidFilePath,
                Error: $"PID {metadata.Pid.ToString(CultureInfo.InvariantCulture)} is not running or does not match PID file metadata (stale PID file)."));
        }

        TimeSpan? uptime = null;
        if (metadata.StartedAtUtc is { } started)
        {
            var elapsed = _timeProvider.GetUtcNow() - started;
            uptime = elapsed >= TimeSpan.Zero ? elapsed : TimeSpan.Zero;
        }

        return Task.FromResult(new DaemonStatusSnapshot(
            DaemonState.Running,
            IsRunning: true,
            Pid: metadata.Pid,
            StartedAtUtc: metadata.StartedAtUtc,
            Uptime: uptime,
            PidFilePath: pidFilePath));
    }

    private async Task<DaemonStopResult> StopWithinDataDirAsync(string pidFilePath, string dataDir, TimeSpan timeout, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (timeout <= TimeSpan.Zero)
        {
            return new DaemonStopResult(
                DaemonStopStatus.Failed,
                Success: false,
                Pid: null,
                Message: "Shutdown timeout must be greater than zero.");
        }

        if (!IsPathWithinDataDir(pidFilePath, dataDir, out var pathError))
        {
            return new DaemonStopResult(
                DaemonStopStatus.PathOutsideDataDir,
                Success: false,
                Pid: null,
                Message: pathError);
        }

        if (!File.Exists(pidFilePath))
        {
            return new DaemonStopResult(
                DaemonStopStatus.MissingPidFile,
                Success: false,
                Pid: null,
                Message: $"PID file '{pidFilePath}' does not exist; no running Noe daemon was found.");
        }

        if (!TryReadPidFile(pidFilePath, out var metadata, out var parseError))
        {
            return new DaemonStopResult(
                DaemonStopStatus.InvalidPidFile,
                Success: false,
                Pid: null,
                Message: parseError);
        }

        var probe = ProbeProcess(_processControl, metadata);
        if (probe == ProcessProbeStatus.PermissionDenied)
        {
            return new DaemonStopResult(
                DaemonStopStatus.Failed,
                Success: false,
                Pid: metadata.Pid,
                Message: $"Permission denied inspecting process {metadata.Pid.ToString(CultureInfo.InvariantCulture)}; it may be running as another user. Refusing to remove PID file.");
        }

        if (probe != ProcessProbeStatus.Running)
        {
            TryRemoveStalePidFile(pidFilePath);
            return new DaemonStopResult(
                DaemonStopStatus.NotRunning,
                Success: true,
                Pid: metadata.Pid,
                Message: $"Process {metadata.Pid.ToString(CultureInfo.InvariantCulture)} is not running or does not match PID file metadata; cleaned stale PID file.");
        }

        if (!_processControl.TrySendGracefulStop(metadata.Pid, out var stopError))
        {
            return new DaemonStopResult(
                DaemonStopStatus.Failed,
                Success: false,
                Pid: metadata.Pid,
                Message: stopError ?? $"Failed to signal process {metadata.Pid.ToString(CultureInfo.InvariantCulture)}.");
        }

        var exited = await _processControl.WaitForExitAsync(metadata.Pid, timeout, ct);
        if (!exited)
        {
            return new DaemonStopResult(
                DaemonStopStatus.TimedOut,
                Success: false,
                Pid: metadata.Pid,
                Message: $"Process {metadata.Pid.ToString(CultureInfo.InvariantCulture)} did not exit within {timeout.TotalSeconds.ToString("0.#", CultureInfo.InvariantCulture)}s.");
        }

        TryRemoveStalePidFile(pidFilePath);
        return new DaemonStopResult(
            DaemonStopStatus.Stopped,
            Success: true,
            Pid: metadata.Pid,
            Message: $"Stopped Noe daemon (PID {metadata.Pid.ToString(CultureInfo.InvariantCulture)}).");
    }

    private static bool TryReadPidFile(string pidFilePath, [NotNullWhen(true)] out PidFileMetadata? metadata, [NotNullWhen(false)] out string? error)
    {
        metadata = null;
        try
        {
            var info = new FileInfo(pidFilePath);
            if (info.LinkTarget is not null
                || (info.Exists && (info.Attributes & FileAttributes.ReparsePoint) != 0))
            {
                error = $"PID file '{pidFilePath}' must not be a symbolic link or reparse point.";
                return false;
            }

            if (info.Length > MaxPidFileBytes)
            {
                error = $"PID file '{pidFilePath}' exceeds maximum allowed size ({MaxPidFileBytes} bytes).";
                return false;
            }

            var content = File.ReadAllText(pidFilePath, Encoding.UTF8);
            return TryParsePidFile(content, out metadata, out error);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            error = $"Cannot read PID file '{pidFilePath}': {ex.Message}";
            return false;
        }
    }

    private static ProcessProbeStatus ProbeProcess(INoeProcessControl processControl, PidFileMetadata metadata) =>
        processControl is INoeProcessProbe probeControl
            ? probeControl.ProbeProcess(metadata)
            : processControl.IsMatchingProcess(metadata)
                ? ProcessProbeStatus.Running
                : ProcessProbeStatus.NotRunning;

    private static void TryRemoveStalePidFile(string pidFilePath)
    {
        try
        {
            File.Delete(pidFilePath);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static string NormalizeDirectoryPath(string path) =>
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));

    private static bool TryResolveRealDirectoryPath(
        string directoryPath,
        out string resolvedPath,
        [NotNullWhen(false)] out string? error)
    {
        resolvedPath = NormalizeDirectoryPath(directoryPath);
        try
        {
            var root = Path.GetPathRoot(resolvedPath);
            if (string.IsNullOrEmpty(root))
            {
                error = $"Directory '{directoryPath}' has no root.";
                return false;
            }

            var relative = Path.GetRelativePath(root, resolvedPath);
            if (relative == ".")
            {
                resolvedPath = Path.TrimEndingDirectorySeparator(root);
                if (string.IsNullOrEmpty(resolvedPath))
                {
                    resolvedPath = root;
                }

                error = null;
                return true;
            }

            var current = root;
            var segments = relative.Split(
                [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                StringSplitOptions.RemoveEmptyEntries);

            foreach (var segment in segments)
            {
                current = Path.Combine(current, segment);
                var dirInfo = new DirectoryInfo(current);
                if (dirInfo.LinkTarget is not null
                    || (dirInfo.Exists && (dirInfo.Attributes & FileAttributes.ReparsePoint) != 0))
                {
                    FileSystemInfo? target = dirInfo.ResolveLinkTarget(returnFinalTarget: true);
                    if (target is null)
                    {
                        error = $"Directory symlink '{current}' cannot be resolved.";
                        return false;
                    }

                    current = Path.GetFullPath(target.FullName);
                }
            }

            resolvedPath = NormalizeDirectoryPath(current);
            error = null;
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            error = $"Cannot resolve directory path '{directoryPath}': {ex.Message}";
            return false;
        }
    }

    private static bool IsSameOrChildDirectory(string candidateDir, string normalizedDirectory)
    {
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (string.Equals(candidateDir, normalizedDirectory, comparison))
        {
            return true;
        }

        return IsChildPath(candidateDir, normalizedDirectory);
    }

    private static bool IsChildPath(string fullPath, string normalizedDirectory)
    {
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (!fullPath.StartsWith(normalizedDirectory, comparison))
        {
            return false;
        }

        if (normalizedDirectory.EndsWith(Path.DirectorySeparatorChar)
            || normalizedDirectory.EndsWith(Path.AltDirectorySeparatorChar))
        {
            return fullPath.Length > normalizedDirectory.Length;
        }

        return fullPath.Length > normalizedDirectory.Length
            && (fullPath[normalizedDirectory.Length] == Path.DirectorySeparatorChar
                || fullPath[normalizedDirectory.Length] == Path.AltDirectorySeparatorChar);
    }
}

/// <summary>Default OS process control implementation with defense-in-depth guards against PID &lt;= 1.</summary>
public sealed class SystemProcessControl : INoeProcessControl, INoeProcessProbe
{
    private const int SigTerm = 15;
    private const int Eperm = 1;
    private const int Esrch = 3;
    private static readonly TimeSpan StartTimeSkewTolerance = TimeSpan.FromSeconds(5);

    /// <summary>Classifies the result of POSIX <c>kill(pid, 0)</c> distinguishing <c>ESRCH</c> from <c>EPERM</c>.</summary>
    public static ProcessProbeStatus ClassifyPosixKillResult(int rc, int errno)
    {
        if (rc == 0)
        {
            return ProcessProbeStatus.Running;
        }

        if (errno == Esrch)
        {
            return ProcessProbeStatus.NotRunning;
        }

        if (errno == Eperm)
        {
            return ProcessProbeStatus.PermissionDenied;
        }

        return ProcessProbeStatus.PermissionDenied;
    }

    public bool IsProcessRunning(int pid)
    {
        if (pid <= 1)
        {
            return false;
        }

        if (!OperatingSystem.IsWindows())
        {
            // Only rc == 0 proves the process exists and is signalable by this user.
            // Both ESRCH (not running) and EPERM (owned by another user) return false.
            return PosixKill(pid, 0) == 0;
        }

        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    public ProcessProbeStatus ProbeProcess(PidFileMetadata metadata)
    {
        ArgumentNullException.ThrowIfNull(metadata);

        if (metadata.Pid <= 1)
        {
            return ProcessProbeStatus.NotRunning;
        }

        if (!OperatingSystem.IsWindows())
        {
            int rc = PosixKill(metadata.Pid, 0);
            if (rc != 0)
            {
                return ClassifyPosixKillResult(rc, Marshal.GetLastPInvokeError());
            }
        }
        else if (!IsProcessRunning(metadata.Pid))
        {
            return ProcessProbeStatus.NotRunning;
        }

        if (string.IsNullOrWhiteSpace(metadata.ProcessName) && metadata.StartedAtUtc is null)
        {
            return ProcessProbeStatus.Running;
        }

        try
        {
            using var process = Process.GetProcessById(metadata.Pid);
            if (process.HasExited)
            {
                return ProcessProbeStatus.NotRunning;
            }

            if (!string.IsNullOrWhiteSpace(metadata.ProcessName))
            {
                string expectedName = NormalizeProcessName(metadata.ProcessName);
                string actualName = NormalizeProcessName(process.ProcessName);
                bool nameMatches = string.Equals(actualName, expectedName, StringComparison.OrdinalIgnoreCase);
                if (!nameMatches)
                {
                    string? mainModuleName = TryGetMainModuleBaseName(process);
                    if (mainModuleName is not null)
                    {
                        nameMatches = string.Equals(
                            NormalizeProcessName(mainModuleName),
                            expectedName,
                            StringComparison.OrdinalIgnoreCase);
                    }
                }

                if (!nameMatches)
                {
                    return ProcessProbeStatus.Mismatch;
                }
            }

            if (metadata.StartedAtUtc is { } expectedStartUtc)
            {
                DateTimeOffset actualStartUtc = new(process.StartTime.ToUniversalTime(), TimeSpan.Zero);
                if ((actualStartUtc - expectedStartUtc).Duration() > StartTimeSkewTolerance)
                {
                    return ProcessProbeStatus.Mismatch;
                }
            }

            return ProcessProbeStatus.Running;
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            return ProcessProbeStatus.Mismatch;
        }
    }

    public bool IsMatchingProcess(PidFileMetadata metadata) =>
        ProbeProcess(metadata) == ProcessProbeStatus.Running;

    private static string NormalizeProcessName(string name)
    {
        var trimmed = Path.GetFileName(name.Trim());
        if (trimmed.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = trimmed[..^4];
        }

        return trimmed;
    }

    private static string? TryGetMainModuleBaseName(Process process)
    {
        try
        {
            return process.MainModule?.FileName is { Length: > 0 } fileName
                ? Path.GetFileName(fileName)
                : null;
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            return null;
        }
    }

    public bool TrySendGracefulStop(int pid, out string? error)
    {
        if (pid <= 1 || pid == Environment.ProcessId)
        {
            error = $"Refused to signal unsafe PID {pid.ToString(CultureInfo.InvariantCulture)}.";
            return false;
        }

        if (!OperatingSystem.IsWindows())
        {
            var rc = PosixKill(pid, SigTerm);
            if (rc == 0)
            {
                error = null;
                return true;
            }

            var errno = Marshal.GetLastPInvokeError();
            error = $"Failed to send SIGTERM to PID {pid.ToString(CultureInfo.InvariantCulture)} (errno={errno.ToString(CultureInfo.InvariantCulture)}).";
            return false;
        }

        try
        {
            using var process = Process.GetProcessById(pid);
            if (!process.CloseMainWindow())
            {
                process.Kill(entireProcessTree: false);
            }

            error = null;
            return true;
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            error = $"Failed to stop PID {pid.ToString(CultureInfo.InvariantCulture)}: {ex.Message}";
            return false;
        }
    }

    public async Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken ct)
    {
        if (pid <= 1)
        {
            return false;
        }

        Process? process;
        try
        {
            process = Process.GetProcessById(pid);
        }
        catch (ArgumentException)
        {
            return true;
        }

        using (process)
        {
            if (process.HasExited)
            {
                return true;
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeout);
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token);
                return true;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return process.HasExited;
            }
            catch (InvalidOperationException)
            {
                return true;
            }
        }
    }

    [DllImport("libc", EntryPoint = "kill", SetLastError = true)]
    private static extern int PosixKill(int pid, int sig);
}
