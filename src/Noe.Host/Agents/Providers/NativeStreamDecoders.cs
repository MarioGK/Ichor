using System.Text;
using System.Text.Json;

namespace Noe.Host.Agents.Providers;

/// <summary>Turns one wire's parsed SSE data into contract events.</summary>
internal abstract class NativeStreamDecoder
{
    /// <summary>The wire signalled the end of the call; remaining bytes are not read.</summary>
    public bool IsComplete { get; protected set; }

    /// <param name="data">The event's JSON, or <see langword="null"/> for an empty frame or <c>[DONE]</c>.</param>
    public abstract void Decode(JsonElement? data, List<NoeModelEvent> output);

    /// <summary>Called once the stream ends; emits the pending calls, usage and completion, or fails when cut short.</summary>
    public abstract void Finish(List<NoeModelEvent> output);

    protected static string? Str(JsonElement e, string name) => ProviderJson.Str(e, name);

    protected static long Num(JsonElement e, string name) => ProviderJson.Num(e, name);

    protected static bool Has(JsonElement e, string name) => ProviderJson.HasNum(e, name);

    protected static JsonElement Obj(JsonElement e, string name) => ProviderJson.Obj(e, name);

    protected static NoeModelException StreamError(JsonElement error)
    {
        var type = Str(error, "type") ?? Str(error, "code") ?? "";
        var message = Str(error, "message") ?? "The provider reported an error.";
        return NativeProviderErrors.Create(null, type, message, null);
    }

    protected static NoeModelException Truncated() =>
        new(NoeModelErrorKind.Transient, "The model stream ended before the response completed.");
}

/// <summary>OpenAI-compatible <c>/chat/completions</c> chunks.</summary>
internal sealed class ChatCompletionsDecoder : NativeStreamDecoder
{
    private readonly List<(string? Id, StringBuilder Name, StringBuilder Args)> _calls = [];
    private string? _finish;
    private NoeModelEvent.Usage? _usage;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { } root)
        {
            IsComplete = true; // [DONE]
            return;
        }

        if (root.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        if (root.TryGetProperty("error", out var error))
        {
            throw StreamError(error);
        }

        if (Obj(root, "usage") is { ValueKind: JsonValueKind.Object } usage)
        {
            _usage = new NoeModelEvent.Usage(Num(usage, "prompt_tokens"), Num(usage, "completion_tokens"),
                Math.Max(Num(Obj(usage, "prompt_tokens_details"), "cached_tokens"), Num(usage, "prompt_cache_hit_tokens")), 0);
        }

        if (!root.TryGetProperty("choices", out var choices) || choices.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var choice in choices.EnumerateArray())
        {
            var delta = Obj(choice, "delta");
            if ((Str(delta, "reasoning_content") ?? Str(delta, "reasoning")) is { Length: > 0 } thinking)
            {
                output.Add(new NoeModelEvent.ReasoningDelta(thinking));
            }

            if (Str(delta, "content") is { Length: > 0 } text)
            {
                output.Add(new NoeModelEvent.TextDelta(text));
            }

            if (delta.ValueKind == JsonValueKind.Object
                && delta.TryGetProperty("tool_calls", out var toolCalls) && toolCalls.ValueKind == JsonValueKind.Array)
            {
                foreach (var tc in toolCalls.EnumerateArray())
                {
                    AppendCall(tc);
                }
            }

            if (Str(choice, "finish_reason") is { Length: > 0 } finish)
            {
                _finish = finish;
            }
        }
    }

    private void AppendCall(JsonElement tc)
    {
        var id = Str(tc, "id");
        int slot;
        if (tc.TryGetProperty("index", out var idx) && idx.ValueKind == JsonValueKind.Number && idx.TryGetInt32(out var i) && i is >= 0 and < 128)
        {
            slot = i;
        }
        else
        {
            // No index (some compatible servers): a new id opens a new call, otherwise continue the last one.
            slot = id is not null && (_calls.Count == 0 || _calls[^1].Id != id) ? _calls.Count : Math.Max(0, _calls.Count - 1);
        }

        while (_calls.Count <= slot)
        {
            _calls.Add((null, new StringBuilder(), new StringBuilder()));
        }

        var call = _calls[slot];
        if (id is { Length: > 0 } && call.Id is null)
        {
            _calls[slot] = call = (id, call.Name, call.Args);
        }

        var fn = Obj(tc, "function");
        call.Name.Append(Str(fn, "name"));
        call.Args.Append(Str(fn, "arguments"));
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        if (_finish is null && !IsComplete)
        {
            throw Truncated();
        }

        var emitted = 0;
        for (var i = 0; i < _calls.Count; i++)
        {
            var (id, name, args) = _calls[i];
            if (name.Length > 0)
            {
                output.Add(new NoeModelEvent.ToolCall(id ?? $"call_{i}", name.ToString(), NativeWireWriter.NormalizeArguments(args.ToString())));
                emitted++;
            }
        }

        if (_usage is not null)
        {
            output.Add(_usage);
        }

        output.Add(new NoeModelEvent.Completed(_finish switch
        {
            "length" or "max_tokens" => NoeStopReason.MaxTokens,
            "content_filter" => NoeStopReason.ContentFilter,
            _ when emitted > 0 => NoeStopReason.ToolUse,
            null or "stop" or "end_turn" or "tool_calls" or "function_call" => NoeStopReason.EndTurn,
            _ => NoeStopReason.Other,
        }));
    }
}

