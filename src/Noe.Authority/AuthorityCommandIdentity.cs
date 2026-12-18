using Noe.Contracts.Mesh;

namespace Noe.Authority;

internal static class AuthorityCommandIdentity
{
    internal static bool Matches(AuthoritativeCommand committed, AuthoritativeCommand candidate) =>
        committed.CommandId == candidate.CommandId &&
        committed.PayloadDigest == candidate.PayloadDigest &&
        string.Equals(committed.Kind, candidate.Kind, StringComparison.Ordinal) &&
        committed.Ownership == candidate.Ownership;
}
