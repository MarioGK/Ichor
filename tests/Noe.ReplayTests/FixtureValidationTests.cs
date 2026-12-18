using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests;

public sealed partial class FixtureValidationTests
{
    private static readonly string[] SeedHarnessDirectories =
    [
        "DirectApi",
        "OpenCode",
        "Codex",
        "Antigravity",
        "Pi",
    ];

    private static readonly string[] SeedParityIds =
    [
        "T01",
        "T02",
        "T03",
        "T05",
        "T06",
    ];

    [GeneratedRegex(
        @"(sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)",
        RegexOptions.CultureInvariant)]
    private static partial Regex LiveSecretPattern();

    [Fact]
    public void FormatDoc_ExistsAndDescribesSchemaVersion()
    {
        var formatDocPath = Path.Combine(FixtureLoader.GetFixturesRoot(), "FORMAT.md");
        Assert.True(File.Exists(formatDocPath), $"Expected FORMAT.md at '{formatDocPath}'.");

        var content = File.ReadAllText(formatDocPath, Encoding.UTF8);
        Assert.Contains("schemaVersion", content, StringComparison.Ordinal);
        Assert.Contains("transcript_start", content, StringComparison.Ordinal);
        Assert.Contains("http_exchange", content, StringComparison.Ordinal);
        Assert.Contains("http_probe", content, StringComparison.Ordinal);
        Assert.Contains("DirectApi/", content, StringComparison.Ordinal);
        Assert.Contains("OpenCode/", content, StringComparison.Ordinal);
        Assert.Contains("Codex/", content, StringComparison.Ordinal);
        Assert.Contains("Claude/", content, StringComparison.Ordinal);
        Assert.Contains("Antigravity/", content, StringComparison.Ordinal);
        Assert.Contains("Pi/", content, StringComparison.Ordinal);
    }

    [Fact]
    public void DiscoverFixturePaths_IsDeterministicAndNonEmpty()
    {
        var first = FixtureLoader.DiscoverFixturePaths();
        var second = FixtureLoader.DiscoverFixturePaths();

        Assert.NotEmpty(first);
        Assert.Equal(first, second);

        var fixturesRoot = FixtureLoader.GetFixturesRoot();
        var relativePaths = first
            .Select(p => Path.GetRelativePath(fixturesRoot, p).Replace('\\', '/'))
            .ToArray();
        var sorted = relativePaths.OrderBy(static p => p, StringComparer.Ordinal).ToArray();
        Assert.Equal(sorted, relativePaths);
    }

    [Fact]
    public void LoadAll_AllDiscoveredFixturesParseCleanlyAndHaveUniqueScenarios()
    {
        var fixtures = FixtureLoader.LoadAll();
        Assert.NotEmpty(fixtures);

        var seenScenarios = new HashSet<(string Directory, string Scenario)>();
        foreach (var fixture in fixtures)
        {
            Assert.Equal(FixtureLoader.SupportedSchemaVersion, fixture.SchemaVersion);
            Assert.False(string.IsNullOrWhiteSpace(fixture.Harness));
            Assert.False(string.IsNullOrWhiteSpace(fixture.Protocol));
            Assert.False(string.IsNullOrWhiteSpace(fixture.Version));
            Assert.False(string.IsNullOrWhiteSpace(fixture.Scenario));
            Assert.NotEmpty(fixture.ParityIds);

            Assert.True(
                seenScenarios.Add((fixture.DirectoryName, fixture.Scenario)),
                $"Duplicate scenario '{fixture.Scenario}' inside '{fixture.DirectoryName}'.");

            switch (fixture.Kind)
            {
                case ReplayFixtureKind.Transcript:
                    Assert.NotEmpty(fixture.Entries);
                    Assert.Empty(fixture.Exchanges);
                    Assert.Empty(fixture.ProbeCases);
                    break;
                case ReplayFixtureKind.HttpExchange:
                    Assert.NotEmpty(fixture.Exchanges);
                    Assert.Empty(fixture.Entries);
                    Assert.Empty(fixture.ProbeCases);
                    break;
                case ReplayFixtureKind.HttpProbe:
                    Assert.NotEmpty(fixture.ProbeCases);
                    Assert.Empty(fixture.Entries);
                    Assert.Empty(fixture.Exchanges);
                    break;
                default:
                    Assert.Fail($"Unexpected fixture kind '{fixture.Kind}' in '{fixture.RelativePath}'.");
                    break;
            }
        }
    }

