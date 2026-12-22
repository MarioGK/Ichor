using System.Runtime.CompilerServices;
using Noe.Host.Agents.Providers;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The coordinator's only model client. Every model call runs on a connected server; there is no local fallback.
/// Calls are stateless, so when a server goes away the same call starts again on another one.
/// </summary>
internal sealed class ServerModelClient(ServerPool pool, ServerCredentials credentials, ClaudeWorkspaceRateLimits? claudeLimits = null)
    : INoeModelClient
{
    private const int MaxMoves = 8;
    private static readonly NativeHttpModelProvider s_http = new();
    private static readonly GeminiModelClient s_gemini = new();

    /// <summary>
    /// Whether some server could run it. Not whether one is connected: work waits for a server. An Antigravity sign-in
    /// cannot be lent to a server for one call, so it is not offered.
    /// </summary>
    public bool Supports(NoeModelEndpoint endpoint)
    {
        if (endpoint is null || endpoint.Kind == Contracts.Ui.TeamSubscriptionKind.AntigravityCli) return false;
        return ServerCredentials.CliOf(endpoint) is { } cli
            ? endpoint.WorkspaceId is not null && endpoint.ProviderType == ProviderType(cli) && NativeCliModelClient.IsModelId(endpoint.ModelId) &&
                (cli != NativeCliKind.OpenCode || OpenCodeCliModelClient.IsOpenCodeModel(endpoint.ModelId))
            : s_http.Supports(endpoint) || s_gemini.Supports(endpoint);
    }

    private static string ProviderType(NativeCliKind cli) => cli switch
    {
        NativeCliKind.Codex => "codex-cli",
        NativeCliKind.ClaudeCode => "claude-code",
        _ => "opencode-cli",
    };

    public async IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var endpoint = request.Endpoint;
        if (endpoint.WorkspaceId is not { } workspace)
            throw new NoeModelException(NoeModelErrorKind.InvalidRequest, "A model call needs a workspace.");
        if (!Supports(endpoint))
            throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, $"Provider type '{endpoint.ProviderType}' is not supported.");

        var cli = ServerCredentials.CliOf(endpoint);
        var (messages, attachments) = await AttachAsync(request.Messages, ct);
        var weight = cli is null ? CallWeight.Light : CallWeight.Process;
        // A turn that nobody is signed in for fails now. Waiting for a server would only show it as working.
        _ = await credentials.ForAsync(request, null, ct);
        string? lost = null;
        string? refused = null;
        for (var move = 0; ; move++)
        {
            // Resolved per attempt: a call can wait long enough for a token to expire.
            using var lease = await pool.AcquireAsync(workspace, request.Thread, weight, cli, lost, ct);
            var credential = await credentials.ForAsync(request, refused, ct);
            var observe = credential.AccessToken is not null && cli == NativeCliKind.ClaudeCode ? claudeLimits?.Observe(workspace, endpoint.AccountId) : null;
            // The server gets one sign-in per call. Which account it belongs to is only known here.
            var call = new ModelCall(endpoint with { AccountId = null }, request.SystemPrompt, messages, request.Tools, request.MaxOutputTokens, request.CacheKey,
                request.ReasoningEffort, credential.Secret, credential.Login, observe is not null, [.. attachments.Keys], request.FailFastOnRateLimit);

            var produced = false;
            var text = false;
            await using var frames = lease.RunAsync(ServerProtocol.Model, call, ReadAttachment, ct).GetAsyncEnumerator(ct);
            while (true)
            {
                try
                {
                    if (!await frames.MoveNextAsync()) yield break;
                }
                catch (ServerLostException) when (move < MaxMoves)
                {
                    lost = lease.Server.Id;
                    break;
                }
                catch (ServerLostException gone)
                {
                    throw new NoeModelException(NoeModelErrorKind.Transient, "The servers running this work kept disconnecting.", inner: gone)
                        { Cause = NoeFailureCause.ServerLost, Server = lease.Server.Name };
                }
                catch (NoeModelException error) when (error.Kind == NoeModelErrorKind.Auth && refused is null && !produced &&
                    credential.AccessToken is not null)
                {
                    refused = credential.AccessToken;
                    break;
                }

                var frame = frames.Current;
                if (frame.Type == ServerProtocol.Done) yield break;
                if (frame.Type == ServerProtocol.Frame)
                {
                    observe?.Invoke(frame.Body);
                    continue;
                }
                if (frame.Type != ServerProtocol.Event) continue;
                produced = true;
                var item = frame.Read<EventBox>().Item;
                text |= item is NoeModelEvent.TextDelta;
                yield return item;
            }
            if (text) yield return new NoeModelEvent.TextDelta($"\n\n[{lease.Server.Name} disconnected. Starting this step again on another server.]\n\n");
        }

        async ValueTask<ReadOnlyMemory<byte>?> ReadAttachment(string id, CancellationToken token)
        {
            if (!attachments.TryGetValue(id, out var path)) return null;
            try { return await File.ReadAllBytesAsync(path, token); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
        }
    }

    /// <summary>Replaces local attachment paths with content ids. The server asks for the content it does not have.</summary>
    private static async Task<(IReadOnlyList<NoeChatMessage>, Dictionary<string, string>)> AttachAsync(
        IReadOnlyList<NoeChatMessage> messages, CancellationToken ct)
    {
        var attachments = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!messages.Any(m => m.Parts.Any(p => p is NoeContentPart.File))) return (messages, attachments);
        var result = new List<NoeChatMessage>(messages.Count);
        foreach (var message in messages)
        {
            var parts = new List<NoeContentPart>(message.Parts.Count);
            foreach (var part in message.Parts)
            {
                if (part is not NoeContentPart.File file)
                {
                    parts.Add(part);
                    continue;
                }
                try
                {
                    if (new FileInfo(file.Path).Length > NativeMedia.MaxFileBytes)
                        throw new NoeModelException(NoeModelErrorKind.InvalidRequest,
                            $"'{file.Name}' is larger than {NativeMedia.MaxFileBytes / (1024 * 1024)} MB.");
                    var id = ServerProtocol.Hash(await File.ReadAllBytesAsync(file.Path, ct));
                    attachments[id] = file.Path;
                    parts.Add(file with { Path = id });
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
                }
            }
            result.Add(message with { Parts = parts });
        }
        return (result, attachments);
    }
}
