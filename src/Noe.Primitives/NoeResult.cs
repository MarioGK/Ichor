using System.Diagnostics.CodeAnalysis;

namespace Noe.Primitives;

public enum NoeErrorCode
{
    CapabilityNotSupported,
    StaleTerm,
    StaleEpoch,
    AuthorityUnavailable,
    IdempotencyConflict,
    ReplayDivergence,
    PolicyDenied,
    ClockSkewQuarantined,
    NotFound,
    ValidationFailed,
    Conflict,
    RateLimited,
    BudgetExceeded,
    EvacuationIncomplete
}

public sealed record NoeError(NoeErrorCode Code, string Message);

public sealed class NoeResult<T>
{
    private readonly T? _value;

    private NoeResult(T value) => _value = value;

    private NoeResult(NoeError error) => Error = error ?? throw new ArgumentNullException(nameof(error));

    [MemberNotNullWhen(false, nameof(Error))]
    public bool IsSuccess => Error is null;

    public NoeError? Error { get; }

    public T Value => IsSuccess ? _value! : throw new InvalidOperationException(Error.Message);

    public static NoeResult<T> Success(T value) => new(value);
    public static NoeResult<T> Failure(NoeError error) => new(error);
    public static NoeResult<T> Failure(NoeErrorCode code, string message) => Failure(new NoeError(code, message));
}
