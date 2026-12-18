using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Noe.Data.Configurations;
using Noe.Data.Entities;

namespace Noe.UnitTests.Data;

public sealed partial class EntitiesPart1Tests
{
    private static readonly string[] ExpectedTables =
    [
        // Mesh & authority (7)
        "peers", "oplog", "peer_cursors", "snapshot_generations", "authority_log", "authority_terms", "hlc_state",
        // Identity & multiplayer (12)
        "users", "workspaces", "workspace_members", "workspace_projects", "invites", "app_sessions", "devices",
        "shared_snapshots", "user_notes", "drive_learning_proposals", "provider_grants", "audit_log",
        // Projects & Drive (7)
        "projects", "project_bots", "drive_files", "drive_revisions", "drive_conflicts", "repositories", "task_folders",
        // Threads & runs (18)
        "threads", "thread_owners", "provider_instances", "provider_accounts", "provider_sessions", "native_heads",
        "provider_threads", "runs", "run_attempts", "provider_turns", "command_receipts", "journal_generations",
        "journal_refs", "attachment_manifests", "checkpoints", "checkpoint_gaps", "worktree_leases", "work_items",
        // Compaction & handoff (5)
        "compaction_adoptions", "context_handoffs", "handoff_deliveries", "thread_transfers", "import_receipts",
    ];

    [Fact]
    public void EnsureCreatedProducesAllPart1Tables()
    {
        using var db = TestDb.Create();

        var tables = db.Query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");

        Assert.Equal(49, ExpectedTables.Length);
        Assert.Equal(ExpectedTables.Order(StringComparer.Ordinal), tables.Order(StringComparer.Ordinal));
        Assert.Equal(ExpectedTables, Part1ModelBuilderExtensions.TableNames);
    }

    [Fact]
    public void EveryTableAndColumnIsExplicitSnakeCaseWithoutForeignKeys()
    {
        using var db = TestDb.Create();
        var entityTypes = db.Context.Model.GetEntityTypes().ToList();

        Assert.Equal(49, entityTypes.Count);
        foreach (var entityType in entityTypes)
        {
            string? table = entityType.GetTableName();
            Assert.NotNull(table);
            Assert.Matches(SnakeCase(), table);
            Assert.NotNull(entityType.FindPrimaryKey());
            Assert.Empty(entityType.GetForeignKeys());
            foreach (var property in entityType.GetProperties())
            {
                string? column = property.GetColumnName();
                Assert.NotNull(column);
                Assert.Matches(SnakeCase(), column);
                // Explicit HasColumnName: the configured name must not be the PascalCase CLR name.
                Assert.NotEqual(property.Name, column);
            }

            var sqlColumns = db.Query($"SELECT name FROM pragma_table_info('{table}')");
            Assert.Equal(entityType.GetProperties().Count(), sqlColumns.Count);
        }
    }

    [Theory]
    [InlineData("ix_threads_project_visibility_updated", "threads")]
    [InlineData("ix_runs_thread_created", "runs")]
    [InlineData("ix_audit_log_workspace_created", "audit_log")]
    [InlineData("ux_command_receipts_thread_command", "command_receipts")]
    [InlineData("ux_project_bots_project_id", "project_bots")]
    [InlineData("ux_drive_files_project_path", "drive_files")]
    [InlineData("ux_thread_owners_current", "thread_owners")]
    [InlineData("ux_provider_instances_project_name", "provider_instances")]
    [InlineData("ux_provider_instances_global_name", "provider_instances")]
    public void ExpectedIndexesExist(string index, string table)
    {
        using var db = TestDb.Create();
        var found = db.Query($"SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = '{index}'");
        Assert.Equal([table], found);
    }

    [Fact]
    public void NullableScopeUniquenessUsesPartialIndexPairs()
    {
        using var db = TestDb.Create();
        var sql = db.Query(
            "SELECT sql FROM sqlite_master WHERE name IN ('ux_provider_instances_project_name', 'ux_provider_instances_global_name') ORDER BY name");
        Assert.Contains("WHERE project_id IS NULL", sql[0], StringComparison.Ordinal);
        Assert.Contains("WHERE project_id IS NOT NULL", sql[1], StringComparison.Ordinal);
    }

