using System.Collections.Concurrent;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// One holder at a time on this machine. After an update the old worker finishes its turns next to the new one, so the lock
/// is also a file that both open. The system frees it when a process dies.
/// </summary>
internal static class MachineLock
{
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> s_gates = new(StringComparer.Ordinal);

    /// <exception cref="IOException">Somebody else held it for longer than <paramref name="patience"/>.</exception>
    public static async Task<IDisposable> AcquireAsync(string file, TimeSpan patience, CancellationToken ct)
    {
        var gate = s_gates.GetOrAdd(file, static _ => new(1, 1));
        if (!await gate.WaitAsync(patience, ct)) throw new IOException("Another step still works on the files.");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            for (var started = TimeProvider.System.GetTimestamp(); ;)
            {
                try { return new Held(new FileStream(file, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None), gate); }
                catch (IOException) when (TimeProvider.System.GetElapsedTime(started) < patience) { await Task.Delay(100, ct); }
            }
        }
        catch
        {
            gate.Release();
            throw;
        }
    }

    private sealed class Held(FileStream file, SemaphoreSlim gate) : IDisposable
    {
        public void Dispose()
        {
            file.Dispose();
            gate.Release();
        }
    }
}
