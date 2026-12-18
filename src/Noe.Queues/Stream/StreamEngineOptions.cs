namespace Noe.Queues.Stream;

public sealed record StreamEngineOptions
{
    public long MaxRows { get; init; } = 100_000;
    public int RetentionHours { get; init; } = 24;
    public int InMemoryRingCapacity { get; init; } = 8_192;
    public int ReplayBatchLimit { get; init; } = 2_000;
    public int PurgeBatchSize { get; init; } = 5_000;
    public int MaxBoundTopicParameters { get; init; } = 64;

    public void Validate()
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(MaxRows);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(RetentionHours);
        ArgumentOutOfRangeException.ThrowIfNegative(InMemoryRingCapacity);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(ReplayBatchLimit);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(PurgeBatchSize);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(MaxBoundTopicParameters);
    }
}
