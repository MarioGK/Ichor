using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>Managed providers that can recheck the authorized ledger attempt immediately before DELETE.</summary>
public interface IAttemptBoundSandboxDeleter
{
    Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, int expectedAttempt, CancellationToken ct);
}

/// <summary>
/// Required verifier consulted by <see cref="Agent37SandboxProvider.DeleteAsync"/> before issuing
/// a destructive <c>DELETE /v1/instances/{id}</c> call (§10.6, T19-B2).
/// </summary>
public interface IDeletionReceiptVerifier
{
    /// <summary>
    /// Returns true if <paramref name="receiptId"/> is a verified, durable deletion receipt
    /// authorizing deletion of <paramref name="id"/>.
    /// </summary>
    Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct);
}

/// <summary>
/// Marker interface for supplemental deletion receipt verifiers (such as ephemeral builder/hygiene verifiers)
/// that compose with the primary <see cref="IDeletionReceiptVerifier"/> via <see cref="CompositeDeletionReceiptVerifier"/>
/// without shadowing <c>TryAddSingleton&lt;IDeletionReceiptVerifier&gt;</c> registrations from lifecycle services.
/// </summary>
public interface ISupplementalDeletionReceiptVerifier : IDeletionReceiptVerifier
{
}

/// <summary>
/// Generation- and state-bound verification outcome returned by <see cref="IGenerationBoundDeletionReceiptVerifier"/> (T19-B2).
/// </summary>
public sealed record DeletionReceiptVerification(
    bool IsVerified,
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    JournalGeneration Generation,
    SandboxState State,
    bool IsEphemeral = false,
    string? FailureReason = null)
{
    public static DeletionReceiptVerification Verified(
        SandboxId sandboxId,
        SandboxExternalId externalId,
        JournalGeneration generation,
        SandboxState state = SandboxState.Deleting,
        bool isEphemeral = false) =>
        new(true, sandboxId, externalId, generation, state, isEphemeral, FailureReason: null);

    public static DeletionReceiptVerification Rejected(SandboxExternalId externalId, string reason) =>
        new(false, default, externalId, default, SandboxState.Provisioning, IsEphemeral: false, FailureReason: reason);
}

/// <summary>
/// Extended <see cref="IDeletionReceiptVerifier"/> that returns generation-bound <see cref="SandboxState.Deleting"/>
/// and sandbox identity proof for <see cref="Agent37SandboxProvider.DeleteAsync"/> (T19-B2).
/// </summary>
public interface IGenerationBoundDeletionReceiptVerifier : IDeletionReceiptVerifier
{
    Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id,
        DeletionReceiptId receiptId,
        CancellationToken ct);

    // A verifier without access to the dispatch ledger cannot vouch for a particular attempt.
    Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct, int? expectedAttemptNo) =>
        expectedAttemptNo is null
            ? VerifyAuthorizationAsync(id, receiptId, ct)
            : Task.FromResult(DeletionReceiptVerification.Rejected(id, "Cannot verify the deletion attempt."));
}

/// <summary>
/// Fail-closed default <see cref="IDeletionReceiptVerifier"/> used whenever no real evacuation or
/// ephemeral deletion verifier is wired. Always refuses every deletion request (T19-B2).
/// </summary>
public sealed class RejectAllDeletionReceiptVerifier : IGenerationBoundDeletionReceiptVerifier
{
    public static RejectAllDeletionReceiptVerifier Instance { get; } = new();

    public Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct) =>
        Task.FromResult(false);

    public Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id,
        DeletionReceiptId receiptId,
        CancellationToken ct) =>
        Task.FromResult(DeletionReceiptVerification.Rejected(
            id,
            "No deletion receipt verifier is configured; destructive DELETE fails closed by default."));
}

/// <summary>
/// Composes multiple <see cref="IDeletionReceiptVerifier"/> instances (for example, S04b's
/// evacuation verifier and S05's <c>EphemeralDeletionReceiptVerifier</c>), authorizing deletion
/// if and only if at least one constituent verifier affirmatively validates the receipt (T19-B2, T19-H10).
/// </summary>
public sealed class CompositeDeletionReceiptVerifier : IGenerationBoundDeletionReceiptVerifier
{
    private readonly IReadOnlyList<IDeletionReceiptVerifier> _verifiers;

