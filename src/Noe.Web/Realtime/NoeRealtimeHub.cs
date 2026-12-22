using System.Runtime.CompilerServices;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Realtime;

/// <summary>Answer of <see cref="NoeRealtimeHub.Heartbeat"/>.</summary>
/// <param name="ServerUtc">The server clock.</param>
/// <param name="HeadSequence">The newest committed stream sequence (<see cref="INoeRealtimeBroker.CurrentHeadSequence"/>).</param>
/// <param name="SubscriptionId">The connection's live stream, if one is running.</param>
/// <param name="LastSequence">The last committed sequence that stream delivered (the resume cursor).</param>
public sealed record NoeRealtimeHeartbeat(DateTimeOffset ServerUtc, long HeadSequence, string? SubscriptionId, long? LastSequence);

/// <summary>
/// Authenticated SignalR hub at <see cref="DefaultPath"/>. A connection without a viewer (see
/// <see cref="NoeCircuitContext"/>) is aborted in <see cref="OnConnectedAsync"/>. Each connection runs at most one
/// <see cref="StreamEvents"/> server-to-client stream over a broker subscription; <see cref="SetFocus"/> retargets it
/// without reconnecting, and the subscription is disposed when the stream ends or the connection drops.
/// </summary>
public sealed partial class NoeRealtimeHub(
    INoeRealtimeBroker broker,
    NoeCircuitContext circuit,
    TimeProvider timeProvider,
    IOptions<NoeRealtimeOptions> options,
    ILogger<NoeRealtimeHub>? logger = null) : Hub
{
    public const string DefaultPath = "/hubs/noe";

    public const string UnauthorizedMessage = "unauthorized";

    internal static readonly object StateKey = new();

    private readonly ILogger _logger = (ILogger?)logger ?? NullLogger.Instance;

    public override async Task OnConnectedAsync()
    {
        HttpContext? http = Context.GetHttpContext();
        ViewerContext? viewer = http is null ? null : await circuit.CaptureAsync(http, Context.ConnectionAborted).ConfigureAwait(false);
        if (viewer is null)
        {
            Log.Rejected(_logger, Context.ConnectionId);
            Context.Abort();
            throw new HubException(UnauthorizedMessage);
        }

        circuit.DetachFromScope();
        Context.Items[StateKey] = new ConnectionState(circuit);
        await base.OnConnectedAsync().ConfigureAwait(false);
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (Context.Items.TryGetValue(StateKey, out object? value) && value is ConnectionState state)
        {
            Context.Items.Remove(StateKey);
            if (state.Close() is { } subscription)
                await subscription.DisposeAsync().ConfigureAwait(false);
            state.Circuit.DisposeDetached();
        }

        await base.OnDisconnectedAsync(exception).ConfigureAwait(false);
    }

    /// <summary>Moves the connection's stream to another project / thread (both optional) without reconnecting.</summary>
    public async Task SetFocus(string? projectId, string? threadId)
    {
        ConnectionState state = RequireState();
        await RequireViewerAsync(state, Context.ConnectionAborted).ConfigureAwait(false);
        ProjectId? project = ParseProject(projectId);
        ThreadId? thread = ParseThread(threadId);
        if (state.SetFocus(project, thread, out long version) is { } subscription)
            await SyncFocusAsync(state, subscription, version, project, thread, Context.ConnectionAborted).ConfigureAwait(false);
    }

    /// <summary>Server clock and stream head, for liveness and drift checks.</summary>
    public NoeRealtimeHeartbeat Heartbeat()
    {
        ConnectionState state = RequireState();
        if (state.Circuit.IsRevoked)
            Unauthorized();
        INoeRealtimeSubscription? subscription = state.Subscription;
        return new NoeRealtimeHeartbeat(timeProvider.GetUtcNow(), broker.CurrentHeadSequence, subscription?.SubscriptionId, subscription?.LastSequence);
    }

    /// <summary>
    /// Streams the viewer's workspace events (plus thread-scoped events of the focused thread), first replaying committed
    /// events after <paramref name="fromSequence"/> when given. Starting a new stream ends the connection's previous one.
    /// </summary>
    public async IAsyncEnumerable<NoeRealtimeEvent> StreamEvents(
        long? fromSequence,
        string? projectId,
        string? threadId,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        ConnectionState state = RequireState();
        ViewerContext viewer = await RequireViewerAsync(state, cancellationToken).ConfigureAwait(false);
        ProjectId? project = ParseProject(projectId);
        ThreadId? thread = ParseThread(threadId);
        state.SetFocus(project, thread, out long focusVersion);

        INoeRealtimeSubscription subscription = await broker.SubscribeAsync(
            new NoeRealtimeSubscriptionFilter(viewer.WorkspaceId, viewer.UserId, project, thread, fromSequence),
            cancellationToken).ConfigureAwait(false);
        if (!state.TryAttach(subscription, focusVersion, out INoeRealtimeSubscription? previous, out long latestVersion, out ProjectId? latestProject, out ThreadId? latestThread))
        {
            await subscription.DisposeAsync().ConfigureAwait(false);
            yield break;
        }

        if (previous is not null)
            await previous.DisposeAsync().ConfigureAwait(false);

        if (latestVersion != focusVersion)
            await SyncFocusAsync(state, subscription, latestVersion, latestProject, latestThread, cancellationToken).ConfigureAwait(false);

        using var stream = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        HubCallerContext connection = Context;
        Task revalidation = RevalidateAsync(state, connection, options.Value.RevalidateInterval, stream);
        try
        {
            await foreach (NoeRealtimeEvent evt in subscription.ReadAllAsync(stream.Token).ConfigureAwait(false))
                yield return evt;
        }
        finally
        {
            await stream.CancelAsync().ConfigureAwait(false);
            await revalidation.ConfigureAwait(false);
            state.Detach(subscription);
            await subscription.DisposeAsync().ConfigureAwait(false);
        }
    }

    private async Task RevalidateAsync(ConnectionState state, HubCallerContext connection, TimeSpan interval, CancellationTokenSource stream)
    {
        try
        {
            using var timer = new PeriodicTimer(interval, timeProvider);
            while (await timer.WaitForNextTickAsync(stream.Token).ConfigureAwait(false))
            {
                ViewerContext? viewer;
                try
                {
                    viewer = await state.Circuit.RefreshAndValidateAsync(stream.Token).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException and not OutOfMemoryException)
                {
                    // A busy identity store says nothing about the session. Check again on the next tick.
                    Log.RevalidationFailed(_logger, connection.ConnectionId, ex);
                    continue;
                }

                if (viewer is null)
                {
                    Log.Revoked(_logger, connection.ConnectionId);
                    await stream.CancelAsync().ConfigureAwait(false);
                    connection.Abort();
                    return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // The stream ended.
        }
    }

    private static async Task SyncFocusAsync(
        ConnectionState state,
        INoeRealtimeSubscription subscription,
        long version,
        ProjectId? project,
        ThreadId? thread,
        CancellationToken ct)
    {
        long applied = version;
        ProjectId? targetProject = project;
        ThreadId? targetThread = thread;
        while (true)
        {
            await subscription.UpdateFocusAsync(targetProject, targetThread, ct).ConfigureAwait(false);
            if (!state.TryGetNewerFocus(subscription, applied, out applied, out targetProject, out targetThread))
                return;
        }
    }

    private ConnectionState RequireState()
    {
        if (Context.Items.TryGetValue(StateKey, out object? value) && value is ConnectionState state)
            return state;
        Unauthorized();
        return null!;
    }

    private async ValueTask<ViewerContext> RequireViewerAsync(ConnectionState state, CancellationToken ct)
    {
        if (state.Circuit.IsRevoked)
        {
            Context.Abort();
            Unauthorized();
        }

        if (await state.Circuit.RefreshAndValidateAsync(ct).ConfigureAwait(false) is { } viewer)
            return viewer;
        Log.Revoked(_logger, Context.ConnectionId);
        Context.Abort();
        Unauthorized();
        return null!;
    }

    [System.Diagnostics.CodeAnalysis.DoesNotReturn]
    private static void Unauthorized() => throw new HubException(UnauthorizedMessage);

    private static ProjectId? ParseProject(string? value) =>
        Primitives.ProjectId.TryParse(value, out ProjectId id) ? id : null;

    private static ThreadId? ParseThread(string? value) =>
        Primitives.ThreadId.TryParse(value, out ThreadId id) ? id : null;

    private static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Realtime hub connection {ConnectionId} rejected: no authenticated viewer.")]
        public static partial void Rejected(ILogger logger, string connectionId);

        [LoggerMessage(EventId = 2, Level = LogLevel.Information, Message = "Realtime hub connection {ConnectionId} aborted: the viewer failed revalidation.")]
        public static partial void Revoked(ILogger logger, string connectionId);

        [LoggerMessage(EventId = 20, Level = LogLevel.Warning, Message = "Session revalidation for realtime connection {ConnectionId} failed; retrying.")]
        public static partial void RevalidationFailed(ILogger logger, string connectionId, Exception exception);
    }

    /// <summary>Per-connection state kept in <see cref="HubCallerContext.Items"/> (invocations and the stream run concurrently).</summary>
    internal sealed class ConnectionState(NoeCircuitContext circuit)
    {
        private readonly Lock _lock = new();
        private INoeRealtimeSubscription? _subscription;
        private ProjectId? _focusedProject;
        private ThreadId? _focusedThread;
        private long _focusVersion;
        private bool _closed;

        public NoeCircuitContext Circuit { get; } = circuit;

        public ProjectId? FocusedProjectId
        {
            get
            {
                lock (_lock)
                    return _focusedProject;
            }
        }

        public ThreadId? FocusedThreadId
        {
            get
            {
                lock (_lock)
                    return _focusedThread;
            }
        }

        public INoeRealtimeSubscription? Subscription
        {
            get
            {
                lock (_lock)
                    return _subscription;
            }
        }

        public INoeRealtimeSubscription? SetFocus(ProjectId? project, ThreadId? thread, out long version)
        {
            lock (_lock)
            {
                _focusedProject = project;
                _focusedThread = thread;
                version = ++_focusVersion;
                return _subscription;
            }
        }

        public bool TryGetNewerFocus(
            INoeRealtimeSubscription subscription,
            long appliedVersion,
            out long latestVersion,
            out ProjectId? project,
            out ThreadId? thread)
        {
            lock (_lock)
            {
                if (_closed || !ReferenceEquals(_subscription, subscription) || _focusVersion == appliedVersion)
                {
                    latestVersion = appliedVersion;
                    project = null;
                    thread = null;
                    return false;
                }

                latestVersion = _focusVersion;
                project = _focusedProject;
                thread = _focusedThread;
                return true;
            }
        }

        /// <summary>
        /// Installs the connection's live stream; returns <see langword="false"/> if the connection is already closed.
        /// Reports the replaced subscription (if any) and the latest focus version so concurrent <see cref="SetFocus"/>
        /// calls during subscribe are never lost.
        /// </summary>
        public bool TryAttach(
            INoeRealtimeSubscription subscription,
            long expectedFocusVersion,
            out INoeRealtimeSubscription? previous,
            out long latestVersion,
            out ProjectId? latestProject,
            out ThreadId? latestThread)
        {
            lock (_lock)
            {
                if (_closed)
                {
                    previous = null;
                    latestVersion = expectedFocusVersion;
                    latestProject = null;
                    latestThread = null;
                    return false;
                }

                previous = _subscription;
                _subscription = subscription;
                latestVersion = _focusVersion;
                latestProject = _focusedProject;
                latestThread = _focusedThread;
                return true;
            }
        }

        public void Detach(INoeRealtimeSubscription subscription)
        {
            lock (_lock)
            {
                if (ReferenceEquals(_subscription, subscription))
                    _subscription = null;
            }
        }

        public INoeRealtimeSubscription? Close()
        {
            lock (_lock)
            {
                _closed = true;
                INoeRealtimeSubscription? current = _subscription;
                _subscription = null;
                return current;
            }
        }
    }
}
