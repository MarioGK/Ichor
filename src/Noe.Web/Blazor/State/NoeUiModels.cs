using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Blazor.State;

/// <summary>Which slice of <see cref="NoeAppState"/> changed, so components can skip unrelated re-renders.</summary>
public enum NoeStateArea
{
    Shell,
    Teams,
    Workboard,
    Stream,
    Soul,
    NeedsYou,
    Toast,
    Connection,
    Navigation,
    Editor,
    Palette,
    QueuedDrafts,
    /// <summary>The workspace's agents: one started, reported progress or stopped.</summary>
    Agents
}

public sealed record NoeStateChange(NoeStateArea Area, string? Detail = null);

public enum NoeStreamEntryKind
{
    Message,
    WorkerPulse,
    NeedsYou,
    SoulCapture
}

/// <summary>One row of the Smart Bot Stream: a message, an inline worker milestone pulse, a Needs You card or a
/// "Saved to Bot Soul" capture chip.</summary>
public sealed record NoeStreamEntry(
    string EntryId,
    NoeStreamEntryKind Kind,
    DateTimeOffset At,
    string AuthorRole = "bot",
    string AuthorLabel = "Project Bot",
    string ContentMarkdown = "",
    bool IsStreaming = false,
    bool IsAside = false,
    string? VoiceTier = null,
    string? AudioUrl = null,
    BotSoulRule? Rule = null,
    WorkItemSummary? WorkItem = null,
    NeedsYouSummary? NeedsYou = null,
    long? Seq = null)
{
    public bool IsUser => string.Equals(AuthorRole, "user", StringComparison.OrdinalIgnoreCase)
        || string.Equals(AuthorRole, "human", StringComparison.OrdinalIgnoreCase);
}

public sealed record NoeToastNotice(string Id, string Kind, string Title, string? Body, DateTimeOffset At, Func<Task>? Undo = null);

public enum NoeSidePaneTab
{
    Checklist,
    Code,
    Diffs,
    Workers,
    Terminal,
    Soul,
    Routines
}

/// <summary>A document opened in the Code / Drive Monaco editor ("Open in Monaco", "Edit in Monaco", New File).</summary>
public sealed record NoeEditorDocument(string Path, string Language, string Content, string? Origin = null, int?[]? SourceLines = null, int? Line = null);

public sealed record NoeRepoDraft(string Alias, string Source, string Branch = "main");

public sealed record NoeCreateProjectRequest(
    string Name,
    string Slug,
    string? AccentColor,
    IReadOnlyList<NoeRepoDraft> Repositories);

public sealed record NoeSendResult(bool Accepted, string? Error = null, AutoCaptureResult? Captures = null);

/// <summary>A composer attachment containing a text snippet, voice snippet or uploaded image.</summary>
public sealed record NoeComposerAttachment(
    string Id,
    string Name,
    string Kind,
    string? Text = null,
    string? PlaybackUrl = null,
    string? MediaType = null,
    long SizeBytes = 0,
    double? DurationSeconds = null,
    string? UploadId = null,
    string? Preview = null);

/// <summary>Browser upload receipt and small thumbnail. The original image stays in attachment storage.</summary>
public sealed record NoePastedImage(string Id, string Name, string MediaType, long SizeBytes, string Preview);

/// <summary>Normalized result of a stopped voice recording, produced by <c>noe-ui.js</c> from <c>noe-voice.js</c>.</summary>
public sealed record NoeVoiceResult(
    string Kind,
    VoiceInputTier Tier,
    string? Text,
    string? PlaybackUrl,
    string? SnippetId,
    string? MediaType,
    long SizeBytes,
    double? DurationSeconds,
    string? Error);

/// <summary>
/// Optional seam Wave 2 implements to create a Project (with its single eternal Project Bot). The Blazor UI attaches
/// the requested repositories through <c>INoeWorkboardService.AttachRepositoryAsync</c> after creation.
/// </summary>
public interface INoeProjectCreationService
{
    /// <summary>Creates the project and its bot, and attaches the requested repositories.</summary>
    Task<ProjectBotSummary?> CreateProjectAsync(ViewerContext viewer, NoeCreateProjectRequest request, CancellationToken ct = default);
}

/// <summary>Optional seam that answers Needs You requests (live authority); the seeded demo mutator is the fallback.</summary>
public interface INoeNeedsYouResponder
{
    Task<bool> AnswerAsync(ViewerContext viewer, RequestId requestId, string answer, CancellationToken ct = default);

    /// <summary>Store the value that a bot asked for. The bot never sees it.</summary>
    Task<bool> SaveSecretAsync(ViewerContext viewer, RequestId requestId, string value, CancellationToken ct = default) => Task.FromResult(false);
}

/// <param name="Problem">Why the files of the repositories are missing, when their server cannot be reached.</param>
public sealed record NoeProjectFiles(IReadOnlyList<string> Paths, string? Problem = null);

/// <summary>
/// Optional seam that lists files of a Project's attached repositories for the Code / Drive tab. Reading and writing throws
/// <see cref="Features.Projects.ProjectUnavailableException"/> while no server can be reached.
/// </summary>
public interface INoeProjectFileService
{
    Task<NoeProjectFiles> ListFilesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<string?> ReadFileAsync(ViewerContext viewer, ProjectId projectId, string path, CancellationToken ct = default);

    Task<bool> WriteFileAsync(ViewerContext viewer, ProjectId projectId, string path, string content, CancellationToken ct = default);
}

