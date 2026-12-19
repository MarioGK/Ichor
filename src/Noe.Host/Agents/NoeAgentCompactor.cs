using System.Text;

namespace Noe.Host.Agents;

public sealed record NoeCompactionOptions
{
    /// <summary>Compact when the estimated next request reaches this share of the context window.</summary>
    public double Watermark { get; init; } = 0.72;

    /// <summary>Share of the window the kept tail may use after compaction.</summary>
    public double TailShare { get; init; } = 0.2;

    /// <summary>Only compact when the history holds at least this many messages.</summary>
    public int MinMessages { get; init; } = 6;
}

/// <summary>
/// Replace older history with a model-written summary and keep the newest turns verbatim. The kept tail always
/// starts at a user message so no tool result is separated from its call. Pinned memory survives every compaction.
/// </summary>
public sealed class NoeAgentCompactor(NoeAgentSessionStore store, INoeModelClient model, NoeCompactionOptions? options = null)
{
    private readonly NoeCompactionOptions _options = options ?? new();

    private const string Instructions = """
        Summarize the conversation so far so another engineer can continue it without the transcript.
        Keep: the user's goals and constraints, decisions made, files read or changed (with paths), open problems,
        the exact next steps, and any identifiers, commands or values that will be needed again.
        Drop: pleasantries, superseded plans, and raw tool output that has already been acted on.
        Write plain Markdown under 800 words. Do not call tools.
        """;

    /// <summary>Known context windows by model family. Unknown models use 128k.</summary>
    public static long ContextWindow(string modelId)
    {
        var id = modelId[(modelId.LastIndexOf('/') + 1)..].ToLowerInvariant();
        return id switch
        {
            _ when id.StartsWith("gemini", StringComparison.Ordinal) => 1_000_000,
            _ when id.StartsWith("gpt-4.1", StringComparison.Ordinal) => 1_000_000,
            _ when id.StartsWith("gpt-5", StringComparison.Ordinal) => 400_000,
            _ when id.StartsWith("claude", StringComparison.Ordinal) => 200_000,
            _ when id.StartsWith("o3", StringComparison.Ordinal) || id.StartsWith("o4", StringComparison.Ordinal) => 200_000,
            _ when id.StartsWith("grok-4", StringComparison.Ordinal) => 256_000,
            _ => 128_000,
        };
    }

    /// <summary>About four characters per token; files count at a flat rate.</summary>
    public static long EstimateTokens(IEnumerable<NoeChatMessage> messages, string? summary = null)
    {
        long chars = summary?.Length ?? 0;
        foreach (var message in messages)
            foreach (var part in message.Parts)
                chars += part switch
                {
                    NoeContentPart.Text t => t.Value.Length,
                    NoeContentPart.ToolCall c => c.ArgumentsJson.Length + c.Name.Length + 16,
                    NoeContentPart.ToolResult r => r.Content.Length + 16,
                    NoeContentPart.File => 4_000,
                    _ => 0,
                };
        return chars / 4 + 1;
    }

    public bool ShouldCompact(NoeAgentSession session, string modelId)
    {
        if (session.Messages.Count < _options.MinMessages) return false;
        var estimate = Math.Max(session.LastInputTokens ?? 0, EstimateTokens(session.Messages, session.Summary));
        return estimate >= ContextWindow(modelId) * _options.Watermark;
    }

    public string SystemPrompt(NoeRunContext run)
    {
        var session = run.Session;
        if (session.Summary is null && run.PinnedMemory is null) return run.SystemPrompt;
        var text = new StringBuilder(run.SystemPrompt);
        if (run.PinnedMemory is { Length: > 0 } pinned)
            text.Append("\n\n<pinned_memory>\n").Append(pinned.Trim()).Append("\n</pinned_memory>");
        if (session.Summary is { } summary)
            text.Append("\n\n<conversation_summary compactions=\"").Append(session.Compactions).Append("\">\n")
                .Append(summary.Trim()).Append("\n</conversation_summary>");
        return text.ToString();
    }

