# F06 · SQLite queue and group commit

**Proceed with two WAL files and one writer per file.** Start with up to **16 ready commands** per FULL transaction in `noe.db` and **16 events** per NORMAL transaction in `noe-stream.db`. Drain available work immediately. Use §5's 0.25 ms as an initial maximum coalescing delay under load and keep the 1 MiB limit. The delay is a tuning suggestion, excluded from these measurements. Keep 256 as a ceiling. A FULL batch of 16 reached 6,467 enqueues/s with a 5.81 ms p99 transaction time. At 64, p95 already exceeded the 8 ms budget. A time limit can stop admitting more work but cannot interrupt an in-progress commit.

**Change the dispatch and lease indexes before D05.** The §5 query worked on bundled SQLite **3.53.4** with `sqlite_compileoption_used('ENABLE_UPDATE_DELETE_LIMIT') = 0`. The original index definitions produced two scans. The changes below gave indexed searches throughout dequeue, idempotency and replay.

## Single-writer measurements

Measured 2026-12-18 on Linux x86-64, Intel Xeon E5-2660 v4 VM, 46 logical CPUs, Btrfs on a QEMU disk under `/tmp`. SDK 11.0.100, runtime 11.0.0, Microsoft.Data.Sqlite 11.0.1, SQLitePCLRaw.bundle_e_sqlite3 3.0.5, Debug. These are one run on a shared host. Physical storage and power-loss behavior are unknown.

All latency triples are **p50 / p95 / p99 in µs**, nearest rank. Batch time spans `BEGIN IMMEDIATE` through return from `COMMIT`. Commit time covers the provider's commit call, including any checkpoint work. Rows/s uses elapsed wall time for the entire measured loop.

| Workload | Rows/tx | Rows/s | Batch µs | Commit µs |
|---|---:|---:|---:|---:|
| Queue FULL | 1 | 791 | 1158.09 / 1642.74 / 2205.67 | 1067.67 / 1481.95 / 2070.57 |
| Queue FULL | 16 | 6467 | 2273.23 / 3645.13 / 5813.02 | 1594.38 / 2514.99 / 5038.09 |
| Queue FULL | 64 | 9840 | 4335.44 / 10249.82 / 13946.65 | 2492.05 / 8500.50 / 10662.24 |
| Queue FULL | 256 | 17441 | 12577.84 / 25880.76 / 33855.93 | 5189.52 / 17667.72 / 21025.53 |
| Queue NORMAL | 1 | 8071 | 102.16 / 160.24 / 225.95 | 65.60 / 111.21 / 127.11 |
| Queue NORMAL | 16 | 20876 | 593.46 / 918.82 / 5824.29 | 187.66 / 286.10 / 1218.88 |
| Queue NORMAL | 64 | 24051 | 2039.47 / 4596.73 / 16699.60 | 449.23 / 1343.32 / 15203.71 |
| Queue NORMAL | 256 | 23245 | 8433.03 / 30712.55 / 36783.43 | 1547.09 / 23289.57 / 29618.12 |
| Stream NORMAL | 1 | 9328 | 95.45 / 154.90 / 164.22 | 76.59 / 125.94 / 134.97 |
| Stream NORMAL | 16 | 50874 | 227.49 / 388.37 / 1798.24 | 125.75 / 217.28 / 949.26 |
| Stream NORMAL | 64 | 75581 | 639.51 / 866.34 / 11036.08 | 208.65 / 351.93 / 10647.05 |
| Stream NORMAL | 256 | 91614 | 2047.90 / 3846.67 / 21457.98 | 351.63 / 1089.38 / 18187.84 |

Each row used a fresh database, 8 warmup transactions and 128 measured transactions of fixed size, run sequentially. Each file used 4096-byte pages, incremental vacuum, WAL, default auto-checkpointing and the §5 connection settings. The writer reused a prepared insert with a 139-byte JSON payload. Queue inserts used a precomputed SHA-256, 100 rotating groups, unique idempotency keys, the revised indexes and drained `RETURNING *` without building domain objects. Queue NORMAL isolates the durability setting for comparison only. Stream inserts append a token delta to the indexed `stream_events` table.

The stream at 16 already exceeded the plan's 4,800 events/s estimate. Larger transactions had long tails even with NORMAL. Recheck with concurrent writers, real payloads, mixed reads and checkpoint traces on deployment storage. These trials exclude EF, channel wait, transport, retention and payload construction. Larger batches also write more total data and can encounter more checkpoints.

## CommitNotifier

Four producer tasks submitted one enqueue each through a bounded channel (4096, wait on full). Four async consumers were already waiting on the same topic before each FULL transaction. The writer sampled the clock immediately after commit returned, completed all four receipts, then atomically swapped a sequence watermark and a signal with asynchronous continuations. Each consumer sampled the clock on resumption. After 16 warmup rounds, 512 measured rounds yielded 2,048 samples per metric.

