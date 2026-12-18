using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Abstractions.Mesh;

public interface IAuthorityLog
{
    AuthorityMode Mode { get; }
    AuthorityTerm CurrentTerm { get; }
    bool IsAuthority { get; }

    /// <summary>Only a committed result permits planning effects. Pending submissions retain their command ID.</summary>
    ValueTask<CommandResult> SubmitAsync(AuthoritativeCommand command, CancellationToken ct);

    /// <summary>Read committed entries in index order, exclusive of afterIndex.</summary>
    IAsyncEnumerable<CommittedCommand> FollowAsync(long afterIndex, CancellationToken ct);
}