public static class NoeLanguages
{
    /// <summary>Monaco language ids offered by the editor's language switcher (C# &amp; Markdown first).</summary>
    public static readonly IReadOnlyList<(string Id, string Label)> All =
    [
        ("csharp", "C#"),
        ("markdown", "Markdown"),
        ("razor", "Razor"),
        ("json", "JSON"),
        ("yaml", "YAML"),
        ("typescript", "TypeScript"),
        ("javascript", "JavaScript"),
        ("sql", "SQL"),
        ("shell", "Shell"),
        ("dockerfile", "Dockerfile"),
        ("css", "CSS"),
        ("html", "HTML"),
        ("xml", "XML"),
        ("scss", "SCSS"),
        ("less", "Less"),
        ("python", "Python"),
        ("go", "Go"),
        ("rust", "Rust"),
        ("java", "Java"),
        ("kotlin", "Kotlin"),
        ("swift", "Swift"),
        ("dart", "Dart"),
        ("scala", "Scala"),
        ("cpp", "C / C++"),
        ("php", "PHP"),
        ("ruby", "Ruby"),
        ("lua", "Lua"),
        ("powershell", "PowerShell"),
        ("bat", "Batch"),
        ("graphql", "GraphQL"),
        ("protobuf", "Protocol Buffers"),
        ("hcl", "Terraform / HCL"),
        ("ini", "TOML / INI"),
        ("plaintext", "Plain text")
    ];

    public static string FromFenceInfo(string? info)
    {
        var lang = (info ?? string.Empty).Trim().Split(' ', 2)[0].ToLowerInvariant();
        return lang switch
        {
            "cs" or "c#" or "csharp" => "csharp",
            "md" or "markdown" => "markdown",
            "cshtml" or "razor" => "razor",
            "json" or "jsonc" => "json",
            "yml" or "yaml" => "yaml",
            "ts" or "tsx" or "typescript" => "typescript",
            "js" or "jsx" or "mjs" or "javascript" => "javascript",
            "sql" => "sql",
            "sh" or "bash" or "zsh" or "fish" or "shell" or "console" => "shell",
            "dockerfile" or "docker" => "dockerfile",
            "css" => "css",
            "html" => "html",
            "xml" or "svg" => "xml",
            "py" or "python" => "python",
            "go" or "golang" => "go",
            "rs" or "rust" => "rust",
            "java" => "java",
            "kt" or "kotlin" => "kotlin",
            "swift" => "swift",
            "dart" => "dart",
            "scala" => "scala",
            "c" or "h" or "cpp" or "c++" or "cc" or "hpp" => "cpp",
            "php" => "php",
            "rb" or "ruby" => "ruby",
            "lua" => "lua",
            "ps1" or "pwsh" or "powershell" => "powershell",
            "bat" or "cmd" => "bat",
            "graphql" or "gql" => "graphql",
            "proto" or "protobuf" => "protobuf",
            "tf" or "hcl" or "terraform" => "hcl",
            "toml" or "ini" => "ini",
            "scss" => "scss",
            "less" => "less",
            _ => "plaintext"
        };
    }

    public static string FromPath(string? path)
    {
        var name = System.IO.Path.GetFileName(path ?? string.Empty).ToLowerInvariant();
        if (name is "dockerfile" || name.StartsWith("dockerfile.", StringComparison.Ordinal))
            return "dockerfile";
        return System.IO.Path.GetExtension(name) switch
        {
            ".cs" or ".csx" => "csharp",
            ".md" or ".markdown" => "markdown",
            ".razor" or ".cshtml" => "razor",
            ".json" or ".jsonc" or ".webmanifest" => "json",
            ".yml" or ".yaml" => "yaml",
            ".ts" or ".tsx" => "typescript",
            ".js" or ".mjs" or ".cjs" or ".jsx" => "javascript",
            ".sql" => "sql",
            ".sh" or ".bash" or ".zsh" or ".fish" => "shell",
            ".css" => "css",
            ".html" or ".htm" => "html",
            ".xml" or ".svg" or ".csproj" or ".fsproj" or ".props" or ".targets" or ".slnx" or ".resx" or ".xaml" or ".axaml" => "xml",
            ".toml" or ".ini" or ".editorconfig" or ".conf" or ".env" => "ini",
            ".c" or ".h" or ".cc" or ".cpp" or ".hpp" => "cpp",
            ".ps1" or ".psm1" => "powershell",
            ".cmd" => "bat",
            ".tf" or ".tfvars" => "hcl",
            ".gql" => "graphql",
            { Length: > 1 } other => FromFenceInfo(other[1..]),
            _ => "plaintext"
        };
    }

    public static string Label(string id)
    {
        foreach (var (lid, label) in All)
        {
            if (string.Equals(lid, id, StringComparison.OrdinalIgnoreCase))
                return label;
        }

        return id;
    }
}

/// <summary>Optional seam to pin / enable Bot Soul rules in place (Wave 2). Without it, pinning re-creates the rule.</summary>
public interface INoeBotRuleEditor
{
    Task<BotSoulRule?> UpdateRuleAsync(ViewerContext viewer, ProjectId projectId, string ruleId, bool? pinned, bool? enabled, CancellationToken ct = default);
}

public static class NoeSoulTriggers
{
    /// <summary>Phrases that make a message a Bot Soul rule ("when…", "always…", PT-BR "sempre…", "quando…").</summary>
    public static readonly IReadOnlyList<string> Words = ["when", "whenever", "always", "never", "quando", "sempre", "nunca"];

    /// <summary>Returns the first trigger word that starts a sentence in <paramref name="text"/>, if any.</summary>
    public static string? Detect(string? text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return null;

        foreach (var sentence in text.Split(['.', '!', '?', '\n', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var first = sentence.Split(' ', 2)[0].TrimEnd(',', ':').ToLowerInvariant();
            if (Words.Contains(first))
                return first;
        }

        return null;
    }
}
