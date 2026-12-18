using System.Collections.Immutable;
using System.Globalization;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

public static class ProofOfWorkPacketBuilder
{
    public static NoeResult<ProofOfWorkPacket> Build(
        VerificationRound round, PowId powId, WorkItemId workItemId,
        IReadOnlyList<ProofOfWorkClaim> claims, DateTimeOffset generatedAtUtc)
    {
        if (round.Snapshot.VerificationState == VerificationState.Verified &&
            VerificationRoundReducer.Evaluate(round).Reason != VerificationReason.None)
            return Invalid("The round no longer satisfies its verification policy.");

        var snapshot = round.Snapshot;
        var treeDigest = round.TreeDigest;
        if (treeDigest == default || !VerificationRoundReducer.Consistent(round))
            return Invalid("Evidence does not belong to the requested round and tree.");

        var checks = new Dictionary<EvidenceId, EvidenceCheckResult>();
        foreach (var result in round.CheckResults)
        {
            var check = result with { ArtifactDigests = result.ArtifactDigests.ToImmutableArray() };
            if (check.TreeMutated || check.TreeShaBefore != treeDigest || !checks.TryAdd(check.EvidenceId, check))
                return Invalid("A check is duplicated, mutated its tree or ran on a different tree.");
        }

        var facts = new List<ProofOfWorkFact>();
        var ids = new HashSet<EvidenceId>();
        var matched = new List<EvidenceCheckResult>();
        foreach (var record in snapshot.Evidence)
        {
            if (!ids.Add(record.EvidenceId)) return Invalid("Duplicate evidence ID.");
            void Fact(string label, string value, Sha256Digest? artifact = null) =>
                facts.Add(new(record.EvidenceId, record.Kind, label, value, record.Verdict, artifact));

            if (record.Kind == EvidenceKind.Check && record.Verdict != EvidenceVerdict.Pending)
            {
                if (!checks.Remove(record.EvidenceId, out var check) || record.Subject != check.CheckName ||
                    record.EnvDigest != check.EnvDigest || record.Verdict != VerificationRoundReducer.Verdict(check) ||
                    !record.ArtifactRefs.SequenceEqual(check.ArtifactDigests))
                    return Invalid("Runner result does not match the immutable evidence record.");

                matched.Add(check);
                Fact("check", check.CheckName);
                Fact("exitCode", check.ExitCode.ToString(CultureInfo.InvariantCulture));
                Fact("checkDefinitionDigest", check.CheckDefinitionDigest.Value);
                Fact("dependencyInputsDigest", check.DependencyInputsDigest.Value);
            }

            Fact("attempt", record.Attempt.ToString(CultureInfo.InvariantCulture));
            Fact("headSha", snapshot.HeadSha.Value);
            Fact("baseSha", snapshot.BaseSha.Value);
            Fact("policyDigest", snapshot.PolicyDigest.Value);
            Fact("treeDigest", treeDigest.Value);
            if (record.EnvDigest != default) Fact("envDigest", record.EnvDigest.Value);
            foreach (var digest in record.ArtifactRefs)
                Fact("artifactDigest", digest.Value, digest);
        }

        if (checks.Count != 0) return Invalid("Runner result is not bound to the round.");
        foreach (var check in snapshot.ExternalChecks)
        {
            if (!ids.Add(check.EvidenceId)) return Invalid("Duplicate evidence ID.");
            facts.Add(new(check.EvidenceId, EvidenceKind.ExternalCi, "check", check.Source.Name, check.Verdict));
            facts.Add(new(check.EvidenceId, EvidenceKind.ExternalCi, "appSlug", check.Source.AppSlug, check.Verdict));
            facts.Add(new(check.EvidenceId, EvidenceKind.ExternalCi, "attempt", check.Attempt.ToString(CultureInfo.InvariantCulture), check.Verdict));
        }

        // Claims are never interpreted or consulted when deriving facts.
        return NoeResult<ProofOfWorkPacket>.Success(new(powId, snapshot.RoundKey, snapshot.ProjectId, workItemId,
            snapshot.PrNumber, snapshot.HeadSha, snapshot.BaseSha, treeDigest, snapshot.PolicyDigest,
            snapshot.VerificationState, facts, claims, matched, snapshot.Findings, generatedAtUtc));
    }

    private static NoeResult<ProofOfWorkPacket> Invalid(string reason) =>
        NoeResult<ProofOfWorkPacket>.Failure(NoeErrorCode.ValidationFailed, reason);
}
