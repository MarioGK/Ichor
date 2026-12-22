using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Data.Sqlite;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Primitives;

namespace Noe.Host.Hosting;

public sealed partial class NoeServerRunner
{
    /// <summary>
    /// Resolves this node's identity: the peer id the authority store recorded (else the one kept beside it, else a new
    /// one) and the incarnation a restore installed (else the kept one, else a new one). New values are written to the
    /// data dir (0600) so a restart reuses them.
    /// </summary>
    public static NoeNodeIdentity ResolveNodeIdentity(NoePaths paths)
    {
        ArgumentNullException.ThrowIfNull(paths);
        var stored = ReadAuthorityLocalState(paths.MainDatabase);

        var peerId = stored.TryGetValue("local_peer_id", out var peerText) && PeerId.TryParse(peerText, out var storedPeer)
            ? storedPeer
            : ReadOrCreateIdentityFile(paths, PeerIdFileName, static text => PeerId.TryParse(text, out var p) ? p : null,
                static () => PeerId.New(), static p => p.Value);

        var incarnation = stored.TryGetValue("peer_incarnation", out var incarnationText)
            && PeerIncarnationId.TryParse(incarnationText, out var storedIncarnation)
                ? storedIncarnation
                : ReadOrCreateIdentityFile(paths, IncarnationFileName,
                    static text => PeerIncarnationId.TryParse(text, out var i) ? i : null,
                    static () => PeerIncarnationId.New(), static i => i.ToString());

        return new NoeNodeIdentity(peerId, incarnation);
    }

    private async Task<int> RunUntilShutdownAsync(WebApplication app, string label, bool openBrowser, NoePaths? pidPaths,
        CancellationToken ct)
    {
        try
        {
            await app.StartAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return NoeCliExitCodes.Error;
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or InvalidDataException or SqliteException
                                       or UnauthorizedAccessException)
        {
            _context.Error.WriteLine($"{label} failed to start: {ex.Message}");
            app.Logger.LogCritical(ex, "Noe failed to start");
            return NoeCliExitCodes.Error;
        }

        var urls = app.Services.GetRequiredService<Microsoft.AspNetCore.Hosting.Server.IServer>()
            .Features.Get<IServerAddressesFeature>()?.Addresses.ToArray() ?? [];
        foreach (var url in urls)
        {
            _context.Out.WriteLine($"{label} listening on {url}");
        }

        string? pidNonce = null;
        if (pidPaths is not null)
        {
            pidNonce = TryWritePidFile(pidPaths);
        }

        try
        {
            if (openBrowser && urls.Length > 0)
            {
                TryOpenBrowser(urls[0]);
            }

            await app.WaitForShutdownAsync(ct).ConfigureAwait(false);
            return NoeCliExitCodes.Success;
        }
        finally
        {
            if (pidPaths is not null && pidNonce is not null)
            {
                TryDeletePidFile(pidPaths, pidNonce);
            }
        }
    }

    private static Dictionary<string, string> ReadAuthorityLocalState(string databasePath)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!File.Exists(databasePath))
        {
            return values;
        }

        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
        }.ToString();
        using var connection = new SqliteConnection(connectionString);
        connection.Open();
        using (var exists = connection.CreateCommand())
        {
            exists.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'authority_local_state'";
            if (exists.ExecuteScalar() is null)
            {
                return values;
            }
        }

        using var command = connection.CreateCommand();
        command.CommandText = "SELECT key, value FROM authority_local_state WHERE key IN ('local_peer_id', 'peer_incarnation')";
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0) && !reader.IsDBNull(1))
            {
                values[reader.GetString(0)] = reader.GetString(1);
            }
        }

        return values;
    }

    private static T ReadOrCreateIdentityFile<T>(NoePaths paths, string fileName, Func<string, T?> parse, Func<T> create,
        Func<T, string> format)
        where T : struct
    {
        var path = Path.Combine(paths.Root, fileName);
        if (File.Exists(path) && parse(File.ReadAllText(path).Trim()) is { } existing)
        {
            return existing;
        }

        var value = create();
        WritePrivateFile(path, format(value));
        return value;
    }

    private static void WritePrivateFile(string path, string content)
    {
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }

        using (var stream = new FileStream(temp, options))
        {
            stream.Write(Encoding.UTF8.GetBytes(content));
            stream.Flush(flushToDisk: true);
        }

        File.Move(temp, path, overwrite: true);
    }

    private string? TryWritePidFile(NoePaths paths)
    {
        var nonce = Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16));
        using var process = Process.GetCurrentProcess();
        var content = string.Create(CultureInfo.InvariantCulture,
            $"pid={Environment.ProcessId}\nnonce={nonce}\nstarted_at_utc={process.StartTime.ToUniversalTime():O}\nprocess_name={process.ProcessName}\n");
        try
        {
            WritePrivateFile(PidFileDaemonController.GetPidFilePath(paths), content);
            return nonce;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _context.Error.WriteLine($"Warning: could not write the PID file: {ex.Message}");
            return null;
        }
    }

    private static void TryDeletePidFile(NoePaths paths, string nonce)
    {
        var path = PidFileDaemonController.GetPidFilePath(paths);
        try
        {
            // Another `noe up` may have replaced the file; only remove our own.
            if (File.Exists(path)
                && PidFileDaemonController.TryParsePidFile(File.ReadAllText(path), out var metadata, out _)
                && string.Equals(metadata.Nonce, nonce, StringComparison.Ordinal))
            {
                File.Delete(path);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort: `noe down` and `noe status` detect a stale PID file.
        }
    }

    private void TryOpenBrowser(string url)
    {
        try
        {
            using var _ = Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or PlatformNotSupportedException)
        {
            _context.Error.WriteLine($"Could not open a browser ({ex.GetType().Name}); open {url} manually.");
        }
    }
}
