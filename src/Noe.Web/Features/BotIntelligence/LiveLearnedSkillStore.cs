using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Reusable Project Skills (<c>app_learned_skills</c>), one per (workspace, project, slug). Content is always a valid
/// <c>SKILL.md</c>: YAML frontmatter with <c>name</c> (the slug) and <c>description</c>, followed by the Markdown body.
/// Routine-learned upserts never overwrite a skill a person wrote or edited (<c>auto_learned = 0</c>).
/// </summary>
public sealed partial class LiveLearnedSkillStore(SqliteLiveWorkspaceStore store)
{
    public const int MaxContentChars = 64 * 1024;
    public const int MaxSkillsPerProject = 200;

    private readonly BotIntelligenceSchema _schema = BotIntelligenceSchema.For(store);

    public IReadOnlyList<LearnedSkillSummary> List(WorkspaceId workspace, ProjectId project, bool enabledOnly = false)
    {
        using var db = _schema.OpenRead();
        using var snapshot = db.ReadTransaction();
        if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
            throw new BotIntelligenceException("project_not_found", 404);
        return Skills(db, "workspace_id=$0 AND project_id=$1" + (enabledOnly ? " AND enabled=1" : ""), workspace.Value, project.Value);
    }

    public LearnedSkillSummary? Get(WorkspaceId workspace, ProjectId project, string skillId)
    {
        using var db = _schema.OpenRead();
        return Skills(db, "workspace_id=$0 AND project_id=$1 AND skill_id=$2", workspace.Value, project.Value, skillId).SingleOrDefault();
    }

    public LearnedSkillSummary? GetBySlug(WorkspaceId workspace, ProjectId project, string slug)
    {
        using var db = _schema.OpenRead();
        return Skills(db, "workspace_id=$0 AND project_id=$1 AND slug=$2", workspace.Value, project.Value, slug).SingleOrDefault();
    }

    /// <summary>Creates or replaces the skill with the request's slug. A save by a person marks it user-owned.</summary>
    public LearnedSkillSummary Save(WorkspaceId workspace, ProjectId project, SaveLearnedSkillRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        return Upsert(workspace, project, request with { AutoLearned = false }, overwriteUserOwned: true).Skill!;
    }

    /// <summary>Routine upsert: skips skills owned by a person. Returns the skill and whether its content changed.</summary>
    public (LearnedSkillSummary? Skill, bool Changed) SaveLearned(WorkspaceId workspace, ProjectId project, SaveLearnedSkillRequest request) =>
        Upsert(workspace, project, request with { AutoLearned = true }, overwriteUserOwned: false);

    public bool Delete(WorkspaceId workspace, ProjectId project, string skillId)
    {
        using var db = _schema.OpenWrite();
        return db.Execute("DELETE FROM app_learned_skills WHERE workspace_id=$0 AND project_id=$1 AND skill_id=$2",
            workspace.Value, project.Value, skillId) > 0;
    }

    /// <summary>
    /// Returns <paramref name="content"/> as a SKILL.md whose frontmatter carries exactly the given name and description
    /// (other frontmatter keys are kept). A body without frontmatter gets one prepended.
    /// </summary>
    public static string ComposeSkillMarkdown(string slug, string description, string content)
    {
        string body = (content ?? "").Replace("\r\n", "\n", StringComparison.Ordinal);
        List<string> extra = [];
        if (Frontmatter().Match(body) is { Success: true } fm)
        {
            bool dropping = false;
            foreach (string line in fm.Groups["yaml"].Value.Split('\n'))
            {
                if (line.Trim().Length == 0) continue;
                if (FrontmatterKey().IsMatch(line)) { dropping = true; continue; }
                if (dropping && char.IsWhiteSpace(line[0])) continue; // continuation of a replaced key
                dropping = false;
                extra.Add(line);
            }
            body = body[fm.Length..];
        }
        StringBuilder sb = new();
        sb.Append("---\n")
          .Append("name: ").Append(slug).Append('\n')
          .Append("description: ").Append(YamlString(description)).Append('\n');
        foreach (string line in extra) sb.Append(line).Append('\n');
        sb.Append("---\n\n").Append(body.Trim()).Append('\n');
        return sb.ToString();
    }

    /// <summary>Reads <c>name</c> and <c>description</c> from SKILL.md frontmatter.</summary>
    public static (string? Name, string? Description) ReadFrontmatter(string content)
    {
        if (Frontmatter().Match((content ?? "").Replace("\r\n", "\n", StringComparison.Ordinal)) is not { Success: true } fm)
            return (null, null);
        string? name = null, description = null;
        foreach (string line in fm.Groups["yaml"].Value.Split('\n'))
        {
            int colon = line.IndexOf(':');
            if (colon <= 0) continue;
            string key = line[..colon].Trim();
            string value = Unquote(line[(colon + 1)..].Trim());
            if (key == "name") name = value;
            else if (key == "description") description = value;
        }
        return (name, description);
    }

    public static string NormalizeSlug(string? slug) => RuleIntentDetector.Slugify(slug, 64);

    // ---- internals -----------------------------------------------------------------------------------------------

