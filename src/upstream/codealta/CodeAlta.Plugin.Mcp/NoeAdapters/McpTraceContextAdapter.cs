// NOE: C08e public OpenTelemetry / W3C traceparent propagation helpers for MCP request _meta.
using System.Diagnostics;
using System.Text.Json.Nodes;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

/// <summary>
/// Helpers for propagating W3C Trace Context (<c>traceparent</c> and <c>tracestate</c>) in MCP JSON-RPC <c>_meta</c>
/// objects and <see cref="RequestOptions"/>.
/// </summary>
public static class McpTraceContextAdapter
{
    /// <summary>The MCP <c>_meta</c> property name for W3C <c>traceparent</c>.</summary>
    public const string TraceParentMetaKey = "traceparent";

    /// <summary>The MCP <c>_meta</c> property name for W3C <c>tracestate</c>.</summary>
    public const string TraceStateMetaKey = "tracestate";

    /// <summary>The MCP <c>_meta</c> property name for W3C <c>baggage</c>.</summary>
    public const string BaggageMetaKey = "baggage";

    /// <summary>
    /// Returns the W3C <c>traceparent</c> of <see cref="Activity.Current"/>, or <see langword="null"/> when no W3C
    /// activity is active.
    /// </summary>
    /// <returns>A W3C <c>traceparent</c> string, or <see langword="null"/>.</returns>
    public static string? GetCurrentTraceParent()
        => Activity.Current is { IdFormat: ActivityIdFormat.W3C, Id: { Length: > 0 } id } ? id : null;

    /// <summary>
    /// Returns the W3C <c>tracestate</c> of <see cref="Activity.Current"/>, or <see langword="null"/> when none is set.
    /// </summary>
    /// <returns>A W3C <c>tracestate</c> string, or <see langword="null"/>.</returns>
    public static string? GetCurrentTraceState()
        => Activity.Current is { IdFormat: ActivityIdFormat.W3C } activity && !string.IsNullOrWhiteSpace(activity.TraceStateString)
            ? activity.TraceStateString
            : null;

    /// <summary>
    /// Validates whether a string is a syntactically valid W3C <c>traceparent</c> with non-zero trace and span IDs.
    /// </summary>
    /// <param name="traceParent">The candidate <c>traceparent</c> string.</param>
    /// <returns><see langword="true"/> if valid; otherwise <see langword="false"/>.</returns>
    public static bool IsValidTraceParent(string? traceParent)
        => TryParseTraceContext(traceParent, traceState: null, out _);

    /// <summary>
    /// Attempts to parse a W3C <c>traceparent</c> (and optional <c>tracestate</c>) into an <see cref="ActivityContext"/>.
    /// </summary>
    /// <param name="traceParent">The candidate <c>traceparent</c> string.</param>
    /// <param name="traceState">Optional <c>tracestate</c> string.</param>
    /// <param name="context">The parsed remote <see cref="ActivityContext"/> on success.</param>
    /// <returns><see langword="true"/> when parsing succeeded with non-zero trace and span IDs.</returns>
    public static bool TryParseTraceContext(string? traceParent, string? traceState, out ActivityContext context)
    {
        context = default;
        if (string.IsNullOrWhiteSpace(traceParent))
        {
            return false;
        }

        if (!ActivityContext.TryParse(traceParent.Trim(), traceState, isRemote: true, out var parsed))
        {
            return false;
        }

        if (parsed.TraceId == default || parsed.SpanId == default)
        {
            return false;
        }

        context = parsed;
        return true;
    }

