using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class LiveWorkspaceMutator
{
    internal sealed record QueuedDraft(string Id, string Text, bool HasAudio, int AttachmentCount);

    internal IReadOnlyList<QueuedDraft> QueuedDrafts(ViewerContext actor, ThreadId thread) =>
        actor.Role == WorkspaceRole.Viewer ? [] : store.Read(db => db.Query("""
            SELECT m.message_id,m.markdown,m.audio_url IS NOT NULL,
                (SELECT COUNT(*) FROM app_message_attachments a WHERE a.message_id=m.message_id)
            FROM app_messages m
            WHERE m.workspace_id=$0 AND m.thread_id=$1 AND m.author_id=$2 AND m.status='queued'
            ORDER BY m.seq
            """, r => new QueuedDraft(r.GetString(0), r.GetString(1), r.GetBoolean(2), r.GetInt32(3)),
            actor.WorkspaceId.Value, thread.Value, actor.UserId.Value));
    internal (string? AudioUrl, string? VoiceTier) PostedAudio(ViewerContext actor, ThreadId thread, string block) =>
        store.Read(db => db.Query("""
            SELECT audio_url,voice_tier FROM app_messages
            WHERE workspace_id=$0 AND thread_id=$1 AND author_id=$2 AND message_id=$3 AND status='complete'
            """, r => (r.Optional(0), r.Optional(1)), actor.WorkspaceId.Value, thread.Value, actor.UserId.Value, block)
            .SingleOrDefault());
}
