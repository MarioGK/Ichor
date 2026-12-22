using System.Buffers;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using DotNext.Net.Cluster.Consensus.Raft;
using DotNext.Net.Cluster.Consensus.Raft.Membership;
using DotNext.Net.Cluster.Consensus.Raft.StateMachine;

namespace Noe.UnitTests.Spikes;

public sealed class F07QuorumSpikeTests
{
    [Fact]
    public async Task Majority_fails_over_but_a_lone_leader_cannot_commit_or_authorize_reads()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var token = timeout.Token;
        var endpoints = ReserveEndpoints();
        await using var first = new Voter(endpoints[0], endpoints);
        await using var second = new Voter(endpoints[1], endpoints);
        await using var third = new Voter(endpoints[2], endpoints);
        Voter[] voters = [first, second, third];
        await Task.WhenAll(voters.Select(v => v.Cluster.StartAsync(token)));

        var (leader, ticket) = await ElectAsync(voters, token);
        await CommitAsync(leader, ticket, voters, [1], token);

        // Stop transport and consensus without changing the configured voter set.
        await leader.StopAsync();
        var survivors = voters.Where(v => v != leader).ToArray();
        var (successor, nextTicket) = await ElectAsync(survivors, token);
        Assert.True(nextTicket.Term > ticket.Term);
        await CommitAsync(successor, nextTicket, survivors, [1, 2], token);

        var lastTicket = successor.Cluster.GetLeadershipTicket(out var leadership);
        Assert.NotNull(lastTicket);
        Assert.Equal(nextTicket.Term, lastTicket.Value.Term);
        var committed = successor.Log.LastCommittedEntryIndex;
        await survivors.Single(v => v != successor).StopAsync();

        // Attempt a write immediately, even if the last leader still believes it has a majority.
        await Assert.ThrowsAsync<NotLeaderException>(() =>
            ReplicateAsync(successor.Cluster, 3, token).AsTask());
        await WaitUntilAsync(() => leadership.IsCancellationRequested, token);
        Assert.Null(successor.Cluster.GetLeadershipTicket(out _));
        Assert.Equal(3, successor.Cluster.Members.Count);
        await Assert.ThrowsAsync<NotLeaderException>(() =>
            successor.Cluster.ApplyReadBarrierAsync(lastTicket.Value, ReadBarrierType.Strong, token).AsTask());
        Assert.Equal(committed, successor.Log.LastCommittedEntryIndex);
        Assert.Equal(new byte[] { 1, 2 }, successor.Commands);
    }

    private static async Task<(Voter, LeadershipTicket)> ElectAsync(Voter[] voters, CancellationToken token)
    {
        await WaitUntilAsync(() => voters.Any(v => v.Cluster.GetLeadershipTicket(out _) != null), token);
        var leader = Assert.Single(voters, v => v.Cluster.GetLeadershipTicket(out _) != null);
        var ticket = leader.Cluster.GetLeadershipTicket(out _);
        Assert.NotNull(ticket);
        Assert.All(voters, v => Assert.Equal(3, v.Cluster.Members.Count));
        return (leader, ticket.Value);
    }

    private static async Task CommitAsync(Voter leader, LeadershipTicket ticket, Voter[] voters,
        byte[] expected, CancellationToken token)
    {
        await ReplicateAsync(leader.Cluster, expected[^1], token);
        await leader.Cluster.ApplyReadBarrierAsync(ticket, ReadBarrierType.Strong, token);
        foreach (var voter in voters)
        {
            await WaitUntilAsync(() => voter.Commands.Count >= expected.Length, token);
            Assert.Equal(expected, voter.Commands);
        }
    }

    private static ValueTask ReplicateAsync(IRaftCluster cluster, byte command, CancellationToken token)
        => cluster.ReplicateAsync(new ReadOnlyMemory<byte>([command]), token: token);

    private static async Task WaitUntilAsync(Func<bool> ready, CancellationToken token)
    {
        while (!ready())
            await Task.Delay(10, token);
    }

    private static IPEndPoint[] ReserveEndpoints()
    {
        using var first = new TcpListener(IPAddress.Loopback, 0);
        using var second = new TcpListener(IPAddress.Loopback, 0);
        using var third = new TcpListener(IPAddress.Loopback, 0);
        first.Start();
        second.Start();
        third.Start();
        return [(IPEndPoint)first.LocalEndpoint, (IPEndPoint)second.LocalEndpoint, (IPEndPoint)third.LocalEndpoint];
    }

    private sealed class Voter : IStateMachine, IAsyncDisposable
    {
        private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("noe-f07-");
        private Task? stopping;

        public ConcurrentQueue<byte> Commands { get; } = new();
        public WriteAheadLog Log { get; }
        public RaftCluster Cluster { get; }

        public Voter(IPEndPoint local, IPEndPoint[] endpoints)
        {
            Log = new WriteAheadLog(new() { Location = directory.FullName }, this);
            Cluster = new RaftCluster(new RaftCluster.TcpConfiguration(local))
            {
                AuditTrail = Log,
                ColdStart = false,
                ElectionTimeoutBoundaries = new() { LowerValue = 750, UpperValue = 1500 },
                MaxReplicationLag = 128, // Keep the failed voter configured throughout this short test.
            };
            var storage = (InMemoryClusterConfigurationStorage<EndPoint>)Cluster.ConfigurationStorage;
            var builder = storage.CreateInitialConfigurationBuilder();
            builder.UnionWith(endpoints);
            builder.Build();
        }

        public ISnapshot? Snapshot => null;
        public ValueTask ReclaimGarbageAsync(long watermark, CancellationToken token) => ValueTask.CompletedTask;

        public ValueTask<long> ApplyAsync(LogEntry entry, CancellationToken token)
        {
            if (!entry.IsConfiguration && entry.Length > 0)
            {
                if (!entry.TryGetPayload(out var payload))
                    throw new InvalidOperationException("Missing command payload.");
                Commands.Enqueue(payload.ToArray().Single());
            }
            return ValueTask.FromResult(entry.Index);
        }

        public Task StopAsync() => stopping ??= Cluster.StopAsync();

        public async ValueTask DisposeAsync()
        {
            try
            {
                await StopAsync();
            }
            finally
            {
                Cluster.Dispose();
                await Log.DisposeAsync();
                ((InMemoryClusterConfigurationStorage<EndPoint>)Cluster.ConfigurationStorage).Dispose();
                directory.Delete(recursive: true);
            }
        }
    }
}
