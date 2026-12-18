using System.Text.Json;
using Noe.Providers.Codex.Protocol;

namespace Noe.Providers.Codex;

/// <summary>Approval decisions recognized by Codex app-server.</summary>
public enum CodexApprovalDecision
{
    Accept,
    AcceptForSession,
    Decline,
    Cancel,
}

public sealed record CodexApprovalRequest(
    string? RpcId,
    string Method,
    string? ThreadId,
    string? TurnId,
    string? ItemId,
    string? Reason,
    string RawParamsJson);

public sealed record CodexUserInputRequest(
    string? RpcId,
    string Method,
    string? ThreadId,
    string? TurnId,
    string? ItemId,
    string RawParamsJson);

public sealed record CodexUserInputResponse(bool Cancelled, string AnswersJson)
{
    public static CodexUserInputResponse Cancel() => new(true, "{}");
    public static CodexUserInputResponse Answer(string answersJson) => new(false, answersJson);
}

/// <summary>
/// Forwards server-initiated Codex tool-approval and user-input RPC requests to host policy/UI.
/// </summary>
public interface ICodexInteractionHandler
{
    Task<CodexApprovalDecision> HandleApprovalAsync(CodexApprovalRequest request, CancellationToken ct);
    Task<CodexUserInputResponse> HandleUserInputAsync(CodexUserInputRequest request, CancellationToken ct);
}

/// <summary>Fail-closed default handler: declines all approval requests and cancels user-input prompts.</summary>
public sealed class FailClosedCodexInteractionHandler : ICodexInteractionHandler
{
    public static FailClosedCodexInteractionHandler Instance { get; } = new();

    public Task<CodexApprovalDecision> HandleApprovalAsync(CodexApprovalRequest request, CancellationToken ct) =>
        Task.FromResult(CodexApprovalDecision.Decline);

    public Task<CodexUserInputResponse> HandleUserInputAsync(CodexUserInputRequest request, CancellationToken ct) =>
        Task.FromResult(CodexUserInputResponse.Cancel());
}

internal static class CodexInteractionDispatcher
{
    public static bool IsApprovalMethod(string? method) => method is
        "item/commandExecution/requestApproval"
        or "item/fileChange/requestApproval"
        or "execCommandApproval"
        or "applyPatchApproval";

    public static bool IsUserInputMethod(string? method) => method is
        "item/tool/requestUserInput";

    public static async Task<string> DispatchAsync(
        CodexRpcFrame request,
        ICodexInteractionHandler handler,
        CancellationToken ct)
    {
        var rawParams = request.Params?.GetRawText() ?? "{}";
        var (threadId, turnId, itemId, reason) = ExtractContext(request.Params);

        if (IsApprovalMethod(request.Method))
        {
            var decision = await handler.HandleApprovalAsync(
                new CodexApprovalRequest(request.IdKey, request.Method!, threadId, turnId, itemId, reason, rawParams),
                ct).ConfigureAwait(false);

            var wireDecision = decision switch
            {
                CodexApprovalDecision.Accept => "accept",
                CodexApprovalDecision.AcceptForSession => "acceptForSession",
                CodexApprovalDecision.Cancel => "cancel",
                _ => "decline",
            };

            return CodexJsonRpcProtocol.BuildServerRequestResult(request, $"{{\"decision\":\"{wireDecision}\"}}");
        }

        if (IsUserInputMethod(request.Method))
        {
            var reply = await handler.HandleUserInputAsync(
                new CodexUserInputRequest(request.IdKey, request.Method!, threadId, turnId, itemId, rawParams),
                ct).ConfigureAwait(false);

            if (reply.Cancelled)
            {
                return CodexJsonRpcProtocol.BuildServerRequestResult(request, "{\"cancelled\":true,\"answers\":{}}");
            }

            return CodexJsonRpcProtocol.BuildServerRequestResult(request, $"{{\"answers\":{reply.AnswersJson}}}");
        }

        return CodexJsonRpcProtocol.BuildServerRequestError(
            request,
            code: -32601,
            message: $"Unsupported Codex server request method '{request.Method}'.");
    }

    private static (string? ThreadId, string? TurnId, string? ItemId, string? Reason) ExtractContext(JsonElement? @params)
    {
        if (@params is not { ValueKind: JsonValueKind.Object } obj)
        {
            return (null, null, null, null);
        }

        static string? GetStr(JsonElement el, string name) =>
            el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String ? prop.GetString() : null;

        return (
            GetStr(obj, "threadId"),
            GetStr(obj, "turnId"),
            GetStr(obj, "itemId"),
            GetStr(obj, "reason"));
    }
}
