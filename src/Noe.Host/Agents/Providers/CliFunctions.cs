using System.Text.Json;

namespace Noe.Host.Agents.Providers;

/// <summary>The program a CLI starts to learn Noe's tools.</summary>
public sealed record CliToolServer(string Command, IReadOnlyList<string> Arguments, IReadOnlyDictionary<string, string> Environment)
{
    /// <summary>Noe's own program, or null when this process does not have one next to it.</summary>
    public static CliToolServer? Current()
    {
        if (System.Environment.ProcessPath is not { } program) return null;
        string[] arguments;
        if (Path.GetFileNameWithoutExtension(program) == "dotnet")
        {
            var library = Path.Combine(AppContext.BaseDirectory, "noe.dll");
            if (!File.Exists(library)) return null;
            arguments = [library, CliFunctions.Verb];
        }
        else if (System.Reflection.Assembly.GetEntryAssembly()?.GetName().Name == "noe") arguments = [CliFunctions.Verb];
        else return null;
        // The CLI passes only the variables listed here. These locate the .NET runtime; none holds a secret.
        var environment = new[] { "DOTNET_ROOT", "LD_LIBRARY_PATH", "NIX_LD", "NIX_LD_LIBRARY_PATH", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT" }
            .Select(name => (name, value: System.Environment.GetEnvironmentVariable(name)))
            .Where(v => !string.IsNullOrEmpty(v.value)).ToDictionary(v => v.name, v => v.value!);
        return new(program, arguments, environment);
    }
}

/// <summary>
/// Offers Noe's tools to a CLI's model as real functions. Models are trained to call functions, and small ones
/// garble or skip a tool request they must write as text. The server only announces the tools: it never runs one.
/// The provider client reads the call from the CLI's event stream, and the agent loop runs it with its own checks.
/// </summary>
internal static class CliFunctions
{
    public const string Verb = "mcp-tools";
    public const string Server = "noe";
    public const string Prefix = "mcp__noe__";

    public static string WriteTools(string runDirectory, IEnumerable<NoeToolSpec> tools)
    {
        var file = Path.Combine(runDirectory, "noe-tools.json");
        File.WriteAllText(file, JsonSerializer.Serialize(tools.Select(t =>
            new { name = t.Name, description = t.Description, inputSchema = t.ParametersSchema })));
        return file;
    }

    /// <summary>Speaks MCP over stdio until the input ends.</summary>
    /// <param name="answer">Whether to acknowledge a call. A CLI that Noe stops at the call must not continue with an answer.</param>
    public static async Task<int> ServeAsync(string toolsFile, bool answer, TextReader input, TextWriter output)
    {
        using var tools = JsonDocument.Parse(await File.ReadAllTextAsync(toolsFile));
        while (await input.ReadLineAsync() is { } line)
        {
            if (line.Length == 0) continue;
            using var message = JsonDocument.Parse(line);
            var root = message.RootElement;
            if (!root.TryGetProperty("id", out var id) || !root.TryGetProperty("method", out var method)) continue;
            if (!answer && method.GetString() == "tools/call") continue;
            object? result = method.GetString() switch
            {
                "initialize" => new
                {
                    protocolVersion = root.GetProperty("params").GetProperty("protocolVersion"),
                    capabilities = new { tools = new { } },
                    serverInfo = new { name = Server, version = "1" }
                },
                "tools/list" => new { tools = tools.RootElement },
                "tools/call" => new { content = new[] { new { type = "text", text = "Noe is running this. The result arrives in the next message." } } },
                "ping" => new { },
                _ => null
            };
            await output.WriteLineAsync(result is null
                ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id, error = new { code = -32601, message = "Method not found" } })
                : JsonSerializer.Serialize(new { jsonrpc = "2.0", id, result }));
            await output.FlushAsync();
        }
        return 0;
    }
}
