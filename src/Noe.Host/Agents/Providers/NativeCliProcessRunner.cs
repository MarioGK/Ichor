using System.Buffers;
using System.Diagnostics;
using System.Text;

namespace Noe.Host.Agents.Providers;

/// <summary>Shared process lifecycle, safe tree termination, and bounded stderr tail reading for native CLI tools.</summary>
internal static class NativeCliProcessRunner
{
    internal static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static void Kill(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (InvalidOperationException)
        {
        }
        catch (System.ComponentModel.Win32Exception)
        {
        }
    }

    public static async Task<int?> WaitForExitAsync(Process process, TimeSpan timeout, CancellationToken ct)
    {
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
        wait.CancelAfter(timeout);
        try
        {
            await process.WaitForExitAsync(wait.Token).ConfigureAwait(false);
            return process.ExitCode;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Kill(process);
            return null;
        }
    }

    /// <summary>
    /// Reads the last <paramref name="maxChars"/> characters from <paramref name="reader"/> in amortized O(n) time,
    /// avoiding O(n²) front-shifting on every chunk.
    /// </summary>
    public static async Task<string> ReadTailAsync(StreamReader reader, int maxChars)
    {
        if (maxChars <= 0)
        {
            var discard = ArrayPool<char>.Shared.Rent(4096);
            try
            {
                while (await reader.ReadAsync(discard.AsMemory(0, 4096)).ConfigureAwait(false) > 0)
                {
                }
            }
            finally
            {
                ArrayPool<char>.Shared.Return(discard);
            }

            return string.Empty;
        }

        var current = new StringBuilder();
        var previous = string.Empty;
        var buffer = ArrayPool<char>.Shared.Rent(4096);
        try
        {
            int n;
            while ((n = await reader.ReadAsync(buffer.AsMemory(0, 4096)).ConfigureAwait(false)) > 0)
            {
                current.Append(buffer, 0, n);
                if (current.Length >= maxChars)
                {
                    previous = current.ToString(current.Length - maxChars, maxChars);
                    current.Clear();
                }
            }
        }
        finally
        {
            ArrayPool<char>.Shared.Return(buffer);
        }

        if (previous.Length == 0)
        {
            return current.ToString();
        }

        if (current.Length == 0)
        {
            return previous;
        }

        var keepFromPrevious = Math.Max(0, maxChars - current.Length);
        return keepFromPrevious == 0
            ? current.ToString(current.Length - maxChars, maxChars)
            : string.Concat(previous.AsSpan(previous.Length - keepFromPrevious, keepFromPrevious), current.ToString());
    }

    public static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
