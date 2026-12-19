using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Agents;
using Noe.Agents.Bot;
using Noe.Agents.Drive;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.UnitTests.Agents;

public sealed class ProjectBotDriveTests : IDisposable
{
    private readonly string _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-a01-tests-{Guid.NewGuid():N}");

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch (IOException)
        {
            // Best-effort cleanup of temp directory.
        }
    }

    private static (ProjectBotService Bots, DriveStoreService Drive, InMemoryProjectWorkspaceContext Context) CreateStack(
        Action<DriveStoreOptions>? configure = null,
        TimeProvider? timeProvider = null)
    {
        var options = new DriveStoreOptions();
        configure?.Invoke(options);
        var context = new InMemoryProjectWorkspaceContext();
        var loader = new NestedAgentsLoader(
            options.NestedAgentsMaxFileBytes,
            options.NestedAgentsMaxTotalBytes,
            options.IncludeAgentsOverride);
        var drive = new DriveStoreService(options, context, loader, timeProvider);
        var store = new InMemoryProjectBotStore();
        var bots = new ProjectBotService(store, drive, timeProvider);
        return (bots, drive, context);
    }

    // ---------- Project Bot DET-ID, Accent & Persona Guard ----------

    [Fact]
    public async Task ProjectBot_ConcurrentAndRepeatCreation_ConvergesToSingleDeterministicBotAndScaffoldsOnce()
    {
        var (bots, drive, _) = CreateStack();
        var projectId = new ProjectId("proj-noe-core");
        var workspaceId = new WorkspaceId("ws-main");
        var expectedBotId = ThreadId.ForProjectBot(projectId);
        var expectedAccent = OledAccentPalette.ForProject(projectId);

        var tasks = Enumerable.Range(0, 16)
            .Select(i => bots.GetOrCreateAsync(
                projectId,
                workspaceId,
                repositoryId: "MarioGK/Noe",
                defaultBranch: "main",
                accentToken: null,
                title: $"Attempt {i}"))
            .ToArray();

        var results = await Task.WhenAll(tasks);

        Assert.All(results, r => Assert.True(r.IsSuccess, r.Error?.Message));
        Assert.All(results, r =>
        {
            Assert.Equal(expectedBotId, r.Value.BotId);
            Assert.Equal(expectedAccent, r.Value.AccentToken);
        });

        var listed = await bots.ListBotsAsync(workspaceId, CancellationToken.None);
        var single = Assert.Single(listed);
        Assert.Equal(expectedBotId, single.BotId);

        // Exactly 1 winner's title is retained; all concurrent callers converged to the same row.
        var distinctTitles = results.Select(r => r.Value.Title).Distinct(StringComparer.Ordinal).ToArray();
        Assert.Single(distinctTitles);

        // The 4 Drive files are scaffolded exactly once at v1.
        foreach (var path in new[] { "BOT.md", "TEAM.md", "NOTES.md", "DIGEST.md" })
        {
            var doc = await drive.ReadAsync(projectId, path, viewerUserId: null, CancellationToken.None);
            Assert.NotNull(doc);
            Assert.Equal(1, doc.Version);
            Assert.Equal(Sha256Digest.Compute(doc.Content), doc.ContentDigest);
        }

        // Modifying BOT.md then repeating GetOrCreateAsync must NOT overwrite existing BOT.md.
        var edit = await drive.WriteAsync(
            new DriveWriteRequest(
                projectId, "BOT.md", DriveDocumentKind.BotMd,
                expectedVersion: 1, "Updated bot scope.", isPrivate: false, ownerUserId: null,
                new UserId("owner"), RequestId.New()),
            CancellationToken.None);
        Assert.True(edit.IsSuccess);
        Assert.Equal(2, edit.Value.CurrentVersion);

        var repeat = await bots.EnsureBotAsync(projectId, workspaceId, "MarioGK/Noe", "main", expectedAccent, CancellationToken.None);
        Assert.True(repeat.IsSuccess);
        var after = await drive.ReadAsync(projectId, "BOT.md", null, CancellationToken.None);
        Assert.NotNull(after);
        Assert.Equal(2, after.Version);
        Assert.Equal("Updated bot scope.", after.Content);
    }

    [Theory]
    [InlineData("violet", "cobalt", "#588bff")]
    [InlineData(" --noe-accent-Violet ", "cobalt", "#588bff")]
    [InlineData("#7C5CFF", "cobalt", "#588bff")]
    [InlineData("#5e3be0", "cobalt", "#588bff")]
    [InlineData("fuchsia", "coral", "#ff795f")]
    [InlineData("--noe-accent-fuchsia", "coral", "#ff795f")]
    [InlineData("#e879f9", "coral", "#ff795f")]
    [InlineData("#9619a3", "coral", "#ff795f")]
    public void OledAccentPalette_NormalizesLegacyColors(string legacy, string name, string hex)
    {
        Assert.True(OledAccentPalette.TryNormalizeOrDefault(new ProjectId("proj-alpha"), legacy, out var token));
        Assert.Equal($"--noe-accent-{name}", token);
        Assert.True(OledAccentPalette.TryResolve(token, out var entry));
        Assert.Equal(hex, entry?.Hex);
        Assert.Equal("#000000", entry?.ContrastHex);
    }

    [Fact]
    public void OledAccentPalette_MatchesTokensCssAndIsDeterministic()
    {
        Assert.Equal(10, OledAccentPalette.All.Count);
        var projectA = new ProjectId("proj-alpha");
        var first = OledAccentPalette.ForProject(projectA);
        var second = OledAccentPalette.ForProject(projectA);
        Assert.Equal(first, second);
        Assert.True(OledAccentPalette.IsValid(first));
        Assert.False(OledAccentPalette.IsValid("--noe-accent-chartreuse"));
    }

    [Theory]
    [InlineData("You are a senior engineer.")]
    [InlineData("Act as the release manager.")]
    [InlineData("Adopt a friendly persona.")]
    [InlineData("Roleplay as QA.")]
    [InlineData("Your name is Ada.")]
    public async Task ProjectBot_RejectsPersonaLanguage(string text)
    {
        var (bots, _, _) = CreateStack();
        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();

        var badTitle = await bots.GetOrCreateAsync(projectId, workspaceId, "org/repo", "main", title: text);
        Assert.False(badTitle.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, badTitle.Error.Code);

        var badInstructions = await bots.GetOrCreateAsync(projectId, workspaceId, "org/repo", "main", instructions: text);
        Assert.False(badInstructions.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, badInstructions.Error.Code);

        var created = await bots.GetOrCreateAsync(projectId, workspaceId, "org/repo", "main", title: "Release coordinator");
        Assert.True(created.IsSuccess);

        var badUpdate = await bots.UpdateBotAsync(projectId, instructions: text);
        Assert.False(badUpdate.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, badUpdate.Error.Code);
    }

    [Fact]
    public async Task ProjectBot_UpdateArchiveAndLookupBySlug()
    {
        var (bots, _, _) = CreateStack();
        var projectId = new ProjectId("proj-slug");
        var workspaceId = new WorkspaceId("ws-slug");

        var created = await bots.GetOrCreateAsync(projectId, workspaceId, "MarioGK/Noe.Core", "main", accentToken: "#22d3ee");
        Assert.True(created.IsSuccess);
        Assert.Equal("--noe-accent-cyan", created.Value.AccentToken);

        var bySlug = await bots.GetBotBySlugAsync(workspaceId, "mariogk-noe-core");
        Assert.NotNull(bySlug);
        Assert.Equal(projectId, bySlug.ProjectId);

        var byThread = await bots.GetBotByThreadIdAsync(ThreadId.ForProjectBot(projectId), CancellationToken.None);
        Assert.NotNull(byThread);
        Assert.Equal(projectId, byThread.ProjectId);

        var updated = await bots.UpdateBotAsync(projectId, accentToken: "--noe-accent-mint", title: "Core repo bot");
        Assert.True(updated.IsSuccess);
        Assert.Equal("--noe-accent-mint", updated.Value.AccentToken);
        Assert.Equal("Core repo bot", updated.Value.Title);

        var archived = await bots.SetArchivedAsync(projectId, archived: true);
        Assert.True(archived.IsSuccess);
        Assert.True(archived.Value.IsArchived);
        Assert.Empty(await bots.ListBotsAsync(workspaceId, CancellationToken.None));
        Assert.Single(await bots.ListBotRecordsAsync(workspaceId, includeArchived: true));

        var unarchived = await bots.SetArchivedAsync(projectId, archived: false);
        Assert.True(unarchived.IsSuccess);
        Assert.False(unarchived.Value.IsArchived);
        Assert.Single(await bots.ListBotsAsync(workspaceId, CancellationToken.None));
    }

    [Fact]
    public async Task ProjectBot_FreezeIsRestrictiveWins_UnfreezeRequiresAuthTermAndNewerPolicyVersion()
    {
        var (bots, _, _) = CreateStack();
        var projectId = new ProjectId("proj-freeze");
        var workspaceId = new WorkspaceId("ws-freeze");
        var peer = new UserId("peer-1");
        var owner = new UserId("owner-1");

        await bots.GetOrCreateAsync(projectId, workspaceId, "org/repo", "main");

        // Any trusted peer can freeze immediately without an authority term.
        var frozen = await bots.SetFreezeAsync(projectId, frozen: true, authorityTerm: null, policyVersion: 5, peer, "incident");
        Assert.True(frozen.IsSuccess);
        Assert.True(frozen.Value.AutoMergeFrozen);

        // Freeze again with term 3 sets freeze term.
        var reFrozen = await bots.SetFreezeAsync(projectId, frozen: true, authorityTerm: new AuthorityTerm(3), policyVersion: 5, peer);
        Assert.True(reFrozen.IsSuccess);

        // Unfreeze without term fails.
        var noTerm = await bots.SetFreezeAsync(projectId, frozen: false, authorityTerm: null, policyVersion: 6, owner);
        Assert.False(noTerm.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, noTerm.Error.Code);

        // Unfreeze with stale term fails.
        var staleTerm = await bots.SetFreezeAsync(projectId, frozen: false, authorityTerm: new AuthorityTerm(2), policyVersion: 6, owner);
        Assert.False(staleTerm.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleTerm, staleTerm.Error.Code);

        // Unfreeze with same/older policy version fails.
        var oldPolicy = await bots.SetFreezeAsync(projectId, frozen: false, authorityTerm: new AuthorityTerm(3), policyVersion: 5, owner);
        Assert.False(oldPolicy.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, oldPolicy.Error.Code);

        // Unfreeze with term >= 3 and policyVersion > 5 succeeds.
        var unfrozen = await bots.SetFreezeAsync(projectId, frozen: false, authorityTerm: new AuthorityTerm(3), policyVersion: 6, owner);
        Assert.True(unfrozen.IsSuccess);
        Assert.False(unfrozen.Value.AutoMergeFrozen);
        Assert.Equal(6, unfrozen.Value.PolicyVersion);
    }

    // ---------- Drive Version CAS & Conflict Copies ----------

    [Fact]
    public async Task Drive_VersionCasAdvancesAndRetainsImmutableRevisions_StaleWriteCreatesConflictCopy()
    {
        var ( _, drive, _) = CreateStack();
        var projectId = new ProjectId("proj-cas");
        var alice = new UserId("alice-123456");
        var bob = new UserId("bob-987654");

        // v0 -> v1
        var w1 = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "pages/architecture.md", DriveDocumentKind.Page, 0, "v1 content", false, null, alice, RequestId.New()),
            CancellationToken.None);
        Assert.True(w1.IsSuccess);
        Assert.Equal(DriveWriteStatus.Applied, w1.Value.Status);
        Assert.Equal(1, w1.Value.CurrentVersion);
        Assert.Equal(Sha256Digest.Compute("v1 content"), w1.Value.CurrentDigest);

        // v1 -> v2
        var w2 = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "pages/architecture.md", DriveDocumentKind.Page, 1, "v2 winning content", false, null, bob, RequestId.New()),
            CancellationToken.None);
        Assert.True(w2.IsSuccess);
        Assert.Equal(DriveWriteStatus.Applied, w2.Value.Status);
        Assert.Equal(2, w2.Value.CurrentVersion);

        // Stale write with expectedVersion = 1 must NOT clobber v2.
        var stale = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "pages/architecture.md", DriveDocumentKind.Page, 1, "alice stale draft", false, null, alice, RequestId.New()),
            CancellationToken.None);
        Assert.True(stale.IsSuccess);
        Assert.Equal(DriveWriteStatus.ConflictCopyCreated, stale.Value.Status);
        Assert.Equal(2, stale.Value.CurrentVersion);
        Assert.Equal(Sha256Digest.Compute("v2 winning content"), stale.Value.CurrentDigest);
        Assert.NotNull(stale.Value.ConflictCopyPath);
        Assert.StartsWith("pages/architecture.conflict-alice-12-v1-", stale.Value.ConflictCopyPath, StringComparison.Ordinal);
        Assert.EndsWith(".md", stale.Value.ConflictCopyPath, StringComparison.Ordinal);

        // Winning document untouched.
        var winner = await drive.ReadAsync(projectId, "pages/architecture.md", alice, CancellationToken.None);
        Assert.NotNull(winner);
        Assert.Equal(2, winner.Version);
        Assert.Equal("v2 winning content", winner.Content);

        // Conflict copy readable with losing content intact.
        var copy = await drive.ReadAsync(projectId, stale.Value.ConflictCopyPath!, bob, CancellationToken.None);
        Assert.NotNull(copy);
        Assert.Equal("alice stale draft", copy.Content);
        Assert.Equal("pages/architecture.md", copy.ConflictOfPath);
        Assert.Equal(1, copy.BaseVersion);

        // Immutable revision history recorded v1 and v2.
        var revisions = await drive.GetRevisionsAsync(projectId, "pages/architecture.md", alice, CancellationToken.None);
        Assert.Equal(2, revisions.Count);
        Assert.Equal(["v1 content", "v2 winning content"], revisions.Select(r => r.Content));

        var history = await drive.GetRevisionHistoryAsync(projectId, "pages/architecture.md", alice);
        Assert.Equal(2, history.Count);
        Assert.Equal([1L, 2L], history.Select(h => h.Version));

        // Conflict record emitted.
        var conflicts = await drive.GetConflictsAsync(projectId, "pages/architecture.md");
        var conflict = Assert.Single(conflicts);
        Assert.Equal(stale.Value.ConflictCopyPath, conflict.ConflictCopyPath);
        Assert.Equal(1, conflict.ExpectedVersion);
        Assert.Equal(2, conflict.WinningVersion);
        Assert.Equal(Sha256Digest.Compute("v2 winning content"), conflict.WinningDigest);
        Assert.Equal(Sha256Digest.Compute("alice stale draft"), conflict.LosingDigest);
    }

    [Theory]
    [InlineData("../evil.md")]
    [InlineData("pages/../../evil.md")]
    [InlineData("/etc/passwd")]
    [InlineData("pages\\evil.md")]
    [InlineData("pages//evil.md")]
    [InlineData("pages/./evil.md")]
    [InlineData("pages/")]
    [InlineData("bad\0path.md")]
    [InlineData("C:evil.md")]
    public async Task Drive_RejectsUnsafePaths(string badPath)
    {
        var (_, drive, _) = CreateStack();
        var projectId = ProjectId.New();

        var write = await drive.WriteAsync(
            new DriveWriteRequest(projectId, badPath, DriveDocumentKind.Page, 0, "x", false, null, new UserId("u1"), RequestId.New()),
            CancellationToken.None);

        Assert.False(write.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, write.Error.Code);
        Assert.Null(await drive.ReadAsync(projectId, badPath, new UserId("u1"), CancellationToken.None));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public void DrivePathValidator_RejectsEmptyAndWhitespace(string badPath)
    {
        Assert.False(DrivePathValidator.TryValidate(badPath, out _, out var error));
        Assert.NotNull(error);
        Assert.Equal(NoeErrorCode.ValidationFailed, error.Code);
    }

    // ---------- Private Notes & Drive Learning Approval Gate ----------

    [Fact]
    public async Task Drive_PrivateNotes_AreStrictlyIsolatedToOwner()
    {
        var (_, drive, _) = CreateStack();
        var projectId = new ProjectId("proj-private");
        var alice = new UserId("alice");
        var bob = new UserId("bob");

        var aliceWrite = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "notes/personal.md", DriveDocumentKind.NotesMd, 0, "alice secret", true, alice, alice, RequestId.New()),
            CancellationToken.None);
        Assert.True(aliceWrite.IsSuccess);

        // Owner reads and lists their note.
        var aliceRead = await drive.ReadAsync(projectId, "notes/personal.md", alice, CancellationToken.None);
        Assert.NotNull(aliceRead);
        Assert.Equal("alice secret", aliceRead.Content);
        Assert.Single(await drive.ListAsync(projectId, null, alice, CancellationToken.None));
        Assert.Single(await drive.GetRevisionsAsync(projectId, "notes/personal.md", alice, CancellationToken.None));

        // Another teammate and anonymous viewers cannot read, list, or inspect revisions.
        Assert.Null(await drive.ReadAsync(projectId, "notes/personal.md", bob, CancellationToken.None));
        Assert.Null(await drive.ReadAsync(projectId, "notes/personal.md", null, CancellationToken.None));
        Assert.Empty(await drive.ListAsync(projectId, null, bob, CancellationToken.None));
        Assert.Empty(await drive.ListAsync(projectId, null, null, CancellationToken.None));
        Assert.Empty(await drive.GetRevisionsAsync(projectId, "notes/personal.md", bob, CancellationToken.None));

        // Bob cannot impersonate Alice to overwrite Alice's private note.
        var bobSpoof = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "notes/personal.md", DriveDocumentKind.NotesMd, 1, "tampered", true, alice, bob, RequestId.New()),
            CancellationToken.None);
        Assert.False(bobSpoof.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, bobSpoof.Error.Code);

        // Bob's own private note at the same path stays isolated from Alice.
        var bobOwn = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "notes/personal.md", DriveDocumentKind.NotesMd, 0, "bob secret", true, bob, bob, RequestId.New()),
            CancellationToken.None);
        Assert.True(bobOwn.IsSuccess);
        Assert.Equal("alice secret", (await drive.ReadAsync(projectId, "notes/personal.md", alice, CancellationToken.None))!.Content);
        Assert.Equal("bob secret", (await drive.ReadAsync(projectId, "notes/personal.md", bob, CancellationToken.None))!.Content);
    }

    [Fact]
    public async Task Drive_LearningProposal_StaysPendingInMultiMemberWorkspaceUntilOwnerApproves()
    {
        var (_, drive, context) = CreateStack();
        var projectId = new ProjectId("proj-team");
        var owner = new UserId("owner-u");
        var collab = new UserId("collab-u");
        var threadId = ThreadId.ForProjectBot(projectId);

        context.SetMemberRole(projectId, owner, WorkspaceRole.Owner);
        context.SetMemberRole(projectId, collab, WorkspaceRole.Collaborator);

        var seed = await drive.WriteAsync(
            new DriveWriteRequest(projectId, "TEAM.md", DriveDocumentKind.TeamMd, 0, "initial rules", false, null, owner, RequestId.New()),
            CancellationToken.None);
        Assert.True(seed.IsSuccess);

        var proposal = new DriveLearningProposal(
            RequestId.New(),
            projectId,
            "TEAM.md",
            DriveDocumentKind.TeamMd,
            BaseVersion: 1,
            BaseDigest: seed.Value.CurrentDigest,
            ProposedContent: "updated rules from retro",
            Rationale: "Capture flaky test rule",
            ProposedByUserId: collab,
            SourceThreadId: threadId,
            Kind: NeedsYouKind.LearningProposal,
            State: NeedsYouState.Open,
            CreatedAtUtc: DateTimeOffset.UtcNow);

        var proposed = await drive.ProposeLearningAsync(proposal, CancellationToken.None);
        Assert.True(proposed.IsSuccess);
        Assert.Equal(NeedsYouState.Open, proposed.Value.State);

        // TEAM.md must NOT change while pending owner approval.
        var unchanged = await drive.ReadAsync(projectId, "TEAM.md", owner, CancellationToken.None);
        Assert.Equal(1, unchanged!.Version);
        Assert.Equal("initial rules", unchanged.Content);

        // Collaborator cannot self-approve.
        var selfApprove = await drive.ApproveLearningProposalAsync(proposal.ProposalId, collab);
        Assert.False(selfApprove.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, selfApprove.Error.Code);

        // Owner approval applies via CAS (v1 -> v2).
        var approved = await drive.ApproveLearningProposalAsync(proposal.ProposalId, owner);
        Assert.True(approved.IsSuccess);
        Assert.Equal(DriveWriteStatus.Applied, approved.Value.Status);
        Assert.Equal(2, approved.Value.CurrentVersion);

        var after = await drive.ReadAsync(projectId, "TEAM.md", collab, CancellationToken.None);
        Assert.Equal("updated rules from retro", after!.Content);

        var storedProposal = await drive.GetLearningProposalAsync(proposal.ProposalId);
        Assert.NotNull(storedProposal);
        Assert.Equal(NeedsYouState.Answered, storedProposal.State);
        Assert.Equal(owner, storedProposal.DecidedByUserId);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Drive_InterruptedApprovalLeavesProposalOpenAndRetryable(bool cancel)
    {
        var clock = new ApprovalClock();
        var (_, drive, context) = CreateStack(timeProvider: clock);
        var project = ProjectId.New();
        var owner = UserId.New();
        var author = UserId.New();
        context.SetMemberRole(project, owner, WorkspaceRole.Owner);
        context.SetMemberRole(project, author, WorkspaceRole.Collaborator);
        var proposal = new DriveLearningProposal(RequestId.New(), project, "TEAM.md", DriveDocumentKind.TeamMd,
            0, Sha256Digest.Compute(""), "new rules", "retro", author, ThreadId.ForProjectBot(project),
            NeedsYouKind.LearningProposal, NeedsYouState.Open, DateTimeOffset.UtcNow);
        Assert.True((await drive.ProposeLearningAsync(proposal, default)).IsSuccess);

        using var stop = new CancellationTokenSource();
        if (cancel)
        {
            clock.OnRead = stop.Cancel; // Immediately after the approval role check, before Write.
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                drive.ApproveLearningProposalAsync(proposal.ProposalId, owner, stop.Token));
        }
        else
        {
            clock.OnRead = () => clock.OnRead = () => throw new IOException("Write timestamp unavailable");
            await Assert.ThrowsAsync<IOException>(() => drive.ApproveLearningProposalAsync(proposal.ProposalId, owner));
        }

        clock.OnRead = null;
        var pending = await drive.GetLearningProposalAsync(proposal.ProposalId);
        Assert.Equal(NeedsYouState.Open, pending!.State);
        Assert.Null(pending.DecidedByUserId);
        Assert.Null(await drive.ReadAsync(project, "TEAM.md", owner, default));
        Assert.True((await drive.ApproveLearningProposalAsync(proposal.ProposalId, owner)).IsSuccess);
        Assert.Equal(NeedsYouState.Answered, (await drive.GetLearningProposalAsync(proposal.ProposalId))!.State);
        Assert.Single(await drive.GetRevisionsAsync(project, "TEAM.md", owner, default));
    }

    private sealed class ApprovalClock : TimeProvider
    {
        public Action? OnRead { get; set; }

        public override DateTimeOffset GetUtcNow()
        {
            OnRead?.Invoke();
            return DateTimeOffset.UnixEpoch;
        }
    }

    [Fact]
    public async Task Drive_ConflictCopiesForMaximumLengthPathsStayUniqueValidAndReadable()
    {
        var (_, drive, _) = CreateStack(timeProvider: new ApprovalClock());
        var project = ProjectId.New();
        var user = UserId.New();
        var paths = new[]
        {
            "pages/" + new string('a', 503) + ".md",
            "pages/" + new string('a', 502) + "b.md",
            new string('d', 510) + "/a",
            "a." + new string('z', 510)
        };
        var copies = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in paths)
        {
            Assert.Equal(DrivePathValidator.MaxPathLength, path.Length);
            var request = new DriveWriteRequest(project, path, DriveDocumentKind.Page, 0, "winner",
                false, null, user, RequestId.New());
            Assert.True((await drive.WriteAsync(request, default)).IsSuccess);
            for (var i = 0; i < 2; i++)
            {
                var stale = await drive.WriteAsync(request with { RequestId = RequestId.New(), Content = $"draft-{i}" }, default);
                Assert.True(stale.IsSuccess);
                var copy = stale.Value.ConflictCopyPath!;
                Assert.True(copies.Add(copy));
                Assert.True(DrivePathValidator.TryValidate(copy, out _, out _));
                Assert.Contains(".conflict-", copy, StringComparison.Ordinal);
                Assert.Contains(Sha256Digest.Compute(path).Value[..12], copy, StringComparison.Ordinal);
                var stored = await drive.ReadAsync(project, copy, user, default);
                Assert.Equal(path, stored!.ConflictOfPath);
                Assert.Equal($"draft-{i}", stored.Content);
            }
        }
    }

    // ---------- Nested Sticky AGENTS.md Loader ----------

    [Fact]
    public void NestedAgentsLoader_CollectsRootToLeafOrderWithOverrideAndCachesByMtime()
    {
        var repoRoot = Path.Combine(_tempRoot, "repo");
        var srcDir = Path.Combine(repoRoot, "src");
        var appDir = Path.Combine(srcDir, "app");
        Directory.CreateDirectory(appDir);

        var rootAgents = Path.Combine(repoRoot, "AGENTS.md");
        var srcAgents = Path.Combine(srcDir, "AGENTS.md");
        var appAgents = Path.Combine(appDir, "AGENTS.md");
        var appOverride = Path.Combine(appDir, "AGENTS.override.md");
        var touchedFile = Path.Combine(appDir, "Program.cs");

        File.WriteAllText(rootAgents, "root rule");
        File.WriteAllText(srcAgents, "src rule");
        File.WriteAllText(appAgents, "app rule");
        File.WriteAllText(appOverride, "app override");
        File.WriteAllText(touchedFile, "class Program {}");

        var loader = new NestedAgentsLoader();
        var docs = loader.Load(repoRoot, "src/app/Program.cs");

        Assert.Equal(
            ["AGENTS.md", "src/AGENTS.md", "src/app/AGENTS.md", "src/app/AGENTS.override.md"],
            docs.Select(d => d.Path));
        Assert.Equal([0, 1, 2, 2], docs.Select(d => d.Depth));
        Assert.Equal(["root rule", "src rule", "app rule", "app override"], docs.Select(d => d.Content));
        Assert.All(docs, d => Assert.Equal(Sha256Digest.Compute(d.Content), d.ContentDigest));
        Assert.All(docs, d => Assert.Equal(1L, d.Version));

        // Repeat load hits cache (version unchanged).
        var cached = loader.Load(repoRoot, "src/app/Program.cs");
        Assert.All(cached, d => Assert.Equal(1L, d.Version));

        // Modify app/AGENTS.md (size + mtime change) -> cache invalidates and version bumps to 2.
        File.WriteAllText(appAgents, "app rule updated with more details");
        File.SetLastWriteTimeUtc(appAgents, File.GetLastWriteTimeUtc(appAgents).AddSeconds(2));

        var reloaded = loader.Load(repoRoot, "src/app/Program.cs");
        var updatedApp = reloaded.Single(d => d.Path == "src/app/AGENTS.md");
        Assert.Equal(2L, updatedApp.Version);
        Assert.Equal("app rule updated with more details", updatedApp.Content);
    }

    [Fact]
    public void NestedAgentsLoader_RejectsSymlinkEscapingRepositoryRoot()
    {
        var repoRoot = Path.Combine(_tempRoot, "repo-sym");
        var outsideDir = Path.Combine(_tempRoot, "outside");
        var subDir = Path.Combine(repoRoot, "src");
        Directory.CreateDirectory(subDir);
        Directory.CreateDirectory(outsideDir);

        var outsideAgents = Path.Combine(outsideDir, "AGENTS.md");
        File.WriteAllText(outsideAgents, "secret outside instructions");

        var linkPath = Path.Combine(subDir, "AGENTS.md");
        File.CreateSymbolicLink(linkPath, outsideAgents);

        var loader = new NestedAgentsLoader();
        Assert.Throws<UnauthorizedAccessException>(() => loader.Load(repoRoot, "src/File.cs"));
    }

    [Fact]
    public void NestedAgentsLoader_EnforcesPerFileAndTotalUtf8ByteCaps()
    {
        var repoRoot = Path.Combine(_tempRoot, "repo-cap");
        var subDir = Path.Combine(repoRoot, "src");
        var leafDir = Path.Combine(subDir, "app");
        Directory.CreateDirectory(leafDir);

        // Multi-byte UTF-8 characters (4-byte emoji) to verify rune-boundary safety.
        var bigEmoji = string.Concat(Enumerable.Repeat("🚀", 200)); // 800 UTF-8 bytes
        File.WriteAllText(Path.Combine(repoRoot, "AGENTS.md"), bigEmoji);
        File.WriteAllText(Path.Combine(subDir, "AGENTS.md"), bigEmoji);
        File.WriteAllText(Path.Combine(leafDir, "AGENTS.md"), bigEmoji);

        var loader = new NestedAgentsLoader(maxFileBytes: 100, maxTotalBytes: 150);
        var docs = loader.Load(repoRoot, "src/app/Code.cs");

        Assert.NotEmpty(docs);
        Assert.All(docs, d =>
        {
            var bytes = Encoding.UTF8.GetByteCount(d.Content);
            Assert.True(bytes <= 100, $"Expected <= 100 bytes, got {bytes}");
            Assert.DoesNotContain('\uFFFD', d.Content);
            Assert.Equal(Sha256Digest.Compute(d.Content), d.ContentDigest);
        });

        var totalBytes = docs.Sum(d => Encoding.UTF8.GetByteCount(d.Content));
        Assert.True(totalBytes <= 150, $"Expected total <= 150 bytes, got {totalBytes}");
    }

    [Fact]
    public async Task DependencyInjection_AddNoeProjectBotAndDrive_RegistersAllServices()
    {
        var services = new ServiceCollection();
        services.AddNoeProjectBotAndDrive(opts => opts.DriveLearningRequiresOwnerApproval = true);
        await using var sp = services.BuildServiceProvider();

        var bots = sp.GetRequiredService<IProjectBotService>();
        var drive = sp.GetRequiredService<IDriveStore>();

        var projectId = new ProjectId("proj-di");
        var workspaceId = new WorkspaceId("ws-di");
        var created = await bots.EnsureBotAsync(projectId, workspaceId, "org/di", "main", "", CancellationToken.None);
        Assert.True(created.IsSuccess);
        Assert.Equal(ThreadId.ForProjectBot(projectId), created.Value.BotId);
        Assert.NotNull(await drive.ReadAsync(projectId, "BOT.md", null, CancellationToken.None));
    }
}
