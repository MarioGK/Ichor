using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Realtime;

internal sealed record TokenDelta(
    string ThreadId,
    string? BlockId,
    string Text,
    int Count,
    string? AuthorRole = null,
    string? AuthorLabel = null);

/// <summary>A delivered event plus the routing facts computed once per fan-out instead of once per subscriber.</summary>
internal sealed class RoutedEvent
{
    private RoutedEvent(NoeRealtimeEvent evt, bool isLocal, bool threadScoped, ThreadId? thread, TokenDelta? delta, string? recipient)
    {
        Recipient = recipient;
        Event = evt;
        IsLocal = isLocal;
        ThreadScoped = threadScoped;
        Thread = thread;
        Delta = delta;
    }

    public NoeRealtimeEvent Event { get; }

    public bool IsLocal { get; }

    public bool ThreadScoped { get; }

    public ThreadId? Thread { get; }

    public TokenDelta? Delta { get; }

    /// <summary>When set, only this user may receive the event.</summary>
    public string? Recipient { get; }

    public static RoutedEvent Create(NoeRealtimeEvent evt, bool isLocal, string? recipient = null)
    {
        bool threadScoped = NoeRealtimeBroker.IsThreadScoped(evt.EventName);
        if (!threadScoped)
            return new RoutedEvent(evt, isLocal, false, evt.ThreadId, null, recipient);

        TokenDelta? delta = null;
        string? payloadThread = null;
        if (evt.EventName == NoeStreamKinds.TokenDelta || evt.ThreadId is null)
            (payloadThread, delta) = ReadPayload(evt);

        ThreadId? thread = evt.ThreadId ?? (ThreadId.TryParse(payloadThread, out ThreadId parsed) ? parsed : null);
        return new RoutedEvent(evt, isLocal, true, thread, delta, recipient);
    }

    private static (string? Thread, TokenDelta? Delta) ReadPayload(NoeRealtimeEvent evt)
    {
        try
        {
            using JsonDocument doc = JsonDocument.Parse(evt.PayloadJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return (null, null);

            JsonElement root = doc.RootElement;
            string? thread = root.TryGetProperty("threadId", out JsonElement t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
            if (evt.EventName != NoeStreamKinds.TokenDelta
                || !root.TryGetProperty("text", out JsonElement text) || text.ValueKind != JsonValueKind.String)
                return (thread, null);

            string? block = root.TryGetProperty("blockId", out JsonElement b) && b.ValueKind == JsonValueKind.String ? b.GetString() : null;
            int count = root.TryGetProperty("count", out JsonElement c) && c.TryGetInt32(out int n) && n > 0 ? n : 1;
            string? authorRole = root.TryGetProperty("authorRole", out JsonElement ar) && ar.ValueKind == JsonValueKind.String ? ar.GetString() : null;
            string? authorLabel = root.TryGetProperty("authorLabel", out JsonElement al) && al.ValueKind == JsonValueKind.String ? al.GetString() : null;
            string deltaThread = thread ?? evt.ThreadId?.Value ?? string.Empty;
            return (thread, new TokenDelta(deltaThread, block, text.GetString() ?? string.Empty, count, authorRole, authorLabel));
        }
        catch (JsonException)
        {
            return (null, null);
        }
    }
}
