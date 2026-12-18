namespace Noe.Data.Backup;

/// <summary>
/// Raised when a backup or restore encounters a forbidden security condition,
/// such as plaintext vault key material, path traversal, or an escaping symlink.
/// </summary>
public sealed class BackupSecurityException : InvalidOperationException
{
    public BackupSecurityException(string message, string? offendingPath = null, Exception? innerException = null)
        : base(message, innerException)
    {
        OffendingPath = offendingPath;
    }

    public string? OffendingPath { get; }
}

/// <summary>
/// Raised when backup manifest verification, file digest checking, or SQLite integrity checking fails.
/// </summary>
public sealed class BackupVerificationException : InvalidOperationException
{
    public BackupVerificationException(string message, IReadOnlyList<string>? errors = null, Exception? innerException = null)
        : base(message, innerException)
    {
        Errors = errors ?? [message];
    }

    public IReadOnlyList<string> Errors { get; }
}

/// <summary>
/// Raised when <see cref="RestoreService.RestoreAsync"/> is invoked against a non-empty target data directory.
/// </summary>
public sealed class RestoreTargetNotEmptyException : InvalidOperationException
{
    public RestoreTargetNotEmptyException(string targetDataDir)
        : base($"Restore target directory '{targetDataDir}' must be empty before restoring a backup.")
    {
        TargetDataDir = targetDataDir;
    }

    public string TargetDataDir { get; }
}
