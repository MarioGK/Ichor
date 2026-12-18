using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// Signal sent to a managed OpenCode process.
/// </summary>
public enum ProcessSignal
{
    /// <summary>
    /// Graceful termination request (<c>SIGTERM</c> on Unix).
    /// </summary>
    Terminate = 15,

    /// <summary>
    /// Immediate forceful kill (<c>SIGKILL</c> on Unix).
    /// </summary>
    Kill = 9,
}

/// <summary>
/// Snapshot of an observed OS process used for PID identity verification.
/// </summary>
public sealed record ObservedProcessInfo(
    int Pid,
    DateTimeOffset StartTimeUtc,
    bool IsAlive,
    bool IsZombie = false,
    string? CommandLine = null);

/// <summary>
/// Abstraction over OS process inspection and signaling so ledger and lifecycle code are unit-testable.
/// </summary>
public interface IProcessInspector
{
    /// <summary>
    /// Inspects the OS process identified by <paramref name="pid"/>, returning <c>null</c> if it does not exist.
    /// </summary>
    ObservedProcessInfo? Inspect(int pid);

    /// <summary>
    /// Sends <paramref name="signal"/> to <paramref name="pid"/>. Returns <c>true</c> if delivered.
    /// </summary>
    bool TrySignal(int pid, ProcessSignal signal);
}

/// <summary>
/// Default OS-backed <see cref="IProcessInspector"/>.
/// </summary>
public sealed class SystemProcessInspector : IProcessInspector
{
    public static SystemProcessInspector Shared { get; } = new();

    public ObservedProcessInfo? Inspect(int pid)
    {
        if (pid <= 0)
        {
            return null;
        }

        try
        {
            using var process = Process.GetProcessById(pid);
            if (process.HasExited)
            {
                return null;
            }

            var isZombie = OperatingSystem.IsLinux() && IsLinuxZombie(pid);
            var startTimeUtc = new DateTimeOffset(process.StartTime.ToUniversalTime(), TimeSpan.Zero);
            var commandLine = OperatingSystem.IsLinux() ? TryReadLinuxCommandLine(pid) : null;

            return new ObservedProcessInfo(
                Pid: pid,
                StartTimeUtc: startTimeUtc,
                IsAlive: !isZombie,
                IsZombie: isZombie,
                CommandLine: commandLine);
        }
        catch (ArgumentException)
        {
            return null;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
        catch (Win32Exception)
        {
            return null;
        }
    }

    public bool TrySignal(int pid, ProcessSignal signal)
    {
        if (pid <= 0)
        {
            return false;
        }

        if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
        {
            var sig = signal == ProcessSignal.Kill ? 9 : 15;
            return PosixKill(pid, sig) == 0;
        }

        try
        {
            using var process = Process.GetProcessById(pid);
            if (process.HasExited)
            {
                return false;
            }

            if (signal == ProcessSignal.Terminate)
            {
                if (process.CloseMainWindow())
                {
                    return true;
                }
            }

            process.Kill(entireProcessTree: true);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
        catch (Win32Exception)
        {
            return false;
        }
    }

    private static bool IsLinuxZombie(int pid)
    {
        try
        {
            var stat = File.ReadAllText($"/proc/{pid}/stat");
            var closeParen = stat.LastIndexOf(')');
            if (closeParen < 0 || closeParen + 2 >= stat.Length)
            {
                return false;
            }

            var rest = stat.AsSpan(closeParen + 2).TrimStart();
            return rest.Length > 0 && rest[0] == 'Z';
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static string? TryReadLinuxCommandLine(int pid)
    {
        try
        {
            var raw = File.ReadAllText($"/proc/{pid}/cmdline");
            if (string.IsNullOrEmpty(raw))
            {
                return null;
            }

            return raw.TrimEnd('\0').Replace('\0', ' ');
        }
        catch (IOException)
        {
            return null;
        }
        catch (UnauthorizedAccessException)
        {
            return null;
        }
    }

    [DllImport("libc", EntryPoint = "kill", SetLastError = true)]
    private static extern int PosixKill(int pid, int sig);
}
