using System.Text.Json;
using Noe.Contracts.Agents;
using Noe.Data.Journals;
using Noe.GitHub.Evidence;
using Noe.GitHub.Verification;

namespace Noe.UnitTests.GitHub;

internal static class VerificationRoundReceipts
{
    public static async Task<EvidenceCheckResult> StageAsync(AttachmentCasStore cas, RoundBinding binding,
        EvidenceCheckResult check)
    {
        using var log = new MemoryStream("log"u8.ToArray());
        var output = (await cas.StageAsync(log)).Digest;
        var receipt = new EvidenceReceipt(binding, check with { ArtifactDigests = [output] });
        using var metadata = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(receipt));
        var digest = (await cas.StageAsync(metadata)).Digest;
        return check with { ArtifactDigests = [output, digest] };
    }
}