    /// <summary>Summarize and rewrite the journal. Returns the summary call's usage.</summary>
    public async Task<NoeAgentUsage> CompactAsync(NoeRunContext run, CancellationToken ct)
    {
        var session = run.Session;
        var split = TailStart(session.Messages, ContextWindow(run.Endpoint.ModelId));
        if (split <= 0) return default;
        var older = session.Messages.Take(split).ToList();
        var kept = session.Messages.Skip(split).ToList();
        var prompt = new StringBuilder();
        if (session.Summary is { } previous)
            prompt.Append("Earlier summary:\n").Append(previous).Append("\n\n");
        prompt.Append("Conversation to summarize:\n");
        foreach (var message in older) Render(prompt, message);
        prompt.Append("\n\n").Append(Instructions);

        var request = new NoeModelRequest(run.Endpoint, run.Credential,
            "You write precise handoff summaries of engineering conversations.",
            [NoeChatMessage.UserText(Clip(prompt.ToString(), ContextWindow(run.Endpoint.ModelId)))], [],
            MaxOutputTokens: 2_000, CacheKey: session.SessionId);
        var summary = new StringBuilder();
        NoeAgentUsage usage = default;
        await foreach (var item in model.StreamAsync(request, ct).WithCancellation(ct))
        {
            if (item is NoeModelEvent.TextDelta delta) summary.Append(delta.Text);
            else if (item is NoeModelEvent.Usage u)
                usage = new(u.InputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, u.CostUsd);
        }
        if (usage != default) await run.Observer.OnUsageAsync(run.Endpoint.ModelId, usage, CancellationToken.None);
        if (summary.Length == 0) throw new NoeModelException(NoeModelErrorKind.Other, "Compaction returned no summary.");
        // Providers need a user message to answer. Mid-turn the summary already holds the request.
        if (kept.Count == 0) kept.Add(NoeChatMessage.UserText("Continue from the conversation summary."));
        // Pinned memory is restated verbatim so no compaction can paraphrase it away.
        if (run.PinnedMemory is { Length: > 0 } pinned)
            summary.Append("\n\n## Pinned project memory\n").Append(pinned.Trim());
        store.Compact(session, summary.ToString().Trim(), kept);
        return usage;
    }

    /// <summary>Find the newest user message such that the tail fits the tail budget. Zero means nothing to drop.</summary>
    internal int TailStart(IReadOnlyList<NoeChatMessage> messages, long window)
    {
        var budget = (long)(window * _options.TailShare);
        var best = -1;
        for (var i = messages.Count - 1; i > 0; i--)
        {
            if (messages[i].Role != NoeChatRole.User || messages[i].Parts.Any(p => p is NoeContentPart.ToolResult)) continue;
            if (EstimateTokens(messages.Skip(i)) > budget && best > 0) break;
            best = i;
        }
        // No user boundary in the tail: summarize everything but keep the history consistent.
        return best > 0 ? best : messages.Count;
    }

    private static void Render(StringBuilder text, NoeChatMessage message)
    {
        foreach (var part in message.Parts)
        {
            text.Append(part switch
            {
                NoeContentPart.Text t => $"\n[{message.Role}] {t.Value}",
                NoeContentPart.ToolCall c => $"\n[tool call {c.Name}] {Clip(c.ArgumentsJson, 600)}",
                NoeContentPart.ToolResult r => $"\n[tool result{(r.IsError ? " error" : "")}] {Clip(r.Content, 2_000)}",
                NoeContentPart.File f => $"\n[{message.Role} attached {f.Name} ({f.MediaType})]",
                _ => "",
            });
        }
    }

    private static string Clip(string text, long maxTokens)
    {
        var max = (int)Math.Min(int.MaxValue / 2, maxTokens * 3);
        return text.Length <= max ? text : text[..(max / 3)] + "\n[…]\n" + text[^(max * 2 / 3)..];
    }
}
