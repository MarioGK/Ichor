namespace Noe.Host.Agents.Providers;

/// <summary>Classifies provider failures into <see cref="NoeModelErrorKind"/>.</summary>
internal static class NativeProviderErrors
{
    private static readonly string[] s_contextMarkers =
    [
        "context_length_exceeded", "prompt is too long", "maximum context length", "context window",
        "context length", "too many tokens", "input is too long", "reduce the length", "request_too_large",
    ];

    private static readonly string[] s_quotaMarkers =
        ["insufficient_quota", "quota", "billing", "credit balance", "payment required"];

    private static readonly string[] s_modelMarkers = ["model_not_found", "does not exist", "unknown model", "not_found_error"];

    /// <param name="status">HTTP status, or <see langword="null"/> for an in-stream error event.</param>
    /// <param name="type">Provider error type or code (may be empty).</param>
    /// <param name="message">Provider message; truncated, never request content.</param>
    public static NoeModelException Create(int? status, string type, string message, TimeSpan? retryAfter)
    {
        var text = $"{type} {message}";
        var kind = status switch
        {
            _ when Contains(text, s_contextMarkers) || status == 413 => NoeModelErrorKind.ContextOverflow,
            _ when status is 402 || Contains(text, s_quotaMarkers) => NoeModelErrorKind.QuotaExhausted,
            401 or 403 => NoeModelErrorKind.Auth,
            _ when type is "authentication_error" or "permission_error" or "invalid_api_key" => NoeModelErrorKind.Auth,
            429 => NoeModelErrorKind.RateLimited,
            _ when type.Contains("rate_limit", StringComparison.OrdinalIgnoreCase) => NoeModelErrorKind.RateLimited,
            404 => NoeModelErrorKind.ModelUnavailable,
            _ when Contains(text, s_modelMarkers) => NoeModelErrorKind.ModelUnavailable,
            408 or 409 or >= 500 => NoeModelErrorKind.Transient,
            _ when type is "overloaded_error" or "api_error" or "server_error" or "timeout" => NoeModelErrorKind.Transient,
            >= 400 => NoeModelErrorKind.InvalidRequest,
            _ when type.Contains("invalid_request", StringComparison.OrdinalIgnoreCase) => NoeModelErrorKind.InvalidRequest,
            _ => NoeModelErrorKind.Other,
        };

        message = message.Trim();
        if (message.Length > 400)
        {
            message = message[..400] + "…";
        }

        var prefix = status is { } s ? $"Model provider returned HTTP {s}" : "Model provider stream error";
        return new NoeModelException(kind, message.Length > 0 ? $"{prefix}: {message}" : prefix + ".", retryAfter);
    }

    private static bool Contains(string text, string[] markers)
    {
        foreach (var marker in markers)
        {
            if (text.Contains(marker, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}
