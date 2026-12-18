// NOE: C08b. Independent live subscriptions never take the runtime's single original event reader.
using System.Runtime.CompilerServices;
using System.Threading.Channels;
using CodeAlta.Agent;
using CodeAlta.Orchestration.Runtime;

namespace CodeAlta.Orchestration.NoeBridge;

internal sealed class NoeSessionEvents(Guid runtimeId)
{
    private readonly Lock _gate = new();
    private readonly List<(string Id, Channel<NoeSessionEvent> Channel)> _readers = [];
    private bool _closed;
    private long _position;

    internal NoeSessionCursor Cursor { get { lock (_gate) return new(runtimeId, _position); } }

    internal async IAsyncEnumerable<NoeSessionEvent> SubscribeAsync(string sessionId,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        cancellationToken.ThrowIfCancellationRequested();
        var channel = Channel.CreateBounded<NoeSessionEvent>(BoundedRuntimeEventStream<SessionRuntimeEvent>.DefaultCapacity);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_closed, this);
            if (_readers.Count >= RuntimeDisplayProjection.MaxSubscribers)
                throw new InvalidOperationException("The Noe event subscriber limit has been reached.");
            _readers.Add((sessionId, channel));
        }

        void Release()
        {
            lock (_gate) _readers.Remove((sessionId, channel));
            channel.Writer.TryComplete();
        }

        using var registration = cancellationToken.Register(Release);
        try
        {
            await foreach (var item in channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                yield return item;
            }
        }
        finally { Release(); }
    }

    // Called in publication order. Never wait for a reader or invoke user code here.
    internal void Publish(SessionRuntimeEvent item)
    {
        lock (_gate)
        {
            var cursor = new NoeSessionCursor(runtimeId, ++_position);
            NoeSessionEvent? normalized = null;
            for (var i = _readers.Count - 1; i >= 0; i--)
            {
                var (id, channel) = _readers[i];
                if (!string.Equals(id, item.SessionId, StringComparison.OrdinalIgnoreCase)) continue;
                if (channel.Writer.TryWrite(normalized ??= Normalize(cursor, item))) continue;
                channel.Writer.TryComplete(new InvalidOperationException("Noe event buffer overflow. Resynchronize the session."));
                _readers.RemoveAt(i);
            }
        }
    }

    internal void Complete(string? sessionId = null)
    {
        lock (_gate)
        {
            if (sessionId is null) _closed = true;
            for (var i = _readers.Count - 1; i >= 0; i--)
            {
                var (id, channel) = _readers[i];
                if (sessionId is not null && !string.Equals(id, sessionId, StringComparison.OrdinalIgnoreCase)) continue;
                channel.Writer.TryComplete();
                _readers.RemoveAt(i);
            }
        }
    }

    private static NoeSessionEvent Normalize(NoeSessionCursor cursor, SessionRuntimeEvent item)
    {
        var session = item.SessionId;
        var at = item.Timestamp;
        if (item is not SessionAgentEvent agent)
            return item switch
            {
                SessionLifecycleRuntimeEvent e => new(cursor, session, at, "lifecycle", e.Event.RunId, Detail: e.Event.Kind.ToString()),
                SessionHostEvent e => new(cursor, session, at, "host", Text: e.Message, Detail: e.Kind.ToString()),
                SessionQueueRuntimeEvent e => new(cursor, session, at, e.IsEnqueued ? "enqueued" : "dequeued", ItemId: e.QueueItemId),
                SessionAgentConfigurationRuntimeEvent e => new(cursor, session, at, "configuration", Detail: e.ModelId),
                SessionCatalogRuntimeEvent => new(cursor, session, at, "catalog"),
                _ => new(cursor, session, at, "runtime"),
            };

        var run = agent.Event.RunId?.Value;
        return agent.Event switch
        {
            AgentContentDeltaEvent e => new(cursor, session, at, "contentDelta", run, e.Delta, e.ContentId, e.Kind.ToString()),
            AgentContentCompletedEvent e => new(cursor, session, at, "contentCompleted", run, e.Content, e.ContentId, e.Kind.ToString()),
            AgentActivityEvent e => new(cursor, session, at, "activity", run, e.Name, e.ActivityId, $"{e.Kind}.{e.Phase}"),
            AgentSessionUpdateEvent e => new(cursor, session, at, "sessionUpdate", run, e.Message, Detail: e.Kind.ToString(), Usage: e.Usage?.LastOperation),
            AgentInteractionEvent e => new(cursor, session, at, "interaction", run, e.Message, e.InteractionId, e.Kind.ToString()),
            AgentPermissionRequest e => new(cursor, session, at, "permission", run, ItemId: e.InteractionId, Detail: e.Kind),
            AgentUserInputRequest e => new(cursor, session, at, "userInput", run, ItemId: e.InteractionId),
            AgentWorkflowEvent e => new(cursor, session, at, "workflow", run, e.Title, e.WorkflowRunId, e.Kind.ToString()),
            AgentErrorEvent e => new(cursor, session, at, "error", run, Detail: e.Failure?.Kind.ToString()),
            AgentNotesEvent e => new(cursor, session, at, "notes", run, Detail: e.Kind.ToString()),
            AgentPlanSnapshotEvent => new(cursor, session, at, "planSnapshot", run),
            AgentBackgroundTasksEvent => new(cursor, session, at, "backgroundTasks", run),
            AgentRemoteControlEvent => new(cursor, session, at, "remoteControl", run),
            AgentPromptSuggestionEvent e => new(cursor, session, at, "promptSuggestion", e.AnsweredRunId?.Value, e.Suggestion),
            AgentSystemPromptEvent => new(cursor, session, at, "systemPrompt", run),
            _ => new(cursor, session, at, "agent", run),
        };
    }
}
