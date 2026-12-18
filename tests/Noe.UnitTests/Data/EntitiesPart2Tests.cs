using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Noe.Data.Configurations;
using Noe.Data.Entities;

namespace Noe.UnitTests.Data;

public sealed class EntitiesPart2Tests : IDisposable
{
    private static readonly string[] ExpectedTables =
    [
        // Sandboxes (11)
        "sandboxes",
        "sandbox_intents",
        "placement_reservations",
        "lifecycle_holds",
        "evacuation_manifests",
        "evacuation_acks",
        "deletion_receipts",
        "base_snapshots",
        "snapshot_dependencies",
        "budget_reservations",
        "quota_leases",

        // Vault & policy (8)
        "vault_key_generations",
        "secrets",
        "secret_grants",
        "grant_generations",
        "policy_versions",
        "capability_manifests",
        "protected_path_sets",
        "secret_request_bindings",

        // Registry (4)
        "mcp_servers",
        "mcp_oauth_grants",
        "skills",
        "skill_pins",

        // Events & ledger (10 EF tables; queue_items, dedupe_receipts, ui_outbox owned by raw STRICT SQL D05/D06)
        "inbox_receipts",
        "routing_decisions",
        "coalescing_buckets",
        "handlers",
        "handler_versions",
        "handler_runs",
        "calls",
        "wait_subscriptions",
        "effects",
        "effect_attempts",

        // Verification & merge (7)
        "verification_rounds",
        "check_attempts",
        "evidence_records",
        "review_findings",
        "approval_records",
        "merge_intents",
        "stacked_pr_chains",

        // Telemetry & product (8)
        "run_facts",
        "needs_you",
        "needs_you_claims",
        "model_profiles",
        "provider_profiles",
        "push_subscriptions",
        "restore_drills",
        "backup_manifests",
    ];

    private readonly SqliteConnection _connection;

    public EntitiesPart2Tests()
    {
        _connection = new SqliteConnection("Data Source=:memory:");
        _connection.Open();
    }

    public void Dispose()
    {
        _connection.Dispose();
    }

    private TestPart2DbContext CreateContext()
    {
        var options = new DbContextOptionsBuilder<TestPart2DbContext>()
            .UseSqlite(_connection)
            .Options;
        var ctx = new TestPart2DbContext(options);
        ctx.Database.EnsureCreated();
        return ctx;
    }

    [Fact]
    public void EnsureCreated_CreatesAll48Part2Tables_AndOmitsRawStrictTables()
    {
        using var ctx = CreateContext();

        var actualTables = new HashSet<string>(StringComparer.Ordinal);
        using (var cmd = _connection.CreateCommand())
        {
            cmd.CommandText = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;";
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                actualTables.Add(reader.GetString(0));
            }
        }

        Assert.Equal(48, ExpectedTables.Length);
        foreach (var table in ExpectedTables)
        {
            Assert.Contains(table, actualTables);
        }

