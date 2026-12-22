using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Primitives;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed partial class LiveWorkspaceMutator
{
    internal void Triage(ViewerContext viewer, ProjectId project, FindingId finding, FindingTriage status) => store.Write(db =>
    {
        db.Audit(viewer, "finding." + status.ToString().ToLowerInvariant(), finding.Value, store.Now);
        return db.Execute("""
            INSERT INTO app_diff_triages VALUES($0,$1,$2,$3,$4,$5)
            ON CONFLICT(workspace_id,project_id,finding_id) DO UPDATE SET status=excluded.status,
                updated_by=excluded.updated_by,updated_at_ms=excluded.updated_at_ms
            """, viewer.WorkspaceId.Value, project.Value, finding.Value, status.ToString().ToLowerInvariant(), viewer.UserId.Value, store.Now);
    });

    internal sealed record Saved(string Id, string Path, int Version, bool Pinned = false);

    internal Saved Document(ViewerContext actor, ProjectId project, string action, string? id, string? path, string? title,
        string? content, string? expected, bool? pinned) => store.Write(db =>
    {
        int? version = expected is null ? null : int.TryParse(expected, NumberStyles.None, CultureInfo.InvariantCulture, out int v) ? v
            : throw new LiveCommandException("invalid_version");
        string ws = actor.WorkspaceId.Value;
        string pid = project.Value;
        long now = store.Now;
        if (action is "page" or "update" or "pin")
        {
            var existing = db.Query("""
                SELECT page_id,slug,title,content,version,pinned FROM app_library_pages
                WHERE project_id=$0 AND (page_id=$1 OR slug=$1)
                """, r => new
            {
                Id = r.GetString(0),
                Slug = r.GetString(1),
                Title = r.GetString(2),
                Content = r.GetString(3),
                Version = r.GetInt32(4),
                Pinned = r.GetBoolean(5)
            }, pid, id ?? path).FirstOrDefault();
            if (action != "page" && existing is null) throw new KeyNotFoundException();
            if (action == "page" && existing is not null || version is not null && version != (existing?.Version ?? 0))
                throw new LiveCommandException("version_conflict", 409);
            title = Required(action == "pin" ? existing!.Title : title ?? existing?.Title, "title");
            string key = existing?.Slug ?? Slug(path, title);
            if (existing is null && db.Number("SELECT count(*) FROM app_library_pages WHERE project_id=$0 AND slug=$1", pid, key) > 0)
                throw new LiveCommandException("slug_taken", 409);
            string page = existing?.Id ?? Id("page");
            bool pin = pinned ?? (action == "pin" ? !existing!.Pinned : existing?.Pinned ?? false);
            int next = (existing?.Version ?? 0) + 1;
            db.Execute("""
                INSERT INTO app_library_pages VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9)
                ON CONFLICT(page_id) DO UPDATE SET title=excluded.title,content=excluded.content,pinned=excluded.pinned,
                    version=excluded.version,updated_by=excluded.updated_by,updated_at_ms=excluded.updated_at_ms
                """, page, ws, pid, key, title, action == "pin" ? existing!.Content : content ?? existing?.Content ?? "", pin, next, actor.DisplayName, now);
            db.Audit(actor, "library." + action, page, now);
            return new Saved(page, key, next, pin);
        }
        if (action is "approve" or "reject")
        {
            var proposal = db.Query("""
                SELECT path,content,expected_version FROM app_drive_proposals WHERE project_id=$0 AND id=$1 AND status='pending'
                """, r => new { Path = r.GetString(0), Content = r.GetString(1), Version = r.GetInt32(2) }, pid, id).SingleOrDefault()
                ?? throw new KeyNotFoundException();
            db.Execute("UPDATE app_drive_proposals SET status=$1 WHERE id=$0", id, action == "approve" ? "approved" : "rejected");
            db.Audit(actor, "proposal." + action, id!, now);
            if (action == "reject") return new Saved(id!, proposal.Path, proposal.Version);
            path = proposal.Path; content = proposal.Content; version = proposal.Version;
        }
        if (path is null && id is not null) path = db.Text("SELECT path FROM app_drive_docs WHERE project_id=$0 AND doc_id=$1", pid, id);
        string file = Required(path, "path", 512);
        if (file.Contains('\\') || file.Split('/').Any(s => s is "" or "." or "..")) throw new LiveCommandException("invalid_path");
        if (content is null && action != "create") throw new LiveCommandException("missing_content");
        var prior = db.Query("SELECT doc_id,title,version FROM app_drive_docs WHERE project_id=$0 AND path=$1",
            r => new { Id = r.GetString(0), Title = r.GetString(1), Version = r.GetInt32(2) }, pid, file).SingleOrDefault();
        int current = prior?.Version ?? 0;
        if (version is not null && version != current || action == "create" && prior is not null)
            throw new LiveCommandException("version_conflict", 409);
        if (action == "propose")
        {
            string proposal = Id("proposal");
            db.Execute("INSERT INTO app_drive_proposals VALUES($0,$1,$2,$3,$4,'pending')", proposal, pid, file, content, current);
            db.Audit(actor, "proposal.created", proposal, now);
            return new Saved(proposal, file, current);
        }
        string doc = prior?.Id ?? Id("doc");
        db.Execute("""
            INSERT INTO app_drive_docs VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT(doc_id) DO UPDATE SET title=excluded.title,content=excluded.content,version=excluded.version,
            updated_by=excluded.updated_by,updated_at_ms=excluded.updated_at_ms
            """, doc, ws, pid, file, title ?? prior?.Title ?? file.Split('/')[^1], content ?? "", current + 1, actor.DisplayName, now);
        db.Execute("INSERT INTO app_drive_versions VALUES($0,$1,$2,$3,$4)", doc, current + 1, content ?? "", actor.DisplayName, now);
        db.Audit(actor, "drive.saved", doc, now);
        return new Saved(doc, file, current + 1);
    });
}
