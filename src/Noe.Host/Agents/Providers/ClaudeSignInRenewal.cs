using System.Diagnostics;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Asks the Claude CLI to renew a workspace's expired sign-in. <c>claude -p /usage</c> is a local command: it calls no model
/// and uses no tokens, but the CLI renews the sign-in first and saves it with its own locking. Noe never sees or writes the
/// refresh token.
/// </summary>
internal sealed class ClaudeSignInRenewal(NativeCliAccountHomes homes, NativeCliOptions? options = null)
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(30);

    public Task RenewAsync(WorkspaceId workspace, CancellationToken ct) =>
        RenewAsync(workspace, null, ct);

    public async Task RenewAsync(WorkspaceId workspace, string? accountId, CancellationToken ct)
    {
        using var client = new ClaudeCodeCliModelClient(homes, options);
        if (client.ResolveExecutable() is not { } executable) return;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Deadline);
        var run = homes.CreateRunDirectory(workspace);
        try
        {
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = run, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            client.BuildEnvironment(start.Environment, homes.Home(workspace, NativeCliKind.ClaudeCode, accountId), run, null);
            foreach (var argument in new[]
            {
                "-p", "/usage", "--output-format", "json", "--safe-mode", "--no-session-persistence",
                "--strict-mcp-config", "--mcp-config", """{"mcpServers":{}}""",
            })
                start.ArgumentList.Add(argument);

            using var process = Process.Start(start);
            if (process is null) return;
            try
            {
                process.StandardInput.Close();
                await Task.WhenAll(
                    process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, deadline.Token),
                    process.StandardError.BaseStream.CopyToAsync(Stream.Null, deadline.Token),
                    process.WaitForExitAsync(deadline.Token));
            }
            finally
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
                catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception) { }
            }
        }
        catch (Exception ex) when (ex is IOException or System.ComponentModel.Win32Exception ||
                                   (ex is OperationCanceledException && !ct.IsCancellationRequested))
        {
            // The sign-in stays as it was, and the page says that it expired.
        }
        finally
        {
            try { Directory.Delete(run, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }
}