        Assert.Equal(ExpectedTables.Length, actualTables.Count);
        Assert.DoesNotContain("queue_items", actualTables);
        Assert.DoesNotContain("dedupe_receipts", actualTables);
        Assert.DoesNotContain("ui_outbox", actualTables);
    }

    [Fact]
    public void Secrets_NullableUniqueness_RejectsDuplicateGlobalScope()
    {
        using var ctx = CreateContext();

        ctx.Set<SecretEntity>().Add(MakeSecret("sec-1", scope: "global", scopeId: null, name: "OPENAI_API_KEY"));
        ctx.SaveChanges();

        ctx.Set<SecretEntity>().Add(MakeSecret("sec-2", scope: "global", scopeId: null, name: "OPENAI_API_KEY"));
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.IsType<SqliteException>(ex.InnerException);
        Assert.Equal(19, ((SqliteException)ex.InnerException!).SqliteErrorCode);
    }

    [Fact]
    public void Secrets_NullableUniqueness_EnforcesScopedTuple_AndAllowsDistinctScopes()
    {
        using var ctx = CreateContext();

        ctx.Set<SecretEntity>().Add(MakeSecret("sec-g", scope: "project", scopeId: null, name: "TOKEN"));
        ctx.Set<SecretEntity>().Add(MakeSecret("sec-1", scope: "project", scopeId: "proj-1", name: "TOKEN"));
        ctx.Set<SecretEntity>().Add(MakeSecret("sec-2", scope: "project", scopeId: "proj-2", name: "TOKEN"));
        ctx.SaveChanges();

        ctx.Set<SecretEntity>().Add(MakeSecret("sec-dup", scope: "project", scopeId: "proj-1", name: "TOKEN"));
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.IsType<SqliteException>(ex.InnerException);
        Assert.Equal(19, ((SqliteException)ex.InnerException!).SqliteErrorCode);
    }

    [Fact]
    public void McpServers_AndSkills_EnforceNullableScopeUniqueness()
    {
        using var ctx = CreateContext();

        ctx.Set<McpServerEntity>().Add(MakeMcp("mcp-g", "global", null, "github"));
        ctx.Set<McpServerEntity>().Add(MakeMcp("mcp-p1", "project", "proj-1", "github"));
        ctx.Set<McpServerEntity>().Add(MakeMcp("mcp-p2", "project", "proj-2", "github"));
        ctx.Set<SkillEntity>().Add(MakeSkill("sk-g", "builtin", null, "review"));
        ctx.Set<SkillEntity>().Add(MakeSkill("sk-p1", "project", "proj-1", "review"));
        ctx.Set<SkillEntity>().Add(MakeSkill("sk-p2", "project", "proj-2", "review"));
        ctx.SaveChanges();

        ctx.Set<McpServerEntity>().Add(MakeMcp("mcp-dup", "global", null, "github"));
        var ex1 = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex1.InnerException).SqliteErrorCode);
        ctx.ChangeTracker.Clear();

        ctx.Set<SkillEntity>().Add(MakeSkill("sk-dup", "project", "proj-1", "review"));
        var ex2 = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex2.InnerException).SqliteErrorCode);
    }

    [Fact]
    public void NeedsYouClaims_RejectsDuplicateRequestId()
    {
        using var ctx = CreateContext();

        ctx.Set<NeedsYouClaimEntity>().Add(new NeedsYouClaimEntity
        {
            ClaimId = "clm-1",
            RequestId = "req-42",
            ClaimedByUserId = "usr-alice",
            AuthorityTerm = 1,
            ClaimedAtMs = 1_000,
            ExpiresAtMs = 601_000,
        });
        ctx.SaveChanges();

        ctx.Set<NeedsYouClaimEntity>().Add(new NeedsYouClaimEntity
        {
            ClaimId = "clm-2",
            RequestId = "req-42",
            ClaimedByUserId = "usr-bob",
            AuthorityTerm = 1,
            ClaimedAtMs = 1_001,
            ExpiresAtMs = 601_001,
        });
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex.InnerException).SqliteErrorCode);
    }

    [Fact]
    public void SandboxIntents_RejectsDuplicateIdempotencyKey()
    {
        using var ctx = CreateContext();

        ctx.Set<SandboxIntentEntity>().Add(MakeSandboxIntent("int-1", "sbx-1", "sbx-create:int-1"));
        ctx.SaveChanges();

        ctx.Set<SandboxIntentEntity>().Add(MakeSandboxIntent("int-2", "sbx-2", "sbx-create:int-1"));
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex.InnerException).SqliteErrorCode);
    }

    [Fact]
    public void Effects_RejectsDuplicateIntentKey()
    {
        using var ctx = CreateContext();

        ctx.Set<EffectEntity>().Add(MakeEffect("eff-1", "merge:repo-1:42:round-1"));
        ctx.SaveChanges();

        ctx.Set<EffectEntity>().Add(MakeEffect("eff-2", "merge:repo-1:42:round-1"));
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex.InnerException).SqliteErrorCode);
    }

    [Fact]
    public void InboxReceipts_CompositePrimaryKey_DistinguishesSource()
    {
        using var ctx = CreateContext();

        ctx.Set<InboxReceiptEntity>().Add(new InboxReceiptEntity
        {
            Source = "github",
            DeliveryId = "del-1",
            WebhookId = "wh-1",
            EventName = "pull_request",
            PayloadDigest = "abc",
            ContentLength = 128,
            SignatureVerified = true,
            AuthorityTerm = 1,
            ReceivedAtMs = 1_000,
        });
        ctx.Set<InboxReceiptEntity>().Add(new InboxReceiptEntity
        {
            Source = "agent37",
            DeliveryId = "del-1",
            WebhookId = "wh-2",
            EventName = "instance.updated",
            PayloadDigest = "def",
            ContentLength = 64,
            SignatureVerified = true,
            AuthorityTerm = 1,
            ReceivedAtMs = 1_001,
        });
        ctx.SaveChanges();

        ctx.ChangeTracker.Clear();
        ctx.Set<InboxReceiptEntity>().Add(new InboxReceiptEntity
        {
            Source = "github",
            DeliveryId = "del-1",
            WebhookId = "wh-3",
            EventName = "pull_request",
            PayloadDigest = "ghi",
            ContentLength = 128,
            SignatureVerified = true,
            AuthorityTerm = 1,
            ReceivedAtMs = 1_002,
        });
        var ex = Assert.Throws<DbUpdateException>(() => ctx.SaveChanges());
        Assert.Equal(19, Assert.IsType<SqliteException>(ex.InnerException).SqliteErrorCode);
    }

    [Fact]
    public void Calls_AndVerificationRounds_RoundTripExpectedColumns()
    {
        using var ctx = CreateContext();

        ctx.Set<CallEntity>().Add(new CallEntity
        {
            CallIdentity = "call-hash-1",
            HandlerRunId = "hr-1",
            StepKey = "gates",
            ItemKey = null,
            Operation = "gates.run",
            InputDigest = "in-1",
            ScriptDigest = "scr-1",
            ManifestDigest = "man-1",
            PolicyDigest = "pol-1",
            Resumable = true,
            Completed = true,
            ResultJson = "{\"ok\":true}",
            State = "done",
            AuthorityTerm = 2,
            CreatedAtMs = 100,
            UpdatedAtMs = 200,
            CompletedAtMs = 200,
        });
        ctx.Set<VerificationRoundEntity>().Add(new VerificationRoundEntity
        {
            RoundKey = "rk-1",
            ProjectId = "proj-1",
            RepositoryId = "repo-1",
            PrNumber = 7,
            RoundNumber = 1,
            HeadSha = "head-sha",
            BaseSha = "base-sha",
            PolicyDigest = "pol-1",
            IsMergeGroup = false,
            State = "verified",
            UpdateAttempts = 1,
            ProtectedPathTriggered = false,
            ProtectedPathApproved = false,
            ExpectedRequiredChecksJson = "[\"build\",\"test\"]",
            AuthorityTerm = 2,
            CreatedAtMs = 100,
            UpdatedAtMs = 200,
            VerifiedAtMs = 200,
        });
        ctx.SaveChanges();

        ctx.ChangeTracker.Clear();
        var call = ctx.Set<CallEntity>().Single(x => x.CallIdentity == "call-hash-1");
        Assert.Equal("gates.run", call.Operation);
        Assert.Equal("in-1", call.InputDigest);
        Assert.Equal("scr-1", call.ScriptDigest);
        Assert.Equal("man-1", call.ManifestDigest);
        Assert.Equal("pol-1", call.PolicyDigest);
        Assert.True(call.Resumable);
        Assert.True(call.Completed);
        Assert.Equal("{\"ok\":true}", call.ResultJson);

        var round = ctx.Set<VerificationRoundEntity>().Single(x => x.RoundKey == "rk-1");
        Assert.Equal("verified", round.State);
        Assert.Equal(1, round.UpdateAttempts);
        Assert.False(round.IsMergeGroup);
        Assert.False(round.ProtectedPathTriggered);
    }

    [Fact]
    public void SecretRequestBindings_AndNeedsYou_ContainNoPlaintextSecretColumns()
    {
        using var ctx = CreateContext();

        foreach (var table in new[] { "secret_request_bindings", "needs_you" })
        {
            using var cmd = _connection.CreateCommand();
            cmd.CommandText = $"PRAGMA table_info({table});";
            using var reader = cmd.ExecuteReader();
            var columns = new List<string>();
            while (reader.Read())
            {
                columns.Add(reader.GetString(1));
            }

            Assert.DoesNotContain(columns, c =>
                c.Contains("plaintext", StringComparison.OrdinalIgnoreCase) ||
                c.Equals("secret", StringComparison.OrdinalIgnoreCase) ||
                c.Equals("secret_value", StringComparison.OrdinalIgnoreCase) ||
                c.Equals("answer_value", StringComparison.OrdinalIgnoreCase));
        }
    }

    private static SecretEntity MakeSecret(string id, string scope, string? scopeId, string name) => new()
    {
        SecretId = id,
        KeyId = "kg-1",
        FormatVersion = 1,
        Nonce = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        Ciphertext = [10, 20, 30],
        Tag = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
        AadIdentity = $"{id}|{scope}|{scopeId ?? ""}|{name}|1",
        Scope = scope,
        ScopeId = scopeId,
        Name = name,
        Version = 1,
        AuthorityTerm = 1,
        CreatedAtMs = 1_000,
        UpdatedAtMs = 1_000,
    };

    private static McpServerEntity MakeMcp(string id, string scope, string? scopeId, string name) => new()
    {
        ServerId = id,
        Scope = scope,
        ScopeId = scopeId,
        Name = name,
        Transport = "http",
        Endpoint = "https://mcp.example.local",
        OriginPeerId = "peer-anchor",
        AuthorityTerm = 1,
        HlcPhysicalMs = 1_000,
        CreatedAtMs = 1_000,
        UpdatedAtMs = 1_000,
    };

    private static SkillEntity MakeSkill(string id, string origin, string? scopeId, string name) => new()
    {
        SkillId = id,
        Origin = origin,
        ScopeId = scopeId,
        Name = name,
        Digest = "sha256:abc",
        Permissions = "read",
        IsPrivileged = false,
        ApprovalState = "approved",
        OriginPeerId = "peer-anchor",
        AuthorityTerm = 1,
        HlcPhysicalMs = 1_000,
        CreatedAtMs = 1_000,
        UpdatedAtMs = 1_000,
    };

    private static SandboxIntentEntity MakeSandboxIntent(string intentId, string sandboxId, string idempotencyKey) => new()
    {
        IntentId = intentId,
        SandboxId = sandboxId,
        IdempotencyKey = idempotencyKey,
        Pool = "default",
        RuntimeType = "default",
        Shape = "4x16",
        Region = "us",
        DiskGb = 40,
        TrustGroup = "private",
        RequestDigest = "sha256:req",
        RequestJson = "{}",
        State = "planned",
        AuthorityTerm = 1,
        CreatedAtMs = 1_000,
        UpdatedAtMs = 1_000,
    };

    private static EffectEntity MakeEffect(string effectId, string intentKey) => new()
    {
        EffectId = effectId,
        IntentKey = intentKey,
        EffectKind = "github.merge",
        ProjectId = "proj-1",
        EffectState = "planned",
        PlannedTerm = 1,
        PayloadJson = "{}",
        CorrelationId = "corr-1",
        CreatedAtMs = 1_000,
        UpdatedAtMs = 1_000,
    };

    private sealed class TestPart2DbContext(DbContextOptions<TestPart2DbContext> options) : DbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            modelBuilder.ApplyNoePart2Configurations();
        }
    }
}
