using System.Collections.Frozen;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Policy.Engine;
using Noe.Identity.Shares;
using XenoAtom.Glob;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>
/// Authority for one run. <see cref="RequireWriteAsync"/> runs before every mutation: chat runs re-check the
/// admitted owner epoch, branch runs renew the fenced worktree mutation lease. Throw to refuse the write.
/// </summary>
public sealed record NoeToolAuthority(
    string Root,
    bool AllowWrites,
    Func<CancellationToken, Task> RequireWriteAsync,
    IReadOnlyCollection<string> Secrets,
    IReadOnlyList<string>? WriteScope = null,
    LiveBotDelegation? Delegation = null,
    NoeToolContext? ToolContext = null,
    string? BotRoot = null)
{
    internal BotAutoDeploy? Deployment { get; init; }

    /// <summary>The thread this run belongs to. Placement keeps its file tools on one server.</summary>
    public Primitives.ThreadId? Thread { get; init; }

    /// <summary>The workspace whose servers may run this run's file tools.</summary>
    public Primitives.WorkspaceId? Workspace { get; init; }

    /// <summary>The server that holds the repository of a project that publishes itself.</summary>
    internal Servers.ServerRepository? Remote { get; init; }

    /// <summary>Runs commands on the servers. Null when this run has no shell.</summary>
    internal Servers.ServerShell? Shell { get; init; }

    public static NoeToolAuthority ReadOnly(string root) =>
        new(root, false, static _ => Task.CompletedTask, []);
}

/// <param name="Note">One line about the outcome for the people who watch the thread.</param>
public sealed record NoeToolResult(string Content, bool IsError, string? Note = null);

/// <summary>Runs a project file tool somewhere else and stores what it wrote.</summary>
public interface IProjectFileRunner
{
    Task<NoeToolResult> RunAsync(NoeToolAuthority authority, string name, JsonElement arguments, string path, CancellationToken ct);
}

/// <summary>
/// The native tool set. Every path resolves inside the run root, symlinks and traversal are refused,
/// writes pass the protected-path policy and the run's authority fence, and output is size capped and
/// redacted before the model or transcript sees it. Shell commands run on a connected server through
/// <see cref="NoeToolAuthority.Shell"/>, with all rights of the account there, so none of these limits holds for them.
/// </summary>
/// <remarks>
/// With <paramref name="servers"/> the project file tools run on a connected server and only the result is stored here.
/// Bot plans and notes are the coordinator's own records, so <c>@bot/</c> paths stay local.
/// </remarks>
public sealed class NoeAgentTools(ISecretRedactor redactor, NoeToolCatalog? catalog = null, IProjectFileRunner? servers = null)
{
    public const int MaxReadBytes = 256 * 1024;
    public const int MaxWriteBytes = 1024 * 1024;
    public const int MaxListEntries = 500;
    public const int MaxSearchMatches = 200;
    public const int MaxOutputChars = 64 * 1024;
    private static readonly TimeSpan MaxSearchTime = TimeSpan.FromSeconds(20);
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
    internal static readonly FrozenSet<string> SkippedDirectories =
        new[] { ".git", "node_modules", "bin", "obj", "artifacts", ".vs" }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    public static IReadOnlyList<NoeToolSpec> Specs { get; } =
    [
        Spec("read_file", "Read a UTF-8 text file in the working directory. Returns numbered lines.",
            """{"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"integer","minimum":1},"limit":{"type":"integer","minimum":1}},"required":["path"]}"""),
        Spec("list_files", "List files and folders under a directory of the working directory (recursive, bounded).",
            """{"type":"object","properties":{"path":{"type":"string"},"recursive":{"type":"boolean"}}}"""),
        Spec("search", "Search text files under a directory with a .NET regular expression. Returns path:line: text.",
            """{"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"}},"required":["pattern"]}"""),
        Spec("write_file", "Create or overwrite a UTF-8 text file in the working directory.",
            """{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}"""),
        Spec("edit_file", "Replace exactly one occurrence of old_text with new_text in a file. Use edits for several replacements in the same file: they apply in order, all or none.",
            """{"type":"object","properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"edits":{"type":"array","maxItems":50,"items":{"type":"object","properties":{"old_text":{"type":"string"},"new_text":{"type":"string"}},"required":["old_text","new_text"]}}},"required":["path"]}"""),
        Spec("delete_file", "Delete one file in the working directory.",
            """{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}"""),
    ];

