using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Domain;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>
/// Production <see cref="INoeSseFrameWriter"/> (replaces U01b's cursor-only writer). Every frame carries
/// <c>id: {stream_seq}</c> and comes from <see cref="SharedSseFrameCache"/>, keyed by <c>(stream_seq, kind)</c>:
/// <list type="bullet">
/// <item><c>token.delta</c> → <c>append</c> of the escaped <c>&lt;span&gt;</c> to <c>#blk-{thread}-{n}</c> (or the
/// thread tail), only for tabs focused on that thread; coalesced upstream by <see cref="TailDeltaCoalescer"/>.</item>
/// <item><c>block.final</c> → <see cref="NoeMarkdownBlock"/> rendered once by <see cref="IRazorFragmentRenderer"/>,
/// replacing <c>#blk-{thread}-{n}</c> (immutable afterwards).</item>
/// <item><c>message.created</c> → <see cref="NoeMessageRow"/> inserted at the end of <c>#messages</c> (just before the
/// live tail, which must stay last).</item>
/// <item><c>swarm.status</c> / <c>status</c> → <c>$_swarm</c> / <c>$_status</c> signals (coalesced upstream by
/// <see cref="BadgeSignalCoalescer"/>).</item>
/// <item><c>presence</c> / <c>typing</c> → <c>$_presence</c> signals; <c>turn.*</c> → <c>$_turn</c> signals.</item>
/// <item><c>needs_you</c> → the viewer's <c>#needs-you-drawer</c> (open state preserved) plus <c>$_needsYou</c>;
/// <c>pow.verified</c> / <c>card.upsert</c> → <c>#main</c> morph for tabs showing that thread.</item>
/// </list>
/// The hot kinds are viewer-independent: N viewers cost one render and N socket writes. The low-frequency
/// <c>needs_you</c>, <c>pow.verified</c> and <c>card.upsert</c> views carry per-viewer controls (claim/release), so their
/// cache key also names the viewer (one render per user, shared by that user's tabs). Unknown kinds fall back to U01b's
/// <c>{"_seq":N}</c> cursor signal.
/// </summary>
/// <remarks>
/// Datastar 1.0.5 skips <c>outer</c>/<c>inner</c> morphs whose target sits inside a <c>data-ignore-morph</c> ancestor,
/// and the conversation lives inside <c>&lt;noe-stream-scroll data-ignore-morph&gt;</c> (U13). Finalized blocks therefore
/// use <c>replace</c> (a plain <c>replaceWith</c>, never skipped) and new messages use <c>before</c> the tail.
/// </remarks>
public sealed class NoeSseFrameWriter(
    SharedSseFrameCache cache,
    IRazorFragmentRenderer renderer,
    NoeTabRouteRegistry tabs,
    NoeAppViewComposer composer,
    ILogger<NoeSseFrameWriter> logger) : INoeSseFrameWriter
{
    public async ValueTask WriteAsync(StreamEntry entry, IDatastarFrameStream stream, NoeSseFrameContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(entry);
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(context);

        ReadOnlyMemory<byte> frame;
        try
        {
            frame = await RenderAsync(entry, context, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // A poison entry must not kill the stream (the tab would reconnect, replay it and fail again forever).
            logger.LogWarning(ex, "SSE frame for {Kind} entry {Seq} could not be rendered; sending a cursor signal.", entry.Kind, entry.Seq);
            frame = await CursorFrameAsync(entry.Seq, ct).ConfigureAwait(false);
        }

        if (!frame.IsEmpty)
            await stream.WriteRawFrameAsync(frame, entry.Seq, ct).ConfigureAwait(false);
    }

    private ValueTask<ReadOnlyMemory<byte>> RenderAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct) => entry.Kind switch
    {
        NoeStreamKinds.TokenDelta => TokenDeltaAsync(entry, context, ct),
        NoeStreamKinds.BlockFinal => Cached(entry, "block", BlockFinalAsync, ct),
        NoeStreamKinds.MessageCreated => Cached(entry, "message", MessageCreatedAsync, ct),
        NoeStreamKinds.SwarmStatus or NoeStreamKinds.Status => Cached(entry, "swarm", SwarmStatusAsync, ct),
        NoeStreamKinds.TurnCompleted or NoeStreamKinds.TurnFailed => Cached(entry, "turn", TurnAsync, ct),
        NoeStreamKinds.Presence => Cached(entry, "presence", PresenceAsync, ct),
        NoeStreamKinds.Typing => Cached(entry, "typing", TypingAsync, ct),
        NoeStreamKinds.NeedsYou => NeedsYouAsync(entry, context, ct),
        NoeStreamKinds.PowVerified or NoeStreamKinds.CardUpsert => MainForFocusedTabAsync(entry, context, ct),
        _ => CursorFrameAsync(entry.Seq, ct),
    };

    // ---- hot, viewer-independent kinds ---------------------------------------------------------------------------

    private ValueTask<ReadOnlyMemory<byte>> TokenDeltaAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        TokenDeltaPayload payload = Parse(entry, NoeStreamingJsonContext.Default.TokenDeltaPayload);
        if (!IsFocusedOn(context.ConnectionId, payload.ThreadId))
            return ValueTask.FromResult(ReadOnlyMemory<byte>.Empty); // unfocused tabs never pay for hot tokens

        return cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "tail"), (entry.Seq, payload), static (s, _) =>
        {
            var flush = new TailDeltaFlush(s.payload.ThreadId, s.payload.BlockId, s.payload.Text, s.payload.Count, TailFlushReason.Window);
            return ValueTask.FromResult<ReadOnlyMemory<byte>>(flush.FormatFrame(s.Seq));
        }, ct);
    }

    private async ValueTask<ReadOnlyMemory<byte>> BlockFinalAsync(StreamEntry entry, CancellationToken ct)
    {
        BlockFinalPayload payload = Parse(entry, NoeStreamingJsonContext.Default.BlockFinalPayload);
        string domId = NoeStreamDom.BlockDomId(payload.ThreadId, payload.BlockId);
        var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(NoeMarkdownBlock.BlockId)] = domId,
            [nameof(NoeMarkdownBlock.Markdown)] = payload.Markdown,
            [nameof(NoeMarkdownBlock.Immutable)] = true,
        });
        return await RenderPatchAsync<NoeMarkdownBlock>(parameters, NoeStreamDom.IdSelector(domId), PatchMode.Replace, entry.Seq, ct).ConfigureAwait(false);
    }

    private async ValueTask<ReadOnlyMemory<byte>> MessageCreatedAsync(StreamEntry entry, CancellationToken ct)
    {
        MessageCreatedPayload p = Parse(entry, NoeStreamingJsonContext.Default.MessageCreatedPayload);
        var block = new MessageBlockProjection(
            p.BlockId,
            p.Seq,
            p.AuthorRole,
            p.AuthorLabel,
            p.Markdown ?? string.Empty,
            RenderedHtml: null,
            IsStreaming: p.IsStreaming,
            IsAside: p.IsAside,
            IsImmutable: !p.IsStreaming,
            p.CreatedAt,
            entry.Revision ?? entry.Seq);
        var meta = new SeededMessageMeta(p.BlockId, RunAs: p.RunAs, DeliveryState: p.DeliveryState ?? (p.IsAside ? "Aside" : null));
        string slug = p.ProjectSlug ?? string.Empty;
        NoeMessageModel model = ProjectionViewModelMapper.ToMessageModel(
            block,
            authorAccentHex: p.AuthorRole is "assistant" or "bot" ? p.AccentHex : null,
            meta: meta,
            replyHref: slug.Length > 0 ? $"/p/{Uri.EscapeDataString(slug)}/t/{Uri.EscapeDataString(p.ThreadId)}#msg-{p.BlockId}" : null,
            replyFragUrl: slug.Length > 0
                ? $"/frag/p/{Uri.EscapeDataString(slug)}/pane/thread?threadId={Uri.EscapeDataString(p.ThreadId)}&anchor={Uri.EscapeDataString(p.BlockId)}"
                : null);

        // A streaming row with no text yet renders an empty <div id="{BlockId}" class="noe-msg-tail">: the delta target.

        string role = p.IsAside ? "aside" : p.AuthorRole.ToLowerInvariant() switch
        {
            "user" => "user",
            "system" => "system",
            _ => "assistant",
        };

        var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(NoeMessageRow.Model)] = model,
            ["data-role"] = role,
            ["data-seq"] = p.Seq.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["data-timestamp"] = model.TimestampLabel,
            ["data-client-command-id"] = p.ClientCommandId,
        });

        // The live tail must stay the last child of #messages, so new rows go right before it.
        return await RenderPatchAsync<NoeMessageRow>(
            parameters, NoeStreamDom.IdSelector(NoeStreamDom.TailDomId(p.ThreadId)), PatchMode.Before, entry.Seq, ct).ConfigureAwait(false);
    }

    private static ValueTask<ReadOnlyMemory<byte>> SwarmStatusAsync(StreamEntry entry, CancellationToken ct)
    {
        SwarmStatusPayload p = Parse(entry, NoeStreamingJsonContext.Default.SwarmStatusPayload);
        byte[] json = NoeStreamDom.WriteSignals(w =>
        {
            if (p.Swarm is { Count: > 0 } swarm)
            {
                w.WriteStartObject("_swarm");
                foreach (var (threadId, badge) in swarm.OrderBy(static s => s.Key, StringComparer.Ordinal))
                {
                    w.WritePropertyName(threadId);
                    BadgeSignalFlush.WriteBadge(w, badge);
                }

                w.WriteEndObject();
            }

            if (!string.IsNullOrEmpty(p.ThreadId) && !string.IsNullOrEmpty(p.Status))
            {
                w.WriteStartObject("_status");
                w.WriteString(p.ThreadId, p.Status);
                w.WriteEndObject();
            }
        });
        return Signals(json, entry.Seq);
    }

    private static ValueTask<ReadOnlyMemory<byte>> TurnAsync(StreamEntry entry, CancellationToken ct)
    {
        TurnPayload p = Parse(entry, NoeStreamingJsonContext.Default.TurnPayload);
        string state = entry.Kind == NoeStreamKinds.TurnFailed ? "failed" : "completed";
        return Signals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteStartObject("_turn");
            w.WriteString(p.ThreadId, state);
            w.WriteEndObject();
        }), entry.Seq);
    }

    private static ValueTask<ReadOnlyMemory<byte>> PresenceAsync(StreamEntry entry, CancellationToken ct)
    {
        PresencePayload p = Parse(entry, NoeStreamingJsonContext.Default.PresencePayload);
        string key = p.ThreadId ?? p.ProjectSlug ?? entry.WorkspaceId.Value;
        return Signals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteStartObject("_presence");
            w.WriteStartObject(key);
            WriteNames(w, "online", p.Online);
            WriteNames(w, "typing", p.Typing);
            w.WriteEndObject();
            w.WriteEndObject();
        }), entry.Seq);
    }

    private static ValueTask<ReadOnlyMemory<byte>> TypingAsync(StreamEntry entry, CancellationToken ct)
    {
        TypingPayload p = Parse(entry, NoeStreamingJsonContext.Default.TypingPayload);
        return Signals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteStartObject("_presence");
            w.WriteStartObject(p.ThreadId);
            w.WriteStartObject("typingBy");
            if (p.Typing)
                w.WriteString(p.UserId, p.DisplayName);
            else
                w.WriteNull(p.UserId);
            w.WriteEndObject();
            w.WriteEndObject();
            w.WriteEndObject();
        }), entry.Seq);
    }

    // ---- low-frequency, per-viewer kinds --------------------------------------------------------------------------

    private ValueTask<ReadOnlyMemory<byte>> NeedsYouAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        NeedsYouPayload payload = Parse(entry, NoeStreamingJsonContext.Default.NeedsYouPayload);
        NoeSseViewer viewer = context.Viewer;
        return cache.GetOrRenderAsync(
            new SseFrameKey(entry.Seq, $"needs-you:{viewer.WorkspaceId.Value}:{viewer.UserId.Value}"),
            (entry.Seq, payload.OpenCount, Viewer: viewer),
            async (s, token) =>
            {
                ViewerContext viewerContext = composer.CreateViewer(s.Viewer.WorkspaceId, s.Viewer.UserId);
                RenderFragment drawer = await composer
                    .ComposeNeedsYouDrawerAsync(viewerContext, "all", open: false, preserveOpenState: true, token)
                    .ConfigureAwait(false);
                byte[] patch = await RenderFragmentPatchAsync(drawer, "#needs-you-drawer", PatchMode.Outer, s.Seq, token).ConfigureAwait(false);
                byte[] signals = DatastarSseFormatter.FormatPatchSignals(NoeStreamDom.WriteSignals(w =>
                {
                    w.WriteStartObject("_needsYou");
                    w.WriteNumber("open", s.OpenCount);
                    w.WriteEndObject();
                }), onlyIfMissing: false, s.Seq);
                return (ReadOnlyMemory<byte>)Concat(patch, signals);
            },
            ct);
    }

    private ValueTask<ReadOnlyMemory<byte>> MainForFocusedTabAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        string? threadId = entry.Kind == NoeStreamKinds.PowVerified
            ? Parse(entry, NoeStreamingJsonContext.Default.PowVerifiedPayload).ThreadId
            : Parse(entry, NoeStreamingJsonContext.Default.CardUpsertPayload).ThreadId;

        if (!tabs.TryGet(context.ConnectionId, out NoeTabFocus focus) || focus.ThreadId is not { } focused || focused.Value != threadId)
            return CursorFrameAsync(entry.Seq, ct);

        NoeSseViewer viewer = context.Viewer;
        return cache.GetOrRenderAsync(
            new SseFrameKey(entry.Seq, $"main:{viewer.WorkspaceId.Value}:{viewer.UserId.Value}:{focus.Route.PathAndQuery}"),
            (entry.Seq, focus.Route, Viewer: viewer),
            async (s, token) =>
            {
                ViewerContext viewerContext = composer.CreateViewer(s.Viewer.WorkspaceId, s.Viewer.UserId);
                NoeMainModel main = await composer.ComposeMainAsync(s.Route, viewerContext, token).ConfigureAwait(false);
                return (ReadOnlyMemory<byte>)await RenderMainPatchAsync(main, s.Seq, refreshStream: true, token).ConfigureAwait(false);
            },
            ct);
    }

    // ---- shared helpers (also used by NoeFatMorphProvider and the /frag endpoints) ---------------------------------

    /// <summary>
    /// Renders <see cref="MainRegion"/> around <paramref name="main"/> as one <c>outer</c> patch of <c>#main</c>.
    /// With <paramref name="refreshStream"/>, the conversation island (<c>noe-stream-scroll</c>) is re-synced too: its
    /// <c>data-ignore-morph</c> marker is dropped from this payload only, so the morph refreshes the message list while
    /// the composer island (typed text, focus) is still preserved.
    /// </summary>
    internal async ValueTask<byte[]> RenderMainPatchAsync(NoeMainModel main, long? eventId, bool refreshStream, CancellationToken ct)
    {
        var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(MainRegion.ChildContent)] = main.Content,
            [nameof(MainRegion.Route)] = main.Route.PathAndQuery,
            [nameof(MainRegion.Rev)] = eventId,
        });

        using PooledHtml html = await renderer.RenderToBufferAsync<MainRegion>(parameters, ct).ConfigureAwait(false);
        ReadOnlySpan<byte> body = html.Span;
        byte[]? rewritten = refreshStream ? UnfreezeStreamIsland(body) : null;
        return DatastarSseFormatter.FormatPatchElements(rewritten ?? body, "#main", PatchMode.Outer, useViewTransition: false, eventId);
    }

    internal async ValueTask<byte[]> RenderFragmentPatchAsync(RenderFragment fragment, string? selector, PatchMode mode, long? eventId, CancellationToken ct)
    {
        var parameters = ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(FragmentHost.ChildContent)] = fragment });
        return await RenderPatchAsync<FragmentHost>(parameters, selector, mode, eventId, ct).ConfigureAwait(false);
    }

    internal static byte[] Concat(params ReadOnlySpan<byte[]> frames)
    {
        int length = 0;
        foreach (byte[] f in frames)
            length += f.Length;

        byte[] result = new byte[length];
        int offset = 0;
        foreach (byte[] f in frames)
        {
            f.CopyTo(result, offset);
            offset += f.Length;
        }

        return result;
    }

    private static readonly byte[] FrozenStreamIsland = "<noe-stream-scroll data-ignore-morph=\"\""u8.ToArray();
    private static readonly byte[] ResyncedStreamIsland = "<noe-stream-scroll data-noe-resynced=\"\""u8.ToArray();

    private static byte[]? UnfreezeStreamIsland(ReadOnlySpan<byte> html)
    {
        int index = html.IndexOf(FrozenStreamIsland);
        if (index < 0)
            return null;

        var output = new ArrayBufferWriter<byte>(html.Length);
        while (index >= 0)
        {
            output.Write(html[..index]);
            output.Write(ResyncedStreamIsland);
            html = html[(index + FrozenStreamIsland.Length)..];
            index = html.IndexOf(FrozenStreamIsland);
        }

        output.Write(html);
        return output.WrittenSpan.ToArray();
    }

    private async ValueTask<byte[]> RenderPatchAsync<TComponent>(ParameterView parameters, string? selector, PatchMode mode, long? eventId, CancellationToken ct)
        where TComponent : IComponent
    {
        using PooledHtml html = await renderer.RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        return DatastarSseFormatter.FormatPatchElements(html.Span, selector, mode, useViewTransition: false, eventId);
    }

    private ValueTask<ReadOnlyMemory<byte>> Cached(
        StreamEntry entry,
        string kind,
        Func<StreamEntry, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render,
        CancellationToken ct) =>
        cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, kind), (entry, render), static (s, token) => s.render(s.entry, token), ct);

    private ValueTask<ReadOnlyMemory<byte>> CursorFrameAsync(long seq, CancellationToken ct) =>
        cache.GetOrRenderAsync(new SseFrameKey(seq, "seq"), seq, static (s, _) =>
            ValueTask.FromResult<ReadOnlyMemory<byte>>(DatastarSseFormatter.FormatPatchSignals(
                Encoding.UTF8.GetBytes($"{{\"_seq\":{s}}}"), onlyIfMissing: false, s)), ct);

    /// <summary>Unknown tabs are assumed focused (the topic subscription already filtered); known tabs must show the thread.</summary>
    private bool IsFocusedOn(string connectionId, string threadId) =>
        !tabs.TryGet(connectionId, out NoeTabFocus focus) || (focus.ThreadId is { } focused && focused.Value == threadId);

    private static ValueTask<ReadOnlyMemory<byte>> Signals(byte[] json, long seq) =>
        ValueTask.FromResult<ReadOnlyMemory<byte>>(DatastarSseFormatter.FormatPatchSignals(json, onlyIfMissing: false, seq));

    private static void WriteNames(Utf8JsonWriter w, string name, IReadOnlyList<string>? values)
    {
        w.WriteStartArray(name);
        if (values is not null)
        {
            foreach (string value in values.Take(64))
                w.WriteStringValue(value);
        }

        w.WriteEndArray();
    }

    private static T Parse<T>(StreamEntry entry, JsonTypeInfo<T> typeInfo) =>
        JsonSerializer.Deserialize(entry.PayloadJson, typeInfo)
        ?? throw new JsonException($"Empty {entry.Kind} payload.");
}