    [Fact]
    public void SeedHarnesses_AndParityCoverage_AreComplete()
    {
        var fixtures = FixtureLoader.LoadAll();

        foreach (var dir in SeedHarnessDirectories)
        {
            Assert.Contains(fixtures, f => string.Equals(f.DirectoryName, dir, StringComparison.Ordinal));
        }

        var coveredParityIds = fixtures
            .SelectMany(static f => f.ParityIds)
            .ToHashSet(StringComparer.Ordinal);

        foreach (var parityId in SeedParityIds)
        {
            Assert.Contains(parityId, coveredParityIds);
        }
    }

    [Fact]
    public void AllFixtures_ContainNoLiveSecrets()
    {
        foreach (var path in FixtureLoader.DiscoverFixturePaths())
        {
            var raw = File.ReadAllText(path, Encoding.UTF8);
            var match = LiveSecretPattern().Match(raw);
            Assert.False(
                match.Success,
                $"Potential live secret token found in '{path}': '{match.Value}'.");
        }
    }

    [Fact]
    public void DirectApiFixtures_CoverDeepSeekEmber429CacheHitAndParallelTools()
    {
        var ds = FixtureLoader.LoadByRelativePath("DirectApi/deepseek_v41_flash_cache_hit_and_parallel_tools.json");
        Assert.Equal(ReplayFixtureKind.HttpExchange, ds.Kind);
        Assert.Equal("direct-api", ds.Harness);
        Assert.Equal(2, ds.Exchanges.Count);

        var coldToolFrame = ds.Exchanges[0].Response.SseFrames[1].Data;
        var toolCalls = coldToolFrame.GetProperty("choices")[0].GetProperty("delta").GetProperty("tool_calls");
        Assert.Equal(2, toolCalls.GetArrayLength());

        var warmUsage = ds.Exchanges[1].Response.SseFrames[1].Data.GetProperty("usage");
        Assert.True(warmUsage.GetProperty("prompt_cache_hit_tokens").GetInt32() > 0);
        Assert.True(warmUsage.GetProperty("prompt_tokens_details").GetProperty("cached_tokens").GetInt32() > 0);

        var ember = FixtureLoader.LoadByRelativePath("DirectApi/muse_ember_11_stateless_responses.json");
        Assert.Equal(ReplayFixtureKind.HttpExchange, ember.Kind);
        var emberReqBody = Assert.NotNull(ember.Exchanges[0].Request.Body);
        Assert.False(emberReqBody.GetProperty("store").GetBoolean());
        Assert.Equal("medium", emberReqBody.GetProperty("reasoning").GetProperty("effort").GetString());

        var rateLimit = FixtureLoader.LoadByRelativePath("DirectApi/rate_limit_429_retry_recovery.json");
        Assert.Equal(429, rateLimit.Exchanges[0].Response.Status);
        Assert.Equal("2", rateLimit.Exchanges[0].Response.Headers["retry-after"]);
        Assert.Equal(200, rateLimit.Exchanges[1].Response.Status);

        var frontier = FixtureLoader.LoadByRelativePath("DirectApi/frontier_compaction_checkpoint_and_switch.jsonl");
        Assert.Equal(ReplayFixtureKind.Transcript, frontier.Kind);
        Assert.Contains(frontier.Entries, e => e.Label == "compaction.checkpoint.ready");
        Assert.Contains(frontier.Entries, e => e.Label == "provider_switch.handoff");
    }