    public static IReadOnlyList<NoeToolSpec> ReadOnlySpecs { get; } =
        Specs.Where(s => s.Name is "read_file" or "list_files" or "search").ToArray();

    private static IReadOnlyList<NoeToolSpec> CatalogSpecs { get; } =
    [
        Spec("search_tool", "Find Noe operations by name or purpose. Your other tools, such as the file tools, are not listed there: call them directly.",
            """{"type":"object","properties":{"query":{"type":"string"},"cursor":{"type":"string"},"limit":{"type":"integer"}},"additionalProperties":false}"""),
        Spec("explain_tool", "Describe a Noe operation and show its argument schema.",
            """{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}"""),
        Spec("execute_tool", "Run a Noe operation within the current workspace and thread.",
            """{"type":"object","properties":{"name":{"type":"string"},"arguments":{"type":"object"}},"required":["name","arguments"],"additionalProperties":false}"""),
    ];

    private static NoeToolSpec RepositoryStatusSpec { get; } =
        Spec("repo_status", "Show unpublished edits, CI results with their errors, and the deployment of a commit. Reads the commit your files are based on unless revision names another. With wait, returns when CI and the deployment have finished.",
            """{"type":"object","properties":{"revision":{"type":"string"},"diff":{"type":"boolean"},"wait":{"type":"boolean"}},"additionalProperties":false}""");

    private static NoeToolSpec RepositoryPublishSpec { get; } =
        Spec("repo_publish", "Commit all edits on top of the latest main and push them. CI tests the commit and a passing commit deploys. Without edits it only updates your files to the latest main.",
            """{"type":"object","properties":{"message":{"type":"string"}},"required":["message"],"additionalProperties":false}""");

    /// <summary>
    /// Calls without side effects. A suspension may cut them off, and a restarted run simply runs them again. This
    /// includes read-only Noe operations such as task_wait. It and repo_status can block for a long time. A command runs only
    /// once for each call, so calling again waits for the one that is already there.
    /// </summary>
    internal bool IsRepeatable(NoeToolAuthority authority, string name, string argumentsJson)
    {
        if (name is "read_file" or "list_files" or "search" or "search_tool" or "explain_tool" or "task_status" or
            "repo_status" or "run_command" or "command_status" or "command_stop") return true;
        if (name != "execute_tool" || authority.ToolContext is not { } context || catalog is null) return false;
        try
        {
            using var args = JsonDocument.Parse(argumentsJson);
            return args.RootElement.ValueKind == JsonValueKind.Object &&
                args.RootElement.TryGetProperty("name", out var action) && action.ValueKind == JsonValueKind.String &&
                catalog.IsReadOnly(context, action.GetString()!);
        }
        catch (JsonException) { return false; }
    }

    internal static IReadOnlyList<NoeToolSpec> ForAuthority(NoeToolAuthority authority)
    {
        List<NoeToolSpec> tools = [.. authority.AllowWrites ? Specs : ReadOnlySpecs];
        if (authority.Deployment is not null || authority.Remote is not null) tools.Add(RepositoryStatusSpec);
        if (authority.Deployment is { CanPublish: true } || authority.Remote is { CanPublish: true }) tools.Add(RepositoryPublishSpec);
        if (authority.Shell is not null) tools.AddRange(Servers.ServerShell.Specs);
        if (authority.ToolContext is not null) tools.AddRange(CatalogSpecs);
        return tools;
    }

    /// <summary>The command that a call runs, for the people who watch the thread. Null for every other tool.</summary>
    internal async Task<string?> CommandAsync(NoeToolAuthority authority, string name, string argumentsJson, CancellationToken ct)
    {
        if (name != "run_command" || authority.Shell is null) return null;
        try
        {
            using var args = JsonDocument.Parse(argumentsJson);
            return args.RootElement.ValueKind == JsonValueKind.Object && Opt(args.RootElement, "command") is { } command
                ? await RedactAsync(authority, command, ct) : null;
        }
        catch (JsonException) { return null; }
    }

    internal static NoeToolSpec Spec(string name, string description, string schema) =>
        new(name, description, JsonDocument.Parse(schema).RootElement.Clone());

