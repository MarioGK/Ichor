using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Authority;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.UnitTests.Authority;

public sealed partial class ModeAAuthorityTests
{
    [Fact]
    public async Task Anchor_ledger_rejects_delayed_authorizations_and_settlements_after_retry()
    {
        await using var anchor = await OpenAsync(Anchor);
        await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
        var ledger = anchor.Get<IExecutionLedger>();
        Assert.Same(ledger, anchor.Get<IAttemptSettlement>());
        await AttemptFencing.AssertPinnedAsync(ledger, anchor.Get<SqliteExecutionLedger>(), Initial, CancellationToken.None);
        Assert.Equal(2, await anchor.ScalarAsync("""
            SELECT count(*) FROM effect_attempts WHERE attempt_number IN (1,2) AND outcome='outcome_unknown'
                AND completed_at_ms IS NOT NULL AND error_message IN ('timeout','second timeout')
            """));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM effect_attempts WHERE attempt_number=3 AND outcome='confirmed'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Restore_clear_retains_the_legacy_operator_fence_across_compatibility_key_replacement(bool separateReason)
    {
        await using (var peer = await OpenAsync(separateReason ? Anchor : Laptop, directory: Laptop.Value))
        {
            await peer.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, """
                    UPDATE authority_local_state SET value='1' WHERE key='quarantined';
                    INSERT INTO authority_local_state VALUES('quarantine_reason','operator review');
                    """);
                if (separateReason)
                    Execute(unit, """
                        INSERT INTO authority_local_state VALUES('authority_quarantine_reason','operator review');
                        UPDATE authority_local_state SET value='restored_from_backup' WHERE key='quarantine_reason';
                        """);
                return ValueTask.FromResult(true);
            });
        }

        await using (var restored = await OpenAsync(Laptop))
        {
            Assert.Equal(1, await restored.ScalarAsync("""
                SELECT count(*) FROM authority_local_state WHERE key='ordinary_quarantine_reason' AND value='operator review'
                """));
            await restored.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, "UPDATE authority_local_state SET value='restored_from_backup' WHERE key='quarantine_reason'");
                return ValueTask.FromResult(true);
            });
            Assert.True(await restored.Log.ClearRestoreQuarantineAsync("restore reviewed", true));
            Assert.Equal("operator review", restored.Log.QuarantineReason);
        }
        await using var reopened = await OpenAsync(Laptop);
        Assert.Equal("operator review", reopened.Log.QuarantineReason);
        Assert.True(await reopened.Log.RejoinAsync(Anchor, Initial, 0));
        Assert.False(reopened.Log.IsQuarantined);
    }

    [Theory]
    [InlineData("", "legacy review")]
    [InlineData("   ", "legacy review")]
    [InlineData("\t", "legacy review")]
    [InlineData("current review", "current review")]
    public async Task Restore_clear_keeps_the_nonblank_operator_reason_and_retires_the_legacy_key(
        string canonical, string expected)
    {
        await using (var peer = await OpenAsync(Laptop))
        {
            await peer.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, $"""
                    INSERT INTO authority_local_state VALUES
                        ('ordinary_quarantine_reason','{canonical}'),
                        ('authority_quarantine_reason','legacy review'),
                        ('restore_quarantined','true');
                    """);
                return ValueTask.FromResult(true);
            });
        }
        await using (var restored = await OpenAsync(Laptop))
        {
            Assert.True(await restored.Log.ClearRestoreQuarantineAsync("verified", true));
            Assert.Equal(expected, restored.Log.QuarantineReason);
            Assert.Equal(0, await restored.ScalarAsync("SELECT count(*) FROM authority_local_state WHERE key='authority_quarantine_reason'"));
            Assert.Equal(2, await restored.ScalarAsync("""
                SELECT count(*) FROM authority_local_state
                WHERE (key='quarantined' AND value='true') OR (key='restore_quarantined' AND value='false')
                """));
            Assert.True(await restored.Log.RejoinAsync(Anchor, Initial, 0));
        }
        await using var reopened = await OpenAsync(Laptop);
        Assert.False(reopened.Log.IsQuarantined);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Rejected_submission_publishes_late_restore_fence_even_after_marker_disappears(bool holder)
    {
        var local = holder ? Anchor : Laptop;
        await using var peer = await OpenAsync(local);
        Assert.Equal(holder, peer.Log.IsAuthority);
        if (!holder)
            await peer.Log.SubmitAsync(Command());
        string marker = Path.Combine(_directory.FullName, local.Value, "quarantine.json");
        await File.WriteAllTextAsync(marker, """{"quarantined":true}""");
        Assert.Equal(CommandStatus.Rejected, (await peer.Log.SubmitAsync(Command())).Status);
        File.Delete(marker);
        Assert.True(peer.Log.IsQuarantined);
        Assert.False(peer.Log.IsAuthority);
        Assert.Equal(0, await peer.Log.DrainPendingAuthorityAsync((_, _, _) => throw new InvalidOperationException("forwarded")));
        Assert.Equal(holder ? 0 : 1, await peer.ScalarAsync("SELECT count(*) FROM pending_authority_commands"));
        Assert.True(await peer.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.False(peer.Log.IsQuarantined);
        Assert.Equal(holder, peer.Log.IsAuthority);
    }

    [Fact]
    public async Task Restore_marker_arriving_during_receipt_lookup_is_persisted_before_rejection()
    {
        await using var anchor = await OpenAsync(Anchor);
        var command = Command();
        Assert.Equal(CommandStatus.Committed, (await anchor.Log.SubmitAsync(command)).Status);
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        await anchor.Writer.ExecuteAsync((unit, _) =>
        {
            // ReadState only selects max(log_index). Reading the receipt's kind creates
            // the marker deterministically between that snapshot and the final check.
            ((SqliteConnection)unit.Connection).CreateFunction("observe_kind", (string kind) =>
            {
                File.WriteAllText(marker, """{"quarantined":true}""");
                return kind;
            });
            Execute(unit, "CREATE TEMP VIEW authority_log AS SELECT observe_kind(kind) AS kind, * FROM main.authority_log");
            return ValueTask.FromResult(true);
        });

        Assert.Equal(CommandStatus.Rejected, (await anchor.Log.SubmitAsync(command)).Status);
        Assert.True(File.Exists(marker));
        File.Delete(marker);
        Assert.True(anchor.Log.IsQuarantined);
        Assert.False(anchor.Log.IsAuthority);
        Assert.Equal(1, await anchor.ScalarAsync("""
            SELECT count(*) FROM authority_local_state WHERE key='restore_quarantined' AND value='true'
            """));
        Assert.True(await anchor.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.True(anchor.Log.IsAuthority);
    }

    [Fact]
    public async Task Cached_read_fences_immediately_and_persists_the_marker_even_when_the_writer_is_busy()
    {
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        await using (var anchor = await OpenAsync(Anchor))
        {
            Assert.True(anchor.Log.IsAuthority);
            await anchor.Writer.ExecuteAsync((_, _) =>
            {
                File.WriteAllText(marker, """{"quarantined":true}""");
                Assert.False(anchor.Log.IsAuthority);
                File.Delete(marker);
                // The independent writer operation cannot have run yet.
                Assert.True(anchor.Log.IsQuarantined);
                Assert.False(anchor.Log.IsAuthority);
                return ValueTask.FromResult(true);
            });
            await anchor.Writer.RunWithBarrierAsync((_, _) => ValueTask.CompletedTask);
            Assert.Equal(1, await anchor.ScalarAsync("""
                SELECT count(*) FROM authority_local_state WHERE key='restore_quarantined' AND value='true'
                """));
        }

        await using var reopened = await OpenAsync(Anchor);
        Assert.True(reopened.Log.IsQuarantined);
        Assert.True(await reopened.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.True(reopened.Log.IsAuthority);
    }

    [Fact]
    public async Task Rejected_dispatch_cannot_roll_back_the_only_observation_of_a_restore_marker()
    {
        await using var anchor = await OpenAsync(Anchor);
        await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
        var ledger = anchor.Get<SqliteExecutionLedger>();
        var plan = await ledger.PlanAsync(new(IntentKey.New(), "merge", default, "{}", ""));
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        await File.WriteAllTextAsync(marker, """{"quarantined":true}""");
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => ledger.MarkDispatchedAsync(plan.EffectId, Initial).AsTask());
        File.Delete(marker);
        Assert.False(anchor.Log.IsAuthority);
        Assert.Equal(plan, await ledger.GetEffectAsync(plan.EffectId));
        Assert.Equal(1, await anchor.ScalarAsync("""
            SELECT count(*) FROM authority_local_state WHERE key='restore_quarantined' AND value='true'
            """));
    }

    [Fact]
    public async Task Forwarding_rechecks_the_durable_restore_fence_between_queued_commands()
    {
        await using var peer = await OpenAsync(Laptop);
        await peer.Log.SubmitAsync(Command());
        await peer.Log.SubmitAsync(Command());
        int calls = 0;
        int drained = await peer.Log.DrainPendingAuthorityAsync(async (command, _, ct) =>
        {
            calls++;
            await peer.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, "INSERT OR REPLACE INTO authority_local_state VALUES('restore_quarantined','1')");
                return ValueTask.FromResult(true);
            }, ct);
            return new(command.CommandId, CommandStatus.Committed, new(1, Initial, Anchor, command, 42));
        });
        Assert.Equal(1, calls);
        Assert.Equal(1, drained);
        Assert.True(peer.Log.IsQuarantined);
        Assert.Equal(1, await peer.ScalarAsync("SELECT count(*) FROM pending_authority_commands"));
    }

    [Fact]
    public async Task Concurrent_drain_cannot_delete_a_replacement_with_a_different_kind_or_owner()
    {
        await using var peer = await OpenAsync(Laptop);
        var owner = new ThreadOwnership(ThreadId.New(), Laptop, OwnerEpoch.New());
        var original = Command() with { Ownership = owner };
        foreach (var replacement in new[]
        {
            original with { Kind = "other" },
            original with { Ownership = owner with { OwnerPeerId = Anchor } }
        })
        {
            Assert.Equal(CommandStatus.PendingAuthority, (await peer.Log.SubmitAsync(original)).Status);
            int stale = await peer.Log.DrainPendingAuthorityAsync(async (draft, _, _) =>
            {
                // Both drains saw the original. Finish the faster one before returning the delayed receipt.
                Assert.Equal(1, await peer.Log.DrainPendingAuthorityAsync((current, _, _) => ValueTask.FromResult(Receipt(current))));
                Assert.Equal(CommandStatus.PendingAuthority, (await peer.Log.SubmitAsync(replacement)).Status);
                return Receipt(draft);
            });
            Assert.Equal(0, stale);
            Assert.Equal(1, await peer.Log.DrainPendingAuthorityAsync((remaining, _, _) =>
            {
                Assert.Equal(replacement.Kind, remaining.Kind);
                Assert.Equal(replacement.Ownership, remaining.Ownership);
                return ValueTask.FromResult(Receipt(remaining));
            }));
        }

        static CommandResult Receipt(AuthoritativeCommand draft) =>
            new(draft.CommandId, CommandStatus.Committed, new(1, Initial, Anchor, draft, 42));
    }

    [Fact]
    public async Task Cached_and_pending_receipts_require_matching_kind_and_complete_ownership()
    {
        await using var anchor = await OpenAsync(Anchor);
        await using var peer = await OpenAsync(Laptop);
        var owner = new ThreadOwnership(ThreadId.New(), Laptop, OwnerEpoch.New());
        var command = Command() with { Ownership = owner };
        Assert.Equal(CommandStatus.Committed, (await anchor.Log.SubmitAsync(command)).Status);
        Assert.Equal(CommandStatus.PendingAuthority, (await peer.Log.SubmitAsync(command)).Status);
        foreach (var conflict in new[]
        {
            command with { Kind = "xfer.commit" },
            command with { Kind = "Merge" },
            command with { Ownership = null },
            command with { Ownership = owner with { ThreadId = ThreadId.New() } },
            command with { Ownership = owner with { OwnerPeerId = Anchor } },
            command with { Ownership = owner with { OwnerEpoch = owner.OwnerEpoch.Next() } }
        })
        {
            foreach (var node in new[] { anchor, peer })
            {
                var result = await node.Log.SubmitAsync(conflict);
                Assert.Equal(CommandStatus.Rejected, result.Status);
                Assert.Equal(NoeErrorCode.IdempotencyConflict, result.Error?.Code);
            }
            Assert.Equal(0, await peer.Log.DrainPendingAuthorityAsync((_, _, _) =>
                ValueTask.FromResult(new CommandResult(command.CommandId, CommandStatus.Committed,
                    new(1, Initial, Anchor, conflict, 42)))));
        }
        Assert.Equal(1, await peer.Log.DrainPendingAuthorityAsync((draft, _, ct) => anchor.Log.SubmitAsync(draft, ct)));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Theory]
    [InlineData("""{"quarantined":true}""")]
    [InlineData("""{"quarantined":false,"authorityClaimDisabled":true}""")]
    [InlineData("""{"quarantined":false,"externalEffectsDisabled":true}""")]
    [InlineData("{")]
    public async Task Explicit_restore_clear_is_independent_of_recovery_rejoin_and_ordinary_quarantine(string manifest)
    {
        string marker = Path.Combine(_directory.CreateSubdirectory(Laptop.Value).FullName, "quarantine.json");
        await File.WriteAllTextAsync(marker, manifest);
        await using (var peer = await OpenAsync(Laptop))
        {
            await peer.Log.QuarantineAsync("ordinary quarantine");
            Assert.False((await peer.Log.ForceRecoverAsync(Recovery(Laptop), true)).IsSuccess);
            Assert.False(await peer.Log.RejoinAsync(Anchor, Initial, 0));
            Assert.False(await peer.Log.ClearRestoreQuarantineAsync("reviewed", false));
            await Assert.ThrowsAsync<ArgumentException>(() => peer.Log.ClearRestoreQuarantineAsync(" ", true).AsTask());
            Assert.Equal(manifest, await File.ReadAllTextAsync(marker));
            Assert.Equal(0, await peer.ScalarAsync("SELECT count(*) FROM authority_log"));
            Assert.Equal(2, await peer.ScalarAsync("""
                SELECT count(*) FROM authority_local_state WHERE key IN ('quarantined','restore_quarantined') AND value='true'
                """));
            Assert.True(await peer.Log.ClearRestoreQuarantineAsync("reviewed", true));
            Assert.False(File.Exists(marker));
            Assert.Equal("ordinary quarantine", peer.Log.QuarantineReason);
        }

        await using var reopened = await OpenAsync(Laptop);
        Assert.True(await reopened.Log.RejoinAsync(Anchor, Initial, 0));
        Assert.False(reopened.Log.IsQuarantined);
        Assert.True((await reopened.Log.ForceRecoverAsync(Recovery(Laptop), true)).IsSuccess);
        Assert.True(await reopened.CanDispatchAsync(Initial.Next()));
    }

    [Fact]
    public async Task Restore_of_an_already_quarantined_database_does_not_lose_the_ordinary_fence()
    {
        await using (var peer = await OpenAsync(Laptop))
        {
            await peer.Log.QuarantineAsync("peer under review");
            await peer.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, """
                    UPDATE authority_local_state SET value='true' WHERE key='quarantined';
                    UPDATE authority_local_state SET value='restored_from_backup' WHERE key='quarantine_reason';
                    """);
                return ValueTask.FromResult(true);
            });
        }
        await using var restored = await OpenAsync(Laptop);
        Assert.False(await restored.Log.RejoinAsync(Anchor, Initial, 0));
        Assert.True(await restored.Log.ClearRestoreQuarantineAsync("restore reviewed", true));
        Assert.Equal("peer under review", restored.Log.QuarantineReason);
        Assert.True(await restored.Log.RejoinAsync(Anchor, Initial, 0));
        Assert.False(restored.Log.IsQuarantined);
    }

    [Fact]
    public async Task Late_restore_manifest_and_failed_clear_keep_the_anchor_fenced_across_restart()
    {
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        await using (var anchor = await OpenAsync(Anchor))
        {
            await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
            var ledger = anchor.Get<SqliteExecutionLedger>();
            var plan = await ledger.PlanAsync(new(IntentKey.New(), "merge", default, "{}", ""));
            await File.WriteAllTextAsync(marker, """{"quarantined":true}""");
            Assert.False(anchor.Log.IsAuthority);
            await Assert.ThrowsAsync<StaleAuthorityTermException>(() => ledger.MarkDispatchedAsync(plan.EffectId, Initial).AsTask());
            Assert.Equal(CommandStatus.Rejected, (await anchor.Log.SubmitAsync(Command())).Status);
            await anchor.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, """
                    CREATE TRIGGER fail_clear BEFORE UPDATE ON authority_local_state
                    WHEN NEW.key='restore_quarantined' AND NEW.value='false'
                    BEGIN SELECT RAISE(ABORT, 'interrupted clear'); END;
                    """);
                return ValueTask.FromResult(true);
            });
            await Assert.ThrowsAsync<SqliteException>(() => anchor.Log.ClearRestoreQuarantineAsync("verified", true).AsTask());
            Assert.False(File.Exists(marker));
            Assert.False(await anchor.CanDispatchAsync(Initial));
        }

        await using var reopened = await OpenAsync(Anchor);
        Assert.False(reopened.Log.IsAuthority);
        await reopened.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, "DROP TRIGGER fail_clear");
            return ValueTask.FromResult(true);
        });
        Assert.True(await reopened.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.True(reopened.Log.IsAuthority);
        Assert.True(await reopened.CanDispatchAsync(Initial));
    }

    [Fact]
    public async Task Dispatch_guard_observes_uncommitted_quarantine_and_projection_cursor()
    {
        await using var node = await OpenAsync(Anchor);
        await node.Log.SubmitAsync(Command());
        var guard = node.Get<IAuthorityDispatchGuard>();
        await node.Writer.ExecuteAsync((unit, _) =>
        {
            Assert.True(guard.CanDispatch(unit, Initial));
            Execute(unit, "UPDATE authority_local_state SET value='0' WHERE key='applied_projection_index'");
            Assert.False(guard.CanDispatch(unit, Initial));
            Execute(unit, """
                UPDATE authority_local_state SET value='1' WHERE key='applied_projection_index';
                UPDATE authority_local_state SET value='true' WHERE key='quarantined';
                UPDATE authority_local_state SET value='restored_from_backup' WHERE key='quarantine_reason';
                """);
            Assert.False(guard.CanDispatch(unit, Initial));
            return ValueTask.FromResult(true);
        });
        Assert.False((await node.Log.ForceRecoverAsync(Recovery(Anchor), true)).IsSuccess);
        Assert.True(await node.Log.ClearRestoreQuarantineAsync("verified", true));
    }

    [Fact]
    public async Task Local_ownership_commit_requires_a_projection_and_rolls_back_both_callbacks_on_failure()
    {
        var command = Command() with { Kind = "xfer.commit" };
        await using (var missing = await OpenAsync(Anchor))
        {
            Assert.Equal(CommandStatus.Rejected, (await missing.Log.SubmitAsync(command)).Status);
            Assert.Equal(0, await missing.ScalarAsync("SELECT count(*) FROM authority_log"));
        }

        var projection = new OwnershipProjection();
        int coCommits = 0;
        await using var anchor = await OpenAsync(Anchor, (unit, _) =>
        {
            Assert.Equal(coCommits, projection.Calls);
            coCommits++;
            Execute(unit, "CREATE TABLE co_committed(id INTEGER); INSERT INTO co_committed VALUES(1)");
            return ValueTask.CompletedTask;
        }, projection: projection);
        await Assert.ThrowsAsync<IOException>(() => anchor.Log.SubmitAsync(command).AsTask());
        Assert.Equal(0, await anchor.ScalarAsync("SELECT count(*) FROM sqlite_schema WHERE name IN ('projected','co_committed')"));
        Assert.Equal(0, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
        Assert.Equal(0, await anchor.ScalarAsync("SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='applied_projection_index'"));
        projection.Fail = false;
        Assert.Equal(1, (await anchor.Log.SubmitAsync(command)).Commit!.Index);
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM projected CROSS JOIN co_committed"));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='applied_projection_index'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Unrelated_hook_cannot_certify_missing_or_stale_ownership_during_repair(bool cursorless)
    {
        await using var peer = await OpenAsync(Anchor, plan: (_, _) => ValueTask.CompletedTask);
        var owner = new ThreadOwnership(ThreadId.New(), Laptop, OwnerEpoch.New());
        var first = Command() with { Kind = "xfer.commit", Ownership = owner };
        var second = Command() with
        {
            Kind = "xfer.commit", Ownership = owner with { OwnerPeerId = Anchor, OwnerEpoch = owner.OwnerEpoch.Next() }
        };
        Assert.Equal(1, (await peer.Log.SubmitAsync(first)).Commit!.Index);
        Assert.Equal(2, (await peer.Log.SubmitAsync(second)).Commit!.Index);
        var restart = new AnchorAuthorityLog(peer.Writer, peer.Get<ICommitNotifier>(), peer.Get<SqliteReadConnectionPool>(),
            _clock, peer.Get<ModeAOptions>(), Substitute.For<IAuthorityEntryProjectionHook>());
        const string version = "SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='projection_repair_version'";

        await peer.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, "UPDATE authority_local_state SET value='1' WHERE key='projection_repair_version'");
            if (cursorless)
                Execute(unit, "DELETE FROM authority_local_state WHERE key='applied_projection_index'");
            return ValueTask.FromResult(true);
        });
        await Assert.ThrowsAsync<InvalidOperationException>(() => restart.InitializeAsync().AsTask());
        Assert.Equal(1, await peer.ScalarAsync(version));
        if (cursorless)
            Assert.Equal(0, await peer.ScalarAsync("SELECT count(*) FROM authority_local_state WHERE key='applied_projection_index'"));
        Assert.False(restart.IsAuthority);

        await peer.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, """
                CREATE TABLE thread_owners AS
                SELECT owner_thread_id AS thread_id, owner_epoch, owner_peer_id, term AS authority_term,
                    log_index AS authority_log_index, NULL AS superseded_at_ms FROM authority_log WHERE log_index=1
                """);
            return ValueTask.FromResult(true);
        });
        await Assert.ThrowsAsync<InvalidOperationException>(() => restart.InitializeAsync().AsTask());
        Assert.Equal(1, await peer.ScalarAsync(version));

        await peer.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, "UPDATE thread_owners SET owner_epoch=2, authority_log_index=2");
            return ValueTask.FromResult(true);
        });
        await Assert.ThrowsAsync<InvalidOperationException>(() => restart.InitializeAsync().AsTask());
        Assert.Equal(1, await peer.ScalarAsync(version));

        // A newer current owner supersedes the first entry and matches the second.
        await peer.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, "UPDATE thread_owners SET owner_peer_id='anchor'");
            return ValueTask.FromResult(true);
        });
        await restart.InitializeAsync();
        Assert.True(restart.IsAuthority);
        Assert.Equal(2, await peer.ScalarAsync(version));
        Assert.Equal(2, await peer.ScalarAsync("SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='applied_projection_index'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Historical_local_recovery_without_effects_needs_no_ledger_or_callback(bool cursorless)
    {
        ServiceProvider Standalone() => new ServiceCollection()
            .AddNoeSqliteWriters(Path.Combine(_directory.FullName, Laptop.Value))
            .AddNoeAuthorityModeA(new(Laptop, NodeRole.Desktop, Anchor, Role)).BuildServiceProvider();
        await using (var peer = new Node(Standalone()))
        {
            Assert.True((await peer.Log.ForceRecoverAsync(Recovery(Laptop), true)).IsSuccess);
            await peer.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, "DELETE FROM authority_local_state WHERE key='projection_repair_version'");
                if (cursorless)
                    Execute(unit, "DELETE FROM authority_local_state WHERE key='applied_projection_index'");
                return ValueTask.FromResult(true);
            });
        }
        await using var restored = new Node(Standalone());
        await restored.Log.InitializeAsync();
        Assert.True(restored.Log.IsAuthority);
        Assert.Equal(Initial.Next(), restored.Log.CurrentTerm);
        Assert.Equal(0, await restored.ScalarAsync("SELECT count(*) FROM sqlite_master WHERE name='effects'"));
    }

    [Fact]
    public async Task Already_applied_recovery_and_local_transfer_are_repaired_atomically_once_before_authority()
    {
        const string repaired = "SELECT count(*) FROM authority_local_state WHERE key='projection_repair_version' AND value='2'";
        await using var laptop = await OpenAsync(Laptop);
        var recovery = (await laptop.Log.ForceRecoverAsync(Recovery(Laptop), true)).Value;
        var promotion = (await laptop.Log.TransferAsync(new(Initial.Next(), Laptop, Anchor), true, true, 1)).Value;
        var paths = new NoeDataPaths(Path.Combine(_directory.FullName, Anchor.Value));
        await using (var anchor = await OpenAsync(Anchor, plan: (_, _) => ValueTask.CompletedTask))
        {
            Assert.Equal(1, await anchor.ScalarAsync(repaired));
            await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
            var ledger = anchor.Get<SqliteExecutionLedger>();
            await ledger.PlanAsync(new(IntentKey.New(), "old-plan", default, "{}", ""));
            var sent = await ledger.PlanAsync(new(IntentKey.New(), "old-dispatch", default, "{}", ""));
            await ledger.MarkDispatchedAsync(sent.EffectId, Initial);
            Assert.True((await anchor.Log.ApplyReplicatedEntriesAsync([recovery, promotion])).IsSuccess);
            var transfer = await anchor.Log.SubmitAsync(Command() with
            {
                Kind = "xfer.commit", Ownership = new(ThreadId.New(), Laptop, OwnerEpoch.New())
            });
            Assert.Equal(3, transfer.Commit!.Index);
            var current = await ledger.PlanAsync(new(IntentKey.New(), "current", default, "{}", ""));
            await ledger.MarkDispatchedAsync(current.EffectId, anchor.Log.CurrentTerm);
            // Recreate the old cursor bug without rewinding the committed authority log.
            await anchor.Writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit, """
                    DELETE FROM authority_local_state WHERE key='projection_repair_version';
                    UPDATE effects SET effect_state='planned', failure_reason=NULL WHERE effect_kind='old-plan';
                    UPDATE effects SET effect_state='dispatched', failure_reason=NULL WHERE effect_kind='old-dispatch';
                    UPDATE effect_attempts SET outcome='dispatched', error_message=NULL, completed_at_ms=NULL;
                    """);
                return ValueTask.FromResult(true);
            });
            Assert.Equal(3, await anchor.ScalarAsync("""
                SELECT CAST(value AS INTEGER) FROM authority_local_state
                WHERE key='applied_projection_index' AND CAST(value AS INTEGER)=(SELECT max(log_index) FROM authority_log)
                """));
        }

        var projection = new OwnershipProjection();
        await Assert.ThrowsAsync<InvalidOperationException>(() => OpenAsync(Anchor));
        await Assert.ThrowsAsync<IOException>(() => OpenAsync(Anchor, projection: projection));
        using (var db = new SqliteConnection($"Data Source={paths.DatabasePath};Mode=ReadOnly;Pooling=False"))
        {
            db.Open();
            using var query = db.CreateCommand();
            query.CommandText = "SELECT count(*) FROM effects WHERE effect_state='outcome_unknown'";
            Assert.Equal(0L, query.ExecuteScalar());
            query.CommandText = repaired;
            Assert.Equal(0L, query.ExecuteScalar());
        }
        Assert.Equal(1, projection.Calls);
        projection.Fail = false;
        int callbacks = 0;
        await using (var fixedNode = await OpenAsync(Anchor, recover: (unit, _) =>
        {
            callbacks++;
            laptop.Get<SqliteExecutionLedger>().MarkAllNonTerminalUnknown(unit, "unbounded live recovery");
            return ValueTask.CompletedTask;
        }, projection: projection))
        {
            Assert.Equal(0, callbacks);
            Assert.True(fixedNode.Log.IsAuthority);
            Assert.Equal(1, await fixedNode.ScalarAsync(repaired));
            Assert.Equal(1, await fixedNode.ScalarAsync("SELECT count(*) FROM projected"));
            Assert.Equal(2, await fixedNode.ScalarAsync("SELECT count(*) FROM effects WHERE effect_state='outcome_unknown'"));
            Assert.Equal(1, await fixedNode.ScalarAsync("SELECT count(*) FROM effect_attempts WHERE outcome='outcome_unknown'"));
            Assert.Equal(1, await fixedNode.ScalarAsync("""
                SELECT count(*) FROM effects JOIN effect_attempts USING(effect_id)
                WHERE effect_kind='current' AND effect_state='dispatched' AND dispatched_term=3
                    AND outcome='dispatched' AND completed_at_ms IS NULL
                """));
        }
        await using var reopened = await OpenAsync(Anchor, recover: (_, _) => throw new InvalidOperationException("rescanned"),
            projection: projection);
        Assert.True(reopened.Log.IsAuthority);
        Assert.Equal(2, projection.Calls);
    }

    [Fact]
    public async Task Replicated_recovery_quarantines_old_work_before_promotion_and_retries_failed_projection()
    {
        await using var peer = await OpenAsync(Laptop);
        var recovery = (await peer.Log.ForceRecoverAsync(Recovery(Laptop), true)).Value;
        var promotion = (await peer.Log.TransferAsync(new(Initial.Next(), Laptop, Anchor), true, true, 1)).Value;
        EffectId planned;
        await using (var anchor = await OpenAsync(Anchor, recover: (_, _) => ValueTask.CompletedTask))
        {
            await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
            var ledger = anchor.Get<SqliteExecutionLedger>();
            planned = (await ledger.PlanAsync(new(IntentKey.New(), "merge", default, "{}", ""))).EffectId;
            var sent = await ledger.PlanAsync(new(IntentKey.New(), "comment", default, "{}", ""));
            await ledger.MarkDispatchedAsync(sent.EffectId, Initial);
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                anchor.Log.ApplyReplicatedEntriesAsync([recovery, promotion]).AsTask());
            Assert.False(anchor.Log.ProjectionsReady);
            Assert.False(anchor.Log.IsAuthority);
            Assert.False(await anchor.CanDispatchAsync(promotion.Term.Next()));
            Assert.Equal(0, await anchor.ScalarAsync("SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='applied_projection_index'"));
        }
        await using var reopened = await OpenAsync(Anchor);
        Assert.True(reopened.Log.ProjectionsReady);
        Assert.True(reopened.Log.IsAuthority);
        Assert.Equal(2, await reopened.ScalarAsync("SELECT count(*) FROM effects WHERE effect_state='outcome_unknown'"));
        Assert.Equal(1, await reopened.ScalarAsync("SELECT count(*) FROM effect_attempts WHERE outcome='outcome_unknown'"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            reopened.Get<SqliteExecutionLedger>().MarkDispatchedAsync(planned, reopened.Log.CurrentTerm).AsTask());
    }

    [Fact]
    public async Task Replicated_recovery_without_ledger_or_callback_cannot_advance_projection()
    {
        await using var peer = await OpenAsync(Laptop);
        var recovery = (await peer.Log.ForceRecoverAsync(Recovery(Laptop), true)).Value;
        await using var services = new ServiceCollection().AddNoeSqliteWriters(Path.Combine(_directory.FullName, Anchor.Value))
            .AddNoeAuthorityModeA(new(Anchor, NodeRole.Anchor, Anchor, Role)).BuildServiceProvider();
        var anchor = services.GetRequiredService<AnchorAuthorityLog>();
        await Assert.ThrowsAsync<InvalidOperationException>(() => anchor.ApplyReplicatedEntriesAsync([recovery]).AsTask());
        Assert.False(anchor.ProjectionsReady);
    }

    [Fact]
    public async Task Standalone_authority_upgrade_preserves_envelopes_membership_and_log_on_reopen()
    {
        var paths = new NoeDataPaths(_directory.CreateSubdirectory(Anchor.Value).FullName);
        var original = Command() with { Ownership = new(ThreadId.New(), Laptop, OwnerEpoch.New()) };
        string ownership = JsonSerializer.Serialize(original.Ownership, NoeJsonConventions.Options);
        using (var db = new SqliteConnection($"Data Source={paths.DatabasePath};Pooling=False"))
        {
            db.Open();
            using var sql = db.CreateCommand();
            sql.CommandText = """
                CREATE TABLE authority_terms(term_epoch INTEGER PRIMARY KEY, holder_peer_id TEXT NOT NULL, mode TEXT NOT NULL,
                    reason TEXT NOT NULL, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER) STRICT;
                CREATE TABLE authority_log(log_index INTEGER PRIMARY KEY, term_epoch INTEGER NOT NULL, holder_peer_id TEXT NOT NULL,
                    command_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL,
                    committed_at_ms INTEGER NOT NULL) STRICT;
                CREATE TABLE authority_local_state(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
                INSERT INTO authority_terms VALUES(1,'anchor','anchor','bootstrap',0,NULL);
                INSERT INTO authority_local_state VALUES('local_peer_id','anchor'),('highest_observed_epoch','1'),('quarantined','0');
                INSERT INTO authority_log VALUES(1,1,'anchor',$id,'merge',$digest,$envelope,42);
                """;
            sql.Parameters.AddWithValue("$id", original.CommandId.Value);
            sql.Parameters.AddWithValue("$digest", original.PayloadDigest.Value);
            sql.Parameters.AddWithValue("$envelope", $$"""{"payload":{{original.Payload.GetRawText()}},"ownership":{{ownership}}}""");
            sql.ExecuteNonQuery();
        }
        for (int i = 0; i < 2; i++)
        {
            await using var node = await OpenAsync(Anchor);
            Assert.True(node.Log.IsAuthority);
            var result = (await node.Log.SubmitAsync(original)).Commit!;
            Assert.Equal(1, result.Index);
            Assert.Equal(original.Payload.GetRawText(), result.Command.Payload.GetRawText());
            Assert.Equal(original.Ownership, result.Command.Ownership);
            Assert.Equal(2 + i, (await node.Log.SubmitAsync(Command())).Commit!.Index);
        }
    }
}
