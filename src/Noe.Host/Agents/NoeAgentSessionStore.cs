using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Host.Agents;

/// <summary>A message for a running turn. <paramref name="Message"/> is its ID in the chat, if it has one.</summary>
public readonly record struct NoeSteering(string Text, string? Message = null);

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
    internal int? LatestRunStart { get; set; }
    internal string? CompletedOutput { get; set; }

    /// <summary>Assistant characters journaled for the latest run. A resumed run rewinds the transcript to here.</summary>
    internal int RunTextLength { get; private set; }

    /// <summary>Calls of the newest assistant message that began and must not simply run again.</summary>
    internal HashSet<string> StartedCalls { get; } = new(StringComparer.Ordinal);

    /// <summary>Steering that was accepted but not yet read by a model call.</summary>
    internal List<NoeSteering> PendingSteering { get; } = [];

    /// <summary>In-memory results for calls the previous process left open. <see cref="NoeAgentSessionStore.ReopenCalls"/> drops them.</summary>
    internal List<NoeChatMessage> Placeholders { get; set; } = [];

    /// <summary>Appends can come from the run and from a control command at the same time.</summary>
    internal Lock Journal { get; } = new();

    internal void StartRun()
    {
        RunTextLength = 0;
        StartedCalls.Clear();
    }

    internal void Add(NoeChatMessage message)
    {
        Messages.Add(message);
        if (message.Role != NoeChatRole.Assistant) return;
        RunTextLength += message.Parts.OfType<NoeContentPart.Text>().Sum(t => t.Value.Length);
        StartedCalls.Clear();
    }

    public List<NoeChatMessage> Messages { get; } = [];
}

/// <summary>
/// One append-only JSON-lines journal per thread under <c>agents/&lt;workspace&gt;/</c>. Compaction appends a checkpoint and keeps the original transcript. Replay ignores a torn final line and closes tool calls a crash left without results.
/// </summary>
public sealed class NoeAgentSessionStore(string root)
{
    /// <summary>Marks a user message that came from the steering queue.</summary>
    private const int SteeringMark = 1;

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
        foreach (var line in ReadRecords(path))
        {
            if (line.Length == 0) continue;
            AgentJournalEntry? entry;
            try { entry = JsonSerializer.Deserialize(line, NoeAgentSessionJsonContext.Default.AgentJournalEntry); }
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
                    session.Add(message.ToMessage());
                    if (entry.Count == SteeringMark && session.PendingSteering.Count > 0) session.PendingSteering.RemoveAt(0);
                    break;
                case "x" when session is not null && entry.Text is { } call:
                    session.StartedCalls.Add(call);
                    break;
                case "q" when session is not null && entry.Text is { } steer:
                    session.PendingSteering.Add(new(steer, entry.Steer));
                    break;
                case "u" when session is not null:
                    if (session.PendingSteering.Count > 0) session.PendingSteering.RemoveAt(0);
                    break;
                case "s" when session is not null:
                    session.Summary = entry.Text;
                    session.Compactions++;
                    session.Messages.Clear();
                    if (entry.Kept is { } kept) session.Messages.AddRange(kept.Select(k => k.ToMessage()));
                    break;
                case "c" when session is not null && entry.Count is { } count:
                    CloseDanglingToolCalls(session.Messages);
                    if (count <= 0 || count >= session.Messages.Count || entry.Text is null)
                        throw new InvalidDataException("Invalid agent compaction checkpoint.");
                    ApplyCompaction(session, entry.Text, count, entry.Kept?.Select(k => k.ToMessage()).ToArray() ?? []);
                    break;
                case "b" when session is not null && entry.Kept is { } input:
                    CloseDanglingToolCalls(session.Messages, session.LatestRunStart ?? 0);
                    session.LatestRunStart = session.Messages.Count;
                    session.StartRun();
                    session.Messages.AddRange(input.Select(m => m.ToMessage()));
                    session.LastRunId = entry.Text;
                    session.CompletedOutput = null;
                    break;
                case "d" when session is not null:
                    if (entry.Message is { } answer) session.Add(answer.ToMessage());
                    session.CompletedOutput = entry.Text;
                    session.LastInputTokens = entry.Tokens;
                    break;
                case "p" when session is not null:
                    session.LastInputTokens = null;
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
        var closed = CloseDanglingToolCalls(session.Messages, session.LatestRunStart ?? 0);
        var newest = session.Messages.FindLastIndex(m => m.Role == NoeChatRole.Assistant);
        if (session.CompletedOutput is null && session.Messages.Skip(newest + 1).All(m => m.Role == NoeChatRole.Tool))
            session.Placeholders = closed.Where(m => session.Messages.LastIndexOf(m) > newest).ToList();
        return session;
    }

