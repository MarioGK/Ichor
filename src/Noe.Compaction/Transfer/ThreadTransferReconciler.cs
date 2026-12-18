using System.Text.Json;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

/// <summary>Receipt evidence resolves the destination effect only. Ownership always
/// requires a separately verified committed AUTH command, even on a confirmed replay.</summary>
public sealed class ThreadTransferReconciler(ITransferDestinationAgent destination) : IEffectReconciler
{
    public const string Kind = "thread.transfer";
    public string EffectKind => Kind;

    private sealed record Lookup(TransferId TransferId, Sha256Digest PackageDigest);

    internal static EffectIntent Intent(ThreadTransferRecord record) =>
        new(new($"xfer:{record.TransferId}"), Kind, default,
            JsonSerializer.Serialize(new Lookup(record.TransferId, record.PackageDigest!.Value), NoeJsonConventions.Options),
            record.TransferId.Value);

    internal static ExternalReceipt Evidence(DestinationReceipt receipt) =>
        new(JsonSerializer.Serialize(receipt, NoeJsonConventions.Options), ResponseDigest: receipt.PackageDigest);

    public async ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct)
    {
        Lookup? key;
        try { key = JsonSerializer.Deserialize<Lookup>(record.PayloadJson, NoeJsonConventions.Options); }
        catch (JsonException) { return new(ReconcileOutcome.StillUnknown); }
        if (record.EffectKind != Kind || key is null || key.TransferId == default || key.PackageDigest == default ||
            record.IntentKey.Value != $"xfer:{key.TransferId}") return new(ReconcileOutcome.StillUnknown);
        var receipt = await destination.LookupReceiptAsync(key.TransferId, key.PackageDigest, ct);
        return receipt != null && receipt.TransferId == key.TransferId && receipt.PackageDigest == key.PackageDigest
            ? new(ReconcileOutcome.Confirmed, Evidence(receipt)) : new(ReconcileOutcome.StillUnknown);
    }
}