/// <summary>OpenAI <c>/responses</c> typed events.</summary>
internal sealed class ResponsesDecoder : NativeStreamDecoder
{
    private NoeStopReason? _stop;
    private bool _sawCall;
    private NoeModelEvent.Usage? _usage;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { ValueKind: JsonValueKind.Object } root)
        {
            return;
        }

        switch (Str(root, "type"))
        {
            case "response.output_text.delta" when Str(root, "delta") is { Length: > 0 } text:
                output.Add(new NoeModelEvent.TextDelta(text));
                break;
            case "response.reasoning_summary_text.delta" or "response.reasoning_text.delta" when Str(root, "delta") is { Length: > 0 } thinking:
                output.Add(new NoeModelEvent.ReasoningDelta(thinking));
                break;
            case "response.output_item.done":
                var item = Obj(root, "item");
                if (Str(item, "type") == "function_call")
                {
                    _sawCall = true;
                    output.Add(new NoeModelEvent.ToolCall(
                        Str(item, "call_id") ?? Str(item, "id") ?? "call_0",
                        Str(item, "name") ?? "",
                        NativeWireWriter.NormalizeArguments(Str(item, "arguments"))));
                }

                break;
            case "response.completed" or "response.incomplete":
                var response = Obj(root, "response");
                var usage = Obj(response, "usage");
                if (usage.ValueKind == JsonValueKind.Object)
                {
                    _usage = new NoeModelEvent.Usage(Num(usage, "input_tokens"), Num(usage, "output_tokens"),
                        Num(Obj(usage, "input_tokens_details"), "cached_tokens"), 0);
                }

                _stop = Str(Obj(response, "incomplete_details"), "reason") switch
                {
                    null => _sawCall ? NoeStopReason.ToolUse : NoeStopReason.EndTurn,
                    "max_output_tokens" => NoeStopReason.MaxTokens,
                    "content_filter" => NoeStopReason.ContentFilter,
                    _ => NoeStopReason.Other,
                };
                IsComplete = true;
                break;
            case "response.failed":
                throw StreamError(Obj(Obj(root, "response"), "error"));
            case "error":
                throw StreamError(Obj(root, "error") is { ValueKind: JsonValueKind.Object } err ? err : root);
        }
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        var stop = _stop ?? throw Truncated();
        if (_usage is not null)
        {
            output.Add(_usage);
        }

        output.Add(new NoeModelEvent.Completed(stop));
    }
}

/// <summary>Anthropic <c>/messages</c> events.</summary>
internal sealed class AnthropicDecoder : NativeStreamDecoder
{
    private readonly Dictionary<long, (string Id, string Name, StringBuilder Args)> _tools = [];
    private string? _stop;
    private long _input, _cacheRead, _cacheWrite, _output;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { ValueKind: JsonValueKind.Object } root)
        {
            return;
        }

        switch (Str(root, "type"))
        {
            case "message_start":
                ReadUsage(Obj(Obj(root, "message"), "usage"));
                break;
            case "content_block_start":
                var block = Obj(root, "content_block");
                var index = Num(root, "index");
                switch (Str(block, "type"))
                {
                    case "tool_use":
                        _tools[index] = (Str(block, "id") ?? $"toolu_{index}", Str(block, "name") ?? "", new StringBuilder());
                        break;
                    case "text" when Str(block, "text") is { Length: > 0 } text:
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                }

                break;
            case "content_block_delta":
                var delta = Obj(root, "delta");
                switch (Str(delta, "type"))
                {
                    case "text_delta" when Str(delta, "text") is { Length: > 0 } text:
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                    case "thinking_delta" when Str(delta, "thinking") is { Length: > 0 } thinking:
                        output.Add(new NoeModelEvent.ReasoningDelta(thinking));
                        break;
                    case "input_json_delta" when _tools.TryGetValue(Num(root, "index"), out var tool):
                        tool.Args.Append(Str(delta, "partial_json"));
                        break;
                }

                break;
            case "content_block_stop":
                if (_tools.Remove(Num(root, "index"), out var done))
                {
                    output.Add(new NoeModelEvent.ToolCall(done.Id, done.Name, NativeWireWriter.NormalizeArguments(done.Args.ToString())));
                }

                break;
            case "message_delta":
                _stop = Str(Obj(root, "delta"), "stop_reason") ?? _stop;
                ReadUsage(Obj(root, "usage"));
                break;
            case "message_stop":
                IsComplete = true;
                break;
            case "error":
                throw StreamError(Obj(root, "error"));
        }
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        if (!IsComplete)
        {
            throw Truncated();
        }

        output.Add(new NoeModelEvent.Usage(_input + _cacheRead + _cacheWrite, _output, _cacheRead, _cacheWrite));
        output.Add(new NoeModelEvent.Completed(_stop switch
        {
            null or "end_turn" or "stop_sequence" or "pause_turn" => NoeStopReason.EndTurn,
            "tool_use" => NoeStopReason.ToolUse,
            "max_tokens" or "model_context_window_exceeded" => NoeStopReason.MaxTokens,
            "refusal" => NoeStopReason.ContentFilter,
            _ => NoeStopReason.Other,
        }));
    }

    /// <summary>Anthropic counts are cumulative; a later event's value replaces an earlier one.</summary>
    private void ReadUsage(JsonElement usage)
    {
        _input = Has(usage, "input_tokens") ? Num(usage, "input_tokens") : _input;
        _cacheRead = Has(usage, "cache_read_input_tokens") ? Num(usage, "cache_read_input_tokens") : _cacheRead;
        _cacheWrite = Has(usage, "cache_creation_input_tokens") ? Num(usage, "cache_creation_input_tokens") : _cacheWrite;
        _output = Has(usage, "output_tokens") ? Num(usage, "output_tokens") : _output;
    }
}
