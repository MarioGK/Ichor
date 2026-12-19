using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Host.Agents;

/// <summary>The durable state of one agent thread. Messages start after the last compaction summary.</summary>
public sealed class NoeAgentSession
{
    internal NoeAgentSession(WorkspaceId workspace, ThreadId thread, string sessionId, string providerKey, string modelId,
        string workingDirectory)
    {
        Workspace = workspace;
        Thread = thread;
        SessionId = sessionId;
        ProviderKey = providerKey;
        ModelId = modelId;
        WorkingDirectory = workingDirectory;
    }

    public WorkspaceId Workspace { get; }
    public ThreadId Thread { get; }
    public string SessionId { get; }
    public string ProviderKey { get; internal set; }
    public string ModelId { get; internal set; }
    public string WorkingDirectory { get; }
    public string? Summary { get; internal set; }
    public int Compactions { get; internal set; }
    public string? LastRunId { get; internal set; }
    public long? LastInputTokens { get; internal set; }
    public List<NoeChatMessage> Messages { get; } = [];
}

/// <summary>
/// One append-only JSON-lines journal per thread under <c>agents/&lt;workspace&gt;/</c>. Compaction rewrites the
/// file atomically. Replay ignores a torn final line and closes tool calls a crash left without results.
/// </summary>
public sealed class NoeAgentSessionStore(string root)
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public string Root { get; } = Path.GetFullPath(root);

    /// <summary>Opaque IDs become safe folder names without traversal or case collisions.</summary>
    public static string Folder(string id)
    {
        ArgumentException.ThrowIfNullOrEmpty(id);
        return id.Length <= 100 && id.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c is '-' or '_')
            ? id : "~" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(id)))[..40];
    }

    public string WorkspaceRoot(WorkspaceId workspace) => Path.Combine(Root, Folder(workspace.Value));

    /// <summary>The default working directory for threads that have no repository.</summary>
    public string ScratchDirectory(WorkspaceId workspace) => Path.Combine(WorkspaceRoot(workspace), "workspace");

    private string FilePath(WorkspaceId workspace, ThreadId thread) =>
        Path.Combine(WorkspaceRoot(workspace), "threads", Folder(thread.Value) + ".jsonl");

    public bool Exists(WorkspaceId workspace, ThreadId thread) => File.Exists(FilePath(workspace, thread));

    public NoeAgentSession Create(WorkspaceId workspace, ThreadId thread, string providerKey, string modelId, string workingDirectory)
    {
        var session = new NoeAgentSession(workspace, thread, Guid.CreateVersion7().ToString("D"), providerKey, modelId,
            Path.GetFullPath(workingDirectory));
        var path = FilePath(workspace, thread);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
        WriteLine(stream, Header(session));
        stream.Flush(true);
        return session;
    }

    public NoeAgentSession? Load(WorkspaceId workspace, ThreadId thread)
    {
        var path = FilePath(workspace, thread);
        if (!File.Exists(path)) return null;
        NoeAgentSession? session = null;
        foreach (var line in File.ReadLines(path))
        {
            if (line.Length == 0) continue;
            Entry? entry;
            try { entry = JsonSerializer.Deserialize<Entry>(line, Json); }
            catch (JsonException) { break; } // A torn final append. Nothing after it was acknowledged.
            if (entry is null) break;
            switch (entry.T)
            {
                case "h" when session is null:
                    if (entry.Workspace != workspace.Value || entry.Thread != thread.Value)
                        throw new InvalidDataException("Agent journal belongs to another thread.");
                    session = new(workspace, thread, entry.Session!, entry.Provider!, entry.Model!, entry.Cwd!);
                    break;
                case "m" when session is not null && entry.Message is { } message:
                    session.Messages.Add(message.ToMessage());
                    break;
                case "s" when session is not null:
                    session.Summary = entry.Text;
                    session.Compactions++;
                    session.Messages.Clear();
                    if (entry.Kept is { } kept) session.Messages.AddRange(kept.Select(k => k.ToMessage()));
                    break;
                case "p" when session is not null:
                    session.ProviderKey = entry.Provider ?? session.ProviderKey;
                    session.ModelId = entry.Model ?? session.ModelId;
                    break;
                case "r" when session is not null:
                    session.LastRunId = entry.Text;
                    session.LastInputTokens = entry.Tokens;
                    break;
            }
        }
        if (session is null) throw new InvalidDataException("Agent journal has no header.");
        CloseDanglingToolCalls(session.Messages);
        return session;
    }

    /// <summary>Every tool call must be answered before the next model call. A crash can leave some open.</summary>
    internal static List<NoeChatMessage> CloseDanglingToolCalls(List<NoeChatMessage> messages)
    {
        var added = new List<NoeChatMessage>();
        for (var i = 0; i < messages.Count; i++)
        {
            if (messages[i].Role != NoeChatRole.Assistant) continue;
            var answered = new HashSet<string>(StringComparer.Ordinal);
            var j = i + 1;
            for (; j < messages.Count && messages[j].Role == NoeChatRole.Tool; j++)
                foreach (var part in messages[j].Parts.OfType<NoeContentPart.ToolResult>()) answered.Add(part.CallId);
            foreach (var call in messages[i].Parts.OfType<NoeContentPart.ToolCall>())
            {
                if (answered.Contains(call.Id)) continue;
                var result = new NoeChatMessage(NoeChatRole.Tool,
                    [new NoeContentPart.ToolResult(call.Id, "Interrupted before this tool ran.", true)]);
                messages.Insert(j++, result);
                added.Add(result);
            }
            i = j - 1;
        }
        return added;
    }

    public void Append(NoeAgentSession session, IEnumerable<NoeChatMessage> messages)
    {
        using var stream = OpenAppend(session);
        foreach (var message in messages)
        {
            WriteLine(stream, new Entry { T = "m", Message = MessageDto.From(message) });
            session.Messages.Add(message);
        }
        stream.Flush(true);
    }

    public void Append(NoeAgentSession session, NoeChatMessage message) => Append(session, [message]);

    public void SetModel(NoeAgentSession session, string providerKey, string modelId)
    {
        if (session.ProviderKey == providerKey && session.ModelId == modelId) return;
        using var stream = OpenAppend(session);
        WriteLine(stream, new Entry { T = "p", Provider = providerKey, Model = modelId });
        stream.Flush(true);
        (session.ProviderKey, session.ModelId) = (providerKey, modelId);
    }

    /// <summary>
    /// Journal a run's input and its run marker in one flush, input first: a torn write can at worst repeat the
    /// input on redelivery, never lose it.
    /// </summary>
    public void BeginRun(NoeAgentSession session, string runId, IReadOnlyList<NoeChatMessage> input)
    {
        using var stream = OpenAppend(session);
        foreach (var message in input) WriteLine(stream, new Entry { T = "m", Message = MessageDto.From(message) });
        WriteLine(stream, new Entry { T = "r", Text = runId, Tokens = session.LastInputTokens });
        stream.Flush(true);
        session.Messages.AddRange(input);
        session.LastRunId = runId;
    }

    public void RecordRun(NoeAgentSession session, string runId, long? inputTokens)
    {
        using var stream = OpenAppend(session);
        WriteLine(stream, new Entry { T = "r", Text = runId, Tokens = inputTokens });
        stream.Flush(true);
        (session.LastRunId, session.LastInputTokens) = (runId, inputTokens);
    }

    /// <summary>Replace the history with a summary and a kept tail. The rewrite is atomic.</summary>
    public void Compact(NoeAgentSession session, string summary, IReadOnlyList<NoeChatMessage> kept)
    {
        var path = FilePath(session.Workspace, session.Thread);
        var temp = path + ".tmp";
        using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            WriteLine(stream, Header(session));
            WriteLine(stream, new Entry { T = "s", Text = summary, Kept = kept.Select(MessageDto.From).ToList() });
            if (session.LastRunId is { } run) WriteLine(stream, new Entry { T = "r", Text = run });
            stream.Flush(true);
        }
        File.Move(temp, path, overwrite: true);
        session.Summary = summary;
        session.Compactions++;
        session.LastInputTokens = null;
        session.Messages.Clear();
        session.Messages.AddRange(kept);
    }

    private FileStream OpenAppend(NoeAgentSession session) =>
        new(FilePath(session.Workspace, session.Thread), FileMode.Append, FileAccess.Write, FileShare.Read);

    private static Entry Header(NoeAgentSession session) => new()
    {
        T = "h", V = 1, Workspace = session.Workspace.Value, Thread = session.Thread.Value, Session = session.SessionId,
        Provider = session.ProviderKey, Model = session.ModelId, Cwd = session.WorkingDirectory,
    };

    private static void WriteLine(Stream stream, Entry entry)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(entry, Json);
        stream.Write(bytes);
        stream.WriteByte((byte)'\n');
    }

    private sealed class Entry
    {
        public string T { get; set; } = "";
        public int? V { get; set; }
        public string? Workspace { get; set; }
        public string? Thread { get; set; }
        public string? Session { get; set; }
        public string? Provider { get; set; }
        public string? Model { get; set; }
        public string? Cwd { get; set; }
        public string? Text { get; set; }
        public long? Tokens { get; set; }
        public MessageDto? Message { get; set; }
        public List<MessageDto>? Kept { get; set; }
    }

    private sealed class MessageDto
    {
        public string R { get; set; } = "";
        public List<PartDto> P { get; set; } = [];

        public static MessageDto From(NoeChatMessage message) => new()
        {
            R = message.Role switch { NoeChatRole.User => "u", NoeChatRole.Assistant => "a", _ => "t" },
            P = message.Parts.Select(PartDto.From).ToList(),
        };

        public NoeChatMessage ToMessage() => new(R switch
        {
            "u" => NoeChatRole.User,
            "a" => NoeChatRole.Assistant,
            "t" => NoeChatRole.Tool,
            _ => throw new InvalidDataException("Unknown message role."),
        }, P.Select(p => p.ToPart()).ToArray());
    }

    private sealed class PartDto
    {
        public string K { get; set; } = "";
        public string? V { get; set; }
        public string? Id { get; set; }
        public string? N { get; set; }
        public string? M { get; set; }
        public bool? E { get; set; }

        public static PartDto From(NoeContentPart part) => part switch
        {
            NoeContentPart.Text t => new() { K = "t", V = t.Value },
            NoeContentPart.ToolCall c => new() { K = "c", Id = c.Id, N = c.Name, V = c.ArgumentsJson },
            NoeContentPart.ToolResult r => new() { K = "r", Id = r.CallId, V = r.Content, E = r.IsError ? true : null },
            NoeContentPart.File f => new() { K = "f", V = f.Path, M = f.MediaType, N = f.Name },
            _ => throw new ArgumentOutOfRangeException(nameof(part)),
        };

        public NoeContentPart ToPart() => K switch
        {
            "t" => new NoeContentPart.Text(V ?? ""),
            "c" => new NoeContentPart.ToolCall(Id!, N!, V ?? "{}"),
            "r" => new NoeContentPart.ToolResult(Id!, V ?? "", E == true),
            "f" => new NoeContentPart.File(V!, M!, N ?? ""),
            _ => throw new InvalidDataException("Unknown message part."),
        };
    }
}
