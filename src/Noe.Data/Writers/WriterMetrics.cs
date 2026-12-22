using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Noe.Data.Writers;

public readonly record struct WriterMetrics(
    long TotalBatches, long TotalItems, long Retries, long BusyErrors, long Rollbacks, long LastCommitSeq);

internal sealed class WriterDiagnostics(string database)
{
    private static readonly Meter Meter = new("Noe.Data.Writers");
    private static readonly Histogram<double> QueueTime = Meter.CreateHistogram<double>("noe.db.writer.queue_ms", "ms");
    private static readonly Histogram<int> BatchSize = Meter.CreateHistogram<int>("noe.db.writer.batch_size", "{item}");
    private static readonly Histogram<double> CommitTime = Meter.CreateHistogram<double>("noe.db.writer.commit_ms", "ms");
    private readonly KeyValuePair<string, object?> _tag = new("db.name", database);
    private long _batches, _items, _retries, _busy, _rollbacks, _lastCommitSeq;

    public WriterMetrics Snapshot => new(
        Interlocked.Read(ref _batches), Interlocked.Read(ref _items), Interlocked.Read(ref _retries),
        Interlocked.Read(ref _busy), Interlocked.Read(ref _rollbacks), Interlocked.Read(ref _lastCommitSeq));

    public void Dequeued(long queuedAt)
    {
        if (QueueTime.Enabled)
            QueueTime.Record(Stopwatch.GetElapsedTime(queuedAt).TotalMilliseconds, _tag);
    }

    public void Busy() => Interlocked.Increment(ref _busy);
    public void Retried() => Interlocked.Increment(ref _retries);
    public void RolledBack() => Interlocked.Increment(ref _rollbacks);

    public void Committed(long seq, long startedAt)
    {
        Interlocked.Exchange(ref _lastCommitSeq, seq);
        if (CommitTime.Enabled)
            CommitTime.Record(Stopwatch.GetElapsedTime(startedAt).TotalMilliseconds, _tag);
    }

    public void Batch(int count)
    {
        Interlocked.Increment(ref _batches);
        Interlocked.Add(ref _items, count);
        if (BatchSize.Enabled)
            BatchSize.Record(count, _tag);
    }
}
