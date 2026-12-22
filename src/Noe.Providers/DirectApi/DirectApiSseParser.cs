using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;

namespace Noe.Providers.DirectApi;

/// <summary>One parsed Server-Sent Events frame.</summary>
public sealed record SseFrame(string? Event, string? Id, string Data);

/// <summary>Outcome summary extracted while streaming a single Direct API turn.</summary>
public sealed class DirectApiTurnTranscript
{
    public StringBuilder AssistantText { get; } = new();
    public StringBuilder ReasoningText { get; } = new();
    public List<DirectApiToolCall> ToolCalls { get; } = [];
    public ContractsTokenUsage Usage { get; set; } = ContractsTokenUsage.Zero;
    public string? ResponseId { get; set; }
    public bool Completed { get; set; }
    public bool Failed { get; set; }
}

/// <summary>
/// Streaming SSE parser and normalized <see cref="ProviderEvent"/> translator for OpenAI Chat Completions,
/// OpenAI/Google Stateless Responses, and Anthropic Messages wire protocols.
/// </summary>
public sealed class DirectApiSseParser
{
    public const int DefaultMaxSseLineChars = 1 * 1024 * 1024;
    public const int DefaultMaxSseFrameChars = 8 * 1024 * 1024;

    private readonly VersionedPricingCatalog _pricing;
    private readonly TimeProvider _timeProvider;
    private readonly int _maxSseLineChars;
    private readonly int _maxSseFrameChars;

    public DirectApiSseParser(
        VersionedPricingCatalog? pricing = null,
        TimeProvider? timeProvider = null,
        int maxSseLineChars = DefaultMaxSseLineChars,
        int maxSseFrameChars = DefaultMaxSseFrameChars)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxSseLineChars);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxSseFrameChars);

        _pricing = pricing ?? VersionedPricingCatalog.CreateDefault();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _maxSseLineChars = maxSseLineChars;
        _maxSseFrameChars = maxSseFrameChars;
    }

    public static DirectApiRateLimitInfo ParseRateLimitHeaders(HttpResponseHeaders headers, TimeProvider timeProvider) =>
        DirectApiHttpTelemetry.ParseRateLimitHeaders(headers, timeProvider);

    public static IAsyncEnumerable<SseFrame> ReadFramesAsync(
        Stream stream,
        CancellationToken ct) =>
        ReadFramesAsync(stream, DefaultMaxSseLineChars, DefaultMaxSseFrameChars, ct);

    public static async IAsyncEnumerable<SseFrame> ReadFramesAsync(
        Stream stream,
        int maxLineChars,
        int maxFrameChars,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxLineChars);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxFrameChars);

        using var reader = new Utf8SseFrameReader(stream, maxLineChars, maxFrameChars);
        while (await reader.ReadNextFrameAsync(ct).ConfigureAwait(false))
        {
            yield return reader.MaterializeFrame();
        }
    }

    public IAsyncEnumerable<ProviderEvent> ParseStreamAsync(
        Stream stream,
        EndpointWireProfile wireProfile,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        CancellationToken ct)
    {
        var stamp = new DirectApiEventStamp(instanceId, threadId, ownerEpoch, runId, _timeProvider);
        return wireProfile.Api switch
        {
            WireApi.ChatCompletions => DirectApiChatCompletionsParser.ParseAsync(
                stream,
                wireProfile.Model,
                stamp,
                transcript,
                contextWindowTokens,
                _pricing,
                _timeProvider,
                _maxSseLineChars,
                _maxSseFrameChars,
                ct),
            WireApi.StatelessResponses or WireApi.Responses => DirectApiResponsesParser.ParseAsync(
                stream,
                wireProfile.Api,
                wireProfile.Model,
                stamp,
                transcript,
                contextWindowTokens,
                _pricing,
                _timeProvider,
                _maxSseLineChars,
                _maxSseFrameChars,
                ct),
            WireApi.AnthropicMessages => DirectApiAnthropicParser.ParseAsync(
                stream,
                wireProfile.Model,
                stamp,
                transcript,
                contextWindowTokens,
                _pricing,
                _timeProvider,
                _maxSseLineChars,
                _maxSseFrameChars,
                ct),
            _ => throw new NotSupportedException($"Wire API '{wireProfile.Api}' SSE parsing is not supported."),
        };
    }

    public static (string Message, string? Code) ParseErrorBody(string? body, int statusCode) =>
        DirectApiHttpTelemetry.ParseErrorBody(body, statusCode);

    public static ProviderFailureKind ClassifyFailure(string? code, string? message) =>
        DirectApiHttpTelemetry.ClassifyFailure(code, message);
}
