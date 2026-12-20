using System.Text;
using System.Text.RegularExpressions;

namespace Noe.Web.Blazor.Components;

/// <summary>Which composer context menu the text at the caret opens.</summary>
public enum NoeComposerTriggerKind
{
    None,
    /// <summary><c>@query</c>: project file mention.</summary>
    File,
    /// <summary><c>/query</c> at the start of the prompt: slash commands and skills.</summary>
    Slash
}

/// <summary>The trigger at the end of the composer text and where its token starts.</summary>
public readonly record struct NoeComposerTrigger(NoeComposerTriggerKind Kind, string Query, int StartIndex)
{
    public static readonly NoeComposerTrigger None = new(NoeComposerTriggerKind.None, string.Empty, -1);
}

/// <summary>A built-in slash command offered next to skills in the slash menu.</summary>
public sealed record NoeComposerSlashCommand(string Token, string Description, string Icon);

/// <summary>One slash-menu row: a built-in command (<see cref="IsSkill"/> false) or a learned project skill.</summary>
public sealed record NoeComposerSlashItem(string Insert, string Label, string Description, string Icon, bool IsSkill);

/// <summary>A prompt set aside with Stash (Mod+S) and restorable later. Scoped to one project.</summary>
public sealed record NoePromptStashEntry(string Id, string Prompt, DateTimeOffset CreatedAt);

/// <summary>
/// Pure, testable logic for the composer context menus: <c>@file</c> mentions over the project's approved file list,
/// the slash menu with skills, and the prompt stash. No IO; the component supplies the project's files and skills.
/// </summary>
public static partial class NoeComposerContext
{
    /// <summary>Most file matches shown in the mention menu.</summary>
    public const int MaxFileResults = 12;
    /// <summary>Longest query considered; longer tokens do not open a menu.</summary>
    public const int MaxQueryLength = 128;
    /// <summary>Largest file whose contents may be attached from a mention (UTF-8 bytes).</summary>
    public const int MaxAttachBytes = 256 * 1024;
    /// <summary>Most stashed prompts kept per project; the oldest drop off.</summary>
    public const int MaxStashEntries = 20;
    /// <summary>Longest prompt that can be stashed (characters).</summary>
    public const int MaxStashChars = 16_000;

    private static readonly char[] Whitespace = [' ', '\t', '\r', '\n'];

    // ------------------------------------------------------------------ trigger detection

    /// <summary>Finds the trigger at the end of <paramref name="text"/> (the caret position in the composer).</summary>
    public static NoeComposerTrigger Detect(string? text)
    {
        if (string.IsNullOrEmpty(text) || char.IsWhiteSpace(text[^1]))
            return NoeComposerTrigger.None;

        int tokenStart = text.LastIndexOfAny(Whitespace) + 1;
        string token = text[tokenStart..];
        if (token.Length == 0 || token.Length > MaxQueryLength + 1)
            return NoeComposerTrigger.None;

        if (token[0] == '@')
        {
            // "name@host" is an email, not a mention: '@' must start the token.
            return token.IndexOf('@', 1) >= 0
                ? NoeComposerTrigger.None
                : new NoeComposerTrigger(NoeComposerTriggerKind.File, token[1..], tokenStart);
        }

        // Slash menu only for the first token of the prompt, as in T3 Code.
        if (token[0] == '/' && text.AsSpan(0, tokenStart).IsWhiteSpace() && token.IndexOf('/', 1) < 0)
            return new NoeComposerTrigger(NoeComposerTriggerKind.Slash, token[1..], tokenStart);

        return NoeComposerTrigger.None;
    }

    /// <summary>Replaces the trigger token with <paramref name="insert"/> plus one trailing space.</summary>
    public static string Insert(string? text, NoeComposerTrigger trigger, string insert)
    {
        text ??= string.Empty;
        if (trigger.Kind == NoeComposerTriggerKind.None || trigger.StartIndex < 0 || trigger.StartIndex > text.Length)
        {
            if (text.Length == 0) return insert + " ";
            return char.IsWhiteSpace(text[^1]) ? string.Concat(text, insert, " ") : string.Concat(text, " ", insert, " ");
        }

        return string.Concat(text.AsSpan(0, trigger.StartIndex), insert, " ");
    }

