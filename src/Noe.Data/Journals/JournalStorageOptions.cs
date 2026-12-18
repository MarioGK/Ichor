namespace Noe.Data.Journals;

/// <summary>
/// Configuration for <see cref="ThreadJournalStore"/> and <see cref="AttachmentCasStore"/>.
/// </summary>
public sealed class JournalStorageOptions
{
    public const long DefaultAttachmentMaxBytes = 50L * 1024 * 1024;
    public const int DefaultMaxFrameLineBytes = 16 * 1024 * 1024;
    public const int DefaultChunkMaxBytes = 1024 * 1024;

    /// <summary>
    /// Root Noe data directory containing <c>journals/</c> and <c>attachments/cas/sha256/</c>.
    /// </summary>
    public string DataDirectory { get; set; } = string.Empty;

    /// <summary>
    /// Default maximum attachment size enforced by <see cref="AttachmentCasStore.StageAsync"/> (50 MiB).
    /// </summary>
    public long DefaultMaxAttachmentBytes { get; set; } = DefaultAttachmentMaxBytes;

    /// <summary>
    /// Maximum allowed byte length for a single serialized JSONL journal frame line.
    /// </summary>
    public int MaxFrameLineBytes { get; set; } = DefaultMaxFrameLineBytes;

    /// <summary>
    /// Default maximum chunk size returned by <see cref="ThreadJournalStore.ReadChunkAsync"/>.
    /// </summary>
    public int DefaultChunkSizeBytes { get; set; } = DefaultChunkMaxBytes;

    public string JournalsRootPath => Path.Combine(GetValidatedDataDirectory(), "journals");

    public string AttachmentCasRootPath => Path.Combine(GetValidatedDataDirectory(), "attachments", "cas", "sha256");

    internal string GetValidatedDataDirectory()
    {
        if (string.IsNullOrWhiteSpace(DataDirectory))
            throw new InvalidOperationException("JournalStorageOptions.DataDirectory must be configured.");

        return Path.GetFullPath(DataDirectory);
    }
}
