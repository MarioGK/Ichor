using Microsoft.AspNetCore.Http;
using Noe.Contracts.Queues;

namespace Noe.Web.Sse;

public enum FatMorphReason
{
    /// <summary>The client's cursor is older than the stream's retention floor: the events it missed are gone.</summary>
    BehindRetentionFloor,

    /// <summary>The connection fell more than <c>MaxLagEvents</c> / <c>MaxLagBytes</c> behind and skipped ahead.</summary>
    LagExceeded,
}

/// <summary>Everything a fat-morph provider needs to re-render the subscribed regions for one connection.</summary>
/// <param name="RequestedCursor">The cursor the client asked to resume from.</param>
/// <param name="ResumeCursor">The stream position the morph must represent; live streaming continues after it.
/// Morph frames should carry it as their event id so the client's <c>Last-Event-ID</c> jumps forward.</param>
public sealed record FatMorphContext(
    HttpContext HttpContext,
    string ConnectionId,
    NoeSseViewer Viewer,
    TopicSet Topics,
    FatMorphReason Reason,
    long RequestedCursor,
    long ResumeCursor,
    long RetentionFloor);

/// <summary>
/// Writes a revisioned "fat morph" (plan §5.8, §18.5 rule 5): a full re-render of the subscribed regions from
/// authoritative state, used when replay cannot bridge the gap. Packet U05 supplies the region renderer.
/// </summary>
public interface IFatMorphProvider
{
    ValueTask WriteFatMorphAsync(FatMorphContext context, IDatastarFrameStream stream, CancellationToken ct);
}

/// <summary>
/// Fallback provider: one <c>datastar-patch-signals {"_resync":true}</c> event tagged with the resume cursor. The shell
/// reacts to <c>_resync</c> by reloading the page, which re-renders every region from authoritative state.
/// </summary>
public sealed class SignalResyncFatMorphProvider : IFatMorphProvider
{
    private static readonly ReadOnlyMemory<byte> ResyncSignals = """{"_resync":true}"""u8.ToArray();

    public ValueTask WriteFatMorphAsync(FatMorphContext context, IDatastarFrameStream stream, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(stream);
        return stream.PatchSignalsAsync(ResyncSignals, onlyIfMissing: false, context.ResumeCursor, ct);
    }
}