    /// <param name="callId">The model's id of this call. A command keeps its identity through it when the call is repeated.</param>
    public async Task<NoeToolResult> ExecuteAsync(NoeToolAuthority authority, string name, string argumentsJson,
        CancellationToken ct, string? callId = null)
    {
        ct.ThrowIfCancellationRequested();
        NoeToolResult result;
        try
        {
            using var args = JsonDocument.Parse(string.IsNullOrWhiteSpace(argumentsJson) ? "{}" : argumentsJson);
            var a = args.RootElement;
            if (a.ValueKind != JsonValueKind.Object) throw new ToolRefused("Arguments must be a JSON object.");
            string? path = null;
            if (name is "read_file" or "list_files" or "search" or "write_file" or "edit_file" or "delete_file")
            {
                path = name is "list_files" or "search" ? Opt(a, "path") ?? "." : Str(a, "path");
                if (path == "@bot" || path.StartsWith("@bot/", StringComparison.Ordinal))
                {
                    if (authority.BotRoot is not { } root || !BotFilePaths.IsSafeRoot(root))
                        throw new ToolRefused("Bot files are unavailable.");
                    path = path.Length > 5 ? path[5..] : ".";
                    if (Path.IsPathRooted(path) || path.Contains('\\') || path.Split('/').Contains(".."))
                        throw new ToolRefused("Paths must stay inside bot storage.");
                    authority = authority with { Root = root, BotRoot = root, WriteScope = null, Remote = null };
                    if (path == "." && !Directory.Exists(root) && (name is "list_files" or "search"))
                        return new(name == "search" ? "No matches." : "(empty)", false);
                }
            }
            result = Servers.ServerShell.Handles(name) ? authority.Shell is { } shell ? await shell.CallAsync(name, a, callId, ct)
                    : throw new ToolRefused("This run has no shell.")
                : authority.Remote is { } remote && Servers.ServerRepository.Handles(name) ? await remote.CallAsync(name, a.GetRawText(), ct)
                : path is not null && servers is not null && authority.Root != authority.BotRoot
                ? await servers.RunAsync(authority, name, a, path, ct)
                : name switch
            {
                "search_tool" or "explain_tool" or "execute_tool" => await RunCatalogAsync(authority, name, a, ct),
                "read_file" => Read(authority, path!, Int(a, "offset"), Int(a, "limit")),
                "list_files" => List(authority, path!, Bool(a, "recursive") ?? true, ct),
                "search" => Search(authority, Str(a, "pattern"), path!, ct),
                "write_file" => await WriteAsync(authority, path!, Str(a, "content"), ct),
                "edit_file" => await EditAsync(authority, path!, Edits(a), ct),
                "delete_file" => await DeleteAsync(authority, path!, ct),
                "repo_status" => await RepositoryStatusAsync(authority, a, ct),
                "repo_publish" => await PublishAsync(authority, Str(a, "message"), ct),
                "delegate_task" => await DelegateAsync(authority, Str(a, "title"), Str(a, "task"), ct),
                "task_status" or "task_cancel" => await TaskControlAsync(authority, Str(a, "taskId"), name == "task_cancel", ct),
                _ => new($"Unknown tool '{name}'.", true),
            };
        }
        catch (ToolRefused refused) { result = new(refused.Message, true); }
        catch (JsonException) { result = new("Arguments are not valid JSON.", true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or DecoderFallbackException)
        {
            result = new("The file system refused the operation.", true);
        }
        catch (RegexParseException) { result = new("The search pattern is not a valid regular expression.", true); }
        return result with { Content = await RedactAsync(authority, Cap(result.Content), ct) };
    }

    private async Task<NoeToolResult> RunCatalogAsync(NoeToolAuthority authority, string name, JsonElement arguments,
        CancellationToken ct)
    {
        if (authority.ToolContext is not { } context || catalog is null)
            throw new ToolRefused("Noe operations are unavailable for this run.");
        // Models sometimes wrap a tool in execute_tool. "unknown_action" alone makes them conclude that it does not exist.
        if (name != "search_tool" && Opt(arguments, "name") is { } wanted && ForAuthority(authority).Any(t => t.Name == wanted))
            throw new ToolRefused($"{wanted} is a tool of its own, not a Noe operation. Call {wanted} directly.");

        var result = await catalog.InvokeAsync(context, name, arguments, ct);
        using var payload = JsonDocument.Parse(result);
        return new(result, payload.RootElement.ValueKind == JsonValueKind.Object &&
            payload.RootElement.TryGetProperty("error", out _));
    }

    private async Task<NoeToolResult> DelegateAsync(NoeToolAuthority authority, string title, string task,
        CancellationToken ct)
    {
        var delegation = await RequireDelegationAsync(authority, ct);
        if (string.IsNullOrWhiteSpace(title) || title.Length > 120 || title.Contains('\0') ||
            string.IsNullOrWhiteSpace(task) || task.Length > 8000 || task.Contains('\0'))
            throw new ToolRefused("A title of up to 120 characters and a task of up to 8,000 characters are required.");
        try
        {
            var item = await delegation.StartAsync(await RedactAsync(authority, title, ct),
                await RedactAsync(authority, task, ct), ct);
            return item is null ? new("This turn has reached its delegated task limit.", true) : DelegationResult(item);
        }
        catch (InvalidOperationException) { return new("The delegation could not be created.", true); }
    }

    private static async Task<NoeToolResult> TaskControlAsync(NoeToolAuthority authority, string id, bool cancel, CancellationToken ct)
    {
        var delegation = await RequireDelegationAsync(authority, ct);
        if (string.IsNullOrWhiteSpace(id) || id.Length > 256 || id.Contains('\0'))
            throw new ToolRefused("A valid task ID is required.");
        try
        {
            if (cancel)
                return await delegation.CancelAsync(id, ct)
                    ? new("Worker stopped.", false)
                    : new("No running worker could be stopped for this task.", true);
            var item = await delegation.StatusAsync(id, ct);
            return item is null ? new("Delegated task not found.", true) : DelegationResult(item);
        }
        catch (InvalidOperationException) { return new("The delegated task status is unavailable.", true); }
    }

    private static async Task<LiveBotDelegation> RequireDelegationAsync(NoeToolAuthority authority, CancellationToken ct)
    {
        if (!authority.AllowWrites || authority.Delegation is not { } delegation)
            throw new ToolRefused("Delegation is unavailable for this run.");
        try { await authority.RequireWriteAsync(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            throw new ToolRefused("This run no longer holds authority for the thread.");
        }
        return delegation;
    }

    private static NoeToolResult DelegationResult(WorkItemSummary item) => new(JsonSerializer.Serialize(new
    {
        taskId = item.WorkItemId,
        threadId = item.WorkerThreadId?.Value,
        status = item.Status.ToString(),
        statusLine = item.LiveStatusLine,
        requiresApproval = item.RequiresApproval,
        approvalReason = item.ApprovalReason,
        result = item.ProofSummary
    }), false);

    private async Task<string> RedactAsync(NoeToolAuthority authority, string text, CancellationToken ct)
    {
        foreach (var secret in authority.Secrets)
            if (secret.Length >= 6) text = text.Replace(secret, "[redacted]", StringComparison.Ordinal);
        return redactor.IsConfigured ? await redactor.RedactAsync(text, ct) : text;
    }

    private static string Cap(string text) =>
        text.Length <= MaxOutputChars ? text : text[..MaxOutputChars] + "\n[output truncated]";

    private static NoeToolResult Read(NoeToolAuthority authority, string path, int? offset, int? limit)
    {
        var full = Resolve(authority, path, mustExist: true);
        if (!File.Exists(full)) throw new ToolRefused("Not a file.");
        var info = new FileInfo(full);
        if (info.Length > MaxReadBytes * 16) throw new ToolRefused("File is too large to read.");
        var start = Math.Max(1, offset ?? 1);
        var take = Math.Clamp(limit ?? 2000, 1, 5000);
        var text = new StringBuilder();
        var number = 0;
        foreach (var line in File.ReadLines(full, StrictUtf8))
        {
            if (++number < start) continue;
            if (number >= start + take || text.Length > MaxReadBytes)
            {
                text.Append("[more lines not shown; use offset]\n");
                break;
            }
            if (line.Contains('\0')) throw new ToolRefused("Binary files cannot be read.");
            text.Append(number).Append('\t').Append(line).Append('\n');
        }
        return new(text.Length == 0 ? "(empty)" : text.ToString(), false);
    }

    private static NoeToolResult List(NoeToolAuthority authority, string path, bool recursive, CancellationToken ct)
    {
        var full = Resolve(authority, path, mustExist: true);
        if (!Directory.Exists(full)) throw new ToolRefused("Not a directory.");
        var output = new StringBuilder();
        var count = 0;
        foreach (var entry in Walk(full, recursive, ct))
        {
            if (++count > MaxListEntries)
            {
                output.Append("[listing truncated]\n");
                break;
            }
            output.Append(Relative(authority, entry.Path)).Append(entry.IsDirectory ? "/\n" : "\n");
        }
        return new(count == 0 ? "(empty)" : output.ToString(), false);
    }

    private static NoeToolResult Search(NoeToolAuthority authority, string pattern, string path, CancellationToken ct)
    {
        var regex = SearchPattern(pattern);
        var deadline = Environment.TickCount64 + (long)MaxSearchTime.TotalMilliseconds;
        var skipped = 0;
        var full = Resolve(authority, path, mustExist: true);
        IEnumerable<(string Path, bool IsDirectory)> files = File.Exists(full)
            ? [(full, false)] : Walk(full, true, ct).Where(e => !e.IsDirectory);
        var output = new StringBuilder();
        var matches = 0;
        foreach (var (file, _) in files)
        {
            ct.ThrowIfCancellationRequested();
            if (Environment.TickCount64 > deadline)
                return new(output + "[search stopped after 20 seconds; search a smaller folder]\n", false);
            if (new FileInfo(file).Length > MaxReadBytes * 4) continue;
            var number = 0;
            try
            {
                foreach (var line in File.ReadLines(file, StrictUtf8))
                {
                    number++;
                    if (line.Contains('\0')) break;
                    if (!regex.IsMatch(line)) continue;
                    output.Append(Relative(authority, file)).Append(':').Append(number).Append(": ")
                        .Append(line.Length > 300 ? line[..300] + "…" : line).Append('\n');
                    if (++matches >= MaxSearchMatches) return new(output + "[search truncated]\n", false);
                }
            }
            catch (DecoderFallbackException) { }
            catch (RegexMatchTimeoutException) { skipped++; }
        }
        var note = skipped == 0 ? "" : $"[{skipped} files were skipped because the pattern is too slow for them]\n";
        return new(matches == 0 ? "No matches." + (note.Length == 0 ? "" : "\n" + note) : output + note, false);
    }

    /// <summary>Linear-time matching when the pattern allows it. Only backreferences and lookarounds need backtracking.</summary>
    private static Regex SearchPattern(string pattern)
    {
        var timeout = TimeSpan.FromMilliseconds(200);
        try { return new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking, timeout); }
        catch (NotSupportedException) { return new(pattern, RegexOptions.CultureInvariant, timeout); }
    }

    private static async Task<NoeToolResult> WriteAsync(NoeToolAuthority authority, string path, string content, CancellationToken ct)
    {
        var full = await AuthorizeWriteAsync(authority, path, ct);
        if (Encoding.UTF8.GetByteCount(content) > MaxWriteBytes) throw new ToolRefused("Content is too large.");
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        // Recheck the parent after creating it: a concurrent writer could have swapped in a link.
        Resolve(authority, full, mustExist: false);
        var existed = File.Exists(full);
        await SaveAsync(authority, full, content, ct);
        return new($"{(existed ? "Updated" : "Created")} {Relative(authority, full)}.", false);
    }

    private static List<(string Old, string New)> Edits(JsonElement a)
    {
        if (!a.TryGetProperty("edits", out var edits) || edits.ValueKind != JsonValueKind.Array)
            return [(Str(a, "old_text"), Str(a, "new_text"))];
        if (a.TryGetProperty("old_text", out _) || a.TryGetProperty("new_text", out _))
            throw new ToolRefused("Use either old_text and new_text, or edits.");
        if (edits.GetArrayLength() is 0 or > 50 || edits.EnumerateArray().Any(e => e.ValueKind != JsonValueKind.Object))
            throw new ToolRefused("edits must hold 1 to 50 replacements.");
        return edits.EnumerateArray().Select(e => (Str(e, "old_text"), Str(e, "new_text"))).ToList();
    }

    private static async Task<NoeToolResult> DeleteAsync(NoeToolAuthority authority, string path, CancellationToken ct)
    {
        var full = await AuthorizeWriteAsync(authority, path, ct);
        if (!File.Exists(full)) throw new ToolRefused("Not a file.");
        Delete(authority, full);
        return new($"Deleted {Relative(authority, full)}.", false);
    }

    internal static void Delete(NoeToolAuthority authority, string full)
    {
        File.Delete(full);
        if (authority.Root != authority.BotRoot) authority.Deployment?.Track();
    }

    private static async Task<NoeToolResult> RepositoryStatusAsync(NoeToolAuthority authority, JsonElement a, CancellationToken ct)
    {
        if (authority.Deployment is not { } deployment) throw new ToolRefused("Repository status is unavailable for this run.");
        return new(JsonSerializer.Serialize(await deployment.StatusAsync(Opt(a, "revision"), Bool(a, "diff") ?? false,
            Bool(a, "wait") ?? false, ct), RepositoryJson), false);
    }

    private static async Task<NoeToolResult> PublishAsync(NoeToolAuthority authority, string message, CancellationToken ct)
    {
        if (!authority.AllowWrites || authority.Deployment is not { CanPublish: true } deployment)
            throw new ToolRefused("Publishing is unavailable for this run.");
        if (string.IsNullOrWhiteSpace(message) || message.Length > 4000 || message.Contains('\0'))
            throw new ToolRefused("A commit message of up to 4,000 characters is required.");
        if (authority.Secrets.Any(s => s.Length >= 6 && message.Contains(s, StringComparison.Ordinal)))
            throw new ToolRefused("The commit message contains a credential.");
        var result = await deployment.PublishAsync(message, authority.Secrets, ct);
        return new(result.Message, result.IsError);
    }

    // Diffs and compiler messages stay readable. The result goes to a model, never into a page.
    private static readonly JsonSerializerOptions RepositoryJson = new(JsonSerializerDefaults.Web)
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    };

