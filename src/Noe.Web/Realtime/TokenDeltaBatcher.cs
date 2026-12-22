using System.Buffers;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Ui;

namespace Noe.Web.Realtime;

/// <summary>Consecutive <c>token.delta</c> events for one (thread, block) waiting to be merged into one.</summary>
internal sealed class PendingDelta(RoutedEvent first)
{
    private readonly StringBuilder _text = new(first.Delta!.Text);
    private NoeRealtimeEvent _last = first.Event;
    private int _count = first.Delta!.Count;
    private int _merged = 1;
    private string? _authorRole = first.Delta!.AuthorRole;
    private string? _authorLabel = first.Delta!.AuthorLabel;

    public RoutedEvent First { get; } = first;

    public int Length => _text.Length;

    public bool CanMerge(RoutedEvent next) =>
        next.IsLocal == First.IsLocal
        && next.Event.WorkspaceId == First.Event.WorkspaceId
        && string.Equals(next.Delta!.ThreadId, First.Delta!.ThreadId, StringComparison.Ordinal)
        && string.Equals(next.Delta.BlockId, First.Delta.BlockId, StringComparison.Ordinal)
        && (next.Delta.AuthorRole is null || _authorRole is null || string.Equals(next.Delta.AuthorRole, _authorRole, StringComparison.Ordinal))
        && (next.Delta.AuthorLabel is null || _authorLabel is null || string.Equals(next.Delta.AuthorLabel, _authorLabel, StringComparison.Ordinal));

    public void Merge(RoutedEvent next)
    {
        _text.Append(next.Delta!.Text);
        _count += next.Delta.Count;
        _merged++;
        _last = next.Event;
        _authorRole ??= next.Delta.AuthorRole;
        _authorLabel ??= next.Delta.AuthorLabel;
    }

    public NoeRealtimeEvent Build()
    {
        if (_merged == 1)
            return First.Event;

        var buffer = new ArrayBufferWriter<byte>(_text.Length + 160);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("threadId", First.Delta!.ThreadId);
            if (First.Delta.BlockId is { } block)
                writer.WriteString("blockId", block);
            else
                writer.WriteNull("blockId");
            writer.WriteString("text", _text.ToString());
            writer.WriteNumber("count", _count);
            if (_authorRole is not null)
                writer.WriteString("authorRole", _authorRole);
            if (_authorLabel is not null)
                writer.WriteString("authorLabel", _authorLabel);
            writer.WriteEndObject();
        }

        return First.Event with
        {
            Sequence = _last.Sequence,
            CreatedAt = _last.CreatedAt,
            PayloadJson = Encoding.UTF8.GetString(buffer.WrittenSpan),
        };
    }
}
