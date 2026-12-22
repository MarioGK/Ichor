using System.Text;
using Noe.Primitives;

namespace Noe.Execution.Events;

public enum JournalFrameKind
{
    TextBlock,
    ReasoningBlock,
    ToolCallStarted,
    ToolCallCompleted,
    CompactionTriggered,
    SubagentSpawned,
    TurnCompleted,
    TurnFailed,
}

/// <summary>
/// A journal frame body before framing. The appender (D-packet journal writer) adds <c>frameId</c>, <c>seq</c>,
/// <c>gen</c>, hash chaining and the fsync-then-commit protocol of §5.9.
/// </summary>
public sealed record JournalFrameDraft(
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    RunId RunId,
    RunAttemptId? AttemptId,
    JournalFrameKind Kind,
    string BodyJson,
    DateTimeOffset At);

/// <summary>
/// Durable thread journal writer. One call is one durable write (one grouped flush); the event sink batches every frame
/// produced by one ingested event into one call and never writes per token.
/// </summary>
public interface IJournalFrameAppender
{
    /// <summary>Appends the frames durably and returns the journal sequence of the last frame.</summary>
    ValueTask<long> AppendAsync(IReadOnlyList<JournalFrameDraft> frames, CancellationToken ct);
}

/// <summary>A Markdown block closed by a block boundary, a tool call, a turn end or an explicit close.</summary>
/// <param name="Text">The complete block text, for <c>block.final</c>.</param>
/// <param name="UnjournaledText">The suffix of <paramref name="Text"/> not yet written by a partial (5 s) flush.</param>
internal readonly record struct CompletedBlock(string Text, string UnjournaledText)
{
    public bool IsContinuation => UnjournaledText.Length != Text.Length;
}

/// <summary>
/// Incremental, lossless Markdown block splitter for streamed deltas. Block boundaries: a blank line outside a fence
/// (<c>\n\n</c>), the closing line of a fenced code block, the start of a fence, and ATX headings (a heading is a block of
/// its own). Only complete lines are classified; the trailing partial line stays pending. Concatenating every emitted
/// block plus the pending text reproduces the input exactly.
/// </summary>
internal sealed class MarkdownBlockSplitter
{
    private readonly StringBuilder _block = new();
    private readonly StringBuilder _line = new();
    private bool _blockHasContent;
    private bool _inFence;
    private char _fenceChar;
    private int _fenceLength;

    /// <summary>Characters at the head of the pending text (block + partial line) already journaled by a partial flush.</summary>
    private int _journaled;

    public bool HasPending => _block.Length > 0 || _line.Length > 0;

    public int PendingLength => _block.Length + _line.Length;

    /// <summary>Pending characters not yet written by a partial flush.</summary>
    public int UnjournaledLength => Math.Max(0, PendingLength - _journaled);

    public void Append(string text, List<CompletedBlock> completed)
    {
        int start = 0;
        while (start < text.Length)
        {
            int newline = text.IndexOf('\n', start);
            if (newline < 0)
            {
                _line.Append(text, start, text.Length - start);
                return;
            }

            _line.Append(text, start, newline - start + 1);
            start = newline + 1;
            ProcessLine(completed);
        }
    }

    /// <summary>Returns the pending text not yet journaled and marks it journaled (partial, block stays open).</summary>
    public string TakeUnjournaled()
    {
        int total = PendingLength;
        if (_journaled >= total)
            return string.Empty;

        int start = _journaled;
        int length = total - start;
        _journaled = total;

        int blockLen = _block.Length;
        if (start >= blockLen)
            return _line.ToString(start - blockLen, length);

        if (_line.Length == 0)
            return _block.ToString(start, length);

        return string.Create(length, (Block: _block, Line: _line, Start: start, BlockLen: blockLen), static (dest, state) =>
        {
            int fromBlock = state.BlockLen - state.Start;
            state.Block.CopyTo(state.Start, dest[..fromBlock], fromBlock);
            state.Line.CopyTo(0, dest[fromBlock..], dest.Length - fromBlock);
        });
    }