    [Fact]
    public void ProjectBotsAreUniquePerProject()
    {
        using var db = TestDb.Create();
        db.Context.Add(ProjectBot("bot-1", "p1"));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        db.Context.Add(ProjectBot("bot-2", "p1"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        db.Context.Add(ProjectBot("bot-3", "p2"));
        db.Context.SaveChanges();
        Assert.Equal(2, db.Context.Set<ProjectBotEntity>().Count());
    }

    [Fact]
    public void DriveFilesAreUniquePerProjectPathAndVersionIsACasToken()
    {
        using var db = TestDb.Create();
        db.Context.Add(DriveFile("f1", "p1", "BOT.md"));
        db.Context.Add(DriveFile("f2", "p2", "BOT.md"));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        db.Context.Add(DriveFile("f3", "p1", "BOT.md"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        // A writer holding a stale version loses the compare-and-swap.
        var stale = db.Context.Set<DriveFileEntity>().Single(f => f.FileId == "f1");
        db.Execute("UPDATE drive_files SET version = 2, content = 'other' WHERE file_id = 'f1'");
        stale.Content = "mine";
        stale.Version = 2;
        Assert.Throws<DbUpdateConcurrencyException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void PrivateDriveFilesRequireAnOwner()
    {
        using var db = TestDb.Create();
        var file = DriveFile("f1", "p1", "notes/private.md");
        file.IsPrivate = true;
        db.Context.Add(file);
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void ThreadOwnersAllowOneOwnerPerEpochAndOneCurrentOwner()
    {
        using var db = TestDb.Create();
        db.Context.Add(Owner("t1", 1, "peer-a", supersededAtMs: null));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        // Same (thread_id, owner_epoch) is rejected by the primary key.
        db.Context.Add(Owner("t1", 1, "peer-b", supersededAtMs: 5));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        // A second current owner is rejected by the partial unique index.
        db.Context.Add(Owner("t1", 2, "peer-b", supersededAtMs: null));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        // Superseding epoch 1 then committing epoch 2 succeeds.
        var first = db.Context.Set<ThreadOwnerEntity>().Single();
        first.SupersededAtMs = 10;
        db.Context.Add(Owner("t1", 2, "peer-b", supersededAtMs: null));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        var current = db.Context.Set<ThreadOwnerEntity>().Single(o => o.ThreadId == "t1" && o.SupersededAtMs == null);
        Assert.Equal(2, current.OwnerEpoch);
        Assert.Equal("peer-b", current.OwnerPeerId);

        db.Context.Add(Owner("t2", 0, "peer-a", supersededAtMs: null));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void ProviderInstanceNamesAreUniqueInBothScopedAndGlobalPaths()
    {
        using var db = TestDb.Create();
        db.Context.Add(Instance("i1", projectId: null, "claude"));
        db.Context.Add(Instance("i2", projectId: "p1", "claude"));
        db.Context.Add(Instance("i3", projectId: "p2", "claude"));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        // Global scope: NULL project_id must still collide (no reliance on SQLite NULL semantics).
        db.Context.Add(Instance("i4", projectId: null, "claude"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        db.Context.Add(Instance("i5", projectId: "p1", "claude"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void ProviderAccountRefsAreUniqueInBothOwnerAndSharedPaths()
    {
        using var db = TestDb.Create();
        db.Context.Add(Account("a1", ownerUserId: null, "acct"));
        db.Context.Add(Account("a2", ownerUserId: "u1", "acct"));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        db.Context.Add(Account("a3", ownerUserId: null, "acct"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();

        db.Context.Add(Account("a4", ownerUserId: "u1", "acct"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Theory]
    [InlineData("pending", true)]
    [InlineData("inline", true)]
    [InlineData("injected", true)]
    [InlineData("confirmed_unsent", true)]
    [InlineData("adopted", false)]
    [InlineData("sent", false)]
    public void HandoffDeliveryStateIsConstrained(string state, bool accepted)
    {
        using var db = TestDb.Create();
        db.Context.Add(new HandoffDeliveryEntity
        {
            DeliveryId = "d1", HandoffId = "h1", ThreadId = "t1", OwnerEpoch = 1, State = state, Attempt = 1,
            CreatedAtMs = 1, UpdatedAtMs = 1,
        });
        if (accepted)
            db.Context.SaveChanges();
        else
            Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void TokenColumnsStoreFixedSizeHashesOnly()
    {
        using var db = TestDb.Create();
        foreach (var (table, column) in new[] { ("invites", "token_hash"), ("app_sessions", "token_hash"), ("shared_snapshots", "hmac_digest") })
        {
            var columns = db.Query($"SELECT name FROM pragma_table_info('{table}')");
            Assert.Contains(column, columns);
            Assert.DoesNotContain(columns, c => c is "token" or "plaintext_token" or "secret");
            Assert.Equal(["BLOB"], db.Query($"SELECT type FROM pragma_table_info('{table}') WHERE name = '{column}'"));
        }

        var invite = Invite("inv-1", new byte[31]);
        db.Context.Add(invite);
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void MeshAndAuthorityRoundTrip()
    {
        using var db = TestDb.Create();
        db.Context.AddRange(
            new PeerEntity
            {
                PeerId = "peer-a", Incarnation = "0123456789abcdef", Role = "anchor", TrustLevel = "trusted_admin",
                DisplayName = "Anchor", IsVoter = true, LwwHlc = Hlc, FirstSeenAtMs = 1, LastSeenAtMs = 2,
            },
            new OplogEntryEntity
            {
                OriginPeerId = "peer-a", Incarnation = "0123456789abcdef", Seq = 1, Hlc = Hlc, HlcPhysicalMs = 1,
                EntityType = "threads", EntityId = "t1", OpKind = "setField", ConsistencyClass = "R-LWW",
                MutationJson = """{"field":"title","value":"x"}""", MutationDigest = Digest, ReceivedAtMs = 1,
            },
            new PeerCursorEntity
            {
                PeerId = "peer-b", OriginPeerId = "peer-a", OriginIncarnation = "0123456789abcdef", ContiguousSeq = 1,
                MaxSeenSeq = 1, UpdatedAtMs = 1,
            },
            new SnapshotGenerationEntity
            {
                Generation = 1, SnapshotId = "snap-1", Digest = Digest, WatermarksJson = "[]", StorageRef = "cas/x",
                SizeBytes = 10, CreatedByPeerId = "peer-a", CreatedAtMs = 1,
            },
            new AuthorityLogEntryEntity
            {
                LogIndex = 1, Term = 1, AuthorityPeerId = "peer-a", CommandId = "cmd-1", Kind = "transfer",
                PayloadDigest = Digest, PayloadJson = "{}", CommittedAtMs = 1,
            },
            new AuthorityTermEntity
            {
                Term = 1, Mode = "anchor_authoritative", AuthorityPeerId = "peer-a", StartLogIndex = 1,
                Reason = "bootstrap", StartedAtMs = 1,
            },
            new HlcStateEntity { PeerId = "peer-a", Incarnation = "0123456789abcdef", PhysicalMs = 5, Logical = 2, UpdatedAtMs = 5 });
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        var op = db.Context.Set<OplogEntryEntity>().Single();
        Assert.Equal(("peer-a", 1L, "setField"), (op.OriginPeerId, op.Seq, op.OpKind));
        Assert.Equal(1, db.Context.Set<AuthorityLogEntryEntity>().Single(e => e.CommandId == "cmd-1").LogIndex);
        Assert.Equal(2, db.Context.Set<HlcStateEntity>().Single().Logical);
        Assert.True(db.Context.Set<PeerEntity>().Single().IsVoter);
        Assert.Equal(1, db.Context.Set<PeerCursorEntity>().Single().ContiguousSeq);
        Assert.Equal("snap-1", db.Context.Set<SnapshotGenerationEntity>().Single().SnapshotId);
        Assert.Equal("bootstrap", db.Context.Set<AuthorityTermEntity>().Single().Reason);

        // Authority log commands are idempotent by command_id.
        db.Context.Add(new AuthorityLogEntryEntity
        {
            LogIndex = 2, Term = 1, AuthorityPeerId = "peer-a", CommandId = "cmd-1", Kind = "transfer",
            PayloadDigest = Digest, PayloadJson = "{}", CommittedAtMs = 2,
        });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void IdentityAndMultiplayerRoundTrip()
    {
        using var db = TestDb.Create();
        byte[] sessionHash = [.. Enumerable.Range(0, 32).Select(i => (byte)i)];
        db.Context.AddRange(
            new UserEntity { UserId = "u1", DisplayName = "Mario", Handle = "mario", AvatarAccent = "teal", CreatedAtMs = 1 },
            new WorkspaceEntity { WorkspaceId = "w1", Name = "Home", OwnerUserId = "u1", DefaultAccent = "teal", CreatedAtMs = 1 },
            new WorkspaceMemberEntity { WorkspaceId = "w1", UserId = "u1", Role = "owner", JoinedAtMs = 1 },
            new WorkspaceProjectEntity
            {
                WorkspaceId = "w1", ProjectId = "p1", AddedBy = "u1", AddedAtMs = 1, DotPeerId = "peer-a",
                DotIncarnation = "0123456789abcdef", DotSeq = 3,
            },
            Invite("inv-1", new byte[32]),
            new AppSessionEntity
            {
                SessionId = "s1", TokenHash = sessionHash, UserId = "u1", DeviceId = "d1", UaDigest = Digest,
                CreatedAtMs = 1, LastSeenAtMs = 1, ExpiresAtMs = 100,
            },
            new DeviceEntity { DeviceId = "d1", UserId = "u1", Kind = "desktop", Name = "Laptop", CreatedAtMs = 1 },
            new SharedSnapshotEntity
            {
                SnapshotId = "sh1", WorkspaceId = "w1", Kind = "pow", SourceRef = "pow:1", FrozenHtmlRef = "cas/h",
                ContentDigest = Digest, HmacDigest = new byte[32], KeyGeneration = 1, CreatedBy = "u1", CreatedAtMs = 1,
            },
            new UserNoteEntity { UserId = "u1", ProjectId = "p1", Content = "note", ContentDigest = Digest, Version = 1, UpdatedAtMs = 1 },
            new DriveLearningProposalEntity
            {
                ProposalId = "lp1", ProjectId = "p1", Path = "BOT.md", BaseVersion = 1, Patch = "+x",
                ProposedByUserId = "u1", State = "open", CreatedAtMs = 1,
            },
            new ProviderGrantEntity
            {
                GrantId = "g1", ProviderAccountId = "a1", OwnerUserId = "u1", Grantee = "workspace:w1", Scope = "run",
                CreatedAtMs = 1,
            },
            new AuditLogEntity
            {
                AuditId = "au1", WorkspaceId = "w1", ActorUserId = "u1", RunAsPolicy = "actor", AuthorityTerm = 1,
                Action = "invite.create", TargetKind = "invite", TargetId = "inv-1", DetailsDigest = Digest, CreatedAtMs = 1,
            });
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        Assert.Equal(sessionHash, db.Context.Set<AppSessionEntity>().Single().TokenHash);
        Assert.Equal("owner", db.Context.Set<WorkspaceMemberEntity>().Single().Role);
        Assert.Equal(3, db.Context.Set<WorkspaceProjectEntity>().Single().DotSeq);
        Assert.Equal(1, db.Context.Set<AuditLogEntity>().Count(a => a.WorkspaceId == "w1"));
        Assert.Equal(12, new[]
        {
            db.Context.Set<UserEntity>().Count(), db.Context.Set<WorkspaceEntity>().Count(),
            db.Context.Set<WorkspaceMemberEntity>().Count(), db.Context.Set<WorkspaceProjectEntity>().Count(),
            db.Context.Set<InviteEntity>().Count(), db.Context.Set<AppSessionEntity>().Count(),
            db.Context.Set<DeviceEntity>().Count(), db.Context.Set<SharedSnapshotEntity>().Count(),
            db.Context.Set<UserNoteEntity>().Count(), db.Context.Set<DriveLearningProposalEntity>().Count(),
            db.Context.Set<ProviderGrantEntity>().Count(), db.Context.Set<AuditLogEntity>().Count(),
        }.Sum());

        // Handles are unique; an invalid role is rejected by CHECK.
        db.Context.Add(new UserEntity { UserId = "u2", DisplayName = "Other", Handle = "mario", AvatarAccent = "red", CreatedAtMs = 1 });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();
        db.Context.Add(new WorkspaceMemberEntity { WorkspaceId = "w1", UserId = "u3", Role = "admin", JoinedAtMs = 1 });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void ProjectsAndDriveRoundTrip()
    {
        using var db = TestDb.Create();
        db.Context.AddRange(
            new ProjectEntity
            {
                ProjectId = "p1", Name = "Noe", AccentToken = "teal", DefaultBranch = "main", LwwHlc = Hlc,
                CreatedAtMs = 1, UpdatedAtMs = 1,
            },
            ProjectBot("bot-p1", "p1"),
            DriveFile("f1", "p1", "BOT.md"),
            new DriveRevisionEntity
            {
                FileId = "f1", Version = 1, ProjectId = "p1", Path = "BOT.md", Content = "v1", ContentDigest = Digest,
                UpdatedByUserId = "u1", CreatedAtMs = 1,
            },
            new DriveConflictEntity
            {
                ConflictId = "c1", FileId = "f1", ProjectId = "p1", Path = "BOT.md", ConflictPath = "BOT.conflict-1.md",
                BaseVersion = 1, WinningVersion = 2, WinningDigest = Digest, LosingDigest = Digest,
                CreatedByUserId = "u1", CreatedAtMs = 1,
            },
            new RepositoryEntity
            {
                RepositoryId = "r1", ProjectId = "p1", Host = "github.com", Owner = "noe", Name = "noe",
                RemoteUrl = "https://github.com/noe/noe.git", DefaultBranch = "main", LwwHlc = Hlc, CreatedAtMs = 1,
                UpdatedAtMs = 1,
            },
            new TaskFolderEntity
            {
                WorkItemId = "wi1", WorkspaceId = "w1", SandboxId = "sbx1", FolderPath = "/home/node/tasks/wi1",
                MergePolicy = "stacked", CombinedLeaseId = "l1", RepositoriesJson = "[]", CreatedAtMs = 1, UpdatedAtMs = 1,
            });
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        Assert.Equal("bot-p1", db.Context.Set<ProjectBotEntity>().Single(b => b.ProjectId == "p1").BotThreadId);
        Assert.Equal("BOT.md", db.Context.Set<DriveFileEntity>().Single(f => f.ProjectId == "p1").Path);
        Assert.Equal(1, db.Context.Set<DriveRevisionEntity>().Single().Version);
        Assert.Null(db.Context.Set<DriveConflictEntity>().Single().ResolvedAtMs);
        Assert.Equal("noe", db.Context.Set<RepositoryEntity>().Single().Owner);
        Assert.Equal("/home/node/tasks/wi1", db.Context.Set<TaskFolderEntity>().Single().FolderPath);
        Assert.Equal("Noe", db.Context.Set<ProjectEntity>().Single().Name);
    }

    [Fact]
    public void ThreadsAndRunsRoundTrip()
    {
        using var db = TestDb.Create();
        db.Context.AddRange(
            new ThreadEntity
            {
                ThreadId = "t1", ProjectId = "p1", Kind = "bot", Title = "Bot", Status = "idle", Visibility = "active",
                LwwHlc = Hlc, CreatedAtMs = 1, UpdatedAtMs = 2,
            },
            Owner("t1", 1, "peer-a", supersededAtMs: null),
            Instance("i1", projectId: "p1", "claude"),
            Account("a1", ownerUserId: "u1", "acct"),
            new ProviderSessionEntity
            {
                InstanceId = "i1", NativeSessionId = "ns1", ThreadId = "t1", OwnerEpoch = 1, GenerationVersion = "1.0",
                OpenedAtMs = 1,
            },
            new NativeHeadEntity
            {
                ProviderThreadId = "pt1", InstanceId = "i1", NativeSessionId = "ns1", HeadDigest = Digest, Cursor = 4,
                OwnerEpoch = 1, UpdatedAtMs = 1,
            },
            new ProviderThreadEntity
            {
                ProviderThreadId = "pt1", ThreadId = "t1", InstanceId = "i1", ProviderKind = "claude_code",
                OwnerEpoch = 1, State = "active", CreatedAtMs = 1,
            },
            new RunEntity
            {
                RunId = "run1", ThreadId = "t1", ProjectId = "p1", Status = "running", RunAsPolicy = "actor",
                Foreground = true, OwnerEpoch = 1, AuthorityTerm = 1, CreatedAtMs = 1, UpdatedAtMs = 1,
            },
            new RunAttemptEntity
            {
                AttemptId = "att1", RunId = "run1", ThreadId = "t1", OwnerEpoch = 1, AttemptNumber = 1, InstanceId = "i1",
                GenerationVersion = "1.0", Status = "running", InputTokens = 10, StartedAtMs = 1,
            },
            new ProviderTurnEntity
            {
                TurnId = "turn1", RunId = "run1", AttemptId = "att1", ThreadId = "t1", ProviderThreadId = "pt1",
                Ordinal = 0, Status = "running", JournalGeneration = 1, FirstSeq = 1, StartedAtMs = 1,
            },
            new CommandReceiptEntity
            {
                CommandId = "cmd1", ThreadId = "t1", Kind = "turn", OwnerPeerId = "peer-a", OwnerEpoch = 1,
                PayloadDigest = Digest, Admission = "admitted", AuthorityTerm = 1, RecordedAtMs = 1,
            },
            new JournalGenerationEntity
            {
                ThreadId = "t1", Generation = 1, OwnerPeerId = "peer-a", OwnerEpoch = 1, RelativePath = "journals/t1/1.jsonl",
                State = "open", OpenedAtMs = 1,
            },
            new JournalRefEntity
            {
                ThreadId = "t1", Generation = 1, Seq = 1, FrameId = "fr1", OwnerEpoch = 1, ByteEnd = 120,
                FrameSha256 = Digest, CommittedAtMs = 1,
            },
            new AttachmentManifestEntity
            {
                AttachmentId = "at1", ThreadId = "t1", ContentDigest = Digest, CasPath = "attachments/cas/sha256/ab/x",
                MediaType = "image/png", SizeBytes = 3, CreatedAtMs = 1,
            },
            new CheckpointEntity
            {
                ThreadId = "t1", Ordinal = 1, RefName = "refs/noe/cp/1", Revision = new string('a', 40), OwnerEpoch = 1,
                CreatedAtMs = 1,
            },
            new CheckpointGapEntity { ThreadId = "t1", Ordinal = 1, Path = "big.bin", Kind = "too_large", Reason = "size" },
            new WorktreeLeaseEntity
            {
                LeaseId = "l1", WorktreeId = "wt1", HolderId = "t1", FenceToken = 1, AcquiredAtMs = 1, ExpiresAtMs = 10,
            },
            new WorkItemEntity
            {
                WorkItemId = "wi1", WorkspaceId = "w1", PrimaryProjectId = "p1", AdditionalProjectIdsJson = "[]",
                BotThreadId = "t1", Title = "Fix", State = "in_progress", CreatedAtMs = 1, UpdatedAtMs = 1,
            });
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        var threads = db.Context.Set<ThreadEntity>()
            .Where(t => t.ProjectId == "p1" && t.Visibility == "active")
            .OrderByDescending(t => t.UpdatedAtMs)
            .ToList();
        Assert.Equal("t1", Assert.Single(threads).ThreadId);
        Assert.Equal("run1", db.Context.Set<RunEntity>().Where(r => r.ThreadId == "t1").OrderBy(r => r.CreatedAtMs).Single().RunId);
        Assert.Equal("admitted", db.Context.Set<CommandReceiptEntity>().Single(r => r.ThreadId == "t1" && r.CommandId == "cmd1").Admission);
        Assert.Equal(120, db.Context.Set<JournalRefEntity>().Single().ByteEnd);
        Assert.Equal(4, db.Context.Set<NativeHeadEntity>().Single().Cursor);

        // One live lease per worktree; command receipts are unique per command.
        db.Context.Add(new WorktreeLeaseEntity
        {
            LeaseId = "l2", WorktreeId = "wt1", HolderId = "t2", FenceToken = 2, AcquiredAtMs = 2, ExpiresAtMs = 10,
        });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();
        db.Context.Add(new CommandReceiptEntity
        {
            CommandId = "cmd1", ThreadId = "t1", Kind = "turn", OwnerPeerId = "peer-a", OwnerEpoch = 1,
            PayloadDigest = Digest, Admission = "replayed", AuthorityTerm = 1, RecordedAtMs = 2,
        });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    [Fact]
    public void CompactionAndHandoffRoundTrip()
    {
        using var db = TestDb.Create();
        db.Context.AddRange(
            new CompactionAdoptionEntity
            {
                ProviderThreadId = "pt1", CopyId = "pt1-copy", ThreadId = "t1", OwnerEpoch = 1, SourceDigest = Digest,
                CopyDigest = Digest2, State = "adopting", CreatedAtMs = 1,
            },
            new ContextHandoffEntity
            {
                HandoffId = "h1", ThreadId = "t1", OwnerEpoch = 1, Payload = "ctx", PayloadDigest = Digest,
                PayloadUtf8Bytes = 3, BudgetBytes = 1024, OmittedItemIdsJson = "[]", State = "pending",
                CreatedAtMs = 1, UpdatedAtMs = 1,
            },
            new HandoffDeliveryEntity
            {
                DeliveryId = "d1", HandoffId = "h1", ThreadId = "t1", OwnerEpoch = 1, State = "inline", Attempt = 1,
                CreatedAtMs = 1, UpdatedAtMs = 1,
            },
            new ThreadTransferEntity
            {
                TransferId = "x1", CommandId = "cmd-x1", ThreadId = "t1", FromPeerId = "peer-a", FromEpoch = 1,
                ToPeerId = "peer-b", TransferTrigger = "user_request", State = "requested", AuthorityTerm = 1,
                CreatedAtMs = 1, UpdatedAtMs = 1,
            },
            new ImportReceiptEntity
            {
                ImportId = "imp1", SourceKind = "transfer_package", SourceRef = "x1", SourceDigest = Digest,
                TargetKind = "thread", TargetId = "t1", TransferId = "x1", PackageDigest = Digest,
                ImportedByPeerId = "peer-b", ImportedAtMs = 1,
            });
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        Assert.Equal("adopting", db.Context.Set<CompactionAdoptionEntity>().Single().State);
        Assert.Equal("inline", db.Context.Set<HandoffDeliveryEntity>().Single(d => d.HandoffId == "h1").State);
        Assert.Equal("ctx", db.Context.Set<ContextHandoffEntity>().Single().Payload);
        Assert.Equal("imp1", db.Context.Set<ImportReceiptEntity>().Single(r => r.TransferId == "x1" && r.PackageDigest == Digest).ImportId);

        // At most one in-flight transfer per thread; a terminal one does not block a new transfer.
        db.Context.Add(Transfer("x2", "t1", "requested"));
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
        db.Context.ChangeTracker.Clear();
        db.Execute("UPDATE thread_transfers SET state = 'rolled_back' WHERE transfer_id = 'x1'");
        db.Context.Add(Transfer("x2", "t1", "requested"));
        db.Context.SaveChanges();
        db.Context.ChangeTracker.Clear();

        // Re-importing the same source converges on one receipt (DET-ID).
        db.Context.Add(new ImportReceiptEntity
        {
            ImportId = "imp2", SourceKind = "transfer_package", SourceRef = "x1", SourceDigest = Digest,
            TargetKind = "thread", TargetId = "t1", ImportedByPeerId = "peer-b", ImportedAtMs = 2,
        });
        Assert.Throws<DbUpdateException>(() => db.Context.SaveChanges());
    }

    private const string Hlc = "0000000000000000001:0000000000:peer-a";
    private static readonly string Digest = new('a', 64);
    private static readonly string Digest2 = new('b', 64);

    private static ProjectBotEntity ProjectBot(string botId, string projectId) => new()
    {
        BotThreadId = botId, ProjectId = projectId, WorkspaceId = "w1", RepositoryId = "r1", AccentToken = "teal",
        DefaultBranch = "main", CreatedAtMs = 1,
    };

    private static DriveFileEntity DriveFile(string fileId, string projectId, string path) => new()
    {
        FileId = fileId, ProjectId = projectId, Path = path, Kind = "bot_md", Version = 1, Content = "v1",
        ContentDigest = Digest, UpdatedByUserId = "u1", CreatedAtMs = 1, UpdatedAtMs = 1,
    };

    private static ThreadOwnerEntity Owner(string threadId, long epoch, string peer, long? supersededAtMs) => new()
    {
        ThreadId = threadId, OwnerEpoch = epoch, OwnerPeerId = peer, AuthorityTerm = 1, AuthorityLogIndex = epoch,
        CommittedAtMs = epoch, SupersededAtMs = supersededAtMs,
    };

    private static ProviderInstanceEntity Instance(string id, string? projectId, string name) => new()
    {
        InstanceId = id, ProjectId = projectId, Name = name, ProviderKind = "claude_code", HarnessParity = "claude_code",
        ConfigJson = "{}", Enabled = true, LwwHlc = Hlc, CreatedAtMs = 1, UpdatedAtMs = 1,
    };

    private static ProviderAccountEntity Account(string id, string? ownerUserId, string externalRef) => new()
    {
        AccountId = id, ProviderKind = "claude_code", DisplayName = id, OwnerUserId = ownerUserId,
        ExternalAccountRef = externalRef, AuthKind = "subscription", CreatedAtMs = 1, UpdatedAtMs = 1,
    };

    private static InviteEntity Invite(string id, byte[] tokenHash) => new()
    {
        InviteId = id, WorkspaceId = "w1", Role = "collaborator", TokenHash = tokenHash, CreatedBy = "u1",
        CreatedAtMs = 1, ExpiresAtMs = 2,
    };

    private static ThreadTransferEntity Transfer(string id, string threadId, string state) => new()
    {
        TransferId = id, CommandId = "cmd-" + id, ThreadId = threadId, FromPeerId = "peer-a", FromEpoch = 1,
        ToPeerId = "peer-b", TransferTrigger = "rebalance", State = state, AuthorityTerm = 1, CreatedAtMs = 1,
        UpdatedAtMs = 1,
    };

    [GeneratedRegex("^[a-z][a-z0-9_]*$")]
    private static partial Regex SnakeCase();

    private sealed class TestPart1DbContext(DbContextOptions<TestPart1DbContext> options) : DbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder) => modelBuilder.ApplyNoePart1Configurations();
    }

    private sealed class TestDb : IDisposable
    {
        private readonly SqliteConnection _connection;

        private TestDb(SqliteConnection connection, TestPart1DbContext context)
        {
            _connection = connection;
            Context = context;
        }

        public TestPart1DbContext Context { get; }

        public static TestDb Create()
        {
            var connection = new SqliteConnection("Data Source=:memory:");
            connection.Open();
            var options = new DbContextOptionsBuilder<TestPart1DbContext>().UseSqlite(connection).Options;
            var context = new TestPart1DbContext(options);
            Assert.True(context.Database.EnsureCreated());
            return new TestDb(connection, context);
        }

        public List<string> Query(string sql)
        {
            using var command = _connection.CreateCommand();
            command.CommandText = sql;
            using var reader = command.ExecuteReader();
            var rows = new List<string>();
            while (reader.Read())
                rows.Add(reader.GetString(0));
            return rows;
        }

        public void Execute(string sql)
        {
            using var command = _connection.CreateCommand();
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }

        public void Dispose()
        {
            Context.Dispose();
            _connection.Dispose();
        }
    }
}
