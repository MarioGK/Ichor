using System.Net;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Streaming;
using Noe.Web.Voice;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

/// <summary>Per-turn choices stored with the user block. <see cref="ReasoningEffort"/> and
/// <see cref="InteractionMode"/> are lower-case allowlisted values (see <see cref="Efforts"/>, <see cref="Modes"/>);
/// null means the engine default (team model effort, build mode).</summary>
internal sealed record LiveTurnOptions(string? ProviderId = null, string? ModelId = null,
    string[]? VoiceSnippetIds = null, bool? AutoTriage = null, string? PreparedPrompt = null, string? VoiceTier = null,
    string? ReasoningEffort = null, string? InteractionMode = null)
{
    internal static readonly string[] Efforts = ["low", "medium", "high", "xhigh"];
    internal static readonly string[] Modes = ["build", "plan"];

    /// <summary>Normalizes an effort; throws <c>invalid_reasoning_effort</c> for anything outside <see cref="Efforts"/>.</summary>
    internal static string? Effort(string? value) => Allowed(value, Efforts, "invalid_reasoning_effort");

    /// <summary>Normalizes a mode; throws <c>invalid_interaction_mode</c> for anything outside <see cref="Modes"/>.</summary>
    internal static string? Mode(string? value) => Allowed(value, Modes, "invalid_interaction_mode");

    /// <summary>Allowlist check used again at admission, so a tampered row never reaches the engine.</summary>
    internal static bool IsAllowed(string? value, string[] allowed) => value is not null && Array.IndexOf(allowed, value) >= 0;

    private static string? Allowed(string? value, string[] allowed, string code)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var normalized = value.Trim().ToLowerInvariant();
        return IsAllowed(normalized, allowed) ? normalized : throw new LiveCommandException(code);
    }

    /// <summary>True when the pinned provider/model is an enabled model of the team. A catalog with no
    /// enabled models has nothing to check against (host-level providers), so it accepts.</summary>
    internal static bool IsEnabled(TeamModelCatalogSnapshot catalog, string? provider, string? model)
    {
        if (provider is null && model is null) return true;
        var enabled = catalog.EnabledModels.Where(static m => m.Enabled).ToArray();
        return enabled.Length == 0 || enabled.Any(m =>
            (provider is null || string.Equals(m.ProviderKey, provider, StringComparison.OrdinalIgnoreCase)) &&
            (model is null || string.Equals(m.ModelId, model, StringComparison.Ordinal)));
    }

    internal string[] ResolveAudio(VoiceSnippetStore? snippets, WorkspaceId workspace)
    {
        if (VoiceSnippetIds is not { Length: > 0 } ids) return [];
        var paths = new string[ids.Length];
        for (int i = 0; i < ids.Length; i++)
        {
            if (snippets is null || !snippets.TryResolvePath(workspace, ids[i], out paths[i], out _))
                throw new LiveCommandException("invalid_voice_snippet");
        }
        return paths;
    }
}

public sealed partial class LiveWorkspaceMutator
{
    private readonly SqliteLiveWorkspaceStore store;
    private readonly VoiceSnippetStore? _snippets;
    private readonly IIdentityStore? _identity;

    public LiveWorkspaceMutator(SqliteLiveWorkspaceStore store, VoiceSnippetStore? snippets = null, IIdentityStore? identity = null)
    {
        this.store = store;
        _snippets = snippets;
        _identity = identity;
        store.Write(db => db.Execute("""
            CREATE TABLE IF NOT EXISTS app_live_turns(
              message_id TEXT PRIMARY KEY REFERENCES app_messages(message_id) ON DELETE CASCADE,
              options_json TEXT, captures_json TEXT
            ) STRICT;
            CREATE TABLE IF NOT EXISTS app_live_completions(
              message_id TEXT PRIMARY KEY REFERENCES app_messages(message_id) ON DELETE CASCADE
            ) STRICT;
            """));
    }

    // Recheck membership at dispatch, including for persisted commands recovered after a restart.
    public async ValueTask<ViewerContext?> ResolveControlActorAsync(LiveControlActor actor, ThreadId thread, CancellationToken ct)
    {
        var viewer = await WorkspaceMembershipGuard.ResolveEditorAsync(_identity, actor.WorkspaceId, actor.UserId, ct);
        if (viewer is null) return null;
        var current = store.Read(db => db.Thread(thread.Value, actor.WorkspaceId));
        return current is not null && (current.Holder is null || current.Holder == actor.UserId.Value || viewer.Role == WorkspaceRole.Owner)
            ? viewer : null;
    }