    private (LearnedSkillSummary? Skill, bool Changed) Upsert(WorkspaceId workspace, ProjectId project, SaveLearnedSkillRequest request, bool overwriteUserOwned)
    {
        string slug = NormalizeSlug(string.IsNullOrWhiteSpace(request.Slug) ? request.Name : request.Slug);
        string name = (request.Name ?? "").Trim();
        if (name.Length == 0) name = slug;
        if (name.Length > 120) throw new BotIntelligenceException("invalid_skill_name");
        string description = (request.Description ?? "").Replace('\n', ' ').Replace('\r', ' ').Trim();
        if (description.Length == 0) description = "Use for " + name + ".";
        if (description.Length > 1_024) throw new BotIntelligenceException("skill_description_too_long");
        if ((request.ContentMarkdown ?? "").Length > MaxContentChars) throw new BotIntelligenceException("skill_content_too_large", 413);
        string content = ComposeSkillMarkdown(slug, description, request.ContentMarkdown ?? "");
        if (content.Length > MaxContentChars + 2_048) throw new BotIntelligenceException("skill_content_too_large", 413);

        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
            throw new BotIntelligenceException("project_not_found", 404);
        long now = store.Now;
        var existing = Skills(db, "workspace_id=$0 AND project_id=$1 AND slug=$2", workspace.Value, project.Value, slug).SingleOrDefault();
        if (existing is null)
        {
            if (db.Number("SELECT count(*) FROM app_learned_skills WHERE workspace_id=$0 AND project_id=$1", workspace.Value, project.Value) >= MaxSkillsPerProject)
                throw new BotIntelligenceException("too_many_skills", 409);
            string id = BotIntelligenceSchema.NewId("skl");
            db.Execute("""
                INSERT INTO app_learned_skills(skill_id,workspace_id,project_id,slug,name,description,content_markdown,source_routine_id,
                  auto_learned,enabled,revision,created_at_ms,updated_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$10)
                """, id, workspace.Value, project.Value, slug, name, description, content, request.SourceRoutineId,
                request.AutoLearned ? 1L : 0L, request.Enabled ? 1L : 0L, now);
            var created = Skills(db, "skill_id=$0", id).Single();
            tx.Commit();
            return (created, true);
        }
        if (!overwriteUserOwned && !existing.AutoLearned)
            return (existing, false);
        bool changed = existing.Name != name || existing.Description != description || existing.ContentMarkdown != content
            || existing.Enabled != request.Enabled || existing.AutoLearned != request.AutoLearned
            || existing.SourceRoutineId != (request.SourceRoutineId ?? existing.SourceRoutineId);
        if (!changed) return (existing, false);
        db.Execute("""
            UPDATE app_learned_skills SET name=$1, description=$2, content_markdown=$3, source_routine_id=coalesce($4,source_routine_id),
              auto_learned=$5, enabled=$6, revision=revision+1, updated_at_ms=$7
            WHERE skill_id=$0
            """, existing.SkillId, name, description, content, request.SourceRoutineId, request.AutoLearned ? 1L : 0L,
            request.Enabled ? 1L : 0L, now);
        var updated = Skills(db, "skill_id=$0", existing.SkillId).Single();
        tx.Commit();
        return (updated, true);
    }

    private static List<LearnedSkillSummary> Skills(SqliteLiveWorkspaceStore.Unit db, string where, params object?[] values) =>
        db.Query("""
            SELECT skill_id,project_id,slug,name,description,content_markdown,source_routine_id,auto_learned,enabled,revision,created_at_ms,updated_at_ms
            FROM app_learned_skills WHERE
            """ + " " + where + " ORDER BY slug", Read, values);

    private static LearnedSkillSummary Read(SqliteDataReader r) => new(
        r.GetString(0), new ProjectId(r.GetString(1)), r.GetString(2), r.GetString(3), r.GetString(4), r.GetString(5),
        r.Optional(6), r.GetInt64(7) != 0, r.GetInt64(8) != 0, r.GetInt64(9), r.Date(10), r.Date(11));

    private static string YamlString(string value)
    {
        StringBuilder sb = new("\"");
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n' or '\r' or '\t': sb.Append(' '); break;
                default:
                    if (!char.IsControl(c)) sb.Append(c);
                    break;
            }
        }
        return sb.Append('"').ToString();
    }

    private static string Unquote(string value)
    {
        if (value.Length >= 2 && value[0] == '"' && value[^1] == '"')
            return value[1..^1].Replace("\\\"", "\"", StringComparison.Ordinal).Replace("\\\\", "\\", StringComparison.Ordinal);
        if (value.Length >= 2 && value[0] == '\'' && value[^1] == '\'')
            return value[1..^1].Replace("''", "'", StringComparison.Ordinal);
        return value;
    }

    [GeneratedRegex(@"^\s*---[ \t]*\n(?<yaml>(?:.*?\n)?)---[ \t]*(?:\n|$)", RegexOptions.Singleline)]
    private static partial Regex Frontmatter();

    [GeneratedRegex(@"^(?:name|description)\s*:")]
    private static partial Regex FrontmatterKey();
}