| Interval | p50 µs | p95 µs | p99 µs |
|---|---:|---:|---:|
| Commit return to consumer resumption | 28.34 | 53.81 | 73.70 |
| Channel submission to producer acknowledgement | 1498.04 | 3373.89 | 5856.89 |

The **1 ms wakeup target held at p99** for this single-topic prototype. Producer acknowledgement includes waiting for the group, writing and committing. The fixture waits for each round to finish before starting another. It does not measure saturation or SSE delivery. An injected failure on the second insert rolled back the first, faulted both receipts and left the signal untouched. A late subscriber with an older cursor observed the published sequence immediately.

## Query plans

With §5.4 unchanged, the dequeue subquery produced `SCAN q`, `SCAN l USING INDEX ix_queue_lease_expiry` and `USE TEMP B-TREE FOR ORDER BY`. The predicates for a single status did not select the partial dispatch index defined over both live statuses. Dispatch also needs the ordering key for the correlated probes. Keep the group-head, expiry and idempotency indexes and apply this change.

```sql
DROP INDEX ix_queue_dispatch;
CREATE INDEX ix_queue_dispatch ON queue_items
  (queue_name, lane, priority DESC, seq, visible_at_ms, ordering_key)
  WHERE status='ready';
CREATE INDEX ix_queue_leased ON queue_items (queue_name, ordering_key)
  WHERE status='leased' AND ordering_key IS NOT NULL;
```

The tested dequeue retains `WHERE id IN (SELECT q.id ... ORDER BY q.priority DESC, q.seq LIMIT @batch) RETURNING *`. Eight seeded rows exercised priority, FIFO ties, a blocked group, an already leased group, a future deadline and another lane. Successive batches selected sequences {1, 3}, {8}, then none. Sort returned rows by priority descending and sequence ascending in the caller. Selection order does not guarantee return order.

For replay, the §5.8 query searched the correct workspace index but also reported `SCAN json_each VIRTUAL TABLE INDEX 1:` over the supplied topic list. Use bound topic parameters for small subscriptions, e.g. `topic IN (@first,@second)`. Generate placeholders by count and bind every value. The test checks exclusion of older rows, other topics and other workspaces.

Measured `EXPLAIN QUERY PLAN` access lines follow in dequeue, idempotency and replay order. Tests require these searches and reject any scan or temporary sort in the revised plans.

```text
SEARCH queue_items USING INTEGER PRIMARY KEY (rowid=?)
SEARCH q USING COVERING INDEX ix_queue_dispatch (queue_name=? AND lane=?)
SEARCH l USING COVERING INDEX ix_queue_leased (queue_name=? AND ordering_key=?)
SEARCH h USING INDEX ix_queue_group_head (queue_name=? AND ordering_key=?)

SEARCH queue_items USING INDEX ux_queue_idem (queue_name=? AND idempotency_key=?)

SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)
```

These plans used fresh schemas without collected statistics. Replay was explained before seeding. A search can still visit many index entries. Visibility is a residual filter in dispatch, and replay filters topics within a workspace range. O06 should test large delayed backlogs and sparse subscriptions with representative statistics.

## Initialization and recovery

1. Set `page_size=4096` and `auto_vacuum=INCREMENTAL` before creating tables and enabling WAL. The new file reported mode 2 after reopening. A populated NONE file stayed at 0 after the pragma alone. Running `VACUUM` on that connection changed it to 2 and preserved the seed row.
2. Write the domain change and `ui_outbox` row in one FULL transaction with a non-reused source ID. Rolling back left both tables empty. After commit and reopen, the projector could read the retained row and append it in the separate NORMAL database.
3. Retry with `ON CONFLICT(source_db,source_rev) WHERE source_rev IS NOT NULL DO NOTHING`. Reopening after projection and replaying the same row inserted zero duplicates and preserved the payload. Deleting the stream copy to simulate loss and replaying restored it at a higher stream sequence. Retain enough source history for recovery, respect the retention floor and resync from authoritative state when history expires. Deduplication only holds while the source pair remains in the ring. The test simulates restart boundaries and missing data without cutting power.

## Reproduce

The default run passed all six tests in 662 ms of test time. It measures two batches per configuration and four notification rounds after one warmup each. Use the opt-in run for the sample sizes above. Each test disposes unpooled connections before deleting its private temporary directory and WAL sidecars. CI checks behavior without timing thresholds.

```bash
./scripts/build-token.sh dotnet test tests/Noe.UnitTests/Noe.UnitTests.csproj -m:2 -nodeReuse:false --filter "FullyQualifiedName~F06"

NOE_F06_BENCH=1 ./scripts/build-token.sh dotnet test tests/Noe.UnitTests/Noe.UnitTests.csproj -m:2 -nodeReuse:false --filter "FullyQualifiedName~F06" --logger "console;verbosity=detailed"
```
