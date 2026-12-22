using System.Diagnostics;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>Lists model IDs from OpenCode's official standalone catalog in the workspace's account home.</summary>
public sealed class OpenCodeModelDiscovery(NativeCliAccountHomes homes, NativeCliOptions? options = null)
    : IOpenCodeModelDiscovery
{
    public Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, CancellationToken ct) =>
        DiscoverAsync(workspace, null, ct);

    public async Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, string? accountId, CancellationToken ct)
    {
        using var client = new OpenCodeCliModelClient(homes, options);
        var executable = client.ResolveExecutable() ?? throw Unavailable();
        var home = homes.EnsureHome(workspace, NativeCliKind.OpenCode, accountId);
        var directory = homes.CreateRunDirectory(workspace);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(executable == "/opt/noe/on-demand/bin/opencode" ? TimeSpan.FromMinutes(3) : TimeSpan.FromSeconds(20));
        var token = deadline.Token;
        try
        {
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = directory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            start.ArgumentList.Add("--standalone");
            start.ArgumentList.Add("models");
            client.BuildEnvironment(start.Environment, home, directory, null);
            using var process = Process.Start(start) ?? throw Unavailable();
            var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
            try
            {
                var models = new HashSet<string>(StringComparer.Ordinal);
                for (var i = 0; ; i++)
                {
                    var line = await process.StandardOutput.ReadLineAsync(token);
                    if (line is null) break;
                    if (i >= 20_000 || line.Length > 4096) throw Unavailable();
                    if (OpenCodeCliModelClient.IsOpenCodeModel(line))
                        models.Add(line);
                }

                await process.WaitForExitAsync(token);
                if (process.ExitCode != 0) throw Unavailable();
                return models.Order(StringComparer.Ordinal).ToArray();
            }
            finally
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
                catch (InvalidOperationException) { }
                await process.WaitForExitAsync(CancellationToken.None);
                try { await stderr; }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            }
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is
            (IOException or InvalidOperationException or OperationCanceledException or System.ComponentModel.Win32Exception))
        {
            throw Unavailable();
        }
        finally
        {
            try { Directory.Delete(directory, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    private static InvalidOperationException Unavailable() => new("OpenCode model discovery failed.");
}