    /// <summary>
    /// Produces a cloned MCP <c>_meta</c> <see cref="JsonObject"/> with W3C <c>traceparent</c> (and optional
    /// <c>tracestate</c>) attached without mutating <paramref name="existingMeta"/>.
    /// </summary>
    /// <param name="existingMeta">Optional existing <c>_meta</c> entries to preserve.</param>
    /// <param name="traceParent">Explicit W3C <c>traceparent</c>, or <see langword="null"/> to read from <see cref="Activity.Current"/>.</param>
    /// <param name="traceState">Explicit W3C <c>tracestate</c>, or <see langword="null"/> to read from <see cref="Activity.Current"/> when using the current activity.</param>
    /// <param name="overwrite">When <see langword="false"/>, an existing valid <c>traceparent</c> in <paramref name="existingMeta"/> is preserved.</param>
    /// <returns>
    /// A cloned <see cref="JsonObject"/> containing the merged metadata, or <see langword="null"/> if neither
    /// <paramref name="existingMeta"/> nor a valid trace context is available.
    /// </returns>
    public static JsonObject? AttachTraceContext(
        JsonObject? existingMeta = null,
        string? traceParent = null,
        string? traceState = null,
        bool overwrite = false)
    {
        JsonObject? cloned = existingMeta is null ? null : (JsonObject)existingMeta.DeepClone();

        if (!overwrite && cloned is not null && TryExtractTraceContext(cloned, out _, out _))
        {
            return cloned;
        }

        string? resolvedTraceParent;
        string? resolvedTraceState;
        if (!string.IsNullOrWhiteSpace(traceParent))
        {
            var trimmed = traceParent.Trim();
            if (!IsValidTraceParent(trimmed))
            {
                return cloned;
            }

            resolvedTraceParent = trimmed;
            resolvedTraceState = string.IsNullOrWhiteSpace(traceState) ? null : traceState.Trim();
        }
        else
        {
            resolvedTraceParent = GetCurrentTraceParent();
            if (resolvedTraceParent is null || !IsValidTraceParent(resolvedTraceParent))
            {
                return cloned;
            }

            resolvedTraceState = !string.IsNullOrWhiteSpace(traceState)
                ? traceState.Trim()
                : GetCurrentTraceState();
        }

        cloned ??= new JsonObject();
        cloned[TraceParentMetaKey] = resolvedTraceParent;
        if (!string.IsNullOrWhiteSpace(resolvedTraceState))
        {
            cloned[TraceStateMetaKey] = resolvedTraceState;
        }
        else if (overwrite)
        {
            cloned.Remove(TraceStateMetaKey);
        }

        return cloned;
    }

    /// <summary>
    /// Extracts a valid W3C <c>traceparent</c> and optional <c>tracestate</c> from an MCP <c>_meta</c> object.
    /// </summary>
    /// <param name="meta">The MCP <c>_meta</c> object to inspect.</param>
    /// <param name="traceParent">The extracted valid <c>traceparent</c>, or <see langword="null"/>.</param>
    /// <param name="traceState">The extracted <c>tracestate</c>, or <see langword="null"/>.</param>
    /// <returns><see langword="true"/> when a valid <c>traceparent</c> was extracted; otherwise <see langword="false"/>.</returns>
    public static bool TryExtractTraceContext(JsonObject? meta, out string? traceParent, out string? traceState)
    {
        traceParent = null;
        traceState = null;
        if (meta is null)
        {
            return false;
        }

        if (!meta.TryGetPropertyValue(TraceParentMetaKey, out var tpNode) ||
            tpNode is not JsonValue tpValue ||
            !tpValue.TryGetValue<string>(out var rawTraceParent) ||
            !IsValidTraceParent(rawTraceParent))
        {
            return false;
        }

        traceParent = rawTraceParent.Trim();
        if (meta.TryGetPropertyValue(TraceStateMetaKey, out var tsNode) &&
            tsNode is JsonValue tsValue &&
            tsValue.TryGetValue<string>(out var rawTraceState) &&
            !string.IsNullOrWhiteSpace(rawTraceState))
        {
            traceState = rawTraceState.Trim();
        }

        return true;
    }

    /// <summary>
    /// Creates MCP SDK <see cref="RequestOptions"/> carrying <c>_meta</c> with W3C <c>traceparent</c>/<c>tracestate</c>
    /// propagation and an optional progress token.
    /// </summary>
    /// <param name="existingMeta">Optional existing <c>_meta</c> entries.</param>
    /// <param name="traceParent">Explicit W3C <c>traceparent</c>, or <see langword="null"/> to read from <see cref="Activity.Current"/>.</param>
    /// <param name="traceState">Explicit W3C <c>tracestate</c>, or <see langword="null"/> to read from <see cref="Activity.Current"/>.</param>
    /// <param name="progressToken">Optional MCP progress token.</param>
    /// <param name="overwriteTraceContext">Whether an explicit or current trace context overwrites an existing valid <c>traceparent</c> in <paramref name="existingMeta"/>.</param>
    /// <returns>
    /// A configured <see cref="RequestOptions"/> instance, or <see langword="null"/> when neither metadata nor a
    /// progress token is present.
    /// </returns>
    public static RequestOptions? CreateRequestOptions(
        JsonObject? existingMeta = null,
        string? traceParent = null,
        string? traceState = null,
        ProgressToken? progressToken = null,
        bool overwriteTraceContext = false)
    {
        var meta = AttachTraceContext(existingMeta, traceParent, traceState, overwriteTraceContext);
        if (meta is null && progressToken is null)
        {
            return null;
        }

        return new RequestOptions
        {
            Meta = meta,
            ProgressToken = progressToken,
        };
    }
}