    public void AuditControl(ViewerContext viewer, ThreadId thread, string action) =>
        store.Write(db =>
        {
            db.Audit(viewer, "control." + action, thread.Value, store.Now, "admitted");
            return true;
        });

    public WorkspaceId? ThreadWorkspace(ThreadId thread) =>
        store.Read(db => db.Thread(thread.Value)?.Workspace);

    public bool HasTeamProviders(WorkspaceId? workspace) => store.Read(db => db.Number("""
        SELECT EXISTS(SELECT 1 FROM app_team_subscriptions WHERE enabled=1 AND ($0 IS NULL OR workspace_id=$0))
        """, workspace?.Value) != 0);

    internal LiveThread? FailedWorker(string threadId) => store.Read(db =>
        db.Thread(threadId) is { Holder: null, Kind: not ThreadKind.Bot, Status: ThreadStatus.Failed } worker ? worker : null);

    internal LiveTurnOptions TurnOptions(Unit db, string block) =>
        db.Text("SELECT options_json FROM app_live_turns WHERE message_id=$0", block) is { } json
            ? JsonSerializer.Deserialize<LiveTurnOptions>(json)! : new();

    internal static void SaveOptions(Unit db, string block, LiveTurnOptions options) =>
        db.Execute("""
            INSERT INTO app_live_turns(message_id,options_json) VALUES($0,$1)
            ON CONFLICT(message_id) DO UPDATE SET options_json=excluded.options_json
            """, block, JsonSerializer.Serialize(options));

    internal void SaveCaptures(string block, string json) => store.Write(db => db.Execute("""
        INSERT INTO app_live_turns(message_id,captures_json) VALUES($0,$1)
        ON CONFLICT(message_id) DO UPDATE SET captures_json=excluded.captures_json
        """, block, json));


    internal (LiveThread Thread, string Outcome, int Count)? ClaimCompletion(string threadId, string messageId) =>
        store.Write<(LiveThread, string, int)?>(db =>
        {
            if (db.Thread(threadId) is not { Holder: null, Kind: ThreadKind.Bot or ThreadKind.Subagent or ThreadKind.Specialist } thread)
                return null;
            // Match LiveTranscriptRecorder's stable per-provider message key, including streamed finals.
            string block = "blk-" + Sha256Digest.Compute(threadId + "\n" + messageId).Value;
            if (db.Text("""
                SELECT markdown FROM app_messages WHERE message_id=$0 AND thread_id=$1 AND role='assistant' AND status='complete'
                """, block, threadId) is not { } outcome ||
                db.Execute("INSERT OR IGNORE INTO app_live_completions VALUES($0)", block) == 0) return null;
            int count = thread.Kind == ThreadKind.Bot ? (int)db.Number("""
                SELECT count(*) FROM app_messages WHERE thread_id=$0 AND status='complete' AND role IN ('user','assistant') AND kind!='aside'
                  AND created_at_ms > coalesce((SELECT max(created_at_ms) FROM app_audit_log
                    WHERE workspace_id=$1 AND target=$0 AND action='bot.compacted'),-1)
                """, threadId, thread.Workspace.Value) : 0;
            return (thread, outcome, count);
        });

    internal static string Id(string prefix) => prefix + "-" + Guid.CreateVersion7().ToString("N");
    internal static string Required(string? value, string field, int max = 200) =>
        value?.Trim() is { Length: > 0 } text && text.Length <= max && !text.Any(char.IsControl)
            ? text : throw new LiveCommandException("invalid_" + field);

