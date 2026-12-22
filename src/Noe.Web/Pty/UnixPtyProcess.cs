using System.Buffers.Binary;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;

namespace Noe.Web.Pty;

/// <summary>
/// Direct POSIX pseudo-terminal (<c>posix_openpt</c> + <c>posix_spawn</c> + <c>TIOCSWINSZ</c>) for Linux and macOS.
/// Spawns the shell directly without wrapping it in <c>util-linux script</c> or shelling out to <c>stty</c> on resize.
/// </summary>
[UnsupportedOSPlatform("windows")]
internal sealed class UnixPtyProcess : IDisposable
{
    private const int ReadPollTimeoutMs = 200;
    private static readonly TimeSpan KillPatience = TimeSpan.FromSeconds(2);

    private readonly Lock _gate = new();
    private readonly TaskCompletionSource<int> _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly int _master;
    private int _users;
    private bool _closing;
    private bool _closed;

    private UnixPtyProcess(int master, int processId)
    {
        _master = master;
        ProcessId = processId;
        new Thread(WaitForExit) { IsBackground = true, Name = "noe-pty-wait" }.Start();
    }

    public int ProcessId { get; }

    public Task<int> Exited => _exited.Task;

    public bool HasExited => _exited.Task.IsCompleted;

    public static UnixPtyProcess Launch(
        string fileName,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        int cols,
        int rows)
    {
        int master = -1;
        int slave = -1;
        nint actions = 0, attributes = 0, signals = 0, argv = 0, envp = 0;
        bool actionsReady = false;
        bool attributesReady = false;

        try
        {
            master = posix_openpt(OpenReadWrite | OpenNoControllingTerminal | (OperatingSystem.IsLinux() ? LinuxOpenCloseOnExecute : 0));
            if (master < 0)
                throw Unavailable("Could not allocate a pseudo-terminal.");

            if (grantpt(master) != 0 || unlockpt(master) != 0)
                throw Unavailable("Could not unlock the pseudo-terminal.");

            _ = ioctl(master, CloseOnExecute);

            byte[] nameBuffer = new byte[256];
            if (ptsname_r(master, ref nameBuffer[0], (nuint)nameBuffer.Length) != 0)
                throw Unavailable("Could not resolve the pseudo-terminal device.");

            int nul = Array.IndexOf(nameBuffer, (byte)0);
            string device = Encoding.UTF8.GetString(nameBuffer, 0, nul < 0 ? nameBuffer.Length : nul);

            slave = open(device, OpenReadWrite | OpenNoControllingTerminal | OpenCloseOnExecute);
            if (slave < 0)
                throw Unavailable("Could not open the pseudo-terminal slave device.");

            ConfigureTermios(slave);
            SetWindowSize(slave, cols, rows);

            actions = Marshal.AllocHGlobal(OpaqueStructBytes);
            attributes = Marshal.AllocHGlobal(OpaqueStructBytes);
            signals = Marshal.AllocHGlobal(OpaqueStructBytes);
            ClearMemory(actions);
            ClearMemory(attributes);
            ClearMemory(signals);

            CheckSpawn(posix_spawn_file_actions_init(actions), "Failed to initialize spawn file actions.");
            actionsReady = true;

            // Opening without O_NOCTTY after setsid() makes the PTY slave the child's controlling terminal on Linux.
            CheckSpawn(posix_spawn_file_actions_addopen(actions, 0, device, OpenReadWrite, 0), "Failed to bind PTY stdin.");
            CheckSpawn(posix_spawn_file_actions_adddup2(actions, 0, 1), "Failed to bind PTY stdout.");
            CheckSpawn(posix_spawn_file_actions_adddup2(actions, 0, 2), "Failed to bind PTY stderr.");
            if (OperatingSystem.IsLinux())
                TryCloseExtraDescriptors(actions);

            bool directSpawn = OperatingSystem.IsLinux() && TryAddChdir(actions, workingDirectory);

            CheckSpawn(posix_spawnattr_init(attributes), "Failed to initialize spawn attributes.");
            attributesReady = true;

            int flags = SpawnSetSignalDefaults | SpawnSetSignalMask |
                        (OperatingSystem.IsMacOS() ? MacSpawnSetSession | MacSpawnCloseByDefault : LinuxSpawnSetSession);
            CheckSpawn(posix_spawnattr_setflags(attributes, (short)flags), "Failed to configure spawn attributes.");
            _ = sigfillset(signals);
            CheckSpawn(posix_spawnattr_setsigdefault(attributes, signals), "Failed to reset spawn signal defaults.");
            _ = sigemptyset(signals);
            CheckSpawn(posix_spawnattr_setsigmask(attributes, signals), "Failed to clear spawn signal mask.");

            string spawnPath;
            string[] spawnArgv;
            if (directSpawn)
            {
                spawnPath = fileName;
                spawnArgv = [fileName, .. arguments];
            }
            else
            {
                // Fallback for macOS (needs open inside session for controlling tty) or older libc without addchdir_np.
                spawnPath = OperatingSystem.IsMacOS() && File.Exists("/bin/bash") ? "/bin/bash" : "/bin/sh";
                const string starter = "true 3<>\"$1\"; cd -- \"$2\" 2>/dev/null; shift 2; exec \"$@\"";
                spawnArgv = [spawnPath, "-c", starter, "sh", device, workingDirectory, fileName, .. arguments];
            }

            argv = AllocStringArray(spawnArgv);
            envp = AllocStringArray(environment
                .Where(static pair => pair.Key.Length > 0 && !pair.Key.Contains('='))
                .Select(static pair => pair.Key + "=" + pair.Value));

            int spawnResult = posix_spawn(out int processId, spawnPath, actions, attributes, argv, envp);
            if (spawnResult != 0)
                throw new PtySessionUnavailableException($"Shell startup failed: {new Win32Exception(spawnResult).Message}");

            var process = new UnixPtyProcess(master, processId);
            master = -1;
            return process;
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException)
        {
            throw new PlatformNotSupportedException("POSIX pseudo-terminals are unavailable on this system.", ex);
        }
        finally
        {
            if (actionsReady) _ = posix_spawn_file_actions_destroy(actions);
            if (attributesReady) _ = posix_spawnattr_destroy(attributes);
            FreeStringArray(argv);
            FreeStringArray(envp);
            if (actions != 0) Marshal.FreeHGlobal(actions);
            if (attributes != 0) Marshal.FreeHGlobal(attributes);
            if (signals != 0) Marshal.FreeHGlobal(signals);
            if (slave >= 0) _ = close(slave);
            if (master >= 0) _ = close(master);
        }
    }