    [Fact]
    public void OpenCodeFixtures_CoverProbesHtmlTrapV1ForkTailAndV2NativeCompaction()
    {
        var probes = FixtureLoader.LoadByRelativePath("OpenCode/version_probe_v1_v2_and_html_trap.json");
        Assert.Equal(ReplayFixtureKind.HttpProbe, probes.Kind);
        Assert.Contains(probes.ProbeCases, c => c.Name == "v2_api_info_valid_json" && c.Expected.GetProperty("classification").GetString() == "v2");
        Assert.Contains(probes.ProbeCases, c => c.Name == "v1_global_health_valid_json" && c.Expected.GetProperty("classification").GetString() == "v1");
        Assert.Contains(probes.ProbeCases, c => c.Name == "v2_global_health_fake_html_200_trap" && c.Expected.GetProperty("isHtmlTrap").GetBoolean());
        Assert.Contains(probes.ProbeCases, c => c.Name == "v1_api_info_fake_html_200_trap" && c.Expected.GetProperty("isHtmlTrap").GetBoolean());

        var v1Compact = FixtureLoader.LoadByRelativePath("OpenCode/v1_fork_summarize_tail_compaction.jsonl");
        Assert.Equal("opencode-v1", v1Compact.Harness);
        var forkEntry = Assert.Single(v1Compact.Entries, e => e.Label == "session.fork.at_cut");
        Assert.Equal(1, Assert.NotNull(forkEntry.Frame).GetProperty("input").GetProperty("cutIndex").GetInt32());
        Assert.Contains(v1Compact.Entries, e => e.Label == "session.summarize");
        Assert.Contains(v1Compact.Entries, e => e.Label == "session.messages.tail_validate");

        var v2Compact = FixtureLoader.LoadByRelativePath("OpenCode/v2_native_compaction_and_sse.jsonl");
        Assert.Equal("opencode-v2", v2Compact.Harness);
        Assert.Contains(v2Compact.Entries, e => e.Label == "session.compact.first");
        Assert.Contains(v2Compact.Entries, e => e.Label == "session.compact.conflict_409");
        Assert.Contains(v2Compact.Entries, e => e.Label == "session.compaction.ended");

        var v1Sse = FixtureLoader.LoadByRelativePath("OpenCode/v1_sse_stream_and_recovery.jsonl");
        Assert.Contains(v1Sse.Entries, e => e.Label == "event.subscribe.reconnect");

        var v2Sse = FixtureLoader.LoadByRelativePath("OpenCode/v2_sse_stream_recovery_and_unreadable_event.jsonl");
        Assert.Contains(v2Sse.Entries, e => e.Label == "unreadable.future_execution_end");
    }

    [Fact]
    public void CodexFixtures_CoverThreadStartTurnSteerAndAsyncCompactionBoolVsTable()
    {
        var steer = FixtureLoader.LoadByRelativePath("Codex/app_server_thread_start_and_turn_steer.jsonl");
        Assert.Equal("codex", steer.Harness);
        Assert.Contains(steer.Entries, e => e.Label == "thread/start");
        Assert.Contains(steer.Entries, e => e.Label == "turn/steer");

        var boolCfg = FixtureLoader.LoadByRelativePath("Codex/async_compaction_boolean_legacy.jsonl");
        var boolStart = Assert.Single(boolCfg.Entries, e => e.Label == "thread/start.boolean_async_compaction");
        var boolVal = Assert.NotNull(boolStart.Frame).GetProperty("params").GetProperty("config").GetProperty("features.async_compaction");
        Assert.Equal(JsonValueKind.True, boolVal.ValueKind);

        var tableCfg = FixtureLoader.LoadByRelativePath("Codex/async_compaction_table_threshold.jsonl");
        var tableStart = Assert.Single(tableCfg.Entries, e => e.Label == "thread/start.table_async_compaction");
        var tableVal = Assert.NotNull(tableStart.Frame).GetProperty("params").GetProperty("config").GetProperty("features.async_compaction");
        Assert.Equal(JsonValueKind.Object, tableVal.ValueKind);
        Assert.True(tableVal.GetProperty("enabled").GetBoolean());
        Assert.Equal(85, tableVal.GetProperty("model_async_compact_threshold_percent").GetInt32());
    }

    [Fact]
    public void AntigravityFixtures_CoverInitSteerVersionsChildSwarmElicitationAndMcpReadiness()
    {
        var v15 = FixtureLoader.LoadByRelativePath("Antigravity/acp_init_and_steer_v1_5_plus.jsonl");
        Assert.Equal("1.5.29", v15.Version);
        Assert.Contains(v15.Entries, e => e.Label == "session.prompt.steer_v1_5");

        var pre15 = FixtureLoader.LoadByRelativePath("Antigravity/acp_init_and_steer_pre_1_5.jsonl");
        Assert.Equal("1.4.12", pre15.Version);
        Assert.Contains(pre15.Entries, e => e.Label == "session.cancel.pre_1_5_steer");

        var swarm = FixtureLoader.LoadByRelativePath("Antigravity/acp_child_work_and_swarm_events.jsonl");
        Assert.Contains(swarm.Entries, e => e.Label == "subagent.tool_call");
        Assert.Contains(swarm.Entries, e => e.Label == "swarm.add.tool_call");

        var elicit = FixtureLoader.LoadByRelativePath("Antigravity/acp_elicitation_form.jsonl");
        var formEntry = Assert.Single(elicit.Entries, e => e.Label == "elicitation.create.form");
        var props = Assert.NotNull(formEntry.Frame).GetProperty("params").GetProperty("requestedSchema").GetProperty("properties");
        Assert.True(props.TryGetProperty("q1", out _));
        Assert.True(props.TryGetProperty("q1_other", out _));
        Assert.True(props.TryGetProperty("q10", out _));
        Assert.True(props.TryGetProperty("q10_other", out _));

        var mcp = FixtureLoader.LoadByRelativePath("Antigravity/mcp_readiness_connect_rpc.json");
        Assert.Equal(ReplayFixtureKind.HttpProbe, mcp.Kind);
        Assert.Contains(mcp.ProbeCases, c => !c.Expected.GetProperty("settled").GetBoolean());
        Assert.Contains(mcp.ProbeCases, c => c.Expected.GetProperty("settled").GetBoolean());
    }

