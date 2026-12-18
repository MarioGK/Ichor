# F07 · Three-voter Raft for Mode B

## Decision

**GO for N06.** DotNext.Net.Cluster 6.18.0 passed the three-voter TCP test on .NET 11. Six consecutive runs of the compiled test passed in 2–3 seconds each on Linux. These are test durations, including startup and shutdown, and exclude the build.

| Live voters | Observed result |
| --- | --- |
| 3 of 3 | Exactly one voter obtained a leadership ticket. A strong leader read barrier succeeded and all three state machines applied command 1. |
| 2 of 3 | After stopping the leader, one survivor won a higher term. Its strong read barrier succeeded and both survivors had applied commands 1 and 2 in order. |
| 1 of 3 | The successor attempted command 3 immediately after losing the remaining follower. The write failed with `NotLeaderException`, the leadership token was canceled and the old ticket failed a strong barrier with `NotLeaderException`. The WAL commit index and applied commands stayed unchanged. |

The test calls `StopAsync()` without removing members and checks that the voter count stays at three. This simulates node loss on loopback. T08 still needs a live partition, a paused former authority that resumes, and verification of at most one authorized external operation per intent. Restart recovery and snapshotting are outside this test.

## Reproduction

Run from the repository root.

```sh
./scripts/build-token.sh dotnet test tests/Noe.UnitTests/Noe.UnitTests.csproj -m:2 -nodeReuse:false --filter "FullyQualifiedName~F07"
```

[The test](../../tests/Noe.UnitTests/Spikes/F07QuorumSpikeTests.cs) uses SDK 11.0.100, runtime 11.0.0, `net11.0` and the repository's `runtime-async=on`. The restored `DotNext.Net.Cluster` and `DotNext.AspNetCore.Cluster` 6.18.0 packages both declare MIT in their NuGet manifests. The test uses the former's `net10.0` assembly via `Noe.Authority`. It needs no ASP.NET Core host.

## Adapter notes for N06

- **Membership.** Use `DotNext.Net.Cluster.Consensus.Raft.RaftCluster` with `new RaftCluster.TcpConfiguration(localEndPoint)`. Set `ColdStart = false` and `ElectionTimeoutBoundaries` on the cluster. Each node gets the same three endpoints via `InMemoryClusterConfigurationStorage<EndPoint>.CreateInitialConfigurationBuilder()`, `UnionWith` and **`Build()`** before `StartAsync(token)`. Never bootstrap three isolated singletons. Persist membership for deployment and keep it independent of coordinator eligibility. Sandboxes never vote.
- **Commands.** Assign a separate `StateMachine.WriteAheadLog` to each `AuditTrail`. The default `ConsensusOnlyState` does not retain command bytes. The spike's `IStateMachine.ApplyAsync(LogEntry, CancellationToken)` records nonempty commands in order and returns `entry.Index`. Empty leadership entries and configuration entries are not application commands.
- **Writes.** Await `IRaftCluster.ReplicateAsync(ReadOnlyMemory<byte> payload, object? context = null, CancellationToken token = default)`. This extension returns `ValueTask` in 6.18.0 despite the Boolean described in its XML comment. Treat a canceled write as indeterminate and deduplicate by durable command ID. Only plan ledger effects from committed commands.
- **Dispatch.** Capture `GetLeadershipTicket(out CancellationToken leadership)`. Require a non-null ticket, await `ApplyReadBarrierAsync(ticket, ReadBarrierType.Strong, token)` and check the effect's authority term against the committed term for that leadership immediately before dispatch. Fail closed on lost leadership, cancellation, timeout or quorum failure. The overload without a ticket also permits follower reads. A weak barrier does not force replication. Neither the leadership token nor a TTL alone authorizes dispatch. Keep external idempotency handles because a process can pause after a successful check.

## Version-specific gotchas

1. Use the ticketed `ApplyReadBarrierAsync` for the leader read-index check. There is no `EnsureConsistencyAsync` on this API. A ticket's `Stamp` advances with heartbeats even within the same `Term`. Comparing whole tickets for equality across calls incorrectly rejected a healthy leader during this spike.
2. The TCP implementation can propose removing a lagging voter. The spike uses `MaxReplicationLag = 128` to keep that threshold beyond the eight-second test window with 250–500 ms elections. Setting it to `int.MaxValue` broke the transition to leader because DotNext uses the value as a pool capacity. N06 must control membership changes explicitly and fail closed if the committed membership differs from the configured three.
3. Election timings are for loopback only. Start the three nodes together and wait for a confirmed ticket. `StartAsync` alone does not establish leadership. The test disposes each listener, cluster, WAL and in-memory configuration and removes each temporary WAL directory.

See the [DotNext Raft guide](https://dotnet.github.io/dotNext/features/cluster/raft.html) for the protocol and bootstrap options. The installed 6.18.0 assembly is the reference for signatures.