    public CompositeDeletionReceiptVerifier(IEnumerable<IDeletionReceiptVerifier> verifiers)
    {
        ArgumentNullException.ThrowIfNull(verifiers);

        var list = new List<IDeletionReceiptVerifier>();
        foreach (IDeletionReceiptVerifier verifier in verifiers)
        {
            if (verifier is null || ReferenceEquals(verifier, this) || verifier is RejectAllDeletionReceiptVerifier)
                continue;

            if (!list.Contains(verifier))
                list.Add(verifier);
        }

        _verifiers = list;
    }

    public CompositeDeletionReceiptVerifier(params IDeletionReceiptVerifier[] verifiers)
        : this((IEnumerable<IDeletionReceiptVerifier>)verifiers)
    {
    }

    public IReadOnlyList<IDeletionReceiptVerifier> Verifiers => _verifiers;

    public async Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(id.Value) || string.IsNullOrWhiteSpace(receiptId.Value) || _verifiers.Count == 0)
            return false;

        foreach (IDeletionReceiptVerifier verifier in _verifiers)
        {
            if (verifier is IGenerationBoundDeletionReceiptVerifier bound)
            {
                DeletionReceiptVerification auth = await bound.VerifyAuthorizationAsync(id, receiptId, ct).ConfigureAwait(false);
                if (IsValidBoundAuthorization(id, auth))
                    return true;
            }
            else if (await verifier.IsVerifiedAsync(id, receiptId, ct).ConfigureAwait(false))
            {
                return true;
            }
        }

        return false;
    }

    public Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id,
        DeletionReceiptId receiptId,
        CancellationToken ct) =>
        VerifyAuthorizationAsync(id, receiptId, ct, expectedAttemptNo: null);

    public async Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct, int? expectedAttemptNo)
    {
        if (string.IsNullOrWhiteSpace(id.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return DeletionReceiptVerification.Rejected(id, "SandboxExternalId and DeletionReceiptId are required.");

        if (_verifiers.Count == 0)
            return DeletionReceiptVerification.Rejected(id, "No constituent deletion receipt verifiers are configured.");

        string? lastFailure = null;
        foreach (IDeletionReceiptVerifier verifier in _verifiers)
        {
            if (verifier is IGenerationBoundDeletionReceiptVerifier bound)
            {
                var auth = expectedAttemptNo.HasValue
                    ? await bound.VerifyAuthorizationAsync(id, receiptId, ct, expectedAttemptNo).ConfigureAwait(false)
                    : await bound.VerifyAuthorizationAsync(id, receiptId, ct).ConfigureAwait(false);
                if (IsValidBoundAuthorization(id, auth))
                    return auth;

                lastFailure = auth.FailureReason ?? lastFailure;
            }
            else if (expectedAttemptNo is null && await verifier.IsVerifiedAsync(id, receiptId, ct).ConfigureAwait(false))
            {
                return DeletionReceiptVerification.Verified(
                    sandboxId: new SandboxId(id.Value),
                    externalId: id,
                    generation: new JournalGeneration(1),
                    state: SandboxState.Deleting,
                    isEphemeral: false);
            }
        }

        return DeletionReceiptVerification.Rejected(
            id,
            lastFailure ?? $"DeletionReceiptId '{receiptId.Value}' was not verified by any registered verifier.");
    }

    internal static bool IsValidBoundAuthorization(SandboxExternalId requestedId, DeletionReceiptVerification auth) =>
        auth.IsVerified &&
        auth.ExternalId == requestedId &&
        !string.IsNullOrWhiteSpace(auth.SandboxId.Value) &&
        auth.Generation.Value > 0 &&
        auth.State == SandboxState.Deleting;
}

/// <summary>
/// Exception thrown when <see cref="Agent37SandboxProvider.DeleteAsync"/> refuses to execute deletion
/// because the <see cref="DeletionReceiptId"/> is missing or failed verification (§10.6).
/// </summary>
public sealed class Agent37DeletionRefusedException : InvalidOperationException
{
    public Agent37DeletionRefusedException(SandboxExternalId externalId, DeletionReceiptId receiptId, string message)
        : base(message)
    {
        ExternalId = externalId;
        ReceiptId = receiptId;
    }

    public SandboxExternalId ExternalId { get; }
    public DeletionReceiptId ReceiptId { get; }
}
