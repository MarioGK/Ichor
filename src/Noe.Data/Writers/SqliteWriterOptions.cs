namespace Noe.Data.Writers;

public sealed record SqliteWriterOptions
{
    internal static readonly TimeSpan InitialDelay = TimeSpan.FromMicroseconds(250);

    public int MaxBatchSize { get; init; } = 16;
    public int MaxBatchBytes { get; init; } = 1 << 20;
    public TimeSpan MaxBatchDuration { get; init; } = TimeSpan.FromMilliseconds(8);
    /// <summary>Monotonic clock used to decide when to stop admitting writes to a transaction.</summary>
    public TimeProvider TimeProvider { get; init; } = TimeProvider.System;

    /// <summary>Adaptive coalescing starts at 250 µs. Set to zero to drain only ready work.</summary>
    public TimeSpan MaxBatchDelay { get; init; } = TimeSpan.FromMilliseconds(2);
    public int ChannelCapacity { get; init; } = 4096;
    public int CacheSizeMb { get; init; } = 64;
    public int MmapSizeMb { get; init; } = 256;
    public int JournalSizeLimitMb { get; init; } = 128;

    internal void Validate()
    {
        ArgumentNullException.ThrowIfNull(TimeProvider);
        if (MaxBatchSize is < 1 or > 256)
            throw new ArgumentOutOfRangeException(nameof(MaxBatchSize));
        if (MaxBatchBytes is < 1 or > 1 << 20)
            throw new ArgumentOutOfRangeException(nameof(MaxBatchBytes));
        if (MaxBatchDuration <= TimeSpan.Zero || MaxBatchDuration > TimeSpan.FromMilliseconds(8))
            throw new ArgumentOutOfRangeException(nameof(MaxBatchDuration));
        if (MaxBatchDelay != TimeSpan.Zero &&
            (MaxBatchDelay < InitialDelay || MaxBatchDelay > TimeSpan.FromMilliseconds(2)))
            throw new ArgumentOutOfRangeException(nameof(MaxBatchDelay));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(ChannelCapacity);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(CacheSizeMb);
        ArgumentOutOfRangeException.ThrowIfNegative(MmapSizeMb);
        ArgumentOutOfRangeException.ThrowIfNegative(JournalSizeLimitMb);
    }
}
