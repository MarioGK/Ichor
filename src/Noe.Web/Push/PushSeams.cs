using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;

namespace Noe.Web.Push;

/// <summary>
/// Checks whether a user currently has an active visible SSE tab to suppress redundant immediate pushes.
/// </summary>
public interface IActiveViewerChecker
{
    bool HasActiveVisibleTab(UserId userId);
}

public sealed class NoActiveViewerChecker : IActiveViewerChecker
{
    public static NoActiveViewerChecker Instance { get; } = new();

    private NoActiveViewerChecker() { }

    public bool HasActiveVisibleTab(UserId userId) => false;
}

/// <summary>
/// <see cref="IActiveViewerChecker"/> backed by <see cref="ITopicConnectionManager"/>.
/// Checks both <c>user:{id}</c> topic focus (when backed by <see cref="TopicConnectionManager"/>)
/// and workspace presence (<see cref="PresenceState.Online"/> / <see cref="PresenceState.Typing"/>).
/// </summary>
public sealed class TopicConnectionActiveViewerChecker : IActiveViewerChecker
{
    private readonly ITopicConnectionManager _connections;
    private readonly TimeProvider _timeProvider;
    private readonly IReadOnlyList<WorkspaceId> _workspaces;
    private readonly TimeSpan _activeWindow;

    public TopicConnectionActiveViewerChecker(
        ITopicConnectionManager connections,
        TimeProvider? timeProvider = null,
        IReadOnlyCollection<WorkspaceId>? workspaces = null,
        TimeSpan? activeWindow = null)
    {
        ArgumentNullException.ThrowIfNull(connections);
        _connections = connections;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _workspaces = workspaces is { Count: > 0 } ? workspaces.ToArray() : Array.Empty<WorkspaceId>();
        _activeWindow = activeWindow ?? TimeSpan.FromMinutes(3);
    }

    public bool HasActiveVisibleTab(UserId userId)
    {
        if (string.IsNullOrWhiteSpace(userId.Value))
        {
            return false;
        }

        if (_connections is TopicConnectionManager concrete
            && concrete.HasFocus(new TopicKey($"user:{userId.Value}")))
        {
            return true;
        }

        if (_workspaces.Count == 0)
        {
            return false;
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        foreach (WorkspaceId workspaceId in _workspaces)
        {
            IReadOnlyList<PresenceMember> presence = _connections.GetPresence(workspaceId);
            foreach (PresenceMember member in presence)
            {
                if (member.UserId == userId
                    && member.State is PresenceState.Online or PresenceState.Typing
                    && now - member.LastSeenAt <= _activeWindow)
                {
                    return true;
                }
            }
        }

        return false;
    }
}

/// <summary>
/// Checks whether a <c>Needs you</c> request is still open/unanswered before sending a delayed escalation push.
/// </summary>
public interface INeedsYouStatusChecker
{
    ValueTask<bool> IsStillOpenAsync(RequestId requestId, CancellationToken ct = default);
}

public sealed class AlwaysOpenNeedsYouStatusChecker : INeedsYouStatusChecker
{
    public static AlwaysOpenNeedsYouStatusChecker Instance { get; } = new();

    private AlwaysOpenNeedsYouStatusChecker() { }

    public ValueTask<bool> IsStillOpenAsync(RequestId requestId, CancellationToken ct = default) =>
        ValueTask.FromResult(true);
}