    /// <summary>The mention token for a project path; paths with spaces are quoted.</summary>
    public static string MentionToken(string path) =>
        path.AsSpan().IndexOfAny(Whitespace) >= 0 ? $"@\"{path.Replace("\"", string.Empty, StringComparison.Ordinal)}\"" : "@" + path;

    // ------------------------------------------------------------------ secrets

    private static readonly HashSet<string> SecretFileNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".env", ".envrc", ".npmrc", ".pypirc", ".netrc", "_netrc", ".git-credentials", ".htpasswd", ".pgpass",
        "credentials", "credentials.json", "credentials.yml", "credentials.yaml", "credentials.xml",
        "secrets.json", "secrets.yml", "secrets.yaml", "secrets.toml", "secret.json",
        "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "known_hosts", "authorized_keys",
        "kubeconfig", "service-account.json", "serviceaccount.json", "settings.local.json", "auth.json", ".dockercfg"
    };

    private static readonly HashSet<string> SecretExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk", ".asc", ".gpg", ".tfvars", ".tfstate",
        ".age", ".ovpn", ".p8"
    };

    private static readonly HashSet<string> SecretDirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".config", "secrets", ".secrets"
    };

    private static readonly HashSet<string> EnvTemplateSuffixes = new(StringComparer.OrdinalIgnoreCase)
    {
        "example", "sample", "template", "dist", "defaults"
    };

    /// <summary>
    /// True when a project path names a file that commonly holds credentials (dotenv, keys, keystores, cloud and
    /// package-manager credentials). Such paths are never offered as mentions and never read for attachment.
    /// </summary>
    public static bool IsSecretPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
            return true;

        var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0)
            return true;
        for (int i = 0; i < parts.Length - 1; i++)
        {
            if (SecretDirectories.Contains(parts[i]))
                return true;
        }

        string name = parts[^1];
        if (SecretFileNames.Contains(name))
            return true;
        if (name.StartsWith("id_rsa", StringComparison.OrdinalIgnoreCase)
            || name.StartsWith("id_ed25519", StringComparison.OrdinalIgnoreCase)
            || name.StartsWith("id_ecdsa", StringComparison.OrdinalIgnoreCase))
            return true;

        // .env.local, .env.production, prod.env … but not .env.example / .env.sample.
        if (name.StartsWith(".env.", StringComparison.OrdinalIgnoreCase))
            return !EnvTemplateSuffixes.Contains(name[5..]);
        if (name.EndsWith(".env", StringComparison.OrdinalIgnoreCase))
            return true;

        if (name.Contains("secret", StringComparison.OrdinalIgnoreCase) && !IsSourceLike(name))
            return true;

        string ext = Path.GetExtension(name);
        return ext.Length > 0 && SecretExtensions.Contains(ext);
    }

    private static bool IsSourceLike(string name) => Path.GetExtension(name).ToLowerInvariant() is
        ".cs" or ".razor" or ".ts" or ".tsx" or ".js" or ".jsx" or ".go" or ".rs" or ".py" or ".java" or ".kt" or ".md" or ".css";

    [GeneratedRegex(
        @"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}|\bsk-(?:ant-|proj-)?[A-Za-z0-9_\-]{20,}|\bxox[abprs]-[A-Za-z0-9\-]{10,}|\bAIza[0-9A-Za-z_\-]{35}\b|\bglpat-[A-Za-z0-9_\-]{20,}",
        RegexOptions.CultureInvariant, matchTimeoutMilliseconds: 250)]
    private static partial Regex SecretContentPattern();

    /// <summary>True when text carries a recognizable credential (private key block or provider token).</summary>
    public static bool ContainsSecret(string? text)
    {
        if (string.IsNullOrEmpty(text))
            return false;
        try
        {
            return SecretContentPattern().IsMatch(text);
        }
        catch (RegexMatchTimeoutException)
        {
            return true;
        }
    }

    // ------------------------------------------------------------------ file search

    /// <summary>
    /// Ranks the project's approved files against a mention query: exact file name, file-name prefix, file-name
    /// substring, path substring, then in-order (fuzzy) characters. Secret-looking paths are dropped.
    /// </summary>
    public static IReadOnlyList<string> SearchFiles(IEnumerable<string> approvedFiles, string? query, int limit = MaxFileResults)
    {
        query = (query ?? string.Empty).Trim().Trim('"');
        var ranked = new List<(int Score, string Path)>();
        foreach (var path in approvedFiles)
        {
            if (string.IsNullOrEmpty(path) || IsSecretPath(path))
                continue;
            int score = Score(path, query);
            if (score >= 0)
                ranked.Add((score, path));
        }

        return ranked
            .OrderBy(static r => r.Score)
            .ThenBy(static r => r.Path.Length)
            .ThenBy(static r => r.Path, StringComparer.Ordinal)
            .Take(Math.Max(0, limit))
            .Select(static r => r.Path)
            .ToArray();
    }

    private static int Score(string path, string query)
    {
        if (query.Length == 0)
            return 5;
        int slash = path.LastIndexOf('/');
        string name = slash >= 0 ? path[(slash + 1)..] : path;
        if (name.Equals(query, StringComparison.OrdinalIgnoreCase)) return 0;
        if (name.StartsWith(query, StringComparison.OrdinalIgnoreCase)) return 1;
        if (name.Contains(query, StringComparison.OrdinalIgnoreCase)) return 2;
        if (path.StartsWith(query, StringComparison.OrdinalIgnoreCase)) return 3;
        if (path.Contains(query, StringComparison.OrdinalIgnoreCase)) return 4;
        return IsSubsequence(path, query) ? 6 : -1;
    }

    private static bool IsSubsequence(string text, string query)
    {
        int q = 0;
        for (int i = 0; i < text.Length && q < query.Length; i++)
        {
            if (char.ToLowerInvariant(text[i]) == char.ToLowerInvariant(query[q]))
                q++;
        }

        return q == query.Length;
    }

    /// <summary>Whether text read for a mention may be attached: within the byte cap, not binary, no secrets.</summary>
    public static string? AttachRefusal(string path, string? content)
    {
        if (IsSecretPath(path))
            return "This file can hold credentials, so it cannot be attached.";
        if (content is null)
            return "The file could not be read as text (missing, binary, linked or over 2 MiB).";
        if (Encoding.UTF8.GetByteCount(content) > MaxAttachBytes)
            return $"The file is over {MaxAttachBytes / 1024} KiB; mention it instead of attaching it.";
        if (ContainsSecret(content))
            return "The file looks like it contains a credential, so it was not attached.";
        return null;
    }

    // ------------------------------------------------------------------ slash menu

    /// <summary>Built-in commands then enabled skills matching the slash query. Skills insert as <c>$slug</c>.</summary>
    public static IReadOnlyList<NoeComposerSlashItem> SlashItems(
        IEnumerable<NoeComposerSlashCommand> commands,
        IEnumerable<(string Slug, string Name, string Description)> skills,
        string? query)
    {
        query = (query ?? string.Empty).Trim();
        var items = new List<NoeComposerSlashItem>();
        foreach (var command in commands)
        {
            string token = command.Token.TrimStart('/');
            if (Matches(query, token, command.Description))
                items.Add(new NoeComposerSlashItem(command.Token, command.Token, command.Description, command.Icon, false));
        }

        foreach (var (slug, name, description) in skills)
        {
            if (string.IsNullOrWhiteSpace(slug))
                continue;
            if (Matches(query, slug, name) || (query.Length > 0 && description.Contains(query, StringComparison.OrdinalIgnoreCase)))
                items.Add(new NoeComposerSlashItem("$" + slug, "/" + slug, string.IsNullOrWhiteSpace(description) ? name : description,
                    "wand-sparkles", true));
        }

        return items;
    }

    private static bool Matches(string query, string token, string label) =>
        query.Length == 0
        || token.Contains(query, StringComparison.OrdinalIgnoreCase)
        || label.Contains(query, StringComparison.OrdinalIgnoreCase);

    // ------------------------------------------------------------------ stash

    /// <summary>Why a prompt cannot be stashed, or null when it can.</summary>
    public static string? StashRefusal(string? prompt)
    {
        if (string.IsNullOrWhiteSpace(prompt))
            return "Nothing to stash.";
        if (prompt.Length > MaxStashChars)
            return $"Prompts over {MaxStashChars:N0} characters are not stashed.";
        if (ContainsSecret(prompt))
            return "This prompt looks like it contains a credential, so it was not stored in the browser.";
        return null;
    }

    /// <summary>Puts a prompt at the front of the stash (an identical prompt moves up) and keeps the cap.</summary>
    public static IReadOnlyList<NoePromptStashEntry> Push(IReadOnlyList<NoePromptStashEntry> entries, string prompt, DateTimeOffset now, string id)
    {
        var next = new List<NoePromptStashEntry>(Math.Min(entries.Count + 1, MaxStashEntries))
        {
            new(id, prompt, now)
        };
        foreach (var entry in entries)
        {
            if (next.Count >= MaxStashEntries)
                break;
            if (!string.Equals(entry.Prompt, prompt, StringComparison.Ordinal))
                next.Add(entry);
        }

        return next;
    }

    /// <summary>Drops entries that are malformed or over the caps (storage is user-editable).</summary>
    public static IReadOnlyList<NoePromptStashEntry> Sanitize(IEnumerable<NoePromptStashEntry?>? entries)
    {
        if (entries is null)
            return [];
        var seen = new HashSet<string>(StringComparer.Ordinal);
        return entries
            .Where(e => e is not null && !string.IsNullOrWhiteSpace(e.Id) && e.Id.Length <= 64
                && StashRefusal(e.Prompt) is null && seen.Add(e.Id))
            .Take(MaxStashEntries)
            .Select(e => e!)
            .ToArray();
    }

    // ------------------------------------------------------------------ icons

    private static readonly Dictionary<string, string> FileIcons = new(StringComparer.OrdinalIgnoreCase)
    {
        [".cs"] = "file-code", [".razor"] = "file-code", [".cshtml"] = "file-code", [".js"] = "file-code", [".mjs"] = "file-code",
        [".cjs"] = "file-code", [".ts"] = "file-code", [".tsx"] = "file-code", [".jsx"] = "file-code", [".py"] = "file-code",
        [".go"] = "file-code", [".rs"] = "file-code", [".java"] = "file-code", [".kt"] = "file-code", [".swift"] = "file-code",
        [".rb"] = "file-code", [".php"] = "file-code", [".c"] = "file-code", [".h"] = "file-code", [".cpp"] = "file-code",
        [".hpp"] = "file-code", [".css"] = "file-code", [".scss"] = "file-code", [".html"] = "file-code", [".sql"] = "file-code",
        [".vue"] = "file-code", [".svelte"] = "file-code", [".fs"] = "file-code", [".lua"] = "file-code",
        [".json"] = "file-json", [".jsonc"] = "file-json",
        [".md"] = "file-text", [".mdx"] = "file-text", [".txt"] = "file-text", [".rst"] = "file-text", [".adoc"] = "file-text",
        [".pdf"] = "file-text", [".log"] = "file-text",
        [".png"] = "file-image", [".jpg"] = "file-image", [".jpeg"] = "file-image", [".gif"] = "file-image",
        [".webp"] = "file-image", [".svg"] = "file-image", [".ico"] = "file-image", [".avif"] = "file-image",
        [".mp3"] = "file-audio", [".wav"] = "file-audio", [".ogg"] = "file-audio", [".webm"] = "file-audio",
        [".m4a"] = "file-audio", [".flac"] = "file-audio",
        [".zip"] = "file-archive", [".tar"] = "file-archive", [".gz"] = "file-archive", [".tgz"] = "file-archive",
        [".7z"] = "file-archive",
        [".sh"] = "file-terminal", [".bash"] = "file-terminal", [".zsh"] = "file-terminal", [".fish"] = "file-terminal",
        [".ps1"] = "file-terminal", [".bat"] = "file-terminal", [".cmd"] = "file-terminal",
        [".csv"] = "file-spreadsheet", [".tsv"] = "file-spreadsheet", [".xlsx"] = "file-spreadsheet",
        [".yml"] = "file-cog", [".yaml"] = "file-cog", [".toml"] = "file-cog", [".ini"] = "file-cog", [".xml"] = "file-cog",
        [".props"] = "file-cog", [".csproj"] = "file-cog", [".sln"] = "file-cog", [".slnx"] = "file-cog",
        [".lock"] = "file-lock",
        [".diff"] = "file-diff", [".patch"] = "file-diff"
    };

    /// <summary>
    /// The Lucide icon for a composer context item: a voice snippet, a thread, a link, a folder (trailing slash) or a
    /// file by its type. Used by attachment chips and the @file menu so one concept keeps one icon.
    /// </summary>
    public static string ContextIcon(string? name, string? kind = null)
    {
        if (string.Equals(kind, "audio", StringComparison.Ordinal))
            return "file-audio";
        if (string.Equals(kind, "thread", StringComparison.Ordinal))
            return "message-square";
        if (string.IsNullOrWhiteSpace(name))
            return "file";
        if (string.Equals(kind, "url", StringComparison.Ordinal)
            || name.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || name.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            return "link";
        if (string.Equals(kind, "folder", StringComparison.Ordinal) || name.EndsWith('/'))
            return "folder";
        int slash = name.LastIndexOf('/');
        string file = slash >= 0 ? name[(slash + 1)..] : name;
        if (file.Equals("Dockerfile", StringComparison.OrdinalIgnoreCase) || file.Equals("Makefile", StringComparison.OrdinalIgnoreCase))
            return "file-cog";
        int dot = file.LastIndexOf('.');
        return dot > 0 && FileIcons.TryGetValue(file[dot..], out var icon) ? icon : "file";
    }

    /// <summary>One-line preview of a stashed prompt.</summary>
    public static string Snippet(string prompt, int max = 90)
    {
        string flat = string.Join(' ', prompt.Split(Whitespace, StringSplitOptions.RemoveEmptyEntries));
        return flat.Length <= max ? flat : string.Concat(flat.AsSpan(0, max - 1), "…");
    }
}