    private static async Task<NoeToolResult> EditAsync(NoeToolAuthority authority, string path,
        IReadOnlyList<(string Old, string New)> edits, CancellationToken ct)
    {
        if (edits.Any(e => e.Old.Length == 0)) throw new ToolRefused("old_text must not be empty.");
        var full = await AuthorizeWriteAsync(authority, path, ct);
        if (!File.Exists(full)) throw new ToolRefused("Not a file.");
        if (new FileInfo(full).Length > MaxWriteBytes) throw new ToolRefused("File is too large to edit.");
        var text = await File.ReadAllTextAsync(full, StrictUtf8, ct);
        for (var i = 0; i < edits.Count; i++)
        {
            var (oldText, newText) = edits[i];
            var which = edits.Count == 1 ? "" : $" in edit {i + 1}. Nothing was changed";
            var first = text.IndexOf(oldText, StringComparison.Ordinal);
            if (first < 0) throw new ToolRefused($"old_text was not found{which}.");
            if (text.IndexOf(oldText, first + 1, StringComparison.Ordinal) >= 0)
                throw new ToolRefused($"old_text matches more than once{which}. Include more context.");
            text = string.Concat(text.AsSpan(0, first), newText, text.AsSpan(first + oldText.Length));
        }
        if (Encoding.UTF8.GetByteCount(text) > MaxWriteBytes) throw new ToolRefused("Content is too large.");
        await SaveAsync(authority, full, text, ct);
        return new($"Edited {Relative(authority, full)}.", false);
    }

