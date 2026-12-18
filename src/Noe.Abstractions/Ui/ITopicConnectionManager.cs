using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

public interface ITopicConnectionManager
{
    TopicConnectionState Register(string connectionId, WorkspaceId workspaceId, UserId userId, TopicSet initialTopics, long initialCursorSeq);
    bool Unregister(string connectionId);
    bool UpdateFocus(string connectionId, ProjectId? projectId, ThreadId? threadId, TopicSet topics);
    bool AdvanceCursor(string connectionId, long cursorSeq);
    TopicConnectionState? Get(string connectionId);
    IReadOnlyList<TopicConnectionState> GetByWorkspace(WorkspaceId workspaceId);
    bool HasThreadFocus(ThreadId threadId);
    IReadOnlyList<PresenceMember> GetPresence(WorkspaceId workspaceId, ProjectId? projectId = null);
}
