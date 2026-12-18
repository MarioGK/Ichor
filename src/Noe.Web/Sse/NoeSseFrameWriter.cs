using System.Buffers.Text;
using Noe.Contracts.Queues;

namespace Noe.Web.Sse;

/// <summary>Per-connection constants handed to <see cref="INoeSseFrameWriter"/>.</summary>
public sealed record NoeSseFrameContext(string ConnectionId, NoeSseViewer Viewer);

/// <summary>
/// Turns committed <c>stream_events</c> entries into SSE frames for one connection. Frames must be viewer-independent
/// so one rendering can be shared through <see cref="IDatastarFrameStream.WriteRawFrameAsync"/> (plan §18.5 rule 7);
/// packet U05 replaces the default with the fragment renderer and the shared <c>(stream_seq, kind)</c> render cache.
/// Every frame for an entry must carry <c>id: {entry.Seq}</c>.
/// </summary>
public interface INoeSseFrameWriter
{
    ValueTask WriteAsync(StreamEntry entry, IDatastarFrameStream stream, NoeSseFrameContext context, CancellationToken ct);
}

/// <summary>Default frame writer: a cursor-only <c>datastar-patch-signals {"_seq":N}</c> with <c>id: N</c>.</summary>
public sealed class CursorSignalFrameWriter : INoeSseFrameWriter
{
    public ValueTask WriteAsync(StreamEntry entry, IDatastarFrameStream stream, NoeSseFrameContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(entry);
        ArgumentNullException.ThrowIfNull(stream);

        // {"_seq":<int64>} is at most 29 bytes; the array must outlive the (possibly asynchronous) write.
        byte[] json = new byte[29];
        "{\"_seq\":"u8.CopyTo(json);
        int length = 8;
        Utf8Formatter.TryFormat(entry.Seq, json.AsSpan(length), out int written);
        length += written;
        json[length++] = (byte)'}';
        return stream.PatchSignalsAsync(json.AsMemory(0, length), onlyIfMissing: false, entry.Seq, ct);
    }
}