    public int Read(Span<byte> buffer)
    {
        if (buffer.IsEmpty || !Enter())
            return 0;

        try
        {
            while (true)
            {
                if (Volatile.Read(ref _closing))
                    return 0;

                var pfd = new PollFd { Fd = _master, Events = PollIn };
                int ready = poll(ref pfd, 1, ReadPollTimeoutMs);
                if (ready == 0)
                {
                    if (_exited.Task.IsCompleted)
                        return 0;
                    continue;
                }

                if (ready < 0)
                {
                    if (Marshal.GetLastPInvokeError() == Interrupted)
                        continue;
                    return 0;
                }

                int read = (int)LibC.read(_master, ref MemoryMarshal.GetReference(buffer), (nuint)buffer.Length);
                if (read > 0)
                    return read;

                if (read < 0)
                {
                    int err = Marshal.GetLastPInvokeError();
                    if (err == Interrupted || err == TryAgain)
                        continue;
                }

                return 0;
            }
        }
        finally
        {
            Leave();
        }
    }

    public void Write(ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty || !Enter())
            return;

        try
        {
            while (!data.IsEmpty && !Volatile.Read(ref _closing))
            {
                int written = (int)LibC.write(_master, in MemoryMarshal.GetReference(data), (nuint)data.Length);
                if (written > 0)
                {
                    data = data[written..];
                    continue;
                }

                if (written < 0)
                {
                    int err = Marshal.GetLastPInvokeError();
                    if (err == Interrupted || err == TryAgain)
                        continue;
                }

                return;
            }
        }
        finally
        {
            Leave();
        }
    }

    public void Resize(int cols, int rows)
    {
        if (!Enter())
            return;

        try
        {
            SetWindowSize(_master, cols, rows);
        }
        finally
        {
            Leave();
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_closing)
                return;
            _closing = true;
        }

        if (!_exited.Task.IsCompleted)
        {
            _ = kill(-ProcessId, Hangup);
            _ = kill(ProcessId, Hangup);
            _ = kill(ProcessId, Continue);

            if (!_exited.Task.Wait(KillPatience))
            {
                _ = kill(-ProcessId, Kill9);
                _ = kill(ProcessId, Kill9);
            }
        }

        TryCloseMaster();
    }

    private bool Enter()
    {
        lock (_gate)
        {
            if (_closed || _closing)
                return false;
            _users++;
            return true;
        }
    }

    private void Leave()
    {
        lock (_gate)
            _users--;
        TryCloseMaster();
    }

    private void TryCloseMaster()
    {
        lock (_gate)
        {
            if (!_closing || _closed || _users > 0)
                return;
            _closed = true;
        }

        _ = close(_master);
    }

    private void WaitForExit()
    {
        while (true)
        {
            int result = waitpid(ProcessId, out int status, 0);
            if (result == ProcessId)
            {
                int code = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f);
                _exited.TrySetResult(code);
                return;
            }

            if (result < 0 && Marshal.GetLastPInvokeError() == Interrupted)
                continue;

            _exited.TrySetResult(-1);
            return;
        }
    }

    private static void ConfigureTermios(int fd)
    {
        Span<byte> termios = stackalloc byte[256];
        if (tcgetattr(fd, ref MemoryMarshal.GetReference(termios)) != 0)
            return;

        if (OperatingSystem.IsMacOS())
        {
            ulong iflag = BinaryPrimitives.ReadUInt64LittleEndian(termios[0..]) | InputCrToNl | InputIsUtf8;
            ulong oflag = BinaryPrimitives.ReadUInt64LittleEndian(termios[8..]) | OutputPostProcess | MacOutputNlToCrNl;
            BinaryPrimitives.WriteUInt64LittleEndian(termios[0..], iflag);
            BinaryPrimitives.WriteUInt64LittleEndian(termios[8..], oflag);
        }
        else
        {
            uint iflag = BinaryPrimitives.ReadUInt32LittleEndian(termios[0..]) | InputCrToNl | InputIsUtf8;
            uint oflag = BinaryPrimitives.ReadUInt32LittleEndian(termios[4..]) | OutputPostProcess | LinuxOutputNlToCrNl;
            BinaryPrimitives.WriteUInt32LittleEndian(termios[0..], iflag);
            BinaryPrimitives.WriteUInt32LittleEndian(termios[4..], oflag);
        }

        _ = tcsetattr(fd, 0, ref MemoryMarshal.GetReference(termios));
    }

    private static void SetWindowSize(int fd, int cols, int rows)
    {
        var size = new WindowSize { Rows = (ushort)rows, Columns = (ushort)cols };
        if (OperatingSystem.IsMacOS() && RuntimeInformation.ProcessArchitecture == Architecture.Arm64)
            _ = ioctl(fd, MacSetWindowSize, 0, 0, 0, 0, 0, 0, ref size);
        else
            _ = ioctl(fd, OperatingSystem.IsMacOS() ? MacSetWindowSize : LinuxSetWindowSize, ref size);
    }

    private static void TryCloseExtraDescriptors(nint actions)
    {
        try { _ = posix_spawn_file_actions_addclosefrom_np(actions, 3); }
        catch (EntryPointNotFoundException) { }
    }

    private static bool TryAddChdir(nint actions, string directory)
    {
        try { return posix_spawn_file_actions_addchdir_np(actions, directory) == 0; }
        catch (EntryPointNotFoundException) { return false; }
    }

    private static PtySessionUnavailableException Unavailable(string message) =>
        new($"{message} ({new Win32Exception(Marshal.GetLastPInvokeError()).Message})");

    private static void CheckSpawn(int result, string message)
    {
        if (result != 0)
            throw new PtySessionUnavailableException($"{message} ({new Win32Exception(result).Message})");
    }

    private static void ClearMemory(nint ptr)
    {
        for (int offset = 0; offset < OpaqueStructBytes; offset += nint.Size)
            Marshal.WriteIntPtr(ptr, offset, 0);
    }

    private static nint AllocStringArray(IEnumerable<string> values)
    {
        string[] items = values.Where(static v => !v.Contains('\0')).ToArray();
        nint array = Marshal.AllocHGlobal((items.Length + 1) * nint.Size);
        for (int i = 0; i <= items.Length; i++)
            Marshal.WriteIntPtr(array, i * nint.Size, 0);
        for (int i = 0; i < items.Length; i++)
            Marshal.WriteIntPtr(array, i * nint.Size, Marshal.StringToCoTaskMemUTF8(items[i]));
        return array;
    }

    private static void FreeStringArray(nint array)
    {
        if (array == 0)
            return;
        for (int offset = 0; Marshal.ReadIntPtr(array, offset) is var item && item != 0; offset += nint.Size)
            Marshal.FreeCoTaskMem(item);
        Marshal.FreeHGlobal(array);
    }

    private const int OpaqueStructBytes = 1024;
    private const int OpenReadWrite = 2;
    private const int LinuxOpenCloseOnExecute = 0x80000;
    private static int OpenNoControllingTerminal => OperatingSystem.IsMacOS() ? 0x20000 : 0x100;
    private static int OpenCloseOnExecute => OperatingSystem.IsMacOS() ? 0x1000000 : LinuxOpenCloseOnExecute;
    private static nuint CloseOnExecute => OperatingSystem.IsMacOS() ? 0x20006601u : 0x5451u;
    private const nuint LinuxSetWindowSize = 0x5414;
    private const nuint MacSetWindowSize = 0x80087467;
    private const uint InputCrToNl = 0x0100;
    private const uint InputIsUtf8 = 0x4000;
    private const uint OutputPostProcess = 0x0001;
    private const uint LinuxOutputNlToCrNl = 0x0004;
    private const ulong MacOutputNlToCrNl = 0x0002;
    private const short PollIn = 0x0001;
    private const int SpawnSetSignalDefaults = 0x04;
    private const int SpawnSetSignalMask = 0x08;
    private const int LinuxSpawnSetSession = 0x80;
    private const int MacSpawnSetSession = 0x0400;
    private const int MacSpawnCloseByDefault = 0x4000;
    private const int Hangup = 1;
    private const int Kill9 = 9;
    private const int Interrupted = 4;
    private static int Continue => OperatingSystem.IsMacOS() ? 19 : 18;
    private static int TryAgain => OperatingSystem.IsMacOS() ? 35 : 11;

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowSize
    {
        public ushort Rows, Columns, Width, Height;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PollFd
    {
        public int Fd;
        public short Events;
        public short Revents;
    }

    [DllImport("libc", SetLastError = true)]
    private static extern int posix_openpt(int flags);

    [DllImport("libc", SetLastError = true, CharSet = CharSet.Ansi)]
    private static extern int open([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", SetLastError = true)]
    private static extern int grantpt(int descriptor);

    [DllImport("libc", SetLastError = true)]
    private static extern int unlockpt(int descriptor);

    [DllImport("libc", SetLastError = true)]
    private static extern int ptsname_r(int descriptor, ref byte name, nuint length);

    [DllImport("libc", SetLastError = true)]
    private static extern int ioctl(int descriptor, nuint request);

    [DllImport("libc", SetLastError = true)]
    private static extern int ioctl(int descriptor, nuint request, ref WindowSize size);

    [DllImport("libc", SetLastError = true)]
    private static extern int ioctl(int descriptor, nuint request, nint u2, nint u3, nint u4, nint u5, nint u6, nint u7, ref WindowSize size);

    [DllImport("libc", SetLastError = true)]
    private static extern int tcgetattr(int descriptor, ref byte settings);

    [DllImport("libc", SetLastError = true)]
    private static extern int tcsetattr(int descriptor, int when, ref byte settings);

    [DllImport("libc", SetLastError = true)]
    private static extern int poll(ref PollFd fds, nuint nfds, int timeout);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_init(nint actions);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_destroy(nint actions);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_addopen(nint actions, int descriptor, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags, uint mode);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_adddup2(nint actions, int descriptor, int copy);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_addclosefrom_np(nint actions, int from);

    [DllImport("libc")]
    private static extern int posix_spawn_file_actions_addchdir_np(nint actions, [MarshalAs(UnmanagedType.LPUTF8Str)] string path);

    [DllImport("libc")]
    private static extern int posix_spawnattr_init(nint attributes);

    [DllImport("libc")]
    private static extern int posix_spawnattr_destroy(nint attributes);

    [DllImport("libc")]
    private static extern int posix_spawnattr_setflags(nint attributes, short flags);

    [DllImport("libc")]
    private static extern int posix_spawnattr_setsigdefault(nint attributes, nint signals);

    [DllImport("libc")]
    private static extern int posix_spawnattr_setsigmask(nint attributes, nint signals);

    [DllImport("libc")]
    private static extern int sigfillset(nint signals);

    [DllImport("libc")]
    private static extern int sigemptyset(nint signals);

    [DllImport("libc")]
    private static extern int posix_spawn(out int processId, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, nint actions, nint attributes, nint arguments, nint environment);

    [DllImport("libc", SetLastError = true)]
    private static extern int waitpid(int processId, out int status, int options);

    [DllImport("libc", SetLastError = true)]
    private static extern int kill(int processId, int signal);

    [DllImport("libc", SetLastError = true)]
    private static extern int close(int descriptor);

    private static class LibC
    {
        [DllImport("libc", SetLastError = true)]
        internal static extern nint read(int descriptor, ref byte buffer, nuint count);

        [DllImport("libc", SetLastError = true)]
        internal static extern nint write(int descriptor, in byte buffer, nuint count);
    }
}
