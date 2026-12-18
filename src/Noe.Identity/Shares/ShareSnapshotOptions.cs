namespace Noe.Identity.Shares;

/// <summary>
/// Configuration for shared read-only snapshot links (see plan §8.7 and §24.1 <c>[share]</c>).
/// </summary>
public sealed class ShareSnapshotOptions
{
    public const int DefaultExpiryDaysValue = 14;
    public const int DefaultMaxExpiryDaysValue = 90;
    public const int DefaultMaxTokenLengthValue = 512;

    /// <summary>
    /// Enables serving eligible snapshot links on the public listener (<c>/s/{token}</c>).
    /// Defaults to <c>false</c> per <c>[share].public_route = false</c>.
    /// </summary>
    public bool PublicRouteEnabled { get; set; }

    /// <summary>
    /// Default link lifetime in days when the caller does not specify an expiry.
    /// Defaults to <c>14</c> per <c>[share].default_expiry_days = 14</c>.
    /// </summary>
    public int DefaultExpiryDays { get; set; } = DefaultExpiryDaysValue;

    /// <summary>
    /// Hard upper bound on link lifetime in days.
    /// </summary>
    public int MaxExpiryDays { get; set; } = DefaultMaxExpiryDaysValue;

    /// <summary>
    /// Maximum accepted length of a serialized share capability token.
    /// </summary>
    public int MaxTokenLength { get; set; } = DefaultMaxTokenLengthValue;

    public void Validate()
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(DefaultExpiryDays);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(MaxExpiryDays);
        if (DefaultExpiryDays > MaxExpiryDays)
        {
            throw new ArgumentOutOfRangeException(
                nameof(DefaultExpiryDays),
                DefaultExpiryDays,
                "DefaultExpiryDays must not exceed MaxExpiryDays.");
        }

        ArgumentOutOfRangeException.ThrowIfLessThan(MaxTokenLength, 128);
    }
}
