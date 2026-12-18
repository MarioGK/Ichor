using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Noe.Execution.Events;

/// <summary>Meter <c>Noe.Execution.Events</c>: queue/lane outcomes and stream demand counters (§23.2). Tags carry no PII.</summary>
internal static class ExecutionEventsTelemetry
{
    public const string MeterName = "Noe.Execution.Events";

    private static readonly Meter Meter = new(MeterName);

    public static readonly Counter<long> EffectsEnqueued = Meter.CreateCounter<long>("noe.effects.enqueued");
    public static readonly Counter<long> EffectsDispatched = Meter.CreateCounter<long>("noe.effects.dispatched");
    public static readonly Counter<long> EffectsOutcome = Meter.CreateCounter<long>("noe.effects.outcome");
    public static readonly Counter<long> EffectsRetired = Meter.CreateCounter<long>("noe.effects.retired");
    public static readonly Counter<long> SlotWaitTimeouts = Meter.CreateCounter<long>("noe.effects.slot_wait_timeouts");
    public static readonly Counter<long> EventsIngested = Meter.CreateCounter<long>("noe.events.ingested");
    public static readonly Counter<long> EventsRejected = Meter.CreateCounter<long>("noe.events.rejected");
    public static readonly Counter<long> JournalWrites = Meter.CreateCounter<long>("noe.events.journal_writes");
    public static readonly Counter<long> StreamRows = Meter.CreateCounter<long>("noe.events.stream_rows");
    public static readonly Counter<long> TokenDeltasSuppressed = Meter.CreateCounter<long>("noe.events.token_deltas_suppressed");

    public static TagList Lane(string lane) => new() { { "lane", lane } };

    public static TagList Lane(string lane, string key, string value) => new() { { "lane", lane }, { key, value } };

    public static TagList Of(string key, string value) => new() { { key, value } };
}