    internal static string Slug(string? supplied, string name)
    {
        string slug = string.IsNullOrWhiteSpace(supplied)
            ? new string(name.ToLowerInvariant().Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-').ToArray()).Trim('-')
            : supplied.Trim().ToLowerInvariant();
        if (slug.Length is < 1 or > 80 || slug.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-'))
            throw new LiveCommandException("invalid_slug");
        return slug;
    }

    internal static LiveThread RequireThread(Unit db, ViewerContext actor, string threadId) =>
        db.Thread(threadId, actor.WorkspaceId) ?? throw new KeyNotFoundException();

    private static string? Receipt(Unit db, ViewerContext actor, string op, string? command, string fingerprint)
    {
        if (command is null) return null;
        var prior = db.Query("""
            SELECT fingerprint,result_id FROM app_receipts WHERE workspace_id=$0 AND user_id=$1 AND operation=$2 AND command_id=$3
            """, r => new { Hash = r.GetString(0), Id = r.GetString(1) }, actor.WorkspaceId.Value, actor.UserId.Value, op, command).SingleOrDefault();
        if (prior is not null && prior.Hash != fingerprint) throw new LiveCommandException("idempotency_key_reused", 409);
        return prior?.Id;
    }

    private static void SaveReceipt(Unit db, ViewerContext actor, string op, string? command, string fingerprint, string result)
    {
        if (command is not null)
            db.Execute("INSERT INTO app_receipts VALUES($0,$1,$2,$3,$4,$5)", actor.WorkspaceId.Value, actor.UserId.Value, op, command, fingerprint, result);
    }

    internal LiveThread CreateProject(ViewerContext actor, string? name, string? slug, string? repo, string? accent,
        string? command, string fingerprint) => store.Write(db =>
    {
        if (Receipt(db, actor, "project", command, fingerprint) is { } prior) return RequireThread(db, actor, prior);
        string title = Required(name, "name", 120);
        string key = Slug(slug, title);
        if (string.IsNullOrWhiteSpace(repo)) repo = null;
        else
        {
            if (actor.Role != WorkspaceRole.Owner) throw new LiveCommandException("owner_required_for_local_path", 403);
            if (!Path.IsPathFullyQualified(repo) || !Directory.Exists(repo)) throw new LiveCommandException("invalid_repo_path");
            repo = Path.GetFullPath(repo);
        }
        if (db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND slug=$1", actor.WorkspaceId.Value, key) is not null)
            throw new LiveCommandException("slug_taken", 409);
        string color = OnboardingCatalog.AccentSwatches.FirstOrDefault(a => a.Key == accent)?.Hex
            ?? (accent is { Length: 7 } && accent[0] == '#' && accent.Skip(1).All(char.IsAsciiHexDigit) ? accent : "#3d9cff");
        string project = Id("prj");
        db.Execute("""
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$3,$4,$5,'active',$6,$6)
            """,
            actor.WorkspaceId.Value, project, key, title, repo, color, store.Now);
        var thread = InsertThread(db, actor, project, title + " · Bot", ThreadKind.Bot);
        SaveReceipt(db, actor, "project", command, fingerprint, thread.Id.Value);
        db.Audit(actor, "project.created", project, store.Now);
        return thread;
    });

    internal LiveThread CreateThread(ViewerContext actor, string slug, string? title, string? command, string fingerprint) => store.Write(db =>
    {
        string op = "thread/" + slug;
        if (Receipt(db, actor, op, command, fingerprint) is { } prior) return RequireThread(db, actor, prior);
        string project = db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND slug=$1", actor.WorkspaceId.Value, slug)
            ?? throw new KeyNotFoundException();
        var thread = InsertThread(db, actor, project, Required(title, "title"), ThreadKind.Side);
        SaveReceipt(db, actor, op, command, fingerprint, thread.Id.Value);
        return thread;
    });

    private LiveThread InsertThread(Unit db, ViewerContext actor, string project, string title, ThreadKind kind)
    {
        string id = Id("thr");
        db.Execute("""
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$0,$3,$4,'Idle',$5,$5)
            """, id, actor.WorkspaceId.Value, project, title, kind.ToString(), store.Now);
        db.Audit(actor, "thread.created", id, store.Now);
        return RequireThread(db, actor, id);
    }

    internal sealed record Posted(LiveThread Thread, string BlockId, long Seq, string Text, bool Aside, bool Fresh, DateTimeOffset At,
        string Prompt, bool? AutoTriage, string? Captures = null);

    internal Posted Post(ViewerContext actor, string threadId, string? command, string fingerprint, string mode, string text,
        bool aside, string? promote, IReadOnlyList<NoeDemoState.Attachment> attachments, bool configured, LiveTurnOptions options) => store.Write(db =>
        Post(db, actor, threadId, command, fingerprint, mode, text, aside, promote, attachments, configured, options));

    private Posted Post(Unit db, ViewerContext actor, string threadId, string? command, string fingerprint, string mode, string text,
        bool aside, string? promote, IReadOnlyList<NoeDemoState.Attachment> attachments, bool configured, LiveTurnOptions options)
    {
        var t = RequireThread(db, actor, threadId);
        bool queue = mode is "queue" or "queued";
        string op = (queue ? "queue/" : "post/") + threadId;
        if (Receipt(db, actor, op, command, fingerprint) is { } prior)
            return db.Query("""
                SELECT seq,markdown,kind,created_at_ms,captures_json FROM app_messages LEFT JOIN app_live_turns USING(message_id)
                WHERE thread_id=$0 AND message_id=$1
                """,
                r => new Posted(t, prior, r.GetInt64(0), r.GetString(1), r.GetString(2) == "aside", false, r.Date(3), "", null, r.Optional(4)), threadId, prior).Single();
        if (!queue && t.Holder is not null && t.Holder != actor.UserId.Value && !aside)
            throw new LiveCommandException("taken_over", 409);
        if (!queue && (promote ?? command) is { } from)
        {
            var draft = db.Query("""
                SELECT message_id,markdown,kind FROM app_messages
                WHERE thread_id=$0 AND author_id=$1 AND status='queued' AND (client_command_id=$2 OR message_id=$2)
                """, r => new { Id = r.GetString(0), Text = r.GetString(1), Aside = r.GetString(2) == "aside" }, threadId, actor.UserId.Value, from).FirstOrDefault();
            if (draft is null && promote is not null) throw new LiveCommandException("not_queued", 409);
            if (draft is not null)
            {
                var saved = TurnOptions(db, draft.Id);
                options = options with
                {
                    VoiceSnippetIds = options.VoiceSnippetIds ?? saved.VoiceSnippetIds,
                    VoiceTier = options.VoiceTier ?? saved.VoiceTier,
                    ProviderId = options.ProviderId ?? saved.ProviderId,
                    ModelId = options.ModelId ?? saved.ModelId,
                    ReasoningEffort = options.ReasoningEffort ?? saved.ReasoningEffort,
                    InteractionMode = options.InteractionMode ?? saved.InteractionMode,
                    AutoTriage = options.AutoTriage ?? saved.AutoTriage
                };
                db.Execute("DELETE FROM app_live_turns WHERE message_id=$0", draft.Id);
                if (text.Length == 0) text = draft.Text;
                aside |= draft.Aside;
                if (attachments.Count == 0) attachments = db.Attachments(draft.Id);
                db.Execute("DELETE FROM app_message_attachments WHERE message_id=$0", draft.Id);
                db.Execute("UPDATE app_messages SET status='promoted',client_command_id=NULL WHERE message_id=$0", draft.Id);
            }
        }
        if (!aside) options = ApplyBotModel(db, t, options);
        var audio = options.ResolveAudio(_snippets, actor.WorkspaceId);
        if (text.Length == 0 && attachments.Count == 0 && audio.Length == 0) throw new LiveCommandException("empty_message");
        string prompt = text;
        if (!queue)
            foreach (var a in attachments) text += $"\n\nAttachment: {WebUtility.HtmlEncode(a.Name)} (sha256:{a.Digest})";
        if (db.Text("SELECT message_id FROM app_messages WHERE thread_id=$0 AND client_command_id=$1", threadId, command) is not null)
            throw new LiveCommandException("idempotency_key_reused", 409);
        string block = Id("blk");
        long now = store.Now;
        db.Execute("""
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,client_command_id,created_at_ms,updated_at_ms,audio_url,voice_tier)
            VALUES($0,$1,$2,'user',$3,$4,$5,$6,$7,$8,$9,$9,$10,$11)
            """, block, threadId, t.Workspace.Value, actor.UserId.Value, actor.DisplayName, text, aside ? "aside" : mode, queue ? "queued" : "complete", command, now,
            audio.Length > 0 ? "/api/voice/snippets/" + options.VoiceSnippetIds![0] : null,
            options.VoiceTier ?? (audio.Length > 0 ? "Model Audio" : null));
        long seq = db.Number("SELECT last_insert_rowid()");
        for (int i = 0; i < attachments.Count; i++)
        {
            var a = attachments[i];
            db.Execute("""
                INSERT INTO app_message_attachments(message_id,position,digest,name,size,content_type) VALUES($0,$1,$2,$3,$4,$5)
                """, block, i, a.Digest, a.Name, a.Size, a.ContentType);
        }
        if (options != new LiveTurnOptions()) SaveOptions(db, block, options);
        bool pending = !queue && !aside && t.Holder is null && configured;
        if (pending)
        {
            if (t.Status == ThreadStatus.Failed) DropFailedStarts(db, threadId);
            db.Execute("INSERT INTO app_pending_dispatches(message_id) VALUES($0)", block);
        }
        if (!queue)
        {
            db.Execute("""
                UPDATE app_threads SET visibility='Active',updated_at_ms=$1,status=CASE WHEN $2 THEN 'Working' ELSE status END
                WHERE thread_id=$0
                """, threadId, now, pending);
            db.Execute("UPDATE app_projects SET updated_at_ms=$1 WHERE project_id=$0", t.Project.Value, now);
        }
        SaveReceipt(db, actor, op, command, fingerprint, block);
        db.Audit(actor, queue ? "message.queued" : "message.sent", threadId, now);
        return new Posted(t, block, seq, text, aside, true, DateTimeOffset.FromUnixTimeMilliseconds(now), prompt, options.AutoTriage);
    }

    /// <summary>
    /// A failed thread keeps a message that could not start for one more try after a restart. A newer turn replaces it.
    /// Otherwise the old message would run after the new one.
    /// </summary>
    internal static void DropFailedStarts(Unit db, string thread) => db.Execute("""
        DELETE FROM app_pending_dispatches WHERE message_id IN (SELECT message_id FROM app_messages WHERE thread_id=$0)
        """, thread);

    /// <summary>
    /// A steer that its turn never read becomes a turn of its own. <see cref="LiveWorkRecoveryService"/> submits it, also
    /// after a restart. The changed kind makes sure that this happens once.
    /// </summary>
    internal bool Requeue(string threadId, string message) => store.Write(db =>
    {
        if (db.Thread(threadId) is not { Holder: null } || db.Execute("""
            UPDATE app_messages SET kind='send' WHERE message_id=$0 AND thread_id=$1 AND role='user' AND status='complete' AND kind='steer'
            """, message, threadId) == 0) return false;
        db.Execute("INSERT INTO app_pending_dispatches(message_id) VALUES($0) ON CONFLICT DO NOTHING", message);
        db.Execute("UPDATE app_threads SET status='Working',updated_at_ms=$1 WHERE thread_id=$0", threadId, store.Now);
        return true;
    });

    internal bool Discard(ViewerContext actor, string threadId, string message) => store.Write(db =>
    {
        RequireThread(db, actor, threadId);
        int changed = db.Execute("""
            UPDATE app_messages SET status='discarded',markdown='',audio_url=NULL,voice_tier=NULL,updated_at_ms=$3
            WHERE thread_id=$0 AND author_id=$1 AND (client_command_id=$2 OR message_id=$2) AND status='queued'
            """, threadId, actor.UserId.Value, message, store.Now);
        if (changed > 0)
        {
            db.Execute("""
                DELETE FROM app_message_attachments WHERE message_id IN (
                  SELECT message_id FROM app_messages WHERE thread_id=$0 AND author_id=$1 AND status='discarded'
                  AND (client_command_id=$2 OR message_id=$2))
                """, threadId, actor.UserId.Value, message);
            db.Execute("""
                DELETE FROM app_live_turns WHERE message_id IN (
                  SELECT message_id FROM app_messages WHERE thread_id=$0 AND author_id=$1 AND status='discarded'
                  AND (client_command_id=$2 OR message_id=$2))
                """, threadId, actor.UserId.Value, message);
            db.Audit(actor, "queue.discarded", threadId, store.Now);
        }
        return changed > 0;
    });

    internal List<(string Id, string Text)> ChangeThread(ViewerContext actor, string threadId, string action) => store.Write(db =>
    {
        var t = RequireThread(db, actor, threadId);
        if (t.Holder is not null && t.Holder != actor.UserId.Value && actor.Role != WorkspaceRole.Owner)
            throw new LiveCommandException("taken_over", 409);
        if (action == "settle" && t.Status == ThreadStatus.Working) throw new LiveCommandException("thread_busy", 409);
        db.Execute("""
            UPDATE app_threads SET takeover_by=CASE $1 WHEN 'takeover' THEN $2 WHEN 'handback' THEN NULL ELSE takeover_by END,
              visibility=CASE WHEN $1='settle' THEN 'Settled' ELSE visibility END,
              status=CASE WHEN $1 IN ('interrupt','cancel','takeover') THEN 'Idle' ELSE status END,updated_at_ms=$3 WHERE thread_id=$0
            """, threadId, action, actor.UserId.Value, store.Now);
        db.Audit(actor, "thread." + action, threadId, store.Now);
        if (action is "interrupt" or "cancel" or "takeover" or "settle")
        {
            LivePeerBots.StopSent(db, threadId, store.Now);
            db.Execute("""
                DELETE FROM app_worker_resumes WHERE claimed<2 AND report_id IN (SELECT message_id FROM app_messages WHERE thread_id=$0)
                """, threadId);
        }
        if (action == "takeover")
        {
            LivePeerBots.StopReceived(db, threadId, store.Now);
            LiveRoutineRuns.StopRunning(db, threadId, store.Now);
            db.Execute("""
                DELETE FROM app_pending_dispatches WHERE message_id IN (SELECT message_id FROM app_messages WHERE thread_id=$0)
                """, threadId);
            return db.Query("""
                UPDATE app_messages SET status='failed',updated_at_ms=$1 WHERE thread_id=$0 AND status='streaming'
                RETURNING message_id,markdown
                """, r => (r.GetString(0), r.GetString(1)), threadId, store.Now);
        }
        return [];
    });

    internal RequestId CreateRequest(ViewerContext actor, ProjectBotSummary project, string? thread, NeedsYouKind kind,
        string? title, string? body, bool urgent) => store.Write(db =>
    {
        if (thread is not null && RequireThread(db, actor, thread).Project != project.ProjectId) throw new KeyNotFoundException();
        var id = new RequestId(Id("req"));
        db.Execute("""
            INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,revision,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,'Open',1,$8,$8)
            """, id.Value, actor.WorkspaceId.Value, project.ProjectId.Value, thread, kind.ToString(), Required(title, "title"), body ?? "", urgent, store.Now);
        db.Audit(actor, "needs_you.created", id.Value, store.Now);
        return id;
    });

    /// <summary>
    /// Close or claim a request. The answer to a question of a bot is also a message to it, stored in the same transaction.
    /// </summary>
    /// <param name="busy">The bot has a running turn, which reads the message.</param>
    internal (NeedsYouSummary Request, Posted? Message) Resolve(ViewerContext actor, NeedsYouSummary current, string action, string? answer,
        bool busy, bool configured) => store.Write(db =>
    {
        var request = UpdateRequest(db, actor, current, action, answer);
        if (action != "answer" || current.ThreadId is not { } thread ||
            db.Text("SELECT reply_mode FROM app_needs_you WHERE id=$0", current.RequestId.Value) is not { } mode) return (request, (Posted?)null);
        var command = "answer-" + current.RequestId.Value;
        return (request, Post(db, actor, thread.Value, command, command, busy ? "steer" : "send",
            $"> {current.Title}\n\n{answer}", false, null, [], configured, new(InteractionMode: mode)));
    });

    private NeedsYouSummary UpdateRequest(Unit db, ViewerContext actor, NeedsYouSummary current, string action, string? answer)
    {
        if (current.ClaimedByUserId is { } other && other != actor.UserId && !(action == "release" && actor.Role == WorkspaceRole.Owner))
            throw new LiveCommandException("claimed_by_other", 409);
        if (action == "release" && current.State != NeedsYouState.Claimed) throw new LiveCommandException("not_claimed", 409);
        var state = action switch
        {
            "claim" => NeedsYouState.Claimed,
            "release" => NeedsYouState.Open,
            "dismiss" => NeedsYouState.Dismissed,
            _ => NeedsYouState.Answered
        };
        bool claimed = state == NeedsYouState.Claimed;
        if (db.Execute("""
            UPDATE app_needs_you SET status=$3,claimed_by=$4,claimed_by_name=$5,resolution=$6,revision=revision+1,updated_at_ms=$7
            WHERE workspace_id=$0 AND id=$1 AND revision=$2 AND status IN ('Open','Claimed')
            """, actor.WorkspaceId.Value, current.RequestId.Value, current.Revision, state.ToString(), claimed ? actor.UserId.Value : null,
            claimed ? actor.DisplayName : null, action == "approve" ? "Approved." : answer, store.Now) != 1)
            throw new LiveCommandException("stale_revision", 409);
        db.Audit(actor, "needs_you." + action, current.RequestId.Value, store.Now);
        return current with { State = state, Revision = current.Revision + 1, ClaimedByUserId = claimed ? actor.UserId : null };
    }

    internal void Set(ViewerContext actor, string key, string value) => store.Write(db =>
    {
        db.Set(actor.WorkspaceId, key, value, store.Now);
        db.Audit(actor, "settings.updated", key, store.Now);
        return true;
    });
}
