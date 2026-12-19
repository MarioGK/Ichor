using System.Text;
using BenchmarkDotNet.Attributes;
using Noe.Compaction.Claude;
using Noe.Compaction.Handoff;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O12CompactionHandoffBenchmarks
{
    private const string CliVersion = "2.1.352";
    private string _sessionRoot = null!;
    private Guid _sessionId;
    private ClaudeCompactionBridge _bridge = null!;
    private string _transcript500 = null!;
    private ContextHandoff _fullThreadHandoff = null!;
    private ContextHandoff _sideChatHandoff = null!;
    private ContextHandoff _normalizedHandoff = null!;

    [GlobalSetup]
    public void Setup()
    {
        _sessionRoot = Directory.CreateTempSubdirectory("noe-o12-bench-").FullName;
        _sessionId = Guid.Parse("5e55a0f0-0000-4000-8000-000000000001");
        _bridge = new ClaudeCompactionBridge(_sessionRoot, [CliVersion]);
        _transcript500 = BuildTranscript(500, _sessionId, CliVersion);

        var check = _bridge.FindCutPoint(CliVersion, _sessionId, _transcript500);
        if (!check.IsSuccess || check.Value is null)
            throw new InvalidOperationException($"Benchmark transcript fixture invalid: {check.Reason}");

        var mixedItems = new HandoffItem[100];
        var normalizedItems = new HandoffItem[100];
        HandoffItemKind[] kinds =
        [
            HandoffItemKind.User,
            HandoffItemKind.Assistant,
            HandoffItemKind.CommandExecution,
            HandoffItemKind.FileChange,
            HandoffItemKind.ProposedPlan,
            HandoffItemKind.Error,
            HandoffItemKind.RunInterruptResult,
            HandoffItemKind.Checkpoint,
            HandoffItemKind.Activity
        ];

        for (int i = 0; i < 100; i++)
        {
            var kind = kinds[i % kinds.Length];
            var textWithWhitespace =
                $"  Turn {i + 1}:\n\tInvestigate   compaction\r\n   hot path and verify /review output  for item {i + 1}.  ";
            var normalizedText =
                $"Turn {i + 1}: Investigate compaction hot path and verify output for item {i + 1}.";
            mixedItems[i] = new HandoffItem($"item-{i + 1:D3}", i + 1, kind, textWithWhitespace);
            normalizedItems[i] = new HandoffItem($"norm-{i + 1:D3}", i + 1, kind, normalizedText);
        }

        _fullThreadHandoff = new ContextHandoff("handoff-full", "thread-o12", HandoffStrategy.FullThreadSummary, mixedItems);
        _sideChatHandoff = new ContextHandoff("handoff-side", "thread-o12", HandoffStrategy.SideChatDigest, mixedItems);
        _normalizedHandoff = new ContextHandoff("handoff-norm", "thread-o12", HandoffStrategy.FullThreadSummary, normalizedItems);
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        if (Directory.Exists(_sessionRoot))
            Directory.Delete(_sessionRoot, recursive: true);
    }

    [Benchmark]
    public Guid? FindCutPoint_500Lines() =>
        _bridge.FindCutPoint(CliVersion, _sessionId, _transcript500).Value;

    [Benchmark]
    public string ContextHandoff_BuildSummary_FullThread() =>
        _fullThreadHandoff.BuildSummary();

    [Benchmark]
    public string ContextHandoff_BuildSummary_SideChatDigest() =>
        _sideChatHandoff.BuildSummary();

    [Benchmark]
    public string ContextHandoff_BuildSummary_NormalizedFastPath() =>
        _normalizedHandoff.BuildSummary();

    private static string BuildTranscript(int lineCount, Guid sessionId, string version)
    {
        var sb = new StringBuilder(lineCount * 420);
        string sessionStr = sessionId.ToString("D");
        Guid? prev = null;
        int msgSeq = 0;
        int toolSeq = 0;
        var baseTime = new DateTimeOffset(2026, 12, 18, 10, 0, 0, TimeSpan.Zero);

        for (int i = 0; i < lineCount; i++)
        {
            var id = MakeUuid(i + 1);
            string idStr = id.ToString("D");
            string parentJson = prev is { } p ? $"\"{p:D}\"" : "null";
            string ts = baseTime.AddSeconds(i * 15).ToString("yyyy-MM-ddTHH:mm:ss.000Z");

            switch (i % 4)
            {
                case 0:
                    sb.Append("{\"parentUuid\":").Append(parentJson)
                      .Append(",\"isSidechain\":false,\"userType\":\"external\",\"cwd\":\"/work/repo\",\"sessionId\":\"")
                      .Append(sessionStr).Append("\",\"version\":\"").Append(version)
                      .Append("\",\"gitBranch\":\"main\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"Turn ")
                      .Append((i / 4) + 1).Append(": inspect parser and run verification.\"},\"uuid\":\"")
                      .Append(idStr).Append("\",\"timestamp\":\"").Append(ts).Append("\"}\n");
                    break;
                case 1:
                    msgSeq++;
                    toolSeq++;
                    sb.Append("{\"parentUuid\":").Append(parentJson)
                      .Append(",\"isSidechain\":false,\"userType\":\"external\",\"cwd\":\"/work/repo\",\"sessionId\":\"")
                      .Append(sessionStr).Append("\",\"version\":\"").Append(version)
                      .Append("\",\"gitBranch\":\"main\",\"type\":\"assistant\",\"requestId\":\"req_").Append(msgSeq)
                      .Append("\",\"message\":{\"id\":\"msg_").Append(msgSeq)
                      .Append("\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-opus-5-5\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_")
                      .Append(toolSeq).Append("\",\"name\":\"Bash\",\"input\":{\"command\":\"dotnet test\"}}],\"stop_reason\":\"tool_use\",\"stop_sequence\":null,\"usage\":{\"input_tokens\":100,\"output_tokens\":25}},\"uuid\":\"")
                      .Append(idStr).Append("\",\"timestamp\":\"").Append(ts).Append("\"}\n");
                    break;
                case 2:
                    sb.Append("{\"parentUuid\":").Append(parentJson)
                      .Append(",\"isSidechain\":false,\"userType\":\"external\",\"cwd\":\"/work/repo\",\"sessionId\":\"")
                      .Append(sessionStr).Append("\",\"version\":\"").Append(version)
                      .Append("\",\"gitBranch\":\"main\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"tool_use_id\":\"toolu_")
                      .Append(toolSeq).Append("\",\"type\":\"tool_result\",\"content\":\"ok\",\"is_error\":false}]},\"toolUseResult\":{\"stdout\":\"ok\",\"stderr\":\"\",\"interrupted\":false},\"sourceToolAssistantUUID\":\"")
                      .Append(prev!.Value.ToString("D")).Append("\",\"uuid\":\"")
                      .Append(idStr).Append("\",\"timestamp\":\"").Append(ts).Append("\"}\n");
                    break;
                default:
                    msgSeq++;
                    sb.Append("{\"parentUuid\":").Append(parentJson)
                      .Append(",\"isSidechain\":false,\"userType\":\"external\",\"cwd\":\"/work/repo\",\"sessionId\":\"")
                      .Append(sessionStr).Append("\",\"version\":\"").Append(version)
                      .Append("\",\"gitBranch\":\"main\",\"type\":\"assistant\",\"requestId\":\"req_").Append(msgSeq)
                      .Append("\",\"message\":{\"id\":\"msg_").Append(msgSeq)
                      .Append("\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-opus-5-5\",\"content\":[{\"type\":\"text\",\"text\":\"All checks passed for turn ")
                      .Append((i / 4) + 1).Append(".\"}],\"stop_reason\":\"end_turn\",\"stop_sequence\":null,\"usage\":{\"input_tokens\":120,\"output_tokens\":30}},\"uuid\":\"")
                      .Append(idStr).Append("\",\"timestamp\":\"").Append(ts).Append("\"}\n");
                    break;
            }

            prev = id;
        }

        return sb.ToString();
    }

    private static Guid MakeUuid(int seq) =>
        Guid.Parse($"a0000000-0000-4000-8000-{seq:x12}");
}