    internal static async Task SaveAsync(NoeToolAuthority authority, string full, string content, CancellationToken ct)
    {
        if (authority.Root != authority.BotRoot)
        {
            await File.WriteAllTextAsync(full, content, Utf8NoBom, ct);
            authority.Deployment?.Track();
            return;
        }

        // Workers can read simultaneously. Publish a completed file with one rename.
        var temporary = Path.Combine(Path.GetDirectoryName(full)!, $".noe-write-{Guid.NewGuid():N}");
        try
        {
            await using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                await stream.WriteAsync(Encoding.UTF8.GetBytes(content), ct);
            }
            Resolve(authority, full, mustExist: false);
            ct.ThrowIfCancellationRequested();
            File.Move(temporary, full, overwrite: true);
        }
        finally { File.Delete(temporary); }
    }

    internal static async Task<string> AuthorizeWriteAsync(NoeToolAuthority authority, string path, CancellationToken ct)
    {
        if (!authority.AllowWrites) throw new ToolRefused("This run is read-only.");
        var full = Resolve(authority, path, mustExist: false);
        var relative = Relative(authority, full);
        if (Path.GetRelativePath(authority.Root, full) == ".") throw new ToolRefused("Specify a file path.");
        if (relative.Split('/').Any(s => s.Equals(".git", StringComparison.OrdinalIgnoreCase)))
            throw new ToolRefused("Writing inside .git is not allowed.");
        if (authority.WriteScope is { } scope && !scope.Any(glob => GlobPattern.Parse(glob).IsMatch(relative, isDirectory: false)))
            throw new ToolRefused($"{relative} is outside this run's write scope.");
        var policy = ProtectedPathEvaluator.Default.Evaluate([relative]);
        if (policy.RequiresOwnerApproval || policy.HasTraversalEscape)
            throw new ToolRefused($"{relative} is a protected path. Ask the owner to change it.");
        try { await authority.RequireWriteAsync(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            throw new ToolRefused("This run no longer holds write authority for the thread.");
        }
        return full;
    }

    /// <summary>Resolve inside the root. Every existing component must be a real directory or file, never a link.</summary>
    internal static string Resolve(NoeToolAuthority authority, string path, bool mustExist)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Contains('\0')) throw new ToolRefused("A path is required.");
        var root = Path.GetFullPath(authority.Root);
        if (authority.Root == authority.BotRoot && !BotFilePaths.IsSafeRoot(root))
            throw new ToolRefused("Bot files are unavailable.");
        var full = Path.GetFullPath(Path.IsPathRooted(path) ? path : Path.Combine(root, path));
        var prefix = root.EndsWith(Path.DirectorySeparatorChar) ? root : root + Path.DirectorySeparatorChar;
        if (full != root && !full.StartsWith(prefix, StringComparison.Ordinal))
            throw new ToolRefused("Paths must stay inside the working directory.");
        var current = root;
        foreach (var segment in Path.GetRelativePath(root, full).Split(Path.DirectorySeparatorChar))
        {
            if (segment is "." or "") continue;
            current = Path.Combine(current, segment);
            FileSystemInfo info = Directory.Exists(current) ? new DirectoryInfo(current) : new FileInfo(current);
            if (info.LinkTarget is not null) throw new ToolRefused("Symbolic links are not followed.");
            if (!info.Exists) break;
        }
        if (mustExist && !File.Exists(full) && !Directory.Exists(full)) throw new ToolRefused("Path not found.");
        return full;
    }

    internal static string Relative(NoeToolAuthority authority, string full)
    {
        var relative = Path.GetRelativePath(Path.GetFullPath(authority.Root), full).Replace('\\', '/');
        if (authority.BotRoot == authority.Root)
            return relative == "." ? "@bot" : "@bot/" + relative;
        return relative.Length == 0 ? "." : relative;
    }

    private static IEnumerable<(string Path, bool IsDirectory)> Walk(string directory, bool recursive, CancellationToken ct)
    {
        var pending = new Stack<string>();
        pending.Push(directory);
        while (pending.Count > 0)
        {
            ct.ThrowIfCancellationRequested();
            var current = pending.Pop();
            IEnumerable<FileSystemInfo> entries;
            try { entries = new DirectoryInfo(current).EnumerateFileSystemInfos().OrderBy(e => e.Name, StringComparer.Ordinal).ToArray(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            var subdirectories = new List<string>();
            foreach (var entry in entries)
            {
                if (entry.LinkTarget is not null || entry.Name.StartsWith(".noe-write-", StringComparison.Ordinal)) continue;
                var isDirectory = entry is DirectoryInfo;
                // A linked worktree has a .git file instead of a folder.
                if ((isDirectory || entry.Name == ".git") && SkippedDirectories.Contains(entry.Name)) continue;
                yield return (entry.FullName, isDirectory);
                if (isDirectory && recursive) subdirectories.Add(entry.FullName);
            }
            for (var i = subdirectories.Count - 1; i >= 0; i--) pending.Push(subdirectories[i]);
        }
    }

    private static string Str(JsonElement a, string name) =>
        Opt(a, name) ?? throw new ToolRefused($"'{name}' is required.");

    private static string? Opt(JsonElement a, string name) =>
        a.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static int? Int(JsonElement a, string name) =>
        a.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i) ? i : null;

    private static bool? Bool(JsonElement a, string name) =>
        a.TryGetProperty(name, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : null;

    internal sealed class ToolRefused(string message) : Exception(message);
}
