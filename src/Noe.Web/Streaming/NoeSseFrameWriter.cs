using System.Buffers;
using System.Buffers.Text;
using System.Globalization;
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
    private const int MaxTypingThreads = 1024;
    private const int MaxTypists = 64;
    private const int MaxTypingWatermarks = 2 * MaxTypists;
    private readonly Lock _typingGate = new();
    private readonly Dictionary<(WorkspaceId Workspace, ProjectId? Project, string Thread), TypingState> _typing = [];

    private sealed class TypingState
    {
        public long LatestSeq { get; set; } = -1;
        public Dictionary<string, long> Watermarks { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, string> Users { get; } = new(StringComparer.Ordinal);
    }

    public ValueTask WriteAsync(StreamEntry entry, IDatastarFrameStream stream, NoeSseFrameContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(entry);
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(context);

        ValueTask<ReadOnlyMemory<byte>> renderTask;
        try
        {
            renderTask = RenderAsync(entry, context, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return WriteFallbackAsync(entry, stream, ex, ct);
        }

        if (renderTask.IsCompletedSuccessfully)
        {
            ReadOnlyMemory<byte> frame = renderTask.Result;
            return frame.IsEmpty ? ValueTask.CompletedTask : stream.WriteRawFrameAsync(frame, entry.Seq, ct);
        }

        return CompleteWriteAsync(renderTask, entry, stream, ct);
    }

    private async ValueTask CompleteWriteAsync(
        ValueTask<ReadOnlyMemory<byte>> renderTask,
        StreamEntry entry,
        IDatastarFrameStream stream,
        CancellationToken ct)
    {
        ReadOnlyMemory<byte> frame;
        try
        {
            frame = await renderTask.ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            await WriteFallbackAsync(entry, stream, ex, ct).ConfigureAwait(false);
            return;
        }

        if (!frame.IsEmpty)
            await stream.WriteRawFrameAsync(frame, entry.Seq, ct).ConfigureAwait(false);
    }

    private async ValueTask WriteFallbackAsync(StreamEntry entry, IDatastarFrameStream stream, Exception ex, CancellationToken ct)
    {
        // A poison entry must not kill the stream (the tab would reconnect, replay it and fail again forever).
        logger.LogWarning(ex, "SSE frame for {Kind} entry {Seq} could not be rendered; sending a cursor signal.", entry.Kind, entry.Seq);
        ReadOnlyMemory<byte> frame = await CursorFrameAsync(entry.Seq, ct).ConfigureAwait(false);
        if (!frame.IsEmpty)
            await stream.WriteRawFrameAsync(frame, entry.Seq, ct).ConfigureAwait(false);
    }

    private ValueTask<ReadOnlyMemory<byte>> RenderAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct) => entry.Kind switch
    {
        NoeStreamKinds.TokenDelta => TokenDeltaAsync(entry, context, ct),
        NoeStreamKinds.BlockFinal => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "block"), (Self: this, Entry: entry), static (s, token) => s.Self.BlockFinalAsync(s.Entry, token), ct),
        NoeStreamKinds.MessageCreated => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "message"), (Self: this, Entry: entry), static (s, token) => s.Self.MessageCreatedAsync(s.Entry, token), ct),
        NoeStreamKinds.SwarmStatus or NoeStreamKinds.Status => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "swarm"), entry, static (e, token) => SwarmStatusAsync(e, token), ct),
        NoeStreamKinds.TurnCompleted or NoeStreamKinds.TurnFailed => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "turn"), entry, static (e, token) => TurnAsync(e, token), ct),
        NoeStreamKinds.Presence => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "presence"), entry, static (e, token) => PresenceAsync(e, token), ct),
        NoeStreamKinds.Typing => cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "typing"), (Self: this, Entry: entry), static (s, token) => s.Self.TypingAsync(s.Entry, token), ct),
        NoeStreamKinds.NeedsYou => NeedsYouAsync(entry, context, ct),
        NoeStreamKinds.PowVerified or NoeStreamKinds.CardUpsert => MainForFocusedTabAsync(entry, context, ct),
        _ => CursorFrameAsync(entry.Seq, ct),
    };

    // ---- hot, viewer-independent kinds ---------------------------------------------------------------------------

    private ValueTask<ReadOnlyMemory<byte>> TokenDeltaAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        if (entry.ThreadId is { } entryThreadId)
        {
            if (!IsFocusedOn(context.Viewer.UserId, context.ConnectionId, entryThreadId.Value))
                return ValueTask.FromResult(ReadOnlyMemory<byte>.Empty); // unfocused tabs never pay for hot tokens

            // Defer JSON deserialization into the cache-miss factory so N-1 cache-hitting viewers do zero JSON parsing.
            return cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "tail"), entry, static (e, _) =>
            {
                TokenDeltaPayload payload = Parse(e, NoeStreamingJsonContext.Default.TokenDeltaPayload);
                if (!string.Equals(e.ThreadId!.Value.Value, payload.ThreadId, StringComparison.Ordinal))
                    throw new InvalidOperationException($"TokenDelta entry {e.Seq} thread metadata '{e.ThreadId.Value.Value}' does not match payload threadId '{payload.ThreadId}'.");
                return ValueTask.FromResult<ReadOnlyMemory<byte>>(FormatTokenDeltaFrame(e.Seq, payload));
            }, ct);
        }

        // Fallback when producer did not populate StreamEntry.ThreadId: avoid parsing JSON if tab is untracked or has no thread focus.
        if (!tabs.TryGet(context.Viewer.UserId, context.ConnectionId, out NoeTabFocus focus))
        {
            return cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "tail"), entry, static (e, _) =>
            {
                TokenDeltaPayload payload = Parse(e, NoeStreamingJsonContext.Default.TokenDeltaPayload);
                return ValueTask.FromResult<ReadOnlyMemory<byte>>(FormatTokenDeltaFrame(e.Seq, payload));
            }, ct);
        }

        if (focus.ThreadId is not { } focused)
            return ValueTask.FromResult(ReadOnlyMemory<byte>.Empty);

        TokenDeltaPayload parsed = Parse(entry, NoeStreamingJsonContext.Default.TokenDeltaPayload);
        if (!string.Equals(focused.Value, parsed.ThreadId, StringComparison.Ordinal))
            return ValueTask.FromResult(ReadOnlyMemory<byte>.Empty);

        return cache.GetOrRenderAsync(new SseFrameKey(entry.Seq, "tail"), (entry.Seq, Payload: parsed), static (s, _) =>
            ValueTask.FromResult<ReadOnlyMemory<byte>>(FormatTokenDeltaFrame(s.Seq, s.Payload)), ct);
    }

    private static byte[] FormatTokenDeltaFrame(long seq, TokenDeltaPayload payload)
    {
        string targetDomId = payload.BlockId is null
            ? NoeStreamDom.TailDomId(payload.ThreadId)
            : NoeStreamDom.BlockDomId(payload.ThreadId, payload.BlockId);
        byte[] html = NoeStreamDom.EncodeDeltaSpan(payload.Text);
        return DatastarSseFormatter.FormatPatchElements(
            html, NoeStreamDom.IdSelector(targetDomId), PatchMode.Append, useViewTransition: false, seq);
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
        string domBlockId = NoeStreamDom.BlockDomId(p.ThreadId, p.BlockId);
        var block = new MessageBlockProjection(
            domBlockId,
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
        var meta = new SeededMessageMeta(domBlockId, RunAs: p.RunAs, DeliveryState: p.DeliveryState ?? (p.IsAside ? "Aside" : null));
        string slug = p.ProjectSlug ?? string.Empty;
        NoeMessageModel model = ProjectionViewModelMapper.ToMessageModel(
            block,
            authorAccentHex: p.AuthorRole is "assistant" or "bot" ? p.AccentHex : null,
            meta: meta,
            replyHref: slug.Length > 0 ? $"/p/{Uri.EscapeDataString(slug)}/t/{Uri.EscapeDataString(p.ThreadId)}#msg-{domBlockId}" : null,
            replyFragUrl: slug.Length > 0
                ? $"/frag/p/{Uri.EscapeDataString(slug)}/pane/thread?threadId={Uri.EscapeDataString(p.ThreadId)}&anchor={Uri.EscapeDataString(domBlockId)}"
                : null);

        // A streaming row with no text yet renders an empty <div id="{domBlockId}" class="noe-msg-tail">: the delta target.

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
            ["data-seq"] = p.Seq.ToString(CultureInfo.InvariantCulture),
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

    private (string[] Names, string? Current, string? RemovedUser, string? RemovedThread) UpdateTyping(StreamEntry entry, TypingPayload p)
    {
        string? removedUser = null;
        string? removedThread = null;
        lock (_typingGate)
        {
            var key = (entry.WorkspaceId, entry.ProjectId, p.ThreadId);
            if (!_typing.TryGetValue(key, out TypingState? state))
            {
                if (_typing.Count >= MaxTypingThreads)
                {
                    var oldest = _typing.MinBy(static t => t.Value.LatestSeq).Key;
                    _typing.Remove(oldest);
                    // Never include a thread identifier from another scope in this shared frame.
                    if (oldest.Workspace == entry.WorkspaceId && oldest.Project == entry.ProjectId)
                        removedThread = oldest.Thread;
                }
                state = new TypingState();
                _typing.Add(key, state);
            }

            // A replay can arrive out of order across users, including after a stop left no active users.
            if (!state.Watermarks.TryGetValue(p.UserId, out long lastSeq) || entry.Seq > lastSeq)
            {
                state.LatestSeq = Math.Max(state.LatestSeq, entry.Seq);
                state.Watermarks[p.UserId] = entry.Seq;
                if (p.Typing && !string.IsNullOrWhiteSpace(p.DisplayName))
                {
                    state.Users[p.UserId] = p.DisplayName;
                    if (state.Users.Count > MaxTypists)
                    {
                        removedUser = state.Users.Keys.MinBy(id => state.Watermarks[id])!;
                        state.Users.Remove(removedUser);
                    }
                }
                else
                {
                    state.Users.Remove(p.UserId);
                }

                // Retain all active watermarks and only the most recent inactive ones.
                if (state.Watermarks.Count > MaxTypingWatermarks)
                {
                    var oldest = state.Watermarks.Where(u => !state.Users.ContainsKey(u.Key)).MinBy(static u => u.Value);
                    state.Watermarks.Remove(oldest.Key);
                }
            }

            return (state.Users.Values.ToArray(), state.Users.GetValueOrDefault(p.UserId), removedUser, removedThread);
        }
    }

    private async ValueTask<ReadOnlyMemory<byte>> TypingAsync(StreamEntry entry, CancellationToken ct)
    {
        TypingPayload p = Parse(entry, NoeStreamingJsonContext.Default.TypingPayload);
        var (names, current, removedUser, removedThread) = UpdateTyping(entry, p);
        byte[] signals = DatastarSseFormatter.FormatPatchSignals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteStartObject("_presence");
            if (removedThread is not null)
                w.WriteNull(removedThread);
            if (names.Length == 0)
            {
                // Deleting only the last user would leave an empty object per thread in Datastar.
                w.WriteNull(p.ThreadId);
            }
            else
            {
                w.WriteStartObject(p.ThreadId);
                w.WriteStartObject("typingBy");
                if (removedUser is not null && removedUser != p.UserId)
                    w.WriteNull(removedUser);
                w.WriteString(p.UserId, current);
                w.WriteEndObject();
                w.WriteEndObject();
            }
            w.WriteEndObject();

            w.WriteStartObject("_typing");
            if (removedThread is not null)
                w.WriteNull(removedThread);
            if (names.Length > 0)
                w.WriteString(p.ThreadId, string.Join(", ", names));
            else
                w.WriteNull(p.ThreadId);
            w.WriteEndObject();
        }), onlyIfMissing: false, entry.Seq);

        string selector = NoeStreamDom.IdSelector("typing-" + p.ThreadId);
        byte[] indicatorPatch;
        if (names.Length > 0)
        {
            var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(NoeTypingIndicator.Names)] = names,
            });
            indicatorPatch = await RenderPatchAsync<NoeTypingIndicator>(parameters, selector, PatchMode.Inner, entry.Seq, ct).ConfigureAwait(false);
        }
        else
        {
            indicatorPatch = DatastarSseFormatter.FormatPatchElements(ReadOnlySpan<byte>.Empty, selector, PatchMode.Inner, useViewTransition: false, entry.Seq);
        }

        return Concat(signals, indicatorPatch);
    }

    // ---- low-frequency, per-viewer kinds --------------------------------------------------------------------------

    private ValueTask<ReadOnlyMemory<byte>> NeedsYouAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        NoeSseViewer viewer = context.Viewer;
        string rawFilter = tabs.GetNeedsYouFilter(viewer.UserId, context.ConnectionId)
            ?? (tabs.TryGet(viewer.UserId, context.ConnectionId, out NoeTabFocus focus) ? focus.Route.Get("filter") : null)
            ?? "all";
        string filter = NoeTabRouteRegistry.NormalizeFilter(rawFilter);

        // The re-rendered drawer's filter clicks carry this tab's cid (M8), so the frame is per connection.
        return cache.GetOrRenderAsync(
            new SseFrameKey(entry.Seq, $"needs-you:{viewer.WorkspaceId.Value}:{viewer.UserId.Value}:{filter}:{context.ConnectionId}"),
            (Self: this, Entry: entry, Filter: filter, Viewer: viewer, Cid: context.ConnectionId),
            static (s, token) => s.Self.RenderNeedsYouAsync(s.Entry, s.Filter, s.Viewer, s.Cid, token),
            ct);
    }

    private async ValueTask<ReadOnlyMemory<byte>> RenderNeedsYouAsync(
        StreamEntry entry,
        string filter,
        NoeSseViewer viewer,
        string cid,
        CancellationToken token)
    {
        NeedsYouPayload payload = Parse(entry, NoeStreamingJsonContext.Default.NeedsYouPayload);
        ViewerContext viewerContext = composer.CreateViewer(viewer.WorkspaceId, viewer.UserId);
        ShellProjection shell = await composer.Reader.GetShellAsync(viewerContext.WorkspaceId, token).ConfigureAwait(false);
        int openCount = payload.OpenCount >= 0 ? payload.OpenCount : shell.OpenNeedsYouCount;

        RenderFragment drawer = await composer.QualifyNeedsYouDrawerAsync(
                composer.ComposeNeedsYouDrawer(shell, viewerContext, filter, open: false, preserveOpenState: true),
                cid,
                token)
            .ConfigureAwait(false);
        byte[] drawerPatch = await RenderFragmentPatchAsync(drawer, "#needs-you-drawer", PatchMode.Outer, entry.Seq, token).ConfigureAwait(false);

        // The drawer reuses the card id but has its own triage controls.
        byte[] inlineCardPatch = [];
        NeedsYouSummary? matched = shell.Sidebar.NeedsYou.FirstOrDefault(
            n => string.Equals(n.RequestId.Value, payload.RequestId, StringComparison.Ordinal));
        if (matched is not null)
        {
            NoeNeedsYouModel cardModel = BuildViewerNeedsYouCardModel(shell, matched, viewerContext);
            var cardParameters = ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(NoeNeedsYouCard.Model)] = cardModel,
            });
            inlineCardPatch = await RenderPatchAsync<NoeNeedsYouCard>(
                cardParameters,
                "#messages " + NoeStreamDom.IdSelector("ny-" + matched.RequestId.Value),
                PatchMode.Replace,
                entry.Seq,
                token).ConfigureAwait(false);
        }

        // Update sidebar Needs-you count badge element directly alongside reactive signals.
        byte[] countBytes = Encoding.UTF8.GetBytes(openCount.ToString(CultureInfo.InvariantCulture));
        byte[] sidebarCountPatch = DatastarSseFormatter.FormatPatchElements(
            countBytes,
            ".noe-needs-you-pill__count",
            PatchMode.Inner,
            useViewTransition: false,
            entry.Seq);

        byte[] signals = DatastarSseFormatter.FormatPatchSignals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteStartObject("_needsYou");
            w.WriteNumber("open", openCount);
            w.WriteStartObject("byProject");
            foreach (ProjectBotSummary project in shell.Sidebar.Projects)
                w.WriteNumber(project.Slug, project.OpenNeedsYouCount);
            w.WriteEndObject();
            w.WriteEndObject();
        }), onlyIfMissing: false, entry.Seq);

        return Concat(drawerPatch, inlineCardPatch, sidebarCountPatch, signals);
    }

    private NoeNeedsYouModel BuildViewerNeedsYouCardModel(ShellProjection shell, NeedsYouSummary item, ViewerContext viewer)
    {
        SeededNeedsYouMeta? meta = (composer.Reader as SeededNoeProjectionReader)?.GetNeedsYouMeta(item.RequestId);
        string? accent = shell.Sidebar.Projects
            .FirstOrDefault(p => string.Equals(p.Slug, item.ProjectSlug, StringComparison.OrdinalIgnoreCase))
            ?.AccentColor;

        NoeNeedsYouModel baseModel = ProjectionViewModelMapper.ToNeedsYouModel(item, accent, meta);
        bool isClaimedByMe = item.State == NeedsYouState.Claimed && item.ClaimedByUserId == viewer.UserId;
        bool isClaimedByOther = item.State == NeedsYouState.Claimed && item.ClaimedByUserId is not null && item.ClaimedByUserId != viewer.UserId;
        bool canViewerAct = !isClaimedByOther || viewer.Role == WorkspaceRole.Owner;
        bool isSecret = item.Kind is NeedsYouKind.Secret or NeedsYouKind.OAuth;

        string id = Uri.EscapeDataString(item.RequestId.Value);
        string? claimantLabel = meta?.ClaimantLabel ?? item.ClaimedByUserId?.Value;
        if (isClaimedByMe)
            claimantLabel = string.IsNullOrWhiteSpace(claimantLabel) ? "You" : $"{claimantLabel} (you)";

        string? answerUrl = !canViewerAct
            ? null
            : isSecret && item.State is NeedsYouState.Open or NeedsYouState.Claimed
                ? $"/cmd/secrets/request-fulfill?requestId={id}"
                : baseModel.AnswerActionUrl;

        return baseModel with
        {
            ClaimantLabel = claimantLabel,
            ClaimActionUrl = item.State == NeedsYouState.Open ? $"/cmd/needs-you/{id}/claim" : null,
            ReleaseActionUrl = item.State == NeedsYouState.Claimed && canViewerAct ? $"/cmd/needs-you/{id}/release" : null,
            AnswerActionUrl = answerUrl,
            DismissActionUrl = item.State is NeedsYouState.Open or NeedsYouState.Claimed && canViewerAct ? $"/cmd/needs-you/{id}/dismiss" : null,
            SecretInputName = isSecret ? "secretValue" : null,
            SecretHint = isSecret ? $"Provide {item.Title} (transmitted once, never rendered)" : null,
        };
    }

    private ValueTask<ReadOnlyMemory<byte>> MainForFocusedTabAsync(StreamEntry entry, NoeSseFrameContext context, CancellationToken ct)
    {
        if (!tabs.TryGet(context.Viewer.UserId, context.ConnectionId, out NoeTabFocus focus) || focus.ThreadId is not { } focused)
            return CursorFrameAsync(entry.Seq, ct);

        string? threadId = entry.ThreadId?.Value ?? (entry.Kind == NoeStreamKinds.PowVerified
            ? Parse(entry, NoeStreamingJsonContext.Default.PowVerifiedPayload).ThreadId
            : Parse(entry, NoeStreamingJsonContext.Default.CardUpsertPayload).ThreadId);

        if (!string.Equals(focused.Value, threadId, StringComparison.Ordinal))
            return CursorFrameAsync(entry.Seq, ct);

        NoeSseViewer viewer = context.Viewer;
        return cache.GetOrRenderAsync(
            new SseFrameKey(entry.Seq, $"main:{viewer.WorkspaceId.Value}:{viewer.UserId.Value}:{focus.Route.PathAndQuery}"),
            (Self: this, entry.Seq, focus.Route, Viewer: viewer),
            static (s, token) => s.Self.RenderMainForFocusedTabAsync(s.Seq, s.Route, s.Viewer, token),
            ct);
    }

    private async ValueTask<ReadOnlyMemory<byte>> RenderMainForFocusedTabAsync(
        long seq,
        NoeAppRoute route,
        NoeSseViewer viewer,
        CancellationToken token)
    {
        ViewerContext viewerContext = composer.CreateViewer(viewer.WorkspaceId, viewer.UserId);
        NoeMainModel main = await composer.ComposeMainAsync(route, viewerContext, token).ConfigureAwait(false);
        return await RenderMainPatchAsync(main, seq, refreshStream: true, token).ConfigureAwait(false);
    }

    // ---- shared helpers (also used by NoeFatMorphProvider and the /frag endpoints) ---------------------------------

    /// <summary>
    /// Renders <see cref="MainRegion"/> around <paramref name="main"/> as one <c>outer</c> patch of <c>#main</c>.
    /// With <paramref name="refreshStream"/>, the conversation island (<c>noe-stream-scroll</c>) is also updated via a
    /// targeted <c>replace</c> patch so <c>data-ignore-morph</c> remains permanently intact on the DOM element while the
    /// composer island (typed text, focus) stays untouched.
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
        byte[] mainPatch = DatastarSseFormatter.FormatPatchElements(body, "#main", PatchMode.Outer, useViewTransition: false, eventId);
        if (!refreshStream)
            return mainPatch;

        ReadOnlySpan<byte> streamIsland = ExtractStreamIsland(body);
        if (streamIsland.IsEmpty)
            return mainPatch;

        // PatchMode.Replace executes el.replaceWith(newEl), bypassing data-ignore-morph while keeping data-ignore-morph on the new element.
        byte[] streamPatch = DatastarSseFormatter.FormatPatchElements(streamIsland, "#main noe-stream-scroll", PatchMode.Replace, useViewTransition: false, eventId);
        return Concat(mainPatch, streamPatch);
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

    private static readonly byte[] StreamIslandOpenTag = "<noe-stream-scroll"u8.ToArray();
    private static readonly byte[] StreamIslandCloseTag = "</noe-stream-scroll>"u8.ToArray();

    private static ReadOnlySpan<byte> ExtractStreamIsland(ReadOnlySpan<byte> html)
    {
        int start = html.IndexOf(StreamIslandOpenTag);
        if (start < 0)
            return ReadOnlySpan<byte>.Empty;

        int closeRel = html[start..].IndexOf(StreamIslandCloseTag);
        if (closeRel < 0)
            return ReadOnlySpan<byte>.Empty;

        return html.Slice(start, closeRel + StreamIslandCloseTag.Length);
    }

    private async ValueTask<byte[]> RenderPatchAsync<TComponent>(ParameterView parameters, string? selector, PatchMode mode, long? eventId, CancellationToken ct)
        where TComponent : IComponent
    {
        using PooledHtml html = await renderer.RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        return DatastarSseFormatter.FormatPatchElements(html.Span, selector, mode, useViewTransition: false, eventId);
    }

    private ValueTask<ReadOnlyMemory<byte>> CursorFrameAsync(long seq, CancellationToken ct) =>
        cache.GetOrRenderAsync(new SseFrameKey(seq, "seq"), seq, static (s, _) =>
        {
            Span<byte> json = stackalloc byte[29];
            "{\"_seq\":"u8.CopyTo(json);
            int length = 8;
            Utf8Formatter.TryFormat(s, json[length..], out int written);
            length += written;
            json[length++] = (byte)'}';
            return ValueTask.FromResult<ReadOnlyMemory<byte>>(DatastarSseFormatter.FormatPatchSignals(
                json[..length], onlyIfMissing: false, s));
        }, ct);

    /// <summary>Unknown tabs are assumed focused (the topic subscription already filtered); known tabs must show the thread.</summary>
    private bool IsFocusedOn(UserId viewerId, string connectionId, string threadId) =>
        !tabs.TryGet(viewerId, connectionId, out NoeTabFocus focus) || (focus.ThreadId is { } focused && focused.Value == threadId);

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
