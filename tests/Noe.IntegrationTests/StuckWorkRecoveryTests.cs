using Microsoft.Data.Sqlite;

namespace Noe.IntegrationTests;

/// <summary>Rows that an earlier version or a crash left behind heal when the real host starts, and only once.</summary>
public sealed class StuckWorkRecoveryTests
{
    [Fact]
    public async Task WorkThatNobodyRunsAnyMore_HealsAtStartupAndThenStaysTheSame()
    {
        await using var host = await RealNoeHostHarness.StartAsync(recoveryIntervalSeconds: 1);
        await host.OnboardOwnerAsync();
        var files = new Dictionary<string, string> { ["README.md"] = "test\n" };
        var testA = await host.CreateGitProjectAsync("TestA", "testa", files);
        var testB = await host.CreateGitProjectAsync("TestB", "testb", files);
        foreach (string title in new[] { "abandoned", "outside", "finished" })
            await host.PostJsonAsync($"/api/projects/{testA.ProjectId.Value}/work-items", new { title, goal = title, autoSpawn = false });
        await host.PostJsonAsync($"/api/projects/{testB.ProjectId.Value}/work-items", new { title = "left", goal = "left", autoSpawn = false });

        string a = testA.BotThreadId.Value, b = testB.BotThreadId.Value, workspace = host.WorkspaceId.Value;
        long old = DateTimeOffset.UtcNow.AddHours(-3).ToUnixTimeMilliseconds();
        await host.RestartAsync(whileStopped: () =>
        {
            // The bot of TestA failed while it did one step itself. An outside agent took another step after that.
            Execute($"UPDATE app_threads SET status='Failed',updated_at_ms={old} WHERE thread_id='{a}'");
            Execute($"UPDATE app_work_items SET status='Running',live_status_line='Working',proof_summary='evidence',updated_at_utc={old - 1000} WHERE title='abandoned'");
            Execute($"UPDATE app_work_items SET status='Running',updated_at_utc={old + 1000} WHERE title='outside'");
            Execute($"UPDATE app_work_items SET status='Done',updated_at_utc={old - 1000} WHERE title='finished'");
            Execute("UPDATE app_work_items SET mission_id='m1',mission_title='Unfinished' WHERE title='left'");
            // The bot of TestB still works on a request of TestA, but its turn is gone.
            Execute($"""
                INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                VALUES('blk-lost','{b}','{workspace}','user','{host.Viewer.UserId.Value}','Owner','Do it','send','complete',{old},{old})
                """);
            Execute($"UPDATE app_threads SET status='Working',updated_at_ms={old} WHERE thread_id='{b}'");
            Execute($"""
                INSERT INTO app_bot_exchanges(exchange_id,workspace_id,conversation_id,source_thread_id,target_thread_id,author_id,command,body,state,created_at_ms,updated_at_ms)
                VALUES('peer-lost','{workspace}','peer-lost','{a}','{b}','{host.Viewer.UserId.Value}',0,'Question','running',{old},{old})
                """);
        });

        Assert.Equal("Inbox", Step("abandoned"));
        Assert.Equal("evidence", host.QueryMainDbScalar("SELECT proof_summary FROM app_work_items WHERE title='abandoned'"));
        Assert.Equal("Running", Step("outside"));
        Assert.Equal("Done", Step("finished"));
        await host.WaitUntilAsync(() => Task.FromResult(!Equals("Working", Status(b)) &&
            !Equals("running", host.QueryMainDbScalar("SELECT state FROM app_bot_exchanges"))), "the lost turn and request to end", TimeSpan.FromMinutes(1));
        Assert.Equal("Failed", Status(b));
        Assert.Contains("could not finish", (string)host.QueryMainDbScalar("SELECT reply FROM app_bot_exchanges")!);
        Assert.Equal(1L, host.QueryMainDbScalar($"SELECT count(*) FROM app_messages WHERE thread_id='{b}' AND kind='error'"));

        // The page says that the plan of TestB stopped and offers to continue it.
        string page = System.Net.WebUtility.HtmlDecode(await host.Client.GetStringAsync($"/p/{testB.Slug}"));
        Assert.Contains("data-state=\"stopped\"", page, StringComparison.Ordinal);

        object? before = Snapshot();
        await host.RestartAsync();
        // Longer than three recovery passes.
        await Task.Delay(TimeSpan.FromSeconds(4));
        Assert.Equal(before, Snapshot());

        object? Step(string title) => host.QueryMainDbScalar($"SELECT status FROM app_work_items WHERE title='{title}'");
        object? Status(string thread) => host.QueryMainDbScalar($"SELECT status FROM app_threads WHERE thread_id='{thread}'");
        object? Snapshot() => host.QueryMainDbScalar("""
            SELECT (SELECT group_concat(title||status||revision) FROM app_work_items)||(SELECT group_concat(thread_id||status) FROM app_threads)
              ||(SELECT group_concat(state||reply) FROM app_bot_exchanges)||(SELECT count(*) FROM app_messages)
            """);
        void Execute(string sql)
        {
            using var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "noe.db")};Pooling=False");
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = sql;
            Assert.Equal(1, command.ExecuteNonQuery());
        }
    }
}
