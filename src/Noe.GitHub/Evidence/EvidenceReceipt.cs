using System.Collections.Immutable;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Agents;
using Noe.Data.Journals;
using Noe.GitHub.Verification;
using Noe.Primitives;

namespace Noe.GitHub.Evidence;

/// <summary>
/// C05's check result has no round or source fields. The first artifact is the masked log. The second
/// is this immutable receipt over the round, source and entire result (excluding the receipt's own digest).
/// </summary>
public sealed record EvidenceReceipt(RoundBinding Binding, EvidenceCheckResult Check)
{
    public const string AppSlug = "noe-evidence-runner";
    public CheckSourceIdentity SourceIdentity => new(Check.CheckName, AppSlug);

    // CheckSourceIdentity.IsNoeSelfCheck only recognizes the reserved proof-of-work name in C05.
    public bool IsNoeSelfCheck => SourceIdentity.AppSlug == AppSlug;
    public bool WorktreeMutated => Check.TreeMutated;
    public EvidenceVerdict Verdict => VerificationRoundReducer.Verdict(Check);

    internal static async Task<EvidenceCheckResult> StoreAsync(AttachmentCasStore store, RoundBinding binding,
        EvidenceCheckResult check, EvidenceProcessResult process)
    {
        using var log = new MemoryStream();
        using (var writer = new StreamWriter(log, new UTF8Encoding(false), leaveOpen: true))
        {
            writer.WriteLine($"timeout={process.TimedOut} cancelled={process.Cancelled}");
            writer.WriteLine("--- stdout ---");
            writer.Write(process.Stdout);
            if (process.StdoutTruncated) writer.Write("\n[truncated]");
            writer.WriteLine("\n--- stderr ---");
            writer.Write(process.Stderr);
            if (process.StderrTruncated) writer.Write("\n[truncated]");
        }
        log.Position = 0;
        var output = await StageVerifiedAsync(store, log);
        var receipt = new EvidenceReceipt(binding, check with { ArtifactDigests = ImmutableArray.Create(output) });
        using var metadata = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(receipt));
        var digest = await StageVerifiedAsync(store, metadata);
        return check with { ArtifactDigests = ImmutableArray.Create(output, digest) };
    }

    private static async Task<Sha256Digest> StageVerifiedAsync(AttachmentCasStore store, Stream content)
    {
        var staged = await store.StageAsync(content);
        // D08 deduplicates by filename. Do not attest to an existing blob without verifying its bytes.
        if (staged.Deduplicated && !(await store.VerifyIntegrityAsync(staged.Digest)).IsValid)
            throw new InvalidDataException("Existing evidence artifact failed integrity verification.");
        return staged.Digest;
    }

    public static async Task<EvidenceReceipt?> ReadVerifiedAsync(AttachmentCasStore store, RoundBinding expected,
        EvidenceCheckResult result, CancellationToken ct = default)
    {
        if (result.ArtifactDigests is not [var output, var digest]) return null;
        var receipt = new EvidenceReceipt(expected, result with { ArtifactDigests = ImmutableArray.Create(output) });
        if (Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(receipt)) != digest ||
            !(await store.VerifyIntegrityAsync(digest, ct)).IsValid ||
            !(await store.VerifyIntegrityAsync(output, ct)).IsValid)
            return null;
        return receipt;
    }
}
