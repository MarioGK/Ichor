using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>Runs a headless Antigravity turn with the workspace account and Noe's tool loop.</summary>
/// <param name="lentSignIn">The home holds a short-lived access token for this call. The CLI cannot renew it, so its status
/// command reports it as signed out although calls work.</param>
public sealed class AntigravityCliModelClient(NativeCliAccountHomes homes, NativeCliOptions? options = null, bool lentSignIn = false)
    : NativeCliModelClient(homes, options)
{
    private const string ToolSettings = """
        {"permissions":{"allow":[],"ask":[],"deny":["read_file(*)","write_file(*)","command(*)","read_url(*)","execute_url(*)","mcp(*)"]},"enableTerminalSandbox":true}
        """;

    public override NativeCliKind Cli => NativeCliKind.Antigravity;
    protected override TeamSubscriptionKind Kind => TeamSubscriptionKind.AntigravityCli;
    // Saved subscriptions use this provider ID. The CLI runs in headless stream-JSON mode.
    protected override string ProviderType => "antigravity-acp";
    protected override string DisplayName => "Antigravity CLI";
    protected override string ExecutableSetting => Options.AntigravityExecutable;
    protected override bool IncludeSystemPromptInInput => true;

    protected override string EncodePrompt(IReadOnlyList<string> prompt, IReadOnlyList<NoeContentPart.File> images, string? secret) =>
        JsonSerializer.Serialize(new { @event = "user", message = new { content = string.Concat(prompt) } }) + "\n";

    protected override bool CanAuthenticate(string executable, WorkspaceId workspace, string? accountId, string? secret) =>
        lentSignIn ? secret is null : base.CanAuthenticate(executable, workspace, accountId, secret);

    protected override bool IsSupportedModelId(string model) => IsAntigravityModel(model);

    /// <summary>Its models have display names such as "Gemini Neon (Low)".</summary>
    internal static bool IsAntigravityModel(string model) =>
        model.Length <= 200 && model == model.Trim() && IsModelId(model.Replace(" ", "").Replace("(", "").Replace(")", ""));

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory, bool functions)
    {
        List<string> arguments =
        [
            "--input-format", "stream-json", "--output-format", "stream-json", "--no-server",
            "--disable-slash-commands", "--mode", "plan", "--sandbox", "--settings", ToolSettings,
        ];
        if (request.Endpoint.ModelId != "auto")
            arguments.AddRange(["--model", request.Endpoint.ModelId]);
        if (request.ReasoningEffort is "none" or "low" or "medium" or "high" or "xhigh" or "max")
            arguments.AddRange(["--effort", request.ReasoningEffort]);

        return arguments;
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
        // NativeCliModelClient.BuildEnvironment already clears inherited secrets/keyrings and sets
        // HOME/XDG/TMPDIR and allowlisted proxy/cert variables; keep them intact.
    }

    private protected override NativeCliDecoder CreateDecoder(NoeModelRequest request, string home, string? secret, bool functions) => new AntigravityStreamDecoder(DisplayName);
}

internal sealed class AntigravityStreamDecoder(string displayName) : NativeCliDecoder(displayName, null)
{
    public override void Decode(JsonElement line, List<NoeModelEvent> output)
    {
        switch (Str(line, "event"))
        {
            case "step_update":
                var step = Obj(line, "step_update");
                if (Str(step, "step_type") is { } type && type is not ("user_input" or "agent_response" or "thinking" or "system_message"))
                    throw ToolAttempt();
                break;
            case "permission_request":
            case "control_request":
                throw ToolAttempt();
            case "result":
                var result = Obj(line, "result");
                if (Str(result, "status") != "SUCCESS")
                    throw Failure(Str(result, "error") ?? "Antigravity did not complete the turn.");
                if (Str(result, "response") is { Length: > 0 } response)
                    output.Add(new NoeModelEvent.TextDelta(response));
                var usage = Obj(result, "usage");
                var cacheRead = Num(usage, "cache_read_tokens");
                output.Add(new NoeModelEvent.Usage(Num(usage, "input_tokens") + cacheRead, Num(usage, "output_tokens"), cacheRead, 0, 0m));
                output.Add(new NoeModelEvent.Completed(NoeStopReason.EndTurn));
                IsComplete = true;
                break;
        }
    }

    public override void Finish(int? exitCode, string stderrTail, List<NoeModelEvent> output)
    {
        if (!IsComplete)
            throw Incomplete(exitCode, stderrTail, null);
    }
}
