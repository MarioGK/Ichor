using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>Runs the official OpenCode CLI in a private standalone server for the workspace.</summary>
public sealed class OpenCodeCliModelClient(NativeCliAccountHomes homes, NativeCliOptions? options = null)
    : NativeCliModelClient(homes, options)
{
    // Managed turns use Noe's tools and history. OpenCode's permission rules keep its
    // autonomous tool calls out of the workspace, even if the provider requests one.
    private const string RunSettings = """
        {
          "agents": { "noe": { "mode": "primary", "steps": 1, "permissions": [
            { "action": "*", "resource": "*", "effect": "deny" }
          ] } },
          "permissions": [{ "action": "*", "resource": "*", "effect": "deny" }],
          "share": "disabled",
          "update": "disable"
        }
        """;

    public override NativeCliKind Cli => NativeCliKind.OpenCode;
    protected override TeamSubscriptionKind Kind => TeamSubscriptionKind.OpenCodeCli;
    protected override string ProviderType => "opencode-cli";
    protected override string DisplayName => "OpenCode CLI";
    protected override string ExecutableSetting => Options.OpenCodeExecutable;
    protected override bool IncludeSystemPromptInInput => true;

    public static bool IsOpenCodeModel(string? model) =>
        IsModelId(model) && model!.IndexOf('/') is > 0 && !model.EndsWith('/');

    protected override bool IsSupportedModelId(string model) => IsOpenCodeModel(model);

    // OpenCode resolves authentication for the selected provider, including its public models.
    protected override bool CanAuthenticate(string executable, WorkspaceId workspace, string? accountId, string? secret) =>
        secret is null;

    protected override bool CanAuthenticate(string executable, WorkspaceId workspace, string? secret) =>
        secret is null;

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory, bool functions)
    {
        File.WriteAllText(Path.Combine(runDirectory, "opencode.json"), RunSettings);
        return ["--standalone", "run", "--format", "json", "--archived", "--agent", "noe",
            "--model", request.Endpoint.ModelId];
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
    }

    private protected override NativeCliDecoder CreateDecoder(NoeModelRequest request, string home, string? secret, bool functions) => new OpenCodeStreamDecoder();
}

internal sealed class OpenCodeStreamDecoder() : NativeCliDecoder("OpenCode CLI", null)
{
    private string? _reason;

    public override void Decode(JsonElement line, List<NoeModelEvent> output)
    {
        var part = Obj(line, "part");
        switch (Str(line, "type"))
        {
            case "text":
                if (Str(part, "text") is { Length: > 0 } text)
                    output.Add(new NoeModelEvent.TextDelta(text));
                break;
            case "step_finish":
                _reason = Str(part, "reason");
                if (_reason is "tool-calls" or "tool_use")
                    throw ToolAttempt();

                var tokens = Obj(part, "tokens");
                var cache = Obj(tokens, "cache");
                var cacheRead = Num(cache, "read");
                var cacheWrite = Num(cache, "write");
                var cost = Obj(part, "cost");
                output.Add(new NoeModelEvent.Usage(Num(tokens, "input") + cacheRead + cacheWrite,
                    Num(tokens, "output"), cacheRead, cacheWrite,
                    cost.ValueKind == JsonValueKind.Number && cost.TryGetDecimal(out var dollars) ? dollars : 0m));
                break;
            case "tool_use":
                throw ToolAttempt();
            case "error":
                throw ReadError(Obj(line, "error"));
        }
    }

    private static NoeModelException ReadError(JsonElement error)
    {
        var status = Num(error, "status");
        return (Str(error, "type"), status) switch
        {
            ("provider.free-limit", _) => new(NoeModelErrorKind.QuotaExhausted, "OpenCode free usage limit reached."),
            ("provider.no-route", _) => new(NoeModelErrorKind.ModelUnavailable, "OpenCode cannot route to the selected model."),
            (_, 401 or 403) => new(NoeModelErrorKind.Auth, "OpenCode provider authentication failed."),
            (_, 429) => new(NoeModelErrorKind.RateLimited, "OpenCode provider rate limit reached."),
            (_, >= 500) => new(NoeModelErrorKind.Transient, "OpenCode provider is temporarily unavailable."),
            _ => new(NoeModelErrorKind.Other, "OpenCode returned an error before completing the turn."),
        };
    }

    public override void Finish(int? exitCode, string stderrTail, List<NoeModelEvent> output)
    {
        if (exitCode != 0 || _reason is null)
            throw Incomplete(exitCode, "", null);

        output.Add(new NoeModelEvent.Completed(_reason == "length" ? NoeStopReason.MaxTokens : NoeStopReason.EndTurn));
        IsComplete = true;
    }
}
