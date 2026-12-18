using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IEvidenceRunner
{
    Task<NoeResult<EvidenceCheckResult>> RunCheckAsync(
        ProjectId projectId,
        RoundKey roundKey,
        GitRevision headSha,
        string checkName,
        string command,
        CancellationToken ct);

    Task<NoeResult<IReadOnlyList<EvidenceCheckResult>>> RunRequiredChecksAsync(
        ProjectId projectId,
        RoundKey roundKey,
        GitRevision headSha,
        IReadOnlyList<string> checkNames,
        CancellationToken ct);
}
