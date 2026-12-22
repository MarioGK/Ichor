using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

/// <summary>
/// The live transcript of one agent thread. The circuit's own subscription follows the Project Bot, so an open agent
/// gets a second one focused on its thread. Subscribing before loading means no reply can fall between the two.
/// </summary>
public sealed class NoeThreadFeed(
    INoeProjectionReader reader, INoeRealtimeBroker? broker, ViewerContext viewer, NoeAgent agent, ILogger logger) : IAsyncDisposable
{
    private const int PageSize = 200;

    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _stop = new();
    private NoeStreamEntry[] _entries = [];
    private Task? _loop;

    /// <summary>Raised from a background thread after every change.</summary>
    public event Action? Changed;

    public IReadOnlyList<NoeStreamEntry> Entries => Volatile.Read(ref _entries);

    public bool IsLoading { get; private set; } = true;

    public bool HasFailed { get; private set; }

    /// <summary>Whether the thread has messages older than the ones in <see cref="Entries"/>.</summary>
    public bool HasEarlier { get; private set; }

    /// <summary>Adds the page of messages before the oldest one shown.</summary>
    public async Task LoadEarlierAsync()
    {
        try
        {
            var page = await reader.GetChatPageAsync(agent.ProjectId, agent.ThreadId, Entries.Min(static e => e.Seq), PageSize, _stop.Token).ConfigureAwait(false);
            lock (_gate)
                Volatile.Write(ref _entries, [.. (page?.Blocks ?? []).OrderBy(static b => b.Seq).Select(ToEntry).Concat(_entries).DistinctBy(static e => e.EntryId)]);
            HasEarlier = page?.HasMoreHistory == true;
        }
        catch (OperationCanceledException)
        {
            return;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Loading earlier messages of thread {Thread} failed.", agent.ThreadId.Value);
        }

        Changed?.Invoke();
    }

    private static NoeStreamEntry ToEntry(MessageBlockProjection b) => new(
        b.BlockId, NoeStreamEntryKind.Message, b.CreatedAt, b.AuthorRole, b.AuthorLabel,
        LiveWorkerHandoff.TaskOnly(b.ContentMarkdown), b.IsStreaming, b.IsAside, VoiceTier: b.VoiceTier, AudioUrl: b.AudioUrl, Seq: b.Seq);

    public async Task StartAsync()
    {
        INoeRealtimeSubscription? subscription = null;
        if (broker is not null)
        {
            try
            {
                subscription = await broker.SubscribeAsync(
                    new NoeRealtimeSubscriptionFilter(viewer.WorkspaceId, viewer.UserId, agent.ProjectId, agent.ThreadId), _stop.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Live updates for thread {Thread} are unavailable.", agent.ThreadId.Value);
            }
        }

        if (subscription is not null)
            _loop = FollowAsync(subscription);
        await LoadAsync().ConfigureAwait(false);
    }

    public async Task LoadAsync()
    {
        try
        {
            var before = Entries;
            var page = await reader.GetChatPageAsync(agent.ProjectId, agent.ThreadId, limit: PageSize, ct: _stop.Token).ConfigureAwait(false);
            var loaded = (page?.Blocks ?? []).OrderBy(static b => b.Seq).Select(ToEntry).ToList();
            lock (_gate)
            {
                var (first, older) = (loaded.Min(static e => e.Seq), 0);
                var overlaps = _entries.Any(e => e.Seq >= first && loaded.Any(l => l.EntryId == e.EntryId));
                if (!overlaps || !_entries.Any(e => e.Seq < first))
                    HasEarlier = page?.HasMoreHistory == true;
                var texts = before.ToDictionary(static e => e.EntryId, static e => e.ContentMarkdown, StringComparer.Ordinal);
                foreach (var current in _entries)
                {
                    var index = loaded.FindIndex(e => e.EntryId == current.EntryId);
                    if (index < 0 && current.Seq < first && !overlaps)
                        continue; // So much arrived that keeping the older page would hide a gap.
                    if (index < 0)
                        loaded.Insert(current.Seq < first ? older++ : loaded.Count, current);
                    else if (!current.IsStreaming && loaded[index].IsStreaming)
                        loaded[index] = current;
                    else if (current.IsStreaming && loaded[index].IsStreaming)
                        loaded[index] = loaded[index] with { ContentMarkdown = NoeAppState.MergeStreamed(loaded[index].ContentMarkdown, texts.GetValueOrDefault(current.EntryId), current.ContentMarkdown) };
                }

                Volatile.Write(ref _entries, [.. loaded]);
            }

            HasFailed = false;
        }
        catch (OperationCanceledException)
        {
            return;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Loading thread {Thread} failed.", agent.ThreadId.Value);
            HasFailed = true;
        }

        IsLoading = false;
        Changed?.Invoke();
    }

    private async Task FollowAsync(INoeRealtimeSubscription subscription)
    {
        try
        {
            await using (subscription.ConfigureAwait(false))
            {
                await foreach (var evt in subscription.ReadAllAsync(_stop.Token).ConfigureAwait(false))
                {
                    try
                    {
                        if (evt.EventName == NoeRealtimeBroker.ResyncEventName)
                            await LoadAsync().ConfigureAwait(false);
                        else if (Apply(evt))
                            Changed?.Invoke();
                    }
                    catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException)
                    {
                        logger.LogDebug(ex, "Ignoring malformed thread event {Event}.", evt.EventName);
                    }
                }
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
        {
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Live updates for thread {Thread} ended.", agent.ThreadId.Value);
        }
    }

    internal bool Apply(NoeRealtimeEvent evt)
    {
        ArgumentNullException.ThrowIfNull(evt);
        if (evt.WorkspaceId != viewer.WorkspaceId || evt.ThreadId is { } thread && thread != agent.ThreadId)
            return false;
        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(evt.PayloadJson) ? "{}" : evt.PayloadJson);
        var payload = doc.RootElement;
        var id = NoeAppState.Str(payload, "blockId", "messageId", "id");
        switch (evt.EventName)
        {
            case NoeStreamKinds.TokenDelta when id is not null && NoeAppState.Str(payload, "delta", "text", "token") is { Length: > 0 } delta:
                Upsert(id, evt.CreatedAt, payload, e => e with { ContentMarkdown = e.ContentMarkdown + delta, IsStreaming = true });
                return true;
            case NoeStreamKinds.MessageCreated or NoeStreamKinds.BlockFinal when id is not null:
                var streaming = evt.EventName == NoeStreamKinds.MessageCreated
                    && payload.TryGetProperty("isStreaming", out var flag) && flag.ValueKind == JsonValueKind.True;
                Upsert(id, evt.CreatedAt, payload, e => e with
                {
                    ContentMarkdown = NoeAppState.Str(payload, "contentMarkdown", "markdown", "text") is { } text ? LiveWorkerHandoff.TaskOnly(text) : e.ContentMarkdown,
                    IsStreaming = streaming
                });
                return true;
            case NoeStreamKinds.TurnCompleted or NoeStreamKinds.TurnFailed:
                lock (_gate)
                    Volatile.Write(ref _entries, [.. _entries.Select(static e => e.IsStreaming ? e with { IsStreaming = false } : e)]);
                return true;
            default:
                return false;
        }
    }

    private void Upsert(string id, DateTimeOffset at, JsonElement payload, Func<NoeStreamEntry, NoeStreamEntry> change)
    {
        lock (_gate)
        {
            var index = Array.FindIndex(_entries, e => e.EntryId == id);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_entries.Clone();
                copy[index] = change(copy[index]);
                Volatile.Write(ref _entries, copy);
                return;
            }

            var fresh = change(new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                NoeAppState.Str(payload, "authorRole") ?? "assistant", NoeAppState.Str(payload, "authorLabel") ?? agent.Title, string.Empty));
            Volatile.Write(ref _entries, [.. _entries, fresh]);
        }
    }

    public async ValueTask DisposeAsync()
    {
        Changed = null;
        await _stop.CancelAsync().ConfigureAwait(false);
        if (_loop is { } loop)
        {
            try
            {
                await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                logger.LogDebug("The thread subscription is still shutting down.");
            }
        }

        _stop.Dispose();
    }
}
