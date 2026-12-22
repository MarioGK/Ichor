using System.Globalization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Issues and verifies generation-bound deletion receipts exclusively for ephemeral builder and hygiene-child
/// sandboxes recorded in <see cref="IEphemeralSandboxRegistry"/> with <c>ZeroHostedWork == true</c> (T19-H10).
/// Composes with S04b's evacuation verifier via <see cref="CompositeDeletionReceiptVerifier"/> and rejects
/// every unregistered or production sandbox fail-closed.
/// </summary>
public sealed class EphemeralDeletionReceiptVerifier
    : IGenerationBoundDeletionReceiptVerifier,
      ISupplementalDeletionReceiptVerifier,
      IBuilderDeletionReceiptIssuer
{
    private readonly IEphemeralSandboxRegistry _registry;
    private readonly TimeProvider _timeProvider;

    public EphemeralDeletionReceiptVerifier(
        IEphemeralSandboxRegistry registry,
        TimeProvider? timeProvider = null)
    {
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async ValueTask<DeletionReceiptId> IssueEphemeralReceiptAsync(
        SandboxId sandboxId,
        SandboxExternalId externalId,
        string purpose,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(sandboxId.Value) || string.IsNullOrWhiteSpace(externalId.Value))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                "Cannot issue ephemeral deletion receipt without valid SandboxId and SandboxExternalId.");
        }

        if (!EphemeralSandboxPurposes.IsAllowed(purpose))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Cannot issue ephemeral deletion receipt for disallowed purpose '{purpose}'.");
        }

        EphemeralSandboxRecord? existing = await _registry.GetByExternalIdAsync(externalId, ct).ConfigureAwait(false);
        if (existing is null)
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Refused to issue ephemeral deletion receipt for unregistered sandbox '{externalId.Value}'.");
        }

        if (existing.LocalId != sandboxId ||
            !existing.ZeroHostedWork ||
            existing.Generation.Value <= 0 ||
            !EphemeralSandboxPurposes.IsAllowed(existing.Purpose))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Refused to issue ephemeral deletion receipt for '{externalId.Value}': registry identity, generation, purpose, or ZeroHostedWork invariant mismatch.");
        }

        DeletionReceiptId candidateReceipt = ComputeGenerationBoundReceiptId(existing);
        EphemeralSandboxRecord? bound = await _registry
            .MarkDeletingAndBindReceiptAsync(externalId, candidateReceipt, _timeProvider.GetUtcNow(), ct)
            .ConfigureAwait(false);

        if (bound is null || bound.IssuedReceiptId is not { } issued || string.IsNullOrWhiteSpace(issued.Value))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                candidateReceipt,
                $"Failed to transition registered ephemeral sandbox '{externalId.Value}' into Deleting state.");
        }

        return issued;
    }

    public async Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct)
    {
        DeletionReceiptVerification auth = await VerifyAuthorizationAsync(id, receiptId, ct).ConfigureAwait(false);
        return CompositeDeletionReceiptVerifier.IsValidBoundAuthorization(id, auth);
    }

    public async Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id,
        DeletionReceiptId receiptId,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(id.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return DeletionReceiptVerification.Rejected(id, "SandboxExternalId and DeletionReceiptId are required.");

        EphemeralSandboxRecord? record = await _registry.GetByExternalIdAsync(id, ct).ConfigureAwait(false);
        if (record is null)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Sandbox '{id.Value}' is not a registered ephemeral builder/hygiene sandbox.");
        }

        if (!record.ZeroHostedWork)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Sandbox '{id.Value}' does not satisfy ZeroHostedWork == true.");
        }

        if (record.Generation.Value <= 0 || string.IsNullOrWhiteSpace(record.LocalId.Value))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' is missing valid LocalId or Generation.");
        }

        if (!EphemeralSandboxPurposes.IsAllowed(record.Purpose))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' purpose '{record.Purpose}' is not allowed.");
        }

        if (record.State is not (EphemeralSandboxState.Deleting or EphemeralSandboxState.DeleteFailedPendingRetry))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' is in state '{record.State}' (must be Deleting).");
        }

        if (record.IssuedReceiptId is not { } expectedReceipt || expectedReceipt != receiptId)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"DeletionReceiptId '{receiptId.Value}' does not match the generation-bound ephemeral receipt for '{id.Value}'.");
        }

        return DeletionReceiptVerification.Verified(
            sandboxId: record.LocalId,
            externalId: record.ExternalId,
            generation: record.Generation,
            state: SandboxState.Deleting,
            isEphemeral: true);
    }

    private static DeletionReceiptId ComputeGenerationBoundReceiptId(EphemeralSandboxRecord record)
    {
        string seed = string.Create(
            CultureInfo.InvariantCulture,
            $"ephemeral:{record.Purpose}:{record.LocalId.Value}:{record.ExternalId.Value}:{record.Generation.Value}");
        string hash = Sha256Digest.Compute(seed).Value[..32];
        return new DeletionReceiptId($"ephemeral-{record.Purpose}-{hash}");
    }
}
