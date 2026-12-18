using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Lifecycle;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Read-only orphan and state drift reconciler comparing <see cref="ISandboxProvider.ListByMetadataAsync"/>
/// (<c>{"noe_managed":"true", ...}</c>) and <see cref="IMeshProvider.ListPeersAsync"/> against known local registry rows (S02).
/// NEVER auto-deletes provider instances or mesh peers; destructive deletion requires evacuation and a verified <see cref="DeletionReceiptId"/> (§10.6).
/// </summary>
public sealed class SandboxReconciler
{
    private readonly ISandboxProvider _sandboxProvider;
    private readonly IMeshProvider _meshProvider;
    private readonly ISandboxRegistryReader _registryReader;
    private readonly IDeletionReceiptVerifier? _deletionReceiptVerifier;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<SandboxReconciler> _logger;

    public SandboxReconciler(
        ISandboxProvider sandboxProvider,
        IMeshProvider meshProvider,
        ISandboxRegistryReader registryReader,
        IDeletionReceiptVerifier? deletionReceiptVerifier = null,
        TimeProvider? timeProvider = null,
        ILogger<SandboxReconciler>? logger = null)
    {
        _sandboxProvider = sandboxProvider ?? throw new ArgumentNullException(nameof(sandboxProvider));
        _meshProvider = meshProvider ?? throw new ArgumentNullException(nameof(meshProvider));
        _registryReader = registryReader ?? throw new ArgumentNullException(nameof(registryReader));
        _deletionReceiptVerifier = deletionReceiptVerifier;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger<SandboxReconciler>.Instance;
    }

    internal static Dictionary<string, string> ManagedMetadata(
        IReadOnlyDictionary<string, string>? additional = null, string? intentId = null)
    {
        var filter = additional is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(additional, StringComparer.Ordinal);
        filter[SandboxBootstrapOptions.DefaultManagedMetadataKey] = SandboxBootstrapOptions.DefaultManagedMetadataValue;
        if (intentId is not null)
            filter[Agent37MetadataKeys.IntentId] = intentId;
        return filter;
    }

    internal static async Task<SandboxInfo?> FindManagedCreateAsync(
        ISandboxProvider provider, string intentId, CancellationToken ct)
    {
        var filter = ManagedMetadata(intentId: intentId);
        var matches = await provider.ListByMetadataAsync(filter, ct).ConfigureAwait(false);
        SandboxInfo? existing = null;
        foreach (var match in matches)
        {
            if (match.State == SandboxState.Deleted)
                continue;
            if (existing is not null)
                throw new InvalidOperationException("Multiple managed sandboxes match the create intent.");
            existing = match;
        }
        return existing;
    }

