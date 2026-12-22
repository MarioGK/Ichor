using System.Diagnostics;
using System.Text.Json;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>Reads the model catalog from the workspace's own Codex app server without starting a turn.</summary>
public sealed class CodexModelDiscovery(NativeCliAccountHomes homes, NativeCliOptions? options = null) : ICodexModelDiscovery
{
    public Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, CancellationToken ct) =>
        DiscoverAsync(workspace, null, ct);

    public Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, string? accountId, CancellationToken ct) =>
        RunAsync(workspace, accountId, ReadCatalogAsync, ct);

    internal Task<JsonElement> ReadRateLimitsAsync(WorkspaceId workspace, CancellationToken ct, string? accountId = null) =>
        RunAsync(workspace, accountId, static (output, input, token) => ReadAsync(output, input,
            static request => request(2, """{"id":2,"method":"account/rateLimits/read"}"""), token), ct);

    private async Task<T> RunAsync<T>(WorkspaceId workspace, string? accountId,
        Func<TextReader, TextWriter, CancellationToken, Task<T>> read, CancellationToken ct)
    {
        using var client = new CodexCliModelClient(homes, options);
        if (!homes.HasLogin(workspace, NativeCliKind.Codex, accountId) || client.ResolveExecutable() is not { } executable)
            throw new InvalidOperationException("Codex sign-in or executable unavailable.");

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(15));
        var token = deadline.Token;
        var home = homes.EnsureHome(workspace, NativeCliKind.Codex, accountId);
        var workingDirectory = homes.CreateRunDirectory(workspace);
        try
        {
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = workingDirectory, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            client.BuildEnvironment(start.Environment, home, workingDirectory, null);
            foreach (var argument in new[] { "app-server", "--listen", "stdio://", "-c", "mcp_servers={}" })
                start.ArgumentList.Add(argument);

            using var process = Process.Start(start) ?? throw Unavailable();
            var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
            try
            {
                return await read(process.StandardOutput, process.StandardInput, token);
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
            (IOException or InvalidOperationException or JsonException or OperationCanceledException or System.ComponentModel.Win32Exception))
        {
            throw Unavailable();
        }
        finally
        {
            try { Directory.Delete(workingDirectory, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    internal static Task<IReadOnlyList<string>> ReadCatalogAsync(TextReader output, TextWriter input, CancellationToken ct) =>
        ReadAsync(output, input, ReadModelsAsync, ct);

    private static async Task<T> ReadAsync<T>(TextReader output, TextWriter input,
        Func<Func<int, string, Task<JsonElement>>, Task<T>> read, CancellationToken ct)
    {
        async Task Send(string json)
        {
            await input.WriteLineAsync(json.AsMemory(), ct);
            await input.FlushAsync(ct);
        }

        async Task<JsonElement> Receive(int id)
        {
            for (int i = 0; i < 256; i++)
            {
                var line = await output.ReadLineAsync(ct);
                if (line is null || line.Length > 2_000_000) throw Unavailable();
                using var document = JsonDocument.Parse(line);
                var message = document.RootElement;
                if (message.ValueKind != JsonValueKind.Object ||
                    !message.TryGetProperty("id", out var received) || received.ValueKind != JsonValueKind.Number ||
                    !received.TryGetInt32(out var matchingId) || matchingId != id) continue;
                return message.TryGetProperty("result", out var result) && result.ValueKind == JsonValueKind.Object
                    ? result.Clone() : throw Unavailable();
            }
            throw Unavailable();
        }

        await Send("""{"id":1,"method":"initialize","params":{"clientInfo":{"name":"noe","version":"1"}}}""");
        _ = await Receive(1);
        await Send("""{"method":"initialized"}""");

        return await read(async (id, json) =>
        {
            await Send(json);
            return await Receive(id);
        });
    }

    private static async Task<IReadOnlyList<string>> ReadModelsAsync(Func<int, string, Task<JsonElement>> request)
    {
        var models = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var cursors = new HashSet<string>(StringComparer.Ordinal);
        string? cursor = null;
        for (int id = 2; id < 34; id++)
        {
            var page = await request(id, JsonSerializer.Serialize(new { id, method = "model/list", @params = new { limit = 100, includeHidden = true, cursor } }));
            if (!page.TryGetProperty("data", out var rows) || rows.ValueKind != JsonValueKind.Array) throw Unavailable();
            foreach (var row in rows.EnumerateArray())
            {
                if (row.ValueKind == JsonValueKind.Object && row.TryGetProperty("model", out var model) &&
                    model.ValueKind == JsonValueKind.String && model.GetString() is { } value &&
                    value != "auto" && NativeCliModelClient.IsModelId(value) && seen.Add(value))
                {
                    // Hidden models are selectable, but should never displace the provider's default.
                    if (row.TryGetProperty("isDefault", out var preferred) && preferred.ValueKind == JsonValueKind.True)
                        models.Insert(0, value);
                    else
                        models.Add(value);
                }
            }

            if (!page.TryGetProperty("nextCursor", out var next) || next.ValueKind == JsonValueKind.Null)
                return models;
            if (next.ValueKind != JsonValueKind.String || next.GetString() is not { Length: > 0 and <= 4096 } nextCursor ||
                !cursors.Add(nextCursor)) throw Unavailable();
            cursor = nextCursor;
        }
        throw Unavailable();
    }

    private static InvalidOperationException Unavailable() => new("Codex app server request failed.");
}