    /// <summary>
    /// The interrupted run itself continues: open its unanswered calls again so the loop can run them. Any other run
    /// keeps the placeholder results.
    /// </summary>
    internal static void ReopenCalls(NoeAgentSession session)
    {
        foreach (var placeholder in session.Placeholders)
            session.Messages.RemoveAll(m => ReferenceEquals(m, placeholder));
        session.Placeholders = [];
    }

    /// <summary>Every tool call must be answered before the next model call. A crash can leave some open.</summary>
    internal static List<NoeChatMessage> CloseDanglingToolCalls(List<NoeChatMessage> messages, int start = 0)
    {
        var added = new List<NoeChatMessage>();
        for (var i = start; i < messages.Count; i++)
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
                    [new NoeContentPart.ToolResult(call.Id, "Interrupted by a restart. The tool may have run. Check its effect before you repeat it.", true)]);
                messages.Insert(j++, result);
                added.Add(result);
            }
            i = j - 1;
        }
        return added;
    }

    public void Append(NoeAgentSession session, IEnumerable<NoeChatMessage> messages)
    {
        var appended = messages.ToArray();
        Write(session, appended.Select(m => new AgentJournalEntry { T = "m", Message = AgentJournalMessage.From(m) }));
        foreach (var message in appended) session.Add(message);
    }

    public void Append(NoeAgentSession session, NoeChatMessage message) => Append(session, [message]);

    /// <summary>Accept steering durably. It joins the history in <see cref="AppendSteering"/>.</summary>
    internal void QueueSteering(NoeAgentSession session, NoeSteering steer) =>
        Write(session, new AgentJournalEntry { T = "q", Text = steer.Text, Steer = steer.Message });

    /// <summary>The oldest accepted steering starts a turn of its own, so it must not join the history as well.</summary>
    internal void ReturnSteering(NoeAgentSession session) => Write(session, new AgentJournalEntry { T = "u" });

    /// <summary>Move accepted steering into the history, in the order it was queued.</summary>
    internal void AppendSteering(NoeAgentSession session, IReadOnlyList<NoeSteering> steering)
    {
        var messages = steering.Select(s => NoeChatMessage.UserText(s.Text)).ToArray();
        Write(session, messages.Select(m => new AgentJournalEntry { T = "m", Message = AgentJournalMessage.From(m), Count = SteeringMark }));
        foreach (var message in messages) session.Add(message);
    }

    /// <summary>Record that a call with side effects is about to run, so a restart does not repeat it blindly.</summary>
    internal void MarkCallStarted(NoeAgentSession session, string callId)
    {
        Write(session, new AgentJournalEntry { T = "x", Text = callId });
        session.StartedCalls.Add(callId);
    }

    public void SetModel(NoeAgentSession session, string providerKey, string modelId)
    {
        if (session.ProviderKey == providerKey && session.ModelId == modelId) return;
        Write(session, new AgentJournalEntry { T = "p", Provider = providerKey, Model = modelId });
        (session.ProviderKey, session.ModelId) = (providerKey, modelId);
        session.LastInputTokens = null;
    }

    /// <summary>Store the input and its run marker in the same journal record.</summary>
    public void BeginRun(NoeAgentSession session, string runId, IReadOnlyList<NoeChatMessage> input)
    {
        Write(session, new AgentJournalEntry { T = "b", Text = runId, Kept = input.Select(AgentJournalMessage.From).ToList() });
        session.Placeholders = [];
        session.LatestRunStart = session.Messages.Count;
        session.StartRun();
        session.Messages.AddRange(input);
        session.LastRunId = runId;
        session.CompletedOutput = null;
    }

    internal void MarkCompleted(NoeAgentSession session, string output, NoeChatMessage? answer, long inputTokens)
    {
        Write(session, new AgentJournalEntry
        {
            T = "d", Text = output, Tokens = inputTokens, Message = answer is null ? null : AgentJournalMessage.From(answer),
        });
        if (answer is not null) session.Add(answer);
        session.CompletedOutput = output;
        session.LastInputTokens = inputTokens;
    }

    public void RecordRun(NoeAgentSession session, string runId, long? inputTokens)
    {
        Write(session, new AgentJournalEntry { T = "r", Text = runId, Tokens = inputTokens });
        (session.LastRunId, session.LastInputTokens) = (runId, inputTokens);
    }

    /// <summary>
    /// Advance the model context while leaving the original transcript in the journal. <paramref name="kept"/> holds
    /// messages from the dropped prefix that stay in front of the tail.
    /// </summary>
    internal void Compact(NoeAgentSession session, string summary, int prefixCount, IReadOnlyList<NoeChatMessage> kept)
    {
        Write(session, new AgentJournalEntry
        {
            T = "c", Text = summary, Count = prefixCount, Kept = kept.Count > 0 ? kept.Select(AgentJournalMessage.From).ToList() : null,
        });
        // The checkpoint counts the placeholder results, so they stay part of this history.
        session.Placeholders = [];
        ApplyCompaction(session, summary, prefixCount, kept);
    }

    private static void ApplyCompaction(NoeAgentSession session, string summary, int prefixCount,
        IReadOnlyList<NoeChatMessage> kept)
    {
        session.Summary = summary;
        session.Compactions++;
        session.LastInputTokens = null;
        session.Messages.RemoveRange(0, prefixCount);
        session.Messages.InsertRange(0, kept);
        if (session.LatestRunStart is { } start)
            session.LatestRunStart = Math.Max(0, start - prefixCount);
    }

    private static IEnumerable<string> ReadRecords(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        if (stream.Length == 0) yield break;
        stream.Position = stream.Length - 1;
        var terminated = stream.ReadByte() == '\n';
        stream.Position = 0;
        using var reader = new StreamReader(stream);
        while (reader.ReadLine() is { } line)
        {
            if (!terminated && reader.EndOfStream) yield break;
            yield return line;
        }
    }

    private void Write(NoeAgentSession session, params IEnumerable<AgentJournalEntry> entries)
    {
        lock (session.Journal)
        {
            using var stream = OpenAppend(session);
            foreach (var entry in entries) WriteLine(stream, entry);
            stream.Flush(true);
        }
    }

    private FileStream OpenAppend(NoeAgentSession session)
    {
        var stream = new FileStream(FilePath(session.Workspace, session.Thread), FileMode.Open, FileAccess.ReadWrite,
            FileShare.Read);
        try
        {
            var end = stream.Length;
            if (end > 0)
            {
                stream.Position = end - 1;
                if (stream.ReadByte() != '\n')
                {
                    while (--end > 0)
                    {
                        stream.Position = end - 1;
                        if (stream.ReadByte() == '\n') break;
                    }
                }
            }
            if (end < stream.Length) stream.SetLength(end);
            stream.Position = end;
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private static AgentJournalEntry Header(NoeAgentSession session) => new()
    {
        T = "h", V = 1, Workspace = session.Workspace.Value, Thread = session.Thread.Value, Session = session.SessionId,
        Provider = session.ProviderKey, Model = session.ModelId, Cwd = session.WorkingDirectory,
    };

    private static void WriteLine(Stream stream, AgentJournalEntry entry)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(entry, NoeAgentSessionJsonContext.Default.AgentJournalEntry);
        stream.Write(bytes);
        stream.WriteByte((byte)'\n');
    }
}

