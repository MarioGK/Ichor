namespace Noe.Web.Streaming;

/// <summary>Optional: an <see cref="Noe.Abstractions.Queues.IEventStream"/> that can report its head sequence.</summary>
public interface INoeStreamPosition
{
    /// <summary>The highest committed <c>stream_seq</c> (0 when empty). Pages render it as their <c>rev</c>.</summary>
    long HeadSeq { get; }
}

/// <summary>Resolves the committed head of the registered event stream, or <see langword="null"/> when it is unknown.</summary>
public static class NoeStreamHeads
{
    /// <summary>
    /// The committed head, from (in order) a registered <see cref="INoeStreamPosition"/> adapter, a stream that reports
    /// its own position, or the SQLite stream engine. <see langword="null"/> means "unknown": callers must never
    /// substitute 0, which is a real position that replays everything after it.
    /// </summary>
    public static long? TryGet(Noe.Abstractions.Queues.IEventStream? events, INoeStreamPosition? position = null) =>
        position?.HeadSeq ?? events switch
        {
            INoeStreamPosition own => own.HeadSeq,
            Noe.Queues.Stream.SqliteEventStream sqlite => sqlite.HeadSeq,
            _ => null,
        };

    /// <summary><see cref="TryGet(Noe.Abstractions.Queues.IEventStream?, INoeStreamPosition?)"/> over a service provider.</summary>
    public static long? TryGet(IServiceProvider services)
    {
        ArgumentNullException.ThrowIfNull(services);
        return TryGet(
            services.GetService(typeof(Noe.Abstractions.Queues.IEventStream)) as Noe.Abstractions.Queues.IEventStream,
            services.GetService(typeof(INoeStreamPosition)) as INoeStreamPosition);
    }
}
