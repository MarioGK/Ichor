using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;
using Noe.Primitives;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    private void StartRealtime()
    {
        if (_disposed || Viewer is null || Svc<INoeRealtimeBroker>() is not { } broker || _realtimeLoop is not null)
            return;

        var filter = new NoeRealtimeSubscriptionFilter(Viewer.WorkspaceId, Viewer.UserId,
            FocusedProject?.ProjectId, FocusedProject?.BotThreadId);
        _realtimeCts = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        var token = _realtimeCts.Token;
        _realtimeLoop = Task.Run(() => RunRealtimeAsync(broker, filter, token));
    }

    private async Task StopRealtimeAsync()
    {
        if (_realtimeCts is not { } source || _realtimeLoop is not { } loop)
            return;

        lock (_gate)
        {
            _realtimeCts = null;
            _realtimeLoop = null;
            _subscription = null;
            IsLive = false;
        }
        await source.CancelAsync().ConfigureAwait(false);
        // RunRealtimeAsync owns disposal, including subscriptions that arrive after cancellation.
        try
        {
            await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            _logger.LogDebug("Realtime subscription is still shutting down.");
        }
        finally
        {
            source.Dispose();
        }
    }

    private async Task UpdateRealtimeFocusAsync(CancellationToken ct)
    {
        if (_disposed)
            return;

        try
        {
            await _focusGate.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            return;
        }

        try
        {
            INoeRealtimeSubscription? sub;
            ProjectBotSummary? project;
            lock (_gate)
            {
                sub = _subscription;
                project = FocusedProject;
            }
            if (sub is not null)
                await sub.UpdateFocusAsync(project?.ProjectId, project?.BotThreadId, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Realtime focus update failed.");
        }
        finally
        {
            try
            {
                _focusGate.Release();
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private async Task RunRealtimeAsync(INoeRealtimeBroker broker, NoeRealtimeSubscriptionFilter filter, CancellationToken ct)
    {
        try
        {
            var subscription = await broker.SubscribeAsync(filter, ct).ConfigureAwait(false);
            await using (subscription.ConfigureAwait(false))
            {
                lock (_gate)
                {
                    if (_realtimeCts?.Token != ct || ct.IsCancellationRequested)
                        return;
                    _subscription = subscription;
                }
                await UpdateRealtimeFocusAsync(ct).ConfigureAwait(false);
                lock (_gate)
                {
                    if (_subscription != subscription || ct.IsCancellationRequested)
                        return;
                    IsLive = true;
                }
                Notify(NoeStateArea.Connection);
                await foreach (var evt in subscription.ReadAllAsync(ct).ConfigureAwait(false))
                {
                    ct.ThrowIfCancellationRequested();
                    try
                    {
                        ApplyRealtimeEvent(evt);
                    }
                    catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException)
                    {
                        _logger.LogDebug(ex, "Ignoring malformed realtime event {Event}.", evt.EventName);
                    }
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Realtime subscription ended.");
        }
        finally
        {
            lock (_gate)
            {
                if (_realtimeCts?.Token == ct)
                {
                    _subscription = null;
                    IsLive = false;
                }
            }
            if (!_disposed && !ct.IsCancellationRequested)
                Notify(NoeStateArea.Connection);
        }
    }

    /// <summary>Applies one realtime event. Public so tests and the hub client can drive the state directly.</summary>
    public void ApplyRealtimeEvent(NoeRealtimeEvent evt)
    {
        ArgumentNullException.ThrowIfNull(evt);
        if (Viewer is not null && evt.WorkspaceId != Viewer.WorkspaceId)
            return;

        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(evt.PayloadJson) ? "{}" : evt.PayloadJson);
        var payload = doc.RootElement;
        if (evt.EventName is "thread.tree.updated" or "thread.status" or "thread.created" or "work_item.updated" or "work_item.heartbeat")
            QueueAgentReload();
        bool focused = FocusedProject is { } fp
            && (evt.ProjectId is null || evt.ProjectId == fp.ProjectId)
            && (evt.ThreadId is null || evt.ThreadId == fp.BotThreadId);

        switch (evt.EventName)
        {
            case "thread.status" when focused:
                // The composer and the activity line ask the dispatcher whether a turn runs.
                Notify(NoeStateArea.Stream);
                break;
            case "token.delta" when focused:
                ApplyTokenDelta(payload, evt.CreatedAt);
                break;
            case "message.created" or "message.completed" or NoeStreamKinds.BlockFinal when focused:
                ApplyMessage(payload, evt.CreatedAt, completed: evt.EventName is "message.completed" or NoeStreamKinds.BlockFinal);
                break;
            case NoeStreamKinds.TurnCompleted or NoeStreamKinds.TurnFailed when focused:
                ApplyTurnEnded(payload, failed: evt.EventName == NoeStreamKinds.TurnFailed);
                break;
            case NoeRealtimeBroker.ResyncEventName:
                _ = ReloadAuthoritativeStateAsync();
                break;
            case "work_item.updated" or "work_item.heartbeat":
                if (evt.ProjectId is null || evt.ProjectId == FocusedProject?.ProjectId)
                    ApplyWorkItem(payload, evt.CreatedAt, heartbeat: evt.EventName == "work_item.heartbeat");
                break;
            case "bot.soul.captured" when evt.ProjectId is null || evt.ProjectId == FocusedProject?.ProjectId:
                ApplySoulCaptured(payload, evt.CreatedAt);
                break;
            case BotIntelligenceService.UpdatedEventName when evt.ProjectId == FocusedProject?.ProjectId:
                _ = ReloadSoulAsync(_lifetime.Token);
                break;
            case "needs_you":
                ApplyNeedsYou(payload);
                break;
            case "pow.verified":
                ShowToast("success", "Proof of work verified", Str(payload, "summary", "title", "headSha"));
                break;
        }
    }

    private void ApplyTokenDelta(JsonElement payload, DateTimeOffset at)
    {
        var id = Str(payload, "blockId", "messageId", "id");
        var delta = Str(payload, "delta", "text", "token") ?? string.Empty;
        if (id is null || delta.Length == 0)
            return;

        lock (_gate)
        {
            if (_streamingIndex >= 0
                && _streamingIndex < _stream.Length
                && string.Equals(_streamingEntryId, id, StringComparison.Ordinal)
                && _streamingBuffer is not null)
            {
                _streamingBuffer.Append(delta);
                _streamingMaterialized = null;
                Volatile.Write(ref _streamView, null);
            }
            else
            {
                CommitStreamingEntryLocked();
                var index = FindEntryIndexLocked(id);
                if (index >= 0)
                {
                    var existing = _stream[index];
                    _streamingEntryId = id;
                    _streamingIndex = index;
                    _streamingTemplate = existing.IsStreaming ? existing : existing with { IsStreaming = true };
                    _streamingMaterialized = null;
                    _streamingBuffer = new StringBuilder(existing.ContentMarkdown.Length + delta.Length + 256);
                    _streamingBuffer.Append(existing.ContentMarkdown).Append(delta);
                    Volatile.Write(ref _streamView, null);
                }
                else
                {
                    var entry = new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                        Str(payload, "authorRole") ?? "bot",
                        Str(payload, "authorLabel") ?? FocusedProject?.Name ?? "Project Bot",
                        delta, IsStreaming: true);
                    var next = Trim([.. _stream, entry]);
                    _stream = next;
                    _streamingEntryId = id;
                    _streamingIndex = next.Length - 1;
                    _streamingTemplate = entry;
                    _streamingMaterialized = entry;
                    _streamingBuffer = new StringBuilder(Math.Max(256, delta.Length * 2));
                    _streamingBuffer.Append(delta);
                    Volatile.Write(ref _streamView, next);
                }
            }
        }

        Notify(NoeStateArea.Stream, id);
    }

    private void ApplyMessage(JsonElement payload, DateTimeOffset at, bool completed)
    {
        var id = Str(payload, "blockId", "messageId", "id");
        if (id is null)
            return;

        var content = Str(payload, "contentMarkdown", "markdown", "text");
        var voiceTier = Str(payload, "voiceTier");
        var audioUrl = Str(payload, "audioUrl");
        var streaming = !completed && payload.TryGetProperty("isStreaming", out var s) && s.ValueKind == JsonValueKind.True;
        if (Str(payload, "authorRole") == "tool")
        {
            BotActivity = content == "Thinking" || Str(payload, "authorLabel") is not { Length: > 0 } tool ? "Thinking" : "Using " + tool;
            Notify(NoeStateArea.Stream, id);
            return;
        }

        BotActivity = null;
        lock (_gate)
        {
            if (_streamingIndex >= 0
                && _streamingIndex < _stream.Length
                && string.Equals(_streamingEntryId, id, StringComparison.Ordinal))
            {
                var baseEntry = _streamingTemplate ?? _stream[_streamingIndex];
                if (!streaming)
                {
                    var copy = (NoeStreamEntry[])_stream.Clone();
                    copy[_streamingIndex] = baseEntry with
                    {
                        ContentMarkdown = content ?? _streamingBuffer?.ToString() ?? baseEntry.ContentMarkdown,
                        IsStreaming = false,
                        VoiceTier = voiceTier ?? baseEntry.VoiceTier,
                        AudioUrl = audioUrl ?? baseEntry.AudioUrl
                    };
                    SetStreamLocked(copy);
                }
                else
                {
                    _streamingTemplate = baseEntry with
                    {
                        IsStreaming = true,
                        VoiceTier = voiceTier ?? baseEntry.VoiceTier,
                        AudioUrl = audioUrl ?? baseEntry.AudioUrl
                    };
                    if (content is not null)
                    {
                        _streamingBuffer ??= new StringBuilder(content.Length + 256);
                        _streamingBuffer.Clear().Append(content);
                    }
                    _streamingMaterialized = null;
                    Volatile.Write(ref _streamView, null);
                }
            }
            else
            {
                CommitStreamingEntryLocked();
                var index = FindEntryIndexLocked(id);
                if (index >= 0)
                {
                    var copy = (NoeStreamEntry[])_stream.Clone();
                    copy[index] = copy[index] with
                    {
                        ContentMarkdown = content ?? copy[index].ContentMarkdown,
                        IsStreaming = streaming,
                        VoiceTier = voiceTier ?? copy[index].VoiceTier,
                        AudioUrl = audioUrl ?? copy[index].AudioUrl
                    };
                    SetStreamLocked(copy);
                }
                else
                {
                    var entry = new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                        Str(payload, "authorRole") ?? "bot",
                        Str(payload, "authorLabel") ?? FocusedProject?.Name ?? "Project Bot",
                        content ?? string.Empty, streaming,
                        payload.TryGetProperty("isAside", out var a) && a.ValueKind == JsonValueKind.True,
                        VoiceTier: voiceTier, AudioUrl: audioUrl);
                    var next = Trim([.. _stream, entry]);
                    if (streaming)
                    {
                        _stream = next;
                        _streamingEntryId = id;
                        _streamingIndex = next.Length - 1;
                        _streamingTemplate = entry;
                        _streamingMaterialized = entry;
                        _streamingBuffer = new StringBuilder(Math.Max(256, entry.ContentMarkdown.Length + 256));
                        _streamingBuffer.Append(entry.ContentMarkdown);
                        Volatile.Write(ref _streamView, next);
                    }
                    else
                    {
                        SetStreamLocked(next);
                    }
                }
            }
        }

        if (!streaming)
            TouchTranscriptCache();
        Notify(NoeStateArea.Stream, id);
    }

    private void ApplyTurnEnded(JsonElement payload, bool failed)
    {
        var blockId = Str(payload, "blockId", "messageId", "id");
        bool changed = false;
        lock (_gate)
        {
            NoeStreamEntry[]? copy = null;
            for (int i = 0; i < _stream.Length; i++)
            {
                var entry = i == _streamingIndex && _streamingTemplate is not null && _streamingBuffer is not null
                    ? _streamingMaterialized ?? (_streamingTemplate with { ContentMarkdown = _streamingBuffer.ToString(), IsStreaming = true })
                    : _stream[i];
                if (entry.Kind != NoeStreamEntryKind.Message || !entry.IsStreaming)
                    continue;
                if (entry.IsUser && (blockId is null || !string.Equals(entry.EntryId, blockId, StringComparison.Ordinal)))
                    continue;
                copy ??= (NoeStreamEntry[])_stream.Clone();
                copy[i] = entry with { IsStreaming = false };
                changed = true;
            }

            if (copy is not null)
            {
                _stream = copy;
                if (_streamingIndex >= 0 && !_stream[_streamingIndex].IsStreaming)
                    ClearStreamingStateLocked();
                Volatile.Write(ref _streamView, _streamingIndex >= 0 ? null : _stream);
            }
        }

        if (BotActivity is not null)
        {
            BotActivity = null;
            changed = true;
        }

        if (changed)
        {
            TouchTranscriptCache();
            Notify(NoeStateArea.Stream, blockId);
        }

        if (failed)
        {
            var error = Str(payload, "error", "message", "reason");
            ShowToast("error", "Bot turn failed",
                string.IsNullOrWhiteSpace(error) ? "The Project Bot could not complete that turn." : error);
        }
    }

    private async Task ReloadAuthoritativeStateAsync()
    {
        if (_disposed)
            return;

        Interlocked.Exchange(ref _resyncPending, 1);
        if (Interlocked.CompareExchange(ref _resyncInFlight, 1, 0) != 0)
            return;

        try
        {
            while (!_disposed && !_lifetime.IsCancellationRequested
                && Interlocked.Exchange(ref _resyncPending, 0) != 0)
            {
                var token = _lifetime.Token;
                var generation = Volatile.Read(ref _loadGeneration);
                await LoadShellAsync(token).ConfigureAwait(false);
                await ReloadAgentsAsync(token).ConfigureAwait(false);
                Notify(NoeStateArea.Shell);
                Notify(NoeStateArea.NeedsYou);

                ProjectBotSummary? project;
                lock (_gate)
                    project = generation == _loadGeneration ? FocusedProject : null;

                if (project is not null && generation == Volatile.Read(ref _loadGeneration))
                {
                    await Task.WhenAll(
                        LoadTranscriptAsync(project, generation, token),
                        ReloadWorkboardAsync(token),
                        ReloadSoulAsync(token)).ConfigureAwait(false);
                    if (generation == Volatile.Read(ref _loadGeneration))
                        Notify(NoeStateArea.Navigation);
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Authoritative state resync failed.");
        }
        finally
        {
            Volatile.Write(ref _resyncInFlight, 0);
            if (!_disposed && !_lifetime.IsCancellationRequested && Volatile.Read(ref _resyncPending) != 0)
                _ = ReloadAuthoritativeStateAsync();
        }
    }

    private void ApplyWorkItem(JsonElement payload, DateTimeOffset at, bool heartbeat)
    {
        var id = Str(payload, "workItemId", "id");
        var snapshot = Workboard;
        if (id is null || snapshot is null)
            return;

        var index = -1;
        for (int i = 0; i < snapshot.Items.Count; i++)
        {
            if (snapshot.Items[i].WorkItemId == id)
            {
                index = i;
                break;
            }
        }

        if (index < 0)
        {
            _ = ReloadWorkboardAsync(_lifetime.Token);
            return;
        }

        var item = snapshot.Items[index];
        var line = Str(payload, "liveStatusLine", "line", "status_line");
        var updated = item with
        {
            LiveStatusLine = line ?? item.LiveStatusLine,
            LastHeartbeatAt = heartbeat ? at : item.LastHeartbeatAt,
            UpdatedAt = at
        };

        if (!heartbeat)
        {
            if (TryParseStatus(Str(payload, "status"), out var status))
                updated = updated with { Status = status };
            if (Str(payload, "title") is { } title)
                updated = updated with { Title = title };
            // Worker activity arrives as a full item, so its heartbeat and result travel with it.
            if (payload.TryGetProperty("lastHeartbeatAt", out var beat) && beat.ValueKind == JsonValueKind.String &&
                beat.TryGetDateTimeOffset(out var beatAt))
                updated = updated with { LastHeartbeatAt = beatAt };
            if (Str(payload, "proofSummary") is { } proof)
                updated = updated with { ProofSummary = proof };
            if (payload.TryGetProperty("revision", out var rev) && rev.TryGetInt64(out var revision))
                updated = updated with { Revision = revision };
            if (ThreadId.TryParse(Str(payload, "workerThreadId"), out var worker))
                updated = updated with { WorkerThreadId = worker };

            if (updated.Status is WorkItemStatus.Done or WorkItemStatus.NeedsYou or WorkItemStatus.Failed && updated.Status != item.Status)
            {
                AppendEntry(new NoeStreamEntry("pulse-" + id + "-" + updated.Status, NoeStreamEntryKind.WorkerPulse, at, WorkItem: updated));
            }
        }

        var items = snapshot.Items.ToArray();
        items[index] = updated;
        SetWorkboard(snapshot with { Items = items });
    }

    private static bool TryParseStatus(string? value, out WorkItemStatus status)
    {
        status = default;
        return value is not null && Enum.TryParse(value.Replace("_", string.Empty, StringComparison.Ordinal)
            .Replace("-", string.Empty, StringComparison.Ordinal), ignoreCase: true, out status);
    }

    internal static string? Str(JsonElement element, params ReadOnlySpan<string> names)
    {
        if (element.ValueKind != JsonValueKind.Object)
            return null;

        foreach (var name in names)
        {
            if (element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String)
                return value.GetString();
        }

        return null;
    }

    private void AppendEntry(NoeStreamEntry entry)
    {
        lock (_gate)
        {
            CommitStreamingEntryLocked();
            var index = FindEntryIndexLocked(entry.EntryId);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[index] = entry;
                SetStreamLocked(copy);
            }
            else
            {
                SetStreamLocked(Trim([.. _stream, entry]));
            }
        }

        Notify(NoeStateArea.Stream, entry.EntryId);
    }

    private void RemoveEntry(string entryId)
    {
        lock (_gate)
        {
            CommitStreamingEntryLocked();
            SetStreamLocked([.. _stream.Where(e => e.EntryId != entryId)]);
        }

        Notify(NoeStateArea.Stream, entryId);
    }
}
