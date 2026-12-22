namespace Noe.Queues.Engine;

public sealed class QueueEngineOptions
{
    public string LeaseOwner { get; set; } = $"{Environment.MachineName}:{Environment.ProcessId}";
    public TimeSpan BackoffBase { get; set; } = TimeSpan.FromSeconds(1);
    public TimeSpan BackoffCap { get; set; } = TimeSpan.FromMinutes(5);
    public int PurgeBatchSize { get; set; } = 5000;
    public TimeSpan DedupeReceiptRetention { get; set; } = TimeSpan.FromDays(30);
    /// <summary>How long done and cancelled items stay. Their dedupe receipts start to count after that.</summary>
    public TimeSpan CompletedRetention { get; set; } = TimeSpan.FromDays(7);
    public bool EnableStartupRecovery { get; set; } = true;

    public void Validate()
    {
        if (string.IsNullOrWhiteSpace(LeaseOwner))
        {
            throw new ArgumentException("LeaseOwner must be non-empty.", nameof(LeaseOwner));
        }

        if (BackoffBase < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(BackoffBase), BackoffBase, "BackoffBase cannot be negative.");
        }

        if (BackoffCap < BackoffBase)
        {
            throw new ArgumentOutOfRangeException(nameof(BackoffCap), BackoffCap, "BackoffCap must be greater than or equal to BackoffBase.");
        }

        if (PurgeBatchSize <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(PurgeBatchSize), PurgeBatchSize, "PurgeBatchSize must be positive.");
        }

        if (CompletedRetention <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(CompletedRetention), CompletedRetention, "CompletedRetention must be positive.");
        }

        if (DedupeReceiptRetention <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(DedupeReceiptRetention), DedupeReceiptRetention, "DedupeReceiptRetention must be positive.");
        }
    }
}
