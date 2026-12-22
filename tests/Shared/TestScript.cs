using System.Diagnostics;

namespace Noe.TestSupport;

internal static class TestScript
{
    /// <summary>
    /// Makes a script this test just wrote safe to start. Another test starting a process at the same moment can inherit
    /// the handle the script was written through, and Linux then refuses to run it ("Text file busy"). A copy made by a
    /// separate process never had such a handle here.
    /// </summary>
    public static void MakeExecutable(string path)
    {
        if (OperatingSystem.IsWindows()) return;
        var copy = path + ".copy";
        using (var cp = Process.Start("cp", [path, copy]))
        {
            cp.WaitForExit();
            if (cp.ExitCode != 0) throw new IOException($"Could not copy the test script {path}");
        }
        File.SetUnixFileMode(copy, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.Move(copy, path, overwrite: true);
    }
}