    /// <summary>Force-closes the current block including the partial line (tool call, turn end).</summary>
    public CompletedBlock? Close()
    {
        if (!HasPending)
            return null;

        _block.Append(_line);
        _line.Clear();
        bool hasContent = _blockHasContent || !IsBlank(_block);
        var block = EmitBlock();
        _inFence = false;
        _fenceChar = '\0';
        _fenceLength = 0;
        _journaled = 0;
        return hasContent ? block : null;
    }

    private void ProcessLine(List<CompletedBlock> completed)
    {
        string line = _line.ToString();
        _line.Clear();
        var content = line.AsSpan().TrimEnd("\r\n");

        if (_inFence)
        {
            _block.Append(line);
            if (IsFenceClose(content, _fenceChar, _fenceLength))
            {
                _inFence = false;
                completed.Add(EmitBlock());
            }
            return;
        }

        if (IsBlank(content))
        {
            _block.Append(line);
            if (_blockHasContent)
                completed.Add(EmitBlock());
            return;
        }

        if (TryParseFenceOpen(content, out char fenceChar, out int fenceLength))
        {
            if (_blockHasContent)
                completed.Add(EmitBlock());
            _block.Append(line);
            _blockHasContent = true;
            _inFence = true;
            _fenceChar = fenceChar;
            _fenceLength = fenceLength;
            return;
        }

        if (IsAtxHeading(content))
        {
            if (_blockHasContent)
                completed.Add(EmitBlock());
            _block.Append(line);
            _blockHasContent = true;
            completed.Add(EmitBlock());
            return;
        }

        _block.Append(line);
        _blockHasContent = true;
    }

    private CompletedBlock EmitBlock()
    {
        string text = _block.ToString();
        _block.Clear();
        _blockHasContent = false;
        int journaledHere = Math.Min(_journaled, text.Length);
        _journaled -= journaledHere;
        return new CompletedBlock(text, text[journaledHere..]);
    }

    private static bool IsBlank(ReadOnlySpan<char> content) => content.IsWhiteSpace();

    private static bool IsBlank(StringBuilder content)
    {
        foreach (var chunk in content.GetChunks())
        {
            if (!chunk.Span.IsWhiteSpace())
                return false;
        }
        return true;
    }

    private static int LeadingSpaces(ReadOnlySpan<char> content)
    {
        int spaces = 0;
        while (spaces < content.Length && content[spaces] == ' ')
            spaces++;
        return spaces;
    }

    private static bool TryParseFenceOpen(ReadOnlySpan<char> content, out char fenceChar, out int length)
    {
        fenceChar = '\0';
        length = 0;
        int indent = LeadingSpaces(content);
        if (indent > 3 || indent >= content.Length)
            return false;
        char c = content[indent];
        if (c is not ('`' or '~'))
            return false;
        int run = 0;
        while (indent + run < content.Length && content[indent + run] == c)
            run++;
        if (run < 3)
            return false;
        // A backtick fence's info string cannot contain backticks (CommonMark).
        if (c == '`' && content[(indent + run)..].Contains('`'))
            return false;
        fenceChar = c;
        length = run;
        return true;
    }

    private static bool IsFenceClose(ReadOnlySpan<char> content, char fenceChar, int openLength)
    {
        int indent = LeadingSpaces(content);
        if (indent > 3)
            return false;
        int run = 0;
        while (indent + run < content.Length && content[indent + run] == fenceChar)
            run++;
        return run >= openLength && content[(indent + run)..].IsWhiteSpace();
    }

    private static bool IsAtxHeading(ReadOnlySpan<char> content)
    {
        int indent = LeadingSpaces(content);
        if (indent > 3)
            return false;
        int hashes = 0;
        while (indent + hashes < content.Length && content[indent + hashes] == '#')
            hashes++;
        if (hashes is < 1 or > 6)
            return false;
        int after = indent + hashes;
        return after == content.Length || content[after] is ' ' or '\t';
    }
}
