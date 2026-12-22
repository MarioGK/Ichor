using System.Runtime.InteropServices;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Web.Streaming;

namespace Noe.Web.Realtime;

/// <summary>Shared per-workspace event stream pump and bounded reconnect replay runner.</summary>
internal static class WorkspacePump
{
    private const string PumpConnectionId = "noe-realtime-pump";
    private const string ReplayConnectionId = "noe-realtime-replay";

    public static async Task RunAsync(NoeRealtimeBroker broker, WorkspaceFeed feed, long afterSeq, CancellationToken ct)
    {
        IEventStream events = broker.Events!;
        NoeRealtimeOptions options = broker.Options;
        var request = new StreamSubscription(feed.WorkspaceId, TopicSet.All, options.PumpBatchSize, IncludeRetentionFloorReset: true, PumpConnectionId);
        var routed = new List<RoutedEvent>(Math.Min(options.PumpBatchSize, 256));
        int maxRetainedCapacity = Math.Max(options.PumpBatchSize * 2, 512);
        long cursor = afterSeq;
        long reportedFloor = 0;

        while (!ct.IsCancellationRequested)
        {
            try
            {
                await foreach (StreamBatch batch in events.SubscribeAsync(request, cursor, ct).ConfigureAwait(false))
                {
                    if (batch.BehindRetentionFloor && batch.RetentionFloor > reportedFloor)
                    {
                        reportedFloor = batch.RetentionFloor;
                        long head = broker.CurrentHeadSequence;
                        foreach (RealtimeSubscription subscription in feed.Snapshot)
                            subscription.OnRetentionFloor(batch.RetentionFloor, head);
                    }

                    if (batch.Entries.Count == 0)
                        continue;

                    routed.Clear();
                    long last = cursor;
                    foreach (StreamEntry entry in batch.Entries)
                    {
                        if (entry.WorkspaceId != feed.WorkspaceId || entry.Seq <= last)
                            continue;
                        last = entry.Seq;
                        routed.Add(RoutedEvent.Create(ToEvent(entry), isLocal: false, Recipient(entry)));
                    }

                    if (routed.Count == 0)
                        continue;

                    cursor = last;
                    broker.ObserveHead(last);
                    RealtimeSubscription[] targets = feed.Advance(last);
                    ReadOnlySpan<RoutedEvent> span = CollectionsMarshal.AsSpan(routed);
                    foreach (RealtimeSubscription subscription in targets)
                        subscription.OfferBatch(span);

                    routed.Clear();
                    if (routed.Capacity > maxRetainedCapacity)
                        routed.Capacity = maxRetainedCapacity;
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                NoeRealtimeBroker.Log.PumpFaulted(broker.Logger, feed.WorkspaceId.Value, ex);
            }

            try
            {
                await Task.Delay(options.PollInterval, broker.Time, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    public static async Task ReplayAsync(
        NoeRealtimeBroker broker,
        RealtimeSubscription subscription,
        long fromSeq,
        long target,
        bool targetIsEntry,
        CancellationToken ct)
    {
        IEventStream events = broker.Events!;
        NoeRealtimeOptions options = broker.Options;
        TimeProvider time = broker.Time;
        var request = new StreamSubscription(subscription.WorkspaceId, TopicSet.All, options.PumpBatchSize, IncludeRetentionFloorReset: true, ReplayConnectionId);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        string? resync = null;
        long retentionFloor = 0;
        Task<bool>? pending = null;
        IAsyncEnumerator<StreamBatch>? enumerator = null;
        bool acquired = false;
        long started = time.GetTimestamp();

        try
        {
            TimeSpan acquireBudget = options.ReplayTimeout - time.GetElapsedTime(started);
            if (acquireBudget <= TimeSpan.Zero)
            {
                resync = NoeRealtimeBroker.ReasonReplayTimeout;
            }
            else
            {
                using var acquireTimeout = new CancellationTokenSource(acquireBudget, time);
                using var acquireLinked = CancellationTokenSource.CreateLinkedTokenSource(ct, acquireTimeout.Token);
                try
                {
                    await broker.ReplayGate.WaitAsync(acquireLinked.Token).ConfigureAwait(false);
                    acquired = true;
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    resync = NoeRealtimeBroker.ReasonReplayTimeout;
                }
            }

            if (acquired)
            {
                enumerator = events.SubscribeAsync(request, fromSeq, stop.Token).GetAsyncEnumerator(stop.Token);
                while (true)
                {
                    TimeSpan remaining = options.ReplayTimeout - time.GetElapsedTime(started);
                    if (remaining <= TimeSpan.Zero)
                    {
                        resync = NoeRealtimeBroker.ReasonReplayTimeout;
                        break;
                    }

                    ValueTask<bool> move = enumerator.MoveNextAsync();
                    bool has;
                    if (move.IsCompleted)
                    {
                        has = move.Result;
                    }
                    else
                    {
                        pending = move.AsTask();
                        // When the target is the seq of a delivered entry the stream will reach it exactly. Otherwise the
                        // target is the pump's start position: everything up to it was already committed when the pump
                        // started, so a stream that goes quiet for the settle window has nothing older left to give.
                        TimeSpan wait = targetIsEntry ? remaining : TimeSpan.FromTicks(Math.Min(remaining.Ticks, options.ReplaySettle.Ticks));
                        try
                        {
                            has = await pending.WaitAsync(wait, time, ct).ConfigureAwait(false);
                            pending = null;
                        }
                        catch (TimeoutException)
                        {
                            if (targetIsEntry)
                                resync = NoeRealtimeBroker.ReasonReplayTimeout;
                            break;
                        }
                    }

                    if (!has)
                        break;

                    StreamBatch batch = enumerator.Current;
                    if (batch.BehindRetentionFloor)
                    {
                        resync = NoeRealtimeBroker.ReasonRetentionFloor;
                        retentionFloor = batch.RetentionFloor;
                        break;
                    }

                    bool reached = false;
                    foreach (StreamEntry entry in batch.Entries)
                    {
                        if (entry.WorkspaceId != subscription.WorkspaceId)
                            continue;
                        if (entry.Seq > target)
                        {
                            reached = true;
                            break;
                        }

                        subscription.DeliverReplayed(RoutedEvent.Create(ToEvent(entry), isLocal: false, Recipient(entry)));
                        if (entry.Seq == target)
                        {
                            reached = true;
                            break;
                        }
                    }

                    if (reached)
                        break;
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (ObjectDisposedException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            NoeRealtimeBroker.Log.ReplayFaulted(broker.Logger, subscription.WorkspaceId.Value, ex);
            resync = NoeRealtimeBroker.ReasonReplayFailed;
        }
        finally
        {
            await stop.CancelAsync().ConfigureAwait(false);
            if (pending is not null)
            {
                try
                {
                    await pending.ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // Cancelled on purpose: the replay is over.
                }
            }

            if (enumerator is not null)
            {
                try
                {
                    await enumerator.DisposeAsync().ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // Disposal of a cancelled enumerator may surface the cancellation.
                }
            }

            if (acquired)
            {
                try
                {
                    broker.ReplayGate.Release();
                }
                catch (ObjectDisposedException)
                {
                }
            }

            subscription.FinishReplayCts();
        }

        subscription.EndReplay(resync, broker.CurrentHeadSequence, retentionFloor, target);
    }

    private static NoeRealtimeEvent ToEvent(StreamEntry entry) =>
        new(entry.Seq, entry.Kind, entry.WorkspaceId, entry.ProjectId, entry.ThreadId, entry.PayloadJson, entry.CreatedAt);

    /// <summary>The only user allowed to receive an entry published to a <c>user:</c> topic, or null for everyone.</summary>
    private static string? Recipient(StreamEntry entry) =>
        entry.Topic.Value is { } topic && topic.StartsWith(NoeTopics.UserPrefix, StringComparison.Ordinal)
            ? topic[NoeTopics.UserPrefix.Length..]
            : null;
}
