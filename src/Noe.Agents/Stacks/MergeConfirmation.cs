using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

internal static class MergeConfirmation
{
    // GitRevision validates the hex alphabet and full SHA-1/SHA-256 length. Git's
    // null object ID is syntactically valid but cannot identify a landed commit.
    internal static bool IsCommit(GitRevision? revision) =>
        GitRevision.TryParse(revision?.Value, out var sha) && sha.Value.AsSpan().ContainsAnyExcept('0');

    internal static bool Matches(MergeOutcome outcome, int? prNumber, GitRevision? head, RoundKey? round) =>
        prNumber > 0 && outcome.PrNumber == prNumber && IsCommit(head) && outcome.ExpectedHeadSha == head &&
        !string.IsNullOrEmpty(round?.Value) && outcome.RoundKey == round;
}