    [Fact]
    public void PiFixtures_CoverRpcTurnHelperCompactAndLiveExtensionAck()
    {
        var turn = FixtureLoader.LoadByRelativePath("Pi/rpc_turn_tool_and_cancellation.jsonl");
        Assert.Contains(turn.Entries, e => e.Label == "tool_execution_start");
        Assert.Contains(turn.Entries, e => e.Label == "abort");
        Assert.Contains(turn.Entries, e => e.Label == "agent_settled.aborted");

        var helper = FixtureLoader.LoadByRelativePath("Pi/helper_compact_snapshot.jsonl");
        var helperEnd = Assert.Single(helper.Entries, e => e.Label == "compaction_end");
        Assert.Equal("entry_003", Assert.NotNull(helperEnd.Frame).GetProperty("result").GetProperty("firstKeptEntryId").GetString());

        var ext = FixtureLoader.LoadByRelativePath("Pi/live_extension_compaction_ack.jsonl");
        var deliver = Assert.Single(ext.Entries, e => e.Label == "deliver_prepared_compaction");
        var cmd = Assert.NotNull(deliver.Frame).GetProperty("message").GetString()!;
        Assert.StartsWith("/t3-prepared-compaction ", cmd, StringComparison.Ordinal);

        var encoded = cmd["/t3-prepared-compaction ".Length..];
        var decodedJson = Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
        using var preparedDoc = JsonDocument.Parse(decodedJson);
        Assert.Equal("entry_003", preparedDoc.RootElement.GetProperty("firstKeptEntryId").GetString());
        Assert.Equal("entry_004", preparedDoc.RootElement.GetProperty("leafId").GetString());

        var ack = Assert.Single(ext.Entries, e => e.Label == "response:deliver_prepared_compaction");
        Assert.Equal("handled", Assert.NotNull(ack.Frame).GetProperty("data").GetProperty("disposition").GetString());
    }

    [Fact]
    public void LoadFile_RejectsMalformedFixturesAndPathTraversal()
    {
        Assert.Throws<ArgumentException>(() => FixtureLoader.LoadByRelativePath("../Noe.ReplayTests.csproj"));

        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-fixture-validation-{Guid.NewGuid():N}");
        var codexDir = Path.Combine(tempRoot, "Codex");
        Directory.CreateDirectory(codexDir);
        try
        {
            var crlfFile = Path.Combine(codexDir, "crlf.jsonl");
            File.WriteAllText(crlfFile, "{\"type\":\"transcript_start\"}\r\n{\"type\":\"runtime_exit\",\"status\":\"success\"}\r\n", new UTF8Encoding(false));
            Assert.Throws<ReplayFixtureFormatException>(() => FixtureLoader.LoadFile(crlfFile, tempRoot));

            var bomFile = Path.Combine(codexDir, "bom.json");
            File.WriteAllText(bomFile, "{}", new UTF8Encoding(true));
            Assert.Throws<ReplayFixtureFormatException>(() => FixtureLoader.LoadFile(bomFile, tempRoot));

            var wrongHarnessFile = Path.Combine(codexDir, "wrong_harness.jsonl");
            File.WriteAllText(
                wrongHarnessFile,
                "{\"type\":\"transcript_start\",\"schemaVersion\":1,\"harness\":\"pi\",\"protocol\":\"pi.rpc-jsonl\",\"version\":\"1.0.0\",\"scenario\":\"mismatch\",\"parityIds\":[\"T06\"]}\n{\"type\":\"runtime_exit\",\"status\":\"success\"}\n",
                new UTF8Encoding(false));
            Assert.Throws<ReplayFixtureFormatException>(() => FixtureLoader.LoadFile(wrongHarnessFile, tempRoot));
        }
        finally
        {
            Directory.Delete(tempRoot, recursive: true);
        }
    }
}
