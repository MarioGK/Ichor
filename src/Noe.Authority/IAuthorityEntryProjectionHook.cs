using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;

namespace Noe.Authority;

/// <summary>
/// Project committed entries into local durable state using the borrowed writer transaction.
/// Implementations must handle replay of the same command ID, including on snapshot install.
/// Never re-enter the writer or issue external effects from the hook.
/// </summary>
public interface IAuthorityEntryProjectionHook
{
    ValueTask ApplyAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct);
}
