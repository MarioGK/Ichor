using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.Providers.DirectApi;

/// <summary>
/// Serializes outbound Direct API HTTP requests using E04's <see cref="EndpointWireCatalog"/>,
/// <see cref="EmberOutputGuard"/>, and <see cref="SharedCacheUserId"/>.
/// </summary>
public sealed class DirectApiWireSerializer
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false,
    };

    private readonly EndpointWireCatalog _wireCatalog;
    private readonly EmberOutputGuard _emberGuard;

    public DirectApiWireSerializer(EndpointWireCatalog? wireCatalog = null, EmberOutputGuard? emberGuard = null)
    {
        _wireCatalog = wireCatalog ?? EndpointWireCatalog.CreateDefault();
        _emberGuard = emberGuard ?? new EmberOutputGuard();
    }

    public EndpointWireCatalog WireCatalog => _wireCatalog;

    public EndpointWireProfile ResolveWireProfile(ModelRef model, string? endpointOverride, DateOnly asOf)
    {
        if (_wireCatalog.TryResolve(model, endpointOverride, asOf, out var profile))
        {
            return profile;
        }

        // Fallback to Chat Completions with bare ID when a test or custom endpoint uses an unlisted snapshot ID.
        var fallbackEndpoint = endpointOverride ?? _wireCatalog.DefaultEndpointFor(model) ?? "openai-compatible";
        var api = model.Family == ModelFamily.Claude
            ? WireApi.AnthropicMessages
            : model.Family == ModelFamily.Gpt || model.Family == ModelFamily.MuseEmber && string.Equals(fallbackEndpoint, "google-vertex", StringComparison.OrdinalIgnoreCase)
                ? WireApi.StatelessResponses
                : WireApi.ChatCompletions;

        var reasoningStyle = api is WireApi.StatelessResponses or WireApi.Responses
            ? ReasoningParameterStyle.NestedReasoningEffort
            : api == WireApi.ChatCompletions
                ? ReasoningParameterStyle.FlatReasoningEffort
                : ReasoningParameterStyle.None;

        return new EndpointWireProfile
        {
            Model = model,
            Endpoint = fallbackEndpoint,
            Api = api,
            IdFormat = ModelIdFormat.Bare,
            ReasoningParameter = reasoningStyle,
            ParallelToolCalls = true,
            StrictToolSchemas = true,
            EffectiveFrom = asOf,
        };
    }

    public HttpRequestMessage BuildRequest(
        DirectApiOptions options,
        EndpointWireProfile wireProfile,
        IReadOnlyList<DirectApiMessage> messages,
        IReadOnlyList<DirectApiToolDefinition> tools,
        string apiKey,
        ReasoningEffort? requestedEffort,
        int? requestedMaxOutputTokens,
        int attemptNumber)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(wireProfile);
        ArgumentNullException.ThrowIfNull(messages);
        ArgumentNullException.ThrowIfNull(tools);
        ArgumentException.ThrowIfNullOrWhiteSpace(apiKey);

        var limits = options.EnableEmberOutputGuard
            ? _emberGuard.Apply(wireProfile.Model, options.TaskKind, requestedMaxOutputTokens, requestedEffort)
            : new OutputLimits(requestedMaxOutputTokens, requestedEffort, Capped: false, Explanation: null);

        var sharedUserId = !string.IsNullOrWhiteSpace(options.WorkspaceId) && !string.IsNullOrWhiteSpace(options.OwnerUserId)
            ? SharedCacheUserId.For(options.WorkspaceId, options.OwnerUserId)
            : null;

        var (path, body) = wireProfile.Api switch
        {
            WireApi.ChatCompletions => (
                "/v1/chat/completions",
                BuildChatCompletionsBody(wireProfile, messages, tools, limits, sharedUserId, options.DefaultSystemPrompt)),
            WireApi.StatelessResponses => (
                "/v1/responses",
                BuildResponsesBody(wireProfile, messages, tools, limits, sharedUserId, options.DefaultSystemPrompt, forceStateless: true)),
            WireApi.Responses => (
                "/v1/responses",
                BuildResponsesBody(wireProfile, messages, tools, limits, sharedUserId, options.DefaultSystemPrompt, forceStateless: true)),
            WireApi.AnthropicMessages => (
                "/v1/messages",
                BuildAnthropicMessagesBody(wireProfile, messages, tools, limits, sharedUserId, options.DefaultSystemPrompt)),
            _ => throw new NotSupportedException($"Wire API '{wireProfile.Api}' is not supported by DirectApiProviderAdapter."),
        };

        var requestUri = CombineUri(options.BaseAddress, path);
        var request = new HttpRequestMessage(HttpMethod.Post, requestUri)
        {
            Content = new StringContent(body.ToJsonString(JsonOptions), Encoding.UTF8, "application/json"),
        };
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        request.Headers.TryAddWithoutValidation("x-noe-attempt", attemptNumber.ToString(System.Globalization.CultureInfo.InvariantCulture));

        if (wireProfile.Api == WireApi.AnthropicMessages)
        {
            request.Headers.TryAddWithoutValidation("x-api-key", apiKey);
            request.Headers.TryAddWithoutValidation("anthropic-version", options.AnthropicVersion);
        }
        else
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        }

        return request;
    }

    private static JsonObject BuildChatCompletionsBody(
        EndpointWireProfile wireProfile,
        IReadOnlyList<DirectApiMessage> messages,
        IReadOnlyList<DirectApiToolDefinition> tools,
        OutputLimits limits,
        string? sharedUserId,
        string? defaultSystemPrompt)
    {
        var root = new JsonObject
        {
            ["model"] = wireProfile.WireModelId,
            ["stream"] = true,
            ["stream_options"] = new JsonObject { ["include_usage"] = true },
        };

        if (sharedUserId is not null)
        {
            root["user"] = sharedUserId;
        }

        if (limits.MaxTokens is { } maxTokens)
        {
            root["max_tokens"] = maxTokens;
        }

        if (wireProfile.ReasoningParameter == ReasoningParameterStyle.FlatReasoningEffort && limits.Effort is { } effort)
        {
            root["reasoning_effort"] = ToWireEffort(effort);
        }

        if (tools.Count > 0)
        {
            root["parallel_tool_calls"] = wireProfile.ParallelToolCalls;
            var toolArray = new JsonArray();
            foreach (var tool in tools)
            {
                var fn = new JsonObject
                {
                    ["name"] = tool.Name,
                    ["parameters"] = ParseJsonNodeOrEmptyObject(tool.ParametersJson),
                };
                if (!string.IsNullOrWhiteSpace(tool.Description))
                {
                    fn["description"] = tool.Description;
                }
                if (wireProfile.StrictToolSchemas)
                {
                    fn["strict"] = true;
                }

                toolArray.Add(new JsonObject
                {
                    ["type"] = "function",
                    ["function"] = fn,
                });
            }
            root["tools"] = toolArray;
        }

        var msgArray = new JsonArray();
        var hasSystem = messages.Any(m => m.Role is DirectApiRole.System or DirectApiRole.Developer);
        if (!hasSystem && !string.IsNullOrWhiteSpace(defaultSystemPrompt))
        {
            msgArray.Add(new JsonObject
            {
                ["role"] = "system",
                ["content"] = defaultSystemPrompt,
            });
        }

        foreach (var msg in messages)
        {
            var obj = new JsonObject
            {
                ["role"] = msg.Role switch
                {
                    DirectApiRole.System or DirectApiRole.Developer => "system",
                    DirectApiRole.User => "user",
                    DirectApiRole.Assistant => "assistant",
                    DirectApiRole.Tool => "tool",
                    _ => "user",
                },
            };

            if (msg.Role == DirectApiRole.Tool)
            {
                if (!string.IsNullOrWhiteSpace(msg.ToolCallId))
                {
                    obj["tool_call_id"] = msg.ToolCallId;
                }
                obj["content"] = msg.Content ?? string.Empty;
            }
            else if (msg.Role == DirectApiRole.Assistant && msg.ToolCalls is { Count: > 0 })
            {
                obj["content"] = msg.Content is null ? null : JsonValue.Create(msg.Content);
                if (!string.IsNullOrEmpty(msg.ReasoningContent))
                {
                    obj["reasoning_content"] = msg.ReasoningContent;
                }

                var calls = new JsonArray();
                foreach (var call in msg.ToolCalls)
                {
                    calls.Add(new JsonObject
                    {
                        ["id"] = call.Id,
                        ["type"] = "function",
                        ["function"] = new JsonObject
                        {
                            ["name"] = call.Name,
                            ["arguments"] = call.ArgumentsJson,
                        },
                    });
                }
                obj["tool_calls"] = calls;
            }
            else
            {
                obj["content"] = msg.Content ?? string.Empty;
                if (!string.IsNullOrEmpty(msg.ReasoningContent))
                {
                    obj["reasoning_content"] = msg.ReasoningContent;
                }
            }

            msgArray.Add(obj);
        }

        root["messages"] = msgArray;
        return root;
    }

    private static JsonObject BuildResponsesBody(
        EndpointWireProfile wireProfile,
        IReadOnlyList<DirectApiMessage> messages,
        IReadOnlyList<DirectApiToolDefinition> tools,
        OutputLimits limits,
        string? sharedUserId,
        string? defaultSystemPrompt,
        bool forceStateless)
    {
        var root = new JsonObject
        {
            ["model"] = wireProfile.WireModelId,
            ["store"] = !forceStateless,
            ["stream"] = true,
            ["parallel_tool_calls"] = wireProfile.ParallelToolCalls,
        };

        if (sharedUserId is not null)
        {
            root["user"] = sharedUserId;
        }

        if (limits.MaxTokens is { } maxTokens)
        {
            root["max_output_tokens"] = maxTokens;
        }

        if (wireProfile.ReasoningParameter == ReasoningParameterStyle.NestedReasoningEffort && limits.Effort is { } effort)
        {
            root["reasoning"] = new JsonObject
            {
                ["effort"] = ToWireEffort(effort),
            };
        }

        var input = new JsonArray();
        var hasSystem = messages.Any(m => m.Role is DirectApiRole.System or DirectApiRole.Developer);
        if (!hasSystem && !string.IsNullOrWhiteSpace(defaultSystemPrompt))
        {
            input.Add(new JsonObject
            {
                ["role"] = "developer",
                ["content"] = defaultSystemPrompt,
            });
        }

        foreach (var msg in messages)
        {
            if (msg.Role == DirectApiRole.Tool)
            {
                input.Add(new JsonObject
                {
                    ["type"] = "function_call_output",
                    ["call_id"] = msg.ToolCallId ?? string.Empty,
                    ["output"] = msg.Content ?? string.Empty,
                });
                continue;
            }

            if (msg.Role == DirectApiRole.Assistant && msg.ToolCalls is { Count: > 0 })
            {
                if (!string.IsNullOrEmpty(msg.Content))
                {
                    input.Add(new JsonObject
                    {
                        ["role"] = "assistant",
                        ["content"] = msg.Content,
                    });
                }

                foreach (var call in msg.ToolCalls)
                {
                    input.Add(new JsonObject
                    {
                        ["type"] = "function_call",
                        ["call_id"] = call.Id,
                        ["name"] = call.Name,
                        ["arguments"] = call.ArgumentsJson,
                    });
                }
                continue;
            }

            input.Add(new JsonObject
            {
                ["role"] = msg.Role switch
                {
                    DirectApiRole.System or DirectApiRole.Developer => "developer",
                    DirectApiRole.Assistant => "assistant",
                    _ => "user",
                },
                ["content"] = msg.Content ?? string.Empty,
            });
        }

        root["input"] = input;

        if (tools.Count > 0)
        {
            var toolArray = new JsonArray();
            foreach (var tool in tools)
            {
                var obj = new JsonObject
                {
                    ["type"] = "function",
                    ["name"] = tool.Name,
                    ["parameters"] = ParseJsonNodeOrEmptyObject(tool.ParametersJson),
                    ["strict"] = wireProfile.StrictToolSchemas,
                };
                if (!string.IsNullOrWhiteSpace(tool.Description))
                {
                    obj["description"] = tool.Description;
                }
                toolArray.Add(obj);
            }
            root["tools"] = toolArray;
        }

        return root;
    }

    private static JsonObject BuildAnthropicMessagesBody(
        EndpointWireProfile wireProfile,
        IReadOnlyList<DirectApiMessage> messages,
        IReadOnlyList<DirectApiToolDefinition> tools,
        OutputLimits limits,
        string? sharedUserId,
        string? defaultSystemPrompt)
    {
        var root = new JsonObject
        {
            ["model"] = wireProfile.WireModelId,
            ["stream"] = true,
            ["max_tokens"] = limits.MaxTokens ?? 8192,
        };

        if (sharedUserId is not null)
        {
            root["metadata"] = new JsonObject { ["user_id"] = sharedUserId };
        }

        var systemParts = messages
            .Where(m => m.Role is DirectApiRole.System or DirectApiRole.Developer && !string.IsNullOrWhiteSpace(m.Content))
            .Select(m => m.Content!)
            .ToList();
        if (systemParts.Count == 0 && !string.IsNullOrWhiteSpace(defaultSystemPrompt))
        {
            systemParts.Add(defaultSystemPrompt);
        }
        if (systemParts.Count > 0)
        {
            root["system"] = string.Join("\n\n", systemParts);
        }

        var msgArray = new JsonArray();
        foreach (var msg in messages.Where(m => m.Role is not DirectApiRole.System and not DirectApiRole.Developer))
        {
            if (msg.Role == DirectApiRole.Tool)
            {
                AppendAnthropicRoleBlocks(
                    msgArray,
                    "user",
                    [
                        new JsonObject
                        {
                            ["type"] = "tool_result",
                            ["tool_use_id"] = msg.ToolCallId ?? string.Empty,
                            ["content"] = msg.Content ?? string.Empty,
                        },
                    ]);
                continue;
            }

            if (msg.Role == DirectApiRole.Assistant && msg.ToolCalls is { Count: > 0 })
            {
                var contentBlocks = new List<JsonObject>(msg.ToolCalls.Count + 1);
                if (!string.IsNullOrEmpty(msg.Content))
                {
                    contentBlocks.Add(new JsonObject { ["type"] = "text", ["text"] = msg.Content });
                }
                foreach (var call in msg.ToolCalls)
                {
                    contentBlocks.Add(new JsonObject
                    {
                        ["type"] = "tool_use",
                        ["id"] = call.Id,
                        ["name"] = call.Name,
                        ["input"] = ParseJsonNodeOrEmptyObject(call.ArgumentsJson),
                    });
                }
                AppendAnthropicRoleBlocks(msgArray, "assistant", contentBlocks);
                continue;
            }

            var role = msg.Role == DirectApiRole.Assistant ? "assistant" : "user";
            AppendAnthropicRoleText(msgArray, role, msg.Content ?? string.Empty);
        }

        root["messages"] = msgArray;

        if (tools.Count > 0)
        {
            var toolArray = new JsonArray();
            foreach (var tool in tools)
            {
                var obj = new JsonObject
                {
                    ["name"] = tool.Name,
                    ["input_schema"] = ParseJsonNodeOrEmptyObject(tool.ParametersJson),
                };
                if (!string.IsNullOrWhiteSpace(tool.Description))
                {
                    obj["description"] = tool.Description;
                }
                toolArray.Add(obj);
            }
            root["tools"] = toolArray;
        }

        return root;
    }

    private static void AppendAnthropicRoleBlocks(JsonArray msgArray, string role, IReadOnlyList<JsonObject> blocks)
    {
        if (msgArray.Count > 0
            && msgArray[^1] is JsonObject prev
            && string.Equals(prev["role"]?.GetValue<string>(), role, StringComparison.Ordinal))
        {
            var prevBlocks = EnsureAnthropicContentArray(prev);
            foreach (var block in blocks)
            {
                prevBlocks.Add(block);
            }
            return;
        }

        var array = new JsonArray();
        foreach (var block in blocks)
        {
            array.Add(block);
        }

        msgArray.Add(new JsonObject
        {
            ["role"] = role,
            ["content"] = array,
        });
    }

    private static void AppendAnthropicRoleText(JsonArray msgArray, string role, string text)
    {
        if (msgArray.Count > 0
            && msgArray[^1] is JsonObject prev
            && string.Equals(prev["role"]?.GetValue<string>(), role, StringComparison.Ordinal))
        {
            var prevBlocks = EnsureAnthropicContentArray(prev);
            if (!string.IsNullOrEmpty(text) || prevBlocks.Count == 0)
            {
                prevBlocks.Add(new JsonObject { ["type"] = "text", ["text"] = text });
            }
            return;
        }

        msgArray.Add(new JsonObject
        {
            ["role"] = role,
            ["content"] = text,
        });
    }

    private static JsonArray EnsureAnthropicContentArray(JsonObject message)
    {
        if (message["content"] is JsonArray existing)
        {
            return existing;
        }

        var array = new JsonArray();
        var prevText = message["content"]?.GetValue<string>();
        if (!string.IsNullOrEmpty(prevText))
        {
            array.Add(new JsonObject { ["type"] = "text", ["text"] = prevText });
        }

        message["content"] = array;
        return array;
    }

    private static string ToWireEffort(ReasoningEffort effort) => effort switch
    {
        ReasoningEffort.Minimal => "minimal",
        ReasoningEffort.Low => "low",
        ReasoningEffort.Medium => "medium",
        ReasoningEffort.High => "high",
        _ => "medium",
    };

    private static JsonNode ParseJsonNodeOrEmptyObject(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return new JsonObject();
        }

        try
        {
            return JsonNode.Parse(json) ?? new JsonObject();
        }
        catch (JsonException)
        {
            return new JsonObject();
        }
    }

    private static Uri CombineUri(Uri baseAddress, string path)
    {
        var baseText = baseAddress.AbsoluteUri.TrimEnd('/');
        if (baseText.EndsWith("/v1", StringComparison.OrdinalIgnoreCase) && path.StartsWith("/v1/", StringComparison.OrdinalIgnoreCase))
        {
            path = path[3..];
        }

        return new Uri(baseText + path, UriKind.Absolute);
    }
}
