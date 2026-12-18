using System.Text.Json;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Primitives;

public sealed class IdentifierTests
{
    [Fact]
    public void AllStringIdsRoundTripAsValuesAndObjectKeys()
    {
        Check(PeerId.New());
        Check(PeerIncarnationId.New());
        Check(UserId.New());
        Check(WorkspaceId.New());
        Check(ProjectId.New());
        Check(ThreadId.New());
        Check(ProviderThreadId.New());
        Check(ProviderInstanceId.New());
        Check(RunId.New());
        Check(RunAttemptId.New());
        Check(WorkItemId.New());
        Check(SandboxId.New());
        Check(SandboxExternalId.New());
        Check(SnapshotId.New());
        Check(SecretId.New());
        Check(VaultKeyId.New());
        Check(McpServerId.New());
        Check(SkillId.New());
        Check(HandlerId.New());
        Check(HandlerVersionId.New());
        Check(HandlerRunId.New());
        Check(EventId.New());
        Check(EffectId.New());
        Check(IntentKey.New());
        Check(TransferId.New());
        Check(RoundKey.New());
        Check(EvidenceId.New());
        Check(PowId.New());
        Check(FindingId.New());
        Check(WebhookId.New());
        Check(RequestId.New());
        Check(DeletionReceiptId.New());
        Check(SessionId.New());
        Check(ShareSnapshotId.New());
        Check(GrantId.New());
        Check(CommandId.New());
        Check(TopicKey.New());
        Check(QueueName.New());
        Check(CallIdentity.New());
        Check(Sha256Digest.New());
        Check(GitRevision.New());
        Check(LeaseId.New());
    }

