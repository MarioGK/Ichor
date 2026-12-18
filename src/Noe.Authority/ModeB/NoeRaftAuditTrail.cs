using System.Text.Json;
using DotNext.Net.Cluster.Consensus.Raft.StateMachine;
using Noe.Abstractions.Queues;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeB;

internal sealed class NoeRaftAuditTrail : IAsyncDisposable
{
    private readonly FileStream _membership;
    internal NoeRaftStateMachine State { get; }
    internal WriteAheadLog Log { get; }

    private NoeRaftAuditTrail(FileStream membership, NoeRaftStateMachine state, WriteAheadLog log)
        => (_membership, State, Log) = (membership, state, log);

    internal static async Task<NoeRaftAuditTrail> OpenAsync(
        QuorumAuthorityOptions options, ICommitNotifier? notifier, ISqliteWriteExecutor? writer,
        IAuthorityEntryProjectionHook? projection, CancellationToken ct)
    {
        var directory = Directory.CreateDirectory(options.WalDirectory);
        var membership = new FileStream(Path.Combine(directory.FullName, "membership.json"),
            FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        NoeRaftStateMachine? state = null;
        try
        {
            // Never bootstrap an existing WAL as a different voter or a smaller quorum.
            var expected = JsonSerializer.SerializeToUtf8Bytes(new
            {
                options.LocalPeerId,
                Voters = options.Voters.Select(v => new
                {
                    v.PeerId, Address = v.EndPoint.ToString(), v.Role, v.CoordinatorEligible
                })
            }, NoeJsonConventions.Options);
            if (membership.Length == 0)
            {
                if (Directory.Exists(Path.Combine(directory.FullName, "snapshots")))
                    throw new InvalidDataException("Existing authority state has no voter configuration.");
                await membership.WriteAsync(expected, ct);
                membership.Flush(flushToDisk: true);
            }
            else
            {
                if (membership.Length != expected.Length)
                    throw new InvalidDataException("WAL voter configuration mismatch.");
                var actual = new byte[expected.Length];
                await membership.ReadExactlyAsync(actual, ct);
                if (!actual.AsSpan().SequenceEqual(expected))
                    throw new InvalidDataException("WAL voter configuration mismatch.");
            }

            state = new NoeRaftStateMachine(directory.CreateSubdirectory("snapshots"), options.SnapshotInterval,
                notifier, writer, projection);
            // DotNext computes the replay start index in the WAL constructor.
            await state.RestoreAsync(ct);
            var log = new WriteAheadLog(new() { Location = directory.FullName }, state);
            return new NoeRaftAuditTrail(membership, state, log);
        }
        catch
        {
            membership.Dispose();
            if (state is not null)
                await state.DisposeAsync();
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        using (_membership)
        await using (State)
            await Log.DisposeAsync();
    }
}