    /// <summary>
    /// Inspects provider instances matching <c>{"noe_managed":"true", ...}</c> and mesh peers against known registry rows,
    /// flagging orphaned instances, orphaned NetBird/mesh peers, and state drift without issuing any destructive deletes.
    /// </summary>
    public async Task<SandboxReconciliationReport> ReconcileAsync(
        IReadOnlyDictionary<string, string>? additionalMetadataFilter = null,
        CancellationToken ct = default)
    {
        IReadOnlyList<SandboxInfo> providerInstances = await _sandboxProvider
            .ListByMetadataAsync(ManagedMetadata(additionalMetadataFilter), ct)
            .ConfigureAwait(false);

        IReadOnlyList<MeshPeer> meshPeers = await _meshProvider
            .ListPeersAsync(ct)
            .ConfigureAwait(false);

        IReadOnlyList<KnownSandboxRecord> knownRows = await _registryReader
            .ListKnownSandboxesAsync(ct)
            .ConfigureAwait(false);

        DateTimeOffset reconciledAtUtc = _timeProvider.GetUtcNow();

        var knownByExternalId = new Dictionary<string, KnownSandboxRecord>(StringComparer.Ordinal);
        var activeExternalPeerIds = new HashSet<string>(StringComparer.Ordinal);
        var activeMeshPeerIds = new HashSet<string>(StringComparer.Ordinal);
        var deletedPeerReceipts = new Dictionary<string, KnownSandboxRecord>(StringComparer.Ordinal);

        foreach (KnownSandboxRecord row in knownRows)
        {
            knownByExternalId[row.ExternalId.Value] = row;

            if (row.State != SandboxState.Deleted)
            {
                if (!string.IsNullOrWhiteSpace(row.ExternalMeshPeerId))
                    activeExternalPeerIds.Add(row.ExternalMeshPeerId);
                if (row.MeshPeerId is { } peerId && !string.IsNullOrEmpty(peerId.Value))
                    activeMeshPeerIds.Add(peerId.Value);
            }
            else
            {
                if (!string.IsNullOrWhiteSpace(row.ExternalMeshPeerId))
                    deletedPeerReceipts[row.ExternalMeshPeerId] = row;
                if (row.MeshPeerId is { } peerId && !string.IsNullOrEmpty(peerId.Value))
                    deletedPeerReceipts[peerId.Value] = row;
            }
        }

        var providerByExternalId = new Dictionary<string, SandboxInfo>(StringComparer.Ordinal);
        var orphanedInstances = new List<OrphanedSandboxFinding>();

        foreach (SandboxInfo instance in providerInstances)
        {
            providerByExternalId[instance.ExternalId.Value] = instance;

            if (!knownByExternalId.TryGetValue(instance.ExternalId.Value, out KnownSandboxRecord? known))
            {
                orphanedInstances.Add(new OrphanedSandboxFinding(
                    Instance: instance,
                    Reason: $"Provider instance '{instance.ExternalId.Value}' is tagged noe_managed=true but missing from local registry (possible crash between create and local commit).",
                    HasVerifiedDeletionReceipt: false,
                    DeletionRequiresVerifiedReceipt: true,
                    AutoDeleted: false));
                continue;
            }

            if (known.State == SandboxState.Deleted)
            {
                bool verifiedReceipt = await HasVerifiedReceiptAsync(known, ct).ConfigureAwait(false);
                orphanedInstances.Add(new OrphanedSandboxFinding(
                    Instance: instance,
                    Reason: $"Provider instance '{instance.ExternalId.Value}' still exists on provider although local registry marks it Deleted.",
                    HasVerifiedDeletionReceipt: verifiedReceipt,
                    DeletionRequiresVerifiedReceipt: true,
                    AutoDeleted: false));
            }
        }

        var orphanedPeers = new List<OrphanedMeshPeerFinding>();
        foreach (MeshPeer peer in meshPeers)
        {
            if (!IsSandboxMeshPeer(peer))
                continue;

            bool matchesActiveRegistry =
                activeExternalPeerIds.Contains(peer.Identity.ExternalPeerId) ||
                activeMeshPeerIds.Contains(peer.Identity.Peer.PeerId.Value);

            if (matchesActiveRegistry)
                continue;

            bool verifiedReceipt = false;
            if (deletedPeerReceipts.TryGetValue(peer.Identity.ExternalPeerId, out KnownSandboxRecord? deletedRow) ||
                deletedPeerReceipts.TryGetValue(peer.Identity.Peer.PeerId.Value, out deletedRow))
            {
                verifiedReceipt = await HasVerifiedReceiptAsync(deletedRow, ct).ConfigureAwait(false);
            }

            orphanedPeers.Add(new OrphanedMeshPeerFinding(
                Peer: peer,
                Reason: $"Sandbox mesh peer '{peer.Identity.ExternalPeerId}' ({peer.Identity.MeshAddress}) has no active local sandbox registry record.",
                HasVerifiedDeletionReceipt: verifiedReceipt,
                DeletionRequiresVerifiedReceipt: true,
                AutoDeleted: false));
        }

        var stateDrifts = new List<SandboxStateDriftFinding>();
        foreach (KnownSandboxRecord row in knownRows)
        {
            if (row.State == SandboxState.Deleted)
                continue;

            if (!providerByExternalId.TryGetValue(row.ExternalId.Value, out SandboxInfo? live))
            {
                stateDrifts.Add(new SandboxStateDriftFinding(
                    RegistryRecord: row,
                    LiveInstance: null,
                    Reason: $"Known active sandbox '{row.ExternalId.Value}' (tracked state {row.State}) was not returned by provider."));
            }
            else if (live.State != row.State)
            {
                stateDrifts.Add(new SandboxStateDriftFinding(
                    RegistryRecord: row,
                    LiveInstance: live,
                    Reason: $"Tracked state for sandbox '{row.ExternalId.Value}' is {row.State} but provider reports {live.State}."));
            }
        }

        _logger.LogInformation(
            "Sandbox reconciliation finished (instances={InstanceCount}, peers={PeerCount}, known={KnownCount}): orphanedInstances={OrphanInstances}, orphanedPeers={OrphanPeers}, drifts={Drifts}.",
            providerInstances.Count,
            meshPeers.Count,
            knownRows.Count,
            orphanedInstances.Count,
            orphanedPeers.Count,
            stateDrifts.Count);

        return new SandboxReconciliationReport(
            ReconciledAtUtc: reconciledAtUtc,
            OrphanedInstances: orphanedInstances,
            OrphanedMeshPeers: orphanedPeers,
            StateDrifts: stateDrifts,
            InspectedProviderInstances: providerInstances.Count,
            InspectedMeshPeers: meshPeers.Count,
            KnownRegistryRows: knownRows.Count);
    }

    private async Task<bool> HasVerifiedReceiptAsync(KnownSandboxRecord record, CancellationToken ct)
    {
        if (record.DeletionReceiptId is not { } receiptId || string.IsNullOrWhiteSpace(receiptId.Value))
            return false;

        if (_deletionReceiptVerifier is null)
            return false;

        // A completed deletion can have valid evidence but no live dispatch authorization.
        if (_deletionReceiptVerifier is SandboxEvacuationService lifecycle)
            return await lifecycle.GetDeletionReceiptAsync(receiptId, ct) is { } receipt &&
                receipt.SandboxId == record.SandboxId && receipt.ExternalId == record.ExternalId &&
                await lifecycle.VerifyAsync(receipt, ct);

        return await _deletionReceiptVerifier.IsVerifiedAsync(record.ExternalId, receiptId, ct).ConfigureAwait(false);
    }

    private static bool IsSandboxMeshPeer(MeshPeer peer) =>
        peer.Role == NodeRole.Sandbox ||
        peer.Trust == PeerTrustLevel.Sandbox ||
        peer.Identity.Peer.PeerId.Value.StartsWith("noe-sbx-", StringComparison.OrdinalIgnoreCase);
}
