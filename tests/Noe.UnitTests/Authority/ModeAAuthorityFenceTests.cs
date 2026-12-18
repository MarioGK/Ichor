using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.UnitTests.Authority;

public sealed partial class ModeAAuthorityTests
{
    [Fact]
    public async Task Cursorless_recovery_spares_later_dispatches_until_the_next_live_recovery()
    {
        await using var laptop = await OpenAsync(Laptop);
        var recovery = (await laptop.Log.ForceRecoverAsync(Recovery(Laptop), true)).Value;
        var promotion = (await laptop.Log.TransferAsync(new(recovery.Term, Laptop, Anchor), true, true, 1)).Value;
        await using (var anchor = await OpenAsync(Anchor))
        {
            await anchor.Get<LedgerSchemaInitializer>().InitializeAsync();
            var ledger = anchor.Get<SqliteExecutionLedger>();
            var old = await ledger.PlanAsync(new(IntentKey.New(), "old", default, "{}", ""));
            await ledger.MarkDispatchedAsync(old.EffectId, Initial);
            Assert.True((await anchor.Log.ApplyReplicatedEntriesAsync([recovery, promotion])).IsSuccess);
            var current = await ledger.PlanAsync(new(IntentKey.New(), "current", default, "{}", ""));
            await ledger.MarkDispatchedAsync(current.EffectId, anchor.Log.CurrentTerm);
            await anchor.Writer.ExecuteAsync((unit, _) =>
            {
                // Even a version stamp cannot certify a log with no cursor.
                Execute(unit, """
                    DELETE FROM authority_local_state WHERE key='applied_projection_index';
                    UPDATE effects SET effect_state='dispatched', failure_reason=NULL WHERE effect_kind='old';
                    UPDATE effect_attempts SET outcome='dispatched', error_message=NULL, completed_at_ms=NULL;
                    """);
                return ValueTask.FromResult(true);
            });
        }

        int calls = 0;
        await using var upgraded = await OpenAsync(Anchor, recover: (unit, _) =>
        {
            calls++;
            laptop.Get<SqliteExecutionLedger>().MarkAllNonTerminalUnknown(unit, "live recovery");
            return ValueTask.CompletedTask;
        });
        Assert.True(upgraded.Log.IsAuthority);
        Assert.Equal(0, calls);
        Assert.Equal(1, await upgraded.ScalarAsync("""
            SELECT count(*) FROM effects JOIN effect_attempts USING(effect_id)
            WHERE effect_kind='old' AND effect_state='outcome_unknown' AND outcome='outcome_unknown'
            """));
        Assert.Equal(1, await upgraded.ScalarAsync("""
            SELECT count(*) FROM effects JOIN effect_attempts USING(effect_id)
            WHERE effect_kind='current' AND dispatched_term=3 AND effect_state='dispatched'
                AND outcome='dispatched' AND completed_at_ms IS NULL
            """));

        var next = (await laptop.Log.ForceRecoverAsync(Recovery(Laptop, upgraded.Log.CurrentTerm), true)).Value;
        Assert.True((await upgraded.Log.ApplyReplicatedEntriesAsync([next])).IsSuccess);
        Assert.Equal(1, calls);
        Assert.Equal(2, await upgraded.ScalarAsync("SELECT count(*) FROM effect_attempts WHERE outcome='outcome_unknown'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Transfer_rechecks_restore_after_target_role_resolution(bool removeAfterObservation)
    {
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        AnchorAuthorityLog? log = null;
        await using var anchor = await OpenAsync(Anchor, resolveRole: peer =>
        {
            File.WriteAllText(marker, """{"quarantined":true}""");
            if (removeAfterObservation)
            {
                Assert.True(log!.IsQuarantined);
                File.Delete(marker);
            }
            return Role(peer);
        });
        log = anchor.Log;

        var result = await log.TransferAsync(new(Initial, Anchor, Laptop), true, true, 0);
        Assert.False(result.IsSuccess);
        File.Delete(marker);
        Assert.True(log.IsQuarantined);
        Assert.Equal(Anchor, log.HolderPeerId);
        Assert.Equal(Initial, log.CurrentTerm);
        Assert.Equal(0, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_terms"));
        Assert.Equal(1, await anchor.ScalarAsync("""
            SELECT count(*) FROM authority_local_state WHERE key='restore_quarantined' AND value='true'
            """));
        Assert.True(await log.ClearRestoreQuarantineAsync("verified", true));
        Assert.True(log.IsAuthority);
    }

    [Fact]
    public async Task Rejoin_preserves_ordinary_quarantine_when_restore_arrives_during_role_resolution()
    {
        string marker = Path.Combine(_directory.FullName, Laptop.Value, "quarantine.json");
        bool restoring = false;
        await using var laptop = await OpenAsync(Laptop, resolveRole: peer =>
        {
            if (restoring)
                File.WriteAllText(marker, """{"quarantined":true}""");
            return Role(peer);
        });
        await laptop.Log.QuarantineAsync("operator review");
        restoring = true;
        Assert.False(await laptop.Log.RejoinAsync(Anchor, Initial, 0));
        restoring = false;
        Assert.True(await laptop.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.Equal("operator review", laptop.Log.QuarantineReason);
        Assert.True(await laptop.Log.RejoinAsync(Anchor, Initial, 0));
    }

    [Fact]
    public async Task Failed_transition_cannot_roll_back_the_only_restore_observation()
    {
        await using var anchor = await OpenAsync(Anchor, resolveRole: _ => throw new IOException("membership offline"));
        string marker = Path.Combine(_directory.FullName, Anchor.Value, "quarantine.json");
        await File.WriteAllTextAsync(marker, """{"quarantined":true}""");
        await Assert.ThrowsAsync<IOException>(() =>
            anchor.Log.TransferAsync(new(Initial, Anchor, Laptop), true, true, 0).AsTask());
        File.Delete(marker);

        Assert.False(anchor.Log.IsAuthority);
        Assert.True(anchor.Log.IsQuarantined);
        await anchor.Writer.RunWithBarrierAsync((_, _) => ValueTask.CompletedTask);
        Assert.Equal(1, await anchor.ScalarAsync("""
            SELECT count(*) FROM authority_local_state WHERE key='restore_quarantined' AND value='true'
            """));
        Assert.Equal(CommandStatus.Rejected, (await anchor.Log.SubmitAsync(Command())).Status);
        Assert.False(await anchor.CanDispatchAsync(Initial));
        Assert.True(await anchor.Log.ClearRestoreQuarantineAsync("verified", true));
        Assert.Equal(CommandStatus.Committed, (await anchor.Log.SubmitAsync(Command())).Status);
    }
}