    private static void Check<T>(T id) where T : struct, ISpanParsable<T>, IComparable<T>
    {
        string text = id.ToString()!;
        Assert.NotEmpty(text);
        Assert.Equal(id, T.Parse(text, null));
        Assert.Equal(id, T.Parse(text.AsSpan(), null));
        Assert.True(T.TryParse(text.AsSpan(), null, out var parsed));
        Assert.Equal(0, parsed.CompareTo(id));
        Assert.False(T.TryParse(null, null, out _));
        Assert.False(T.TryParse(" ".AsSpan(), null, out _));
        Assert.Throws<FormatException>(() => T.Parse("", null));

        var options = NoeJsonConventions.Options;
        string json = JsonSerializer.Serialize(id);
        Assert.Equal(JsonSerializer.Serialize(text), json);
        Assert.Equal(id, JsonSerializer.Deserialize<T>(json, options));
        string map = JsonSerializer.Serialize(new Dictionary<T, int> { [id] = 42 }, options);
        Assert.Equal(42, JsonSerializer.Deserialize<Dictionary<T, int>>(map, options)![id]);
        Assert.Throws<JsonException>(() => JsonSerializer.Serialize(default(T)));
        foreach (string invalid in new[] { "null", "42", "{}", "\"\"" })
            Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<T>(invalid));
    }

    [Fact]
    public void InternalIdsMintVersionSevenAndIncarnationsMint64Bits()
    {
        var first = CommandId.New();
        Assert.Equal(7, Guid.ParseExact(first.Value, "D").Version);
        Assert.NotEqual(first, CommandId.New());
        var incarnation = PeerIncarnationId.New();
        Assert.Equal(8, Convert.FromHexString(incarnation.Value).Length);
        Assert.False(PeerIncarnationId.TryParse("abc", out _));
        Assert.NotEqual(incarnation, PeerIncarnationId.New());
    }

    [Fact]
    public void OpaqueIdentifiersPreserveCaseAndSeparatorsAndCompareOrdinally()
    {
        var name = QueueName.Parse("turns:provider/A");
        Assert.Equal("turns:provider/A", name.Value);
        Assert.True(name.CompareTo(new QueueName("turns:provider/a")) < 0);
        Assert.Equal("thread:🦊", TopicKey.Parse("thread:🦊").Value);
        foreach (string invalid in new[] { " ", "x y", "x\t", "\0x", "a\ud800", "\udc00" })
        {
            Assert.False(QueueName.TryParse(invalid, out _));
            Assert.Throws<ArgumentException>(() => new QueueName(invalid));
        }
    }

    [Fact]
    public void SandboxExternalIdAppliesTheSameAsciiRuleToEveryInputPath()
    {
        foreach (string valid in new[] { "0", "abc123", new string('z', 63) })
            Assert.Equal(valid, SandboxExternalId.Parse(valid.AsSpan()).Value);
        foreach (string invalid in new[] { "", "A", "a.b", "a-b", "a_b", "x/y", "á", "１", "a\n", "a\0", new string('a', 64) })
        {
            Assert.Throws<ArgumentException>(() => new SandboxExternalId(invalid));
            Assert.False(SandboxExternalId.TryParse(invalid, out _));
            Assert.False(SandboxExternalId.TryParse(invalid.AsSpan(), out _));
            Assert.Throws<FormatException>(() => SandboxExternalId.Parse(invalid));
            Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<SandboxExternalId>(JsonSerializer.Serialize(invalid)));
        }
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<Dictionary<SandboxExternalId, int>>("{\"BAD\":1}"));
    }

    [Fact]
    public void HexDigestsAndFullGitObjectIdsNormalizeCase()
    {
        var digest = Sha256Digest.Compute("abc");
        Assert.Equal("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", digest.Value);
        Assert.Equal(digest, Sha256Digest.Compute("abc"u8));
        Assert.Equal(digest, Sha256Digest.Parse(digest.Value.ToUpperInvariant()));
        Assert.False(Sha256Digest.TryParse(new string('f', 63), out _));
        Assert.False(Sha256Digest.TryParse(new string('g', 64), out _));
        Assert.Equal(new string('a', 40), GitRevision.Parse(new string('A', 40)).Value);
        Assert.Equal(digest.Value, GitRevision.Parse(digest.Value).Value);
        Assert.False(GitRevision.TryParse("HEAD", out _));
    }

    [Fact]
    public void DeterministicKeysRetainBoundariesAndReplayIdentity()
    {
        var project = new ProjectId("project");
        Assert.Equal("03fbc9c6ecdca0d56b9ff0629993f7822a97538feaaaa0ce9cdde8108ef68aa9", ThreadId.ForProjectBot(project).Value);
        Assert.Equal(ThreadId.ForProjectBot(project), ThreadId.ForProjectBot(ProjectId.Parse("project")));
        Assert.NotEqual(ThreadId.ForProjectBot(project), ThreadId.ForProjectBot(ProjectId.New()));

        var run = new HandlerRunId("run");
        var call = CallIdentity.Create(run, "step");
        Assert.Equal("1731884c50c0bca3204736e6b10bbcce8236952b8303b1eb5fbeda6e5546e151", call.Value);
        Assert.Equal(call, CallIdentity.Create(run, "step", ""));
        Assert.NotEqual(call, CallIdentity.Create(run, "ste", "p"));
        Assert.NotEqual(call, CallIdentity.Create(HandlerRunId.New(), "step"));
        Assert.Throws<ArgumentException>(() => CallIdentity.Create(default, "step"));

        var head = GitRevision.New();
        var baseline = GitRevision.New();
        var policy = Sha256Digest.Compute("policy");
        var round = RoundKey.Create(project, "owner/repo", 14, head, baseline, policy, 0);
        Assert.Equal(round, RoundKey.Create(project, "owner/repo", 14, head, baseline, policy, 0));
        Assert.NotEqual(round, RoundKey.Create(project, "owner/repo", 14, head, baseline, policy, 1));
        Assert.NotEqual(round, RoundKey.Create(project, "owner/repo", 14, baseline, head, policy, 0));
        Assert.NotEqual(round, RoundKey.Create(project, "owner/repo", 14, head, baseline, Sha256Digest.New(), 0));
    }
}