internal sealed class AgentJournalEntry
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
    public string? Steer { get; set; }
    public int? Count { get; set; }
    public long? Tokens { get; set; }
    public AgentJournalMessage? Message { get; set; }
    public List<AgentJournalMessage>? Kept { get; set; }
}

internal sealed class AgentJournalMessage
{
    public string R { get; set; } = "";
    public List<AgentJournalPart> P { get; set; } = [];

    public static AgentJournalMessage From(NoeChatMessage message) => new()
    {
        R = message.Role switch { NoeChatRole.User => "u", NoeChatRole.Assistant => "a", _ => "t" },
        P = message.Parts.Select(AgentJournalPart.From).ToList(),
    };

    public NoeChatMessage ToMessage() => new(R switch
    {
        "u" => NoeChatRole.User,
        "a" => NoeChatRole.Assistant,
        "t" => NoeChatRole.Tool,
        _ => throw new InvalidDataException("Unknown message role."),
    }, P.Select(p => p.ToPart()).ToArray());
}

internal sealed class AgentJournalPart
{
    public string K { get; set; } = "";
    public string? V { get; set; }
    public string? Id { get; set; }
    public string? N { get; set; }
    public string? M { get; set; }
    public bool? E { get; set; }

    public static AgentJournalPart From(NoeContentPart part) => part switch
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

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(AgentJournalEntry))]
internal sealed partial class NoeAgentSessionJsonContext : JsonSerializerContext;
