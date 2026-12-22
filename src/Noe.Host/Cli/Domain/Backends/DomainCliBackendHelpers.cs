using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

internal static class CliPrincipal
{
    public static Principal LocalOperator { get; } = new(PrincipalKind.System, PeerTrustLevel: PeerTrustLevel.TrustedAdmin);
}

internal static class NoeErrorMapper
{
    public static DomainCliResult<T> FromError<T>(NoeError error)
    {
        var outcome = error.Code switch
        {
            NoeErrorCode.ValidationFailed => DomainCliOutcome.InvalidArguments,
            NoeErrorCode.PolicyDenied => DomainCliOutcome.PolicyRejected,
            NoeErrorCode.CapabilityNotSupported => DomainCliOutcome.InvalidArguments,
            NoeErrorCode.BudgetExceeded => DomainCliOutcome.PolicyRejected,
            NoeErrorCode.EvacuationIncomplete => DomainCliOutcome.OperationalFailure,
            _ => DomainCliOutcome.OperationalFailure,
        };

        return outcome switch
        {
            DomainCliOutcome.InvalidArguments => DomainCliResult<T>.Invalid(error.Code.ToString(), error.Message),
            DomainCliOutcome.PolicyRejected => DomainCliResult<T>.PolicyDenied(error.Code.ToString(), error.Message),
            _ => DomainCliResult<T>.Fail(error.Code.ToString(), error.Message),
        };
    }
}
