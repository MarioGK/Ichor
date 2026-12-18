using System.Net;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Git.Runner;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;

namespace Noe.UnitTests.Policy;

public sealed class PolicyServiceTests
{
    private const string FullPolicyV2Toml = """
        schema = 2

        [merge]
        auto_merge = true
        method = "squash"
        prefer_merge_queue = true
        require_strict_up_to_date = true
        max_update_attempts = 3
        required_checks = ["build", "test", "lint"]
        external_checks = [
          { name = "ci / test", app = "github-actions" },
        ]

        [merge.protected_paths]
        paths = [
          ".github/workflows/**", ".github/actions/**", ".github/dependabot.yml", "**/CODEOWNERS",
          ".noe/policy.toml", ".noe/events/**", ".noe/agents/**", ".noe/skills/**",
          "deploy/**", "infra/**",
        ]

        [checks.build]
        command = ["dotnet", "build", "-c", "Release"]
        timeout_minutes = 20

        [checks.test]
        command = ["dotnet", "test", "-c", "Release", "--no-build"]
        timeout_minutes = 30

        [checks.lint]
        command = ["dotnet", "format", "--verify-no-changes"]

        [trust]
        group = "sensitive"

        [handlers]
        auto_enable_within_granted = true
        granted_capabilities = ["gates.run", "dispatch:*", "merge.request", "bot.*", "emit:custom.*", "http:status-page"]
        outbound_allowlist = [
          { id = "status-page", url = "https://status.example.com/api/" },
        ]

        [agents]
        review_angles = ["bugs", "security", "tests"]
        max_returns = { "review->coding" = 2, "gates->coding" = 3 }
        """;

    private sealed class StubDnsResolver(Func<string, Task<IPAddress[]>> handler) : IDnsResolver
    {
        public Task<IPAddress[]> ResolveAsync(string host, CancellationToken cancellationToken = default) =>
            handler(host);
    }

    private sealed class StubPolicySource(Func<ProjectId, GitRevision, string?> reader) : ITrustedPolicySource
    {
        public int CallCount { get; private set; }

        public ValueTask<string?> ReadPolicyTomlAsync(ProjectId project, GitRevision trustedBase, CancellationToken ct)
        {
            CallCount++;
            return ValueTask.FromResult(reader(project, trustedBase));
        }
    }

    private sealed class TempGitRepo : IDisposable
    {
        public string Path { get; }
        private readonly GitProcessRunner _git = new();

        public TempGitRepo()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"noe-policy-test-{Guid.NewGuid():N}");
            Directory.CreateDirectory(Path);
        }

        public async Task InitAsync()
        {
            await RunGitAsync("init", "-b", "main");
            await RunGitAsync("config", "user.name", "Noe Test");
            await RunGitAsync("config", "user.email", "test@noe.local");
            await RunGitAsync("config", "commit.gpgsign", "false");
        }

        public async Task WriteFileAsync(string relativePath, string content)
        {
            var fullPath = System.IO.Path.Combine(Path, relativePath);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(fullPath)!);
            await File.WriteAllTextAsync(fullPath, content);
        }

        public async Task<GitRevision> CommitAllAsync(string message)
        {
            await RunGitAsync("add", "-A");
            await RunGitAsync("commit", "-m", message);
            var rev = (await RunGitAsync("rev-parse", "HEAD")).Trim();
            return new GitRevision(rev);
        }

        public Task CheckoutNewBranchAsync(string branch) =>
            RunGitAsync("checkout", "-b", branch);

        public async Task<string> RunGitAsync(params string[] args)
        {
            var result = await _git.RunAsync(Path, args);
            Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)} failed ({result.ExitCode}): {result.Stderr}");
            return result.Stdout;
        }

        public void Dispose()
        {
            try
            {
                if (Directory.Exists(Path))
                {
                    Directory.Delete(Path, recursive: true);
                }
            }
            catch
            {
                // Best-effort temp cleanup.
            }
        }
    }

    private static TestHarness CreateHarness(
        ITrustedPolicySource? policySource = null,
        IDnsResolver? dnsResolver = null,
        FakeTimeProvider? timeProvider = null,
        PolicyEngineOptions? options = null)
    {
        var repos = new InMemoryProjectRepositoryLocator();
        var source = policySource ?? new GitTrustedPolicySource(repos, options: options);
        var admin = new InMemoryAdminPolicyStore();
        var handlers = new InMemoryHandlerManifestStore();
        var rounds = new InMemoryRoundPolicyContextStore();
        var peers = new InMemoryPeerTrustResolver();
        var gens = new InMemoryGrantGenerationProvider();
        var clock = timeProvider ?? new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var dns = dnsResolver ?? new StubDnsResolver(_ => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34") }));

        var engine = new NoePolicyEngine(source, admin, handlers, rounds, peers, gens, dns, clock, options);
        return new TestHarness(engine, repos, admin, handlers, rounds, peers, gens, clock);
    }

    private sealed record TestHarness(
        NoePolicyEngine Engine,
        InMemoryProjectRepositoryLocator Repos,
        InMemoryAdminPolicyStore Admin,
        InMemoryHandlerManifestStore Handlers,
        InMemoryRoundPolicyContextStore Rounds,
        InMemoryPeerTrustResolver Peers,
        InMemoryGrantGenerationProvider Generations,
        FakeTimeProvider Clock);

    // -------------------------------------------------------------------------
    // 1. PolicyTomlParser (§24.2 & Astra H20)
    // -------------------------------------------------------------------------

    [Fact]
    public void Parser_ParsesFullSchemaV2Document()
    {
        var doc = PolicyTomlParser.Parse(FullPolicyV2Toml);

        Assert.Equal(2, doc.Schema);
        Assert.True(doc.IsFromFile);
        Assert.True(doc.Merge.AutoMerge);
        Assert.Equal("squash", doc.Merge.Method);
        Assert.True(doc.Merge.PreferMergeQueue);
        Assert.True(doc.Merge.RequireStrictUpToDate);
        Assert.Equal(3, doc.Merge.MaxUpdateAttempts);
        Assert.Equal(["build", "test", "lint"], doc.Merge.RequiredChecks);
        var ext = Assert.Single(doc.Merge.ExternalChecks);
        Assert.Equal("ci / test", ext.Name);
        Assert.Equal("github-actions", ext.App);

        Assert.Contains(".github/workflows/**", doc.ProtectedPaths);
        Assert.Contains("infra/**", doc.ProtectedPaths);
        Assert.Contains("docker/**", doc.ProtectedPaths); // default preserved even if omitted in repo file
        Assert.Contains("**/CODEOWNERS", doc.ProtectedPaths);

        Assert.Equal(3, doc.Checks.Count);
        Assert.Equal(20, doc.Checks["build"].TimeoutMinutes);
        Assert.Equal(["dotnet", "test", "-c", "Release", "--no-build"], doc.Checks["test"].Command);
        Assert.Null(doc.Checks["lint"].TimeoutMinutes);

        Assert.Equal(TrustGroup.Sensitive, doc.TrustGroup);

        Assert.True(doc.Handlers.AutoEnableWithinGranted);
        Assert.Contains("emit:custom.*", doc.Handlers.GrantedCapabilities);
        var dest = Assert.Single(doc.Handlers.OutboundAllowlist);
        Assert.Equal("status-page", dest.AllowlistId);
        Assert.Equal("https", dest.Scheme);
        Assert.Equal("status.example.com", dest.Host);
        Assert.Equal(443, dest.Port);

        Assert.Equal(["bugs", "security", "tests"], doc.Agents.ReviewAngles);
        Assert.Equal(2, doc.Agents.MaxReturns["review->coding"]);
        Assert.Equal(3, doc.Agents.MaxReturns["gates->coding"]);
    }

    [Fact]
    public void Parser_MissingFileDefaults_AreFailClosed()
    {
        var defaults = PolicyTomlParser.CreateFailClosedDefaults();

        Assert.Equal(2, defaults.Schema);
        Assert.False(defaults.IsFromFile);
        Assert.False(defaults.Merge.AutoMerge);
        Assert.Empty(defaults.Merge.RequiredChecks);
        Assert.Equal(TrustGroup.Private, defaults.TrustGroup);
        Assert.Empty(defaults.Handlers.GrantedCapabilities);
        Assert.Empty(defaults.Handlers.OutboundAllowlist);
        Assert.True(defaults.ProtectedPaths.Count >= 8);
        foreach (var pattern in ProtectedPathEvaluator.DefaultPatterns)
        {
            Assert.Contains(pattern, defaults.ProtectedPaths);
        }
    }

    [Theory]
    [InlineData("schema = 1\n")]
    [InlineData("schema = 3\n")]
    [InlineData("schema = \"2\"\n")]
    [InlineData("[merge]\nauto_merge = true\n")]
    [InlineData("not valid toml = [[")]
    [InlineData("")]
    public void Parser_RejectsUnsupportedSchemaAndMalformedToml(string toml)
    {
        Assert.Throws<PolicyParseException>(() => PolicyTomlParser.Parse(toml));
    }

    [Fact]
    public void Parser_RejectsDuplicateTablesFailClosed()
    {
        const string duplicate = """
            schema = 2
            [merge]
            auto_merge = false
            [merge]
            auto_merge = true
            """;

        Assert.Throws<PolicyParseException>(() => PolicyTomlParser.Parse(duplicate));
    }

    [Fact]
    public void Parser_RejectsRepoSuppliedAllowEmptyTrue()
    {
        const string repoBypass = """
            schema = 2
            [merge.protected_paths]
            paths = []
            allow_empty = true
            """;

        var ex = Assert.Throws<PolicyParseException>(() => PolicyTomlParser.Parse(repoBypass));
        Assert.Contains("allow_empty", ex.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Parser_EmptyRepoPathsWithoutAllowEmpty_PreservesDefaults()
    {
        const string emptyPaths = """
            schema = 2
            [merge.protected_paths]
            paths = []
            """;

        var doc = PolicyTomlParser.Parse(emptyPaths);

        Assert.True(doc.HasEmptyProtectedPathsDeclaration);
        Assert.Equal(ProtectedPathEvaluator.DefaultPatterns, doc.ProtectedPaths);
    }

    [Fact]
    public void Digest_IsDeterministicAcrossOrdering_AndChangesWithAdminOverlay()
    {
        const string tomlA = """
            schema = 2
            [merge]
            required_checks = ["test", "build"]
            [merge.protected_paths]
            paths = ["infra/**", "deploy/**"]
            [agents]
            max_returns = { "review->coding" = 2, "gates->coding" = 3 }
            """;

        const string tomlB = """
            schema = 2
            [merge]
            required_checks = ["build", "test"]
            [merge.protected_paths]
            paths = ["deploy/**", "infra/**"]
            [agents]
            max_returns = { "gates->coding" = 3, "review->coding" = 2 }
            """;

        var docA = PolicyTomlParser.Parse(tomlA);
        var docB = PolicyTomlParser.Parse(tomlB);

        var digestA = PolicyTomlParser.ComputeDigest(docA, AdminPolicyOverride.Empty, docA.Merge, docA.ProtectedPaths, docA.TrustGroup, new Dictionary<HandlerId, IReadOnlyList<Capability>>(), docA.Handlers.OutboundAllowlist);
        var digestB = PolicyTomlParser.ComputeDigest(docB, AdminPolicyOverride.Empty, docB.Merge, docB.ProtectedPaths, docB.TrustGroup, new Dictionary<HandlerId, IReadOnlyList<Capability>>(), docB.Handlers.OutboundAllowlist);
        var digestAdmin = PolicyTomlParser.ComputeDigest(
            docA,
            new AdminPolicyOverride(Version: 1, AutoMergeFrozen: true),
            docA.Merge with { AutoMerge = false },
            docA.ProtectedPaths,
            docA.TrustGroup,
            new Dictionary<HandlerId, IReadOnlyList<Capability>>(),
            docA.Handlers.OutboundAllowlist);

        Assert.Equal(digestA, digestB);
        Assert.NotEqual(digestA, digestAdmin);
    }

    [Fact]
    public async Task EffectivePolicy_HonorsAdminAllowEmptyProtectedPaths_WhileRejectingRepoBypass()
    {
        var project = ProjectId.New();
        var trustedBase = GitRevision.New();
        var source = new StubPolicySource((_, _) => """
            schema = 2
            [merge]
            auto_merge = true
            required_checks = ["build"]
            [merge.protected_paths]
            paths = []
            """);

        var h = CreateHarness(policySource: source);

        // Without admin override, default protected paths remain enforced.
        var defaultSnap = await h.Engine.GetEffectiveAsync(project, trustedBase, CancellationToken.None);
        Assert.NotEmpty(defaultSnap.ProtectedPaths);

        var round = RoundKey.New();
        await h.Rounds.RegisterAsync(new RoundPolicyContext(round, project, trustedBase), CancellationToken.None);
        var blocked = await h.Engine.EvaluateProtectedPathsAsync(round, [".github/workflows/ci.yml"], CancellationToken.None);
        Assert.True(blocked.Triggered);
        Assert.True(blocked.RequiresOwnerApproval);

        // Admin explicitly allows empty protected paths (version bumped, cache invalidated).
        await h.Admin.SetOverrideAsync(
            project,
            new AdminPolicyOverride(Version: 1, AllowEmptyProtectedPaths: true, ProtectedPathsOverride: []),
            CancellationToken.None);

        var clearedSnap = await h.Engine.GetEffectiveAsync(project, trustedBase, CancellationToken.None);
        Assert.Empty(clearedSnap.ProtectedPaths);
        Assert.NotEqual(defaultSnap.Digest, clearedSnap.Digest);

        var cleared = await h.Engine.EvaluateProtectedPathsAsync(round, [".github/workflows/ci.yml"], CancellationToken.None);
        Assert.False(cleared.Triggered);
        Assert.False(cleared.RequiresOwnerApproval);

        // Traversal escape still fails closed even when protected paths are empty.
        var escape = await h.Engine.EvaluateProtectedPathsAsync(round, ["../escape.txt"], CancellationToken.None);
        Assert.True(escape.Triggered);
        Assert.True(escape.RequiresOwnerApproval);
    }

    // -------------------------------------------------------------------------
    // 2. GitTrustedPolicySource (real git repo — never reads PR branch)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task GitTrustedPolicySource_ReadsStrictlyTrustedBase_IgnoresWeakenedPrBranch()
    {
        using var repo = new TempGitRepo();
        await repo.InitAsync();

        await repo.WriteFileAsync(".noe/policy.toml", FullPolicyV2Toml);
        var mainSha = await repo.CommitAllAsync("Add strict trusted-base policy");

        // Switch working tree to a PR branch and weaken the policy (and attempt allow_empty bypass).
        await repo.CheckoutNewBranchAsync("pr-branch");
        await repo.WriteFileAsync(".noe/policy.toml", """
            schema = 2
            [merge]
            auto_merge = true
            required_checks = []
            [merge.protected_paths]
            paths = []
            allow_empty = true
            [trust]
            group = "public"
            """);
        var prSha = await repo.CommitAllAsync("Weaken policy in PR");

        var project = ProjectId.New();
        var h = CreateHarness();
        h.Repos.Register(project, repo.Path);

        // Reading trusted base returns main's strict policy even though working tree is on pr-branch!
        var snapshot = await h.Engine.GetEffectiveAsync(project, mainSha, CancellationToken.None);
        Assert.Equal(mainSha, snapshot.TrustedBase);
        Assert.Equal(TrustGroup.Sensitive, snapshot.TrustGroup);
        Assert.Equal(["build", "test", "lint"], snapshot.MergePolicy.RequiredChecks);
        Assert.Contains(".github/workflows/**", snapshot.ProtectedPaths);

        // Attempting to parse the weakened PR branch policy directly fails closed on allow_empty = true.
        await Assert.ThrowsAsync<PolicyParseException>(
            () => h.Engine.GetEffectiveAsync(project, prSha, CancellationToken.None).AsTask());
    }

    [Fact]
    public async Task GitTrustedPolicySource_MissingPolicyFileAtRevision_ReturnsFailClosedDefaults()
    {
        using var repo = new TempGitRepo();
        await repo.InitAsync();
        await repo.WriteFileAsync("README.md", "# No policy yet\n");
        var sha = await repo.CommitAllAsync("Initial commit without policy");

        var project = ProjectId.New();
        var h = CreateHarness();
        h.Repos.Register(project, repo.Path);

        var snapshot = await h.Engine.GetEffectiveAsync(project, sha, CancellationToken.None);
        Assert.False(snapshot.MergePolicy.AutoMerge);
        Assert.Empty(snapshot.MergePolicy.RequiredChecks);
        Assert.Equal(TrustGroup.Private, snapshot.TrustGroup);
        Assert.True(snapshot.ProtectedPaths.Count >= 8);
    }

    [Fact]
    public async Task EffectivePolicy_CachesByProjectBaseAndAdminVersion()
    {
        var project = ProjectId.New();
        var baseSha = GitRevision.New();
        var source = new StubPolicySource((_, _) => FullPolicyV2Toml);
        var h = CreateHarness(policySource: source);

        _ = await h.Engine.GetEffectiveAsync(project, baseSha, CancellationToken.None);
        _ = await h.Engine.GetEffectiveAsync(project, baseSha, CancellationToken.None);
        Assert.Equal(1, source.CallCount);

        await h.Admin.SetOverrideAsync(project, new AdminPolicyOverride(AutoMergeFrozen: true), CancellationToken.None);
        var frozen = await h.Engine.GetEffectiveAsync(project, baseSha, CancellationToken.None);
        Assert.Equal(2, source.CallCount);
        Assert.False(frozen.MergePolicy.AutoMerge); // restrictive-wins emergency freeze
    }

    // -------------------------------------------------------------------------
    // 3. AuthorizeAsync (roles, peer tiers, step-up)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("authority.recover")]
    [InlineData("secret.rotate")]
    [InlineData("peer.revoke")]
    [InlineData("policy.unfreeze")]
    [InlineData("ledger.resolve")]
    public async Task AuthorizeAsync_SensitiveOperations_RequireOwnerWithRecentStepUp(string capabilityName)
    {
        var h = CreateHarness();
        var now = h.Clock.GetUtcNow();
        var workspace = WorkspaceId.New();
        var resource = new ResourceRef("workspace", "ws-1", WorkspaceId: workspace);
        var cap = new Capability(capabilityName);

        var ownerNoStepUp = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(), WorkspaceId: workspace);
        var noStepUp = await h.Engine.AuthorizeAsync(ownerNoStepUp, cap, resource, CancellationToken.None);
        Assert.False(noStepUp.Allowed);
        Assert.True(noStepUp.RequiresStepUp);

        var ownerExpired = ownerNoStepUp with { StepUpVerifiedAt = now - TimeSpan.FromMinutes(11) };
        var expired = await h.Engine.AuthorizeAsync(ownerExpired, cap, resource, CancellationToken.None);
        Assert.False(expired.Allowed);
        Assert.True(expired.RequiresStepUp);

        var ownerFresh = ownerNoStepUp with { StepUpVerifiedAt = now - TimeSpan.FromMinutes(2) };
        Assert.True((await h.Engine.AuthorizeAsync(ownerFresh, cap, resource, CancellationToken.None)).Allowed);

        var collaborator = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Collaborator, SessionId.New(), StepUpVerifiedAt: now,
            WorkspaceId: workspace);
        Assert.False((await h.Engine.AuthorizeAsync(collaborator, cap, resource, CancellationToken.None)).Allowed);

        var viewer = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Viewer, SessionId.New(), StepUpVerifiedAt: now,
            WorkspaceId: workspace);
        Assert.False((await h.Engine.AuthorizeAsync(viewer, cap, resource, CancellationToken.None)).Allowed);
    }

    [Fact]
    public async Task RRet15aM3_WorkspaceRoleWithoutWorkspace_GrantsNothing_EvenOnUnscopedResources()
    {
        var h = CreateHarness();
        var now = h.Clock.GetUtcNow();
        var unscopedResource = new ResourceRef("project", "proj-1");
        var owner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(), StepUpVerifiedAt: now);

        foreach (var roleOnly in new[] { owner, owner with { WorkspaceId = default(WorkspaceId) } })
        {
            foreach (var capability in new[] { "project.read", "thread.create", "policy.unfreeze", "authority.recover" })
            {
                var decision = await h.Engine.AuthorizeAsync(roleOnly, new Capability(capability), unscopedResource, CancellationToken.None);
                Assert.False(decision.Allowed);
                Assert.False(decision.RequiresStepUp);
            }
        }

        // A workspace-scoped role keeps its ordinary rights on a resource that names no workspace.
        var scoped = owner with { WorkspaceId = WorkspaceId.New() };
        Assert.True((await h.Engine.AuthorizeAsync(scoped, new Capability("project.read"), unscopedResource, CancellationToken.None)).Allowed);
        Assert.True((await h.Engine.AuthorizeAsync(scoped, new Capability("policy.unfreeze"), unscopedResource, CancellationToken.None)).Allowed);

        // An instance administrator needs no workspace.
        var admin = owner with { IsInstanceAdmin = true };
        Assert.True((await h.Engine.AuthorizeAsync(admin, new Capability("project.read"), unscopedResource, CancellationToken.None)).Allowed);
    }

    [Theory]
    [InlineData("authority.recover")]
    [InlineData("authority.transfer")]
    [InlineData("peer.revoke")]
    [InlineData("peer.retire")]
    [InlineData("secret.rotate")]
    [InlineData("credential.vault_key")]
    [InlineData("credential.github_app_key")]
    [InlineData("credential.netbird_admin_key")]
    public async Task RRet15aM3_InstanceLevelCapabilities_OnUnscopedResource_RequireInstanceAdmin(string capabilityName)
    {
        var h = CreateHarness();
        var workspace = WorkspaceId.New();
        var cap = new Capability(capabilityName);
        var owner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(),
            StepUpVerifiedAt: h.Clock.GetUtcNow(), WorkspaceId: workspace);
        var instanceResource = new ResourceRef("instance", "authority");

        var workspaceOwner = await h.Engine.AuthorizeAsync(owner, cap, instanceResource, CancellationToken.None);
        Assert.False(workspaceOwner.Allowed);
        Assert.False(workspaceOwner.RequiresStepUp);

        Assert.True((await h.Engine.AuthorizeAsync(owner with { IsInstanceAdmin = true }, cap, instanceResource, CancellationToken.None)).Allowed);
        Assert.True((await h.Engine.AuthorizeAsync(owner with { IsInstanceAdmin = true, WorkspaceId = null }, cap, instanceResource, CancellationToken.None)).Allowed);
    }

    [Fact]
    public async Task AuthorizeAsync_UserRoleOnlyAppliesInsideItsOwnWorkspace()
    {
        var h = CreateHarness();
        var home = WorkspaceId.New();
        var foreign = WorkspaceId.New();
        var owner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(),
            StepUpVerifiedAt: h.Clock.GetUtcNow(), WorkspaceId: home);
        var cap = new Capability("project.read");

        Assert.True((await h.Engine.AuthorizeAsync(owner, cap, new ResourceRef("project", "p", WorkspaceId: home), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(owner, cap, new ResourceRef("project", "p", WorkspaceId: foreign), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(owner, new Capability("secret.rotate"),
            new ResourceRef("vault", "keys", WorkspaceId: foreign), CancellationToken.None)).Allowed);

        // No workspace claim cannot satisfy a workspace-bound resource; an instance admin may cross workspaces.
        var unscoped = owner with { WorkspaceId = null };
        Assert.False((await h.Engine.AuthorizeAsync(unscoped, cap, new ResourceRef("project", "p", WorkspaceId: home), CancellationToken.None)).Allowed);
        var instanceAdmin = owner with { IsInstanceAdmin = true };
        Assert.True((await h.Engine.AuthorizeAsync(instanceAdmin, cap, new ResourceRef("project", "p", WorkspaceId: foreign), CancellationToken.None)).Allowed);
    }

    [Fact]
    public async Task AuthorizeAsync_ViewerIsReadOnly_AndCannotMutateOrReadSecrets()
    {
        var h = CreateHarness();
        var viewer = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Viewer, SessionId.New(), WorkspaceId: WorkspaceId.New());
        var resource = new ResourceRef("project", "proj-1");

        Assert.True((await h.Engine.AuthorizeAsync(viewer, new Capability("project.read"), resource, CancellationToken.None)).Allowed);
        Assert.True((await h.Engine.AuthorizeAsync(viewer, new Capability("thread.list"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(viewer, new Capability("thread.create"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(viewer, new Capability("merge.request"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(viewer, new Capability("secret.read"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(viewer, new Capability("vault.read"), resource, CancellationToken.None)).Allowed);
    }

    [Theory]
    [InlineData("credential.vault_key")]
    [InlineData("credential.github_app_key")]
    [InlineData("credential.agent37_key")]
    [InlineData("credential.netbird_admin_key")]
    public async Task AuthorizeAsync_SandboxAndWorker_CannotAccessAdminKeys(string adminKeyCap)
    {
        var h = CreateHarness();
        var resource = new ResourceRef("secret", "admin");
        var cap = new Capability(adminKeyCap);

        var sandbox = new Principal(PrincipalKind.Peer, PeerId: PeerId.New(), PeerTrustLevel: PeerTrustLevel.Sandbox, RunId: RunId.New());
        var worker = new Principal(PrincipalKind.Peer, PeerId: PeerId.New(), PeerTrustLevel: PeerTrustLevel.Worker);
        var admin = new Principal(PrincipalKind.Peer, PeerId: PeerId.New(), PeerTrustLevel: PeerTrustLevel.TrustedAdmin);

        Assert.False((await h.Engine.AuthorizeAsync(sandbox, cap, resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(worker, cap, resource, CancellationToken.None)).Allowed);
        Assert.True((await h.Engine.AuthorizeAsync(admin, cap, resource, CancellationToken.None)).Allowed);
    }

    [Fact]
    public async Task AuthorizeAsync_MissingRoleOrTrustLevel_FailsClosed()
    {
        var h = CreateHarness();
        var resource = new ResourceRef("project", "proj-1");

        Assert.False((await h.Engine.AuthorizeAsync(new Principal(PrincipalKind.User), new Capability("project.read"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(new Principal(PrincipalKind.Peer), new Capability("run.execute"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeAsync(new Principal(PrincipalKind.External, ExternalLogin: "octocat"), new Capability("merge.request"), resource, CancellationToken.None)).Allowed);
    }

    // -------------------------------------------------------------------------
    // 4. AuthorizeHandlerAsync (Astra B07)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task AuthorizeHandlerAsync_DeniesInactiveRepoHandler_AndReservedEvents_AllowsGrantedCustomAndMergeRequest()
    {
        var project = ProjectId.New();
        var baseSha = GitRevision.New();
        var h = CreateHarness(policySource: new StubPolicySource((_, _) => FullPolicyV2Toml));
        _ = await h.Engine.GetEffectiveAsync(project, baseSha, CancellationToken.None);

        var inactiveVersion = HandlerVersionId.New();
        await h.Handlers.RegisterAsync(
            new HandlerManifestRecord(
                inactiveVersion,
                HandlerId.New(),
                project,
                new HandlerCapabilityManifest("repo-handler", "1", [HandlerCapability.EmitCustomEvent, HandlerCapability.RequestMerge]),
                HandlerProposalOrigin.RepositoryProposed,
                HandlerActivationStatus.InactiveUntilApproved),
            CancellationToken.None);

        var activeVersion = HandlerVersionId.New();
        await h.Handlers.RegisterAsync(
            new HandlerManifestRecord(
                activeVersion,
                HandlerId.New(),
                project,
                new HandlerCapabilityManifest("bot-handler", "1", [HandlerCapability.EmitCustomEvent, HandlerCapability.RequestMerge]),
                HandlerProposalOrigin.BotAuthored,
                HandlerActivationStatus.AutoEnabled),
            CancellationToken.None);

        var resource = new ResourceRef("project", project.Value, ProjectId: project);

        // Inactive repo-proposed handler is denied.
        var inactiveDecision = await h.Engine.AuthorizeHandlerAsync(inactiveVersion, new Capability("emit", "custom.foo"), resource, CancellationToken.None);
        Assert.False(inactiveDecision.Allowed);
        Assert.True(inactiveDecision.RequiresOwnerApproval);

        // Active handler can emit custom.foo and request merges.
        Assert.True((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("emit", "custom.foo"), resource, CancellationToken.None)).Allowed);
        Assert.True((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("merge.request"), resource, CancellationToken.None)).Allowed);

        // Active handler CANNOT emit reserved namespaces or request direct merge credentials.
        Assert.False((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("emit", "pr.merged"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("merge.execute"), resource, CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("github.merge"), resource, CancellationToken.None)).Allowed);

        // Capability not in manifest (HttpFetch) is denied even though project grants http:status-page.
        Assert.False((await h.Engine.AuthorizeHandlerAsync(activeVersion, new Capability("http", "status-page"), resource, CancellationToken.None)).Allowed);
    }

    // -------------------------------------------------------------------------
    // 5. IssueExecutionGrantsAsync (Astra B06)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task IssueExecutionGrantsAsync_IssuesScopedSandboxGrant_RejectsLongTtlAndAdminKeys()
    {
        var h = CreateHarness();
        var sandboxPeer = PeerId.New();
        var project = ProjectId.New();
        var provider = ProviderInstanceId.New();
        var run = RunId.New();
        await h.Peers.SetPeerTrustLevelAsync(sandboxPeer, PeerTrustLevel.Sandbox, CancellationToken.None);

        var valid = await h.Engine.IssueExecutionGrantsAsync(
            new GrantRequest(sandboxPeer, project, provider, run, [new Capability("run.execute")], TimeSpan.FromHours(2)),
            CancellationToken.None);

        var grant = Assert.Single(valid.Grants);
        Assert.Equal(project, grant.ProjectId);
        Assert.Equal(provider, grant.ProviderInstanceId);
        Assert.Equal(run, grant.RunId);
        Assert.Equal(sandboxPeer, grant.PeerId);
        Assert.Equal(TimeSpan.FromHours(2), grant.ExpiresAt - grant.IssuedAt);
        Assert.Equal(1, grant.Generation);

        // TTL > 12h rejected
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            h.Engine.IssueExecutionGrantsAsync(
                new GrantRequest(sandboxPeer, project, provider, run, [new Capability("run.execute")], TimeSpan.FromHours(13)),
                CancellationToken.None).AsTask());

        // TTL <= 0 rejected
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            h.Engine.IssueExecutionGrantsAsync(
                new GrantRequest(sandboxPeer, project, provider, run, [new Capability("run.execute")], TimeSpan.Zero),
                CancellationToken.None).AsTask());

        // Admin key rejected
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            h.Engine.IssueExecutionGrantsAsync(
                new GrantRequest(sandboxPeer, project, provider, run, [new Capability("credential.vault_key")], TimeSpan.FromHours(1)),
                CancellationToken.None).AsTask());

        // Assigned provider grant rejected for Sandbox
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            h.Engine.IssueExecutionGrantsAsync(
                new GrantRequest(sandboxPeer, project, provider, run, [new Capability("credential.assigned_provider")], TimeSpan.FromHours(1)),
                CancellationToken.None).AsTask());

        // Unknown peer rejected fail-closed
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            h.Engine.IssueExecutionGrantsAsync(
                new GrantRequest(PeerId.New(), project, provider, run, [new Capability("run.execute")], TimeSpan.FromHours(1)),
                CancellationToken.None).AsTask());
    }

    // -------------------------------------------------------------------------
    // 6. AuthorizeOutboundAsync (SSRF guard)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task AuthorizeOutboundAsync_AllowsExactAllowlistedPublicUrl_BlocksPrivateAndUnlisted()
    {
        var dns = new StubDnsResolver(host => host switch
        {
            "status.example.com" => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34") }),
            "loopback.example.com" => Task.FromResult(new[] { IPAddress.Loopback }),
            "rfc1918.example.com" => Task.FromResult(new[] { IPAddress.Parse("10.0.0.5") }),
            "metadata.example.com" => Task.FromResult(new[] { IPAddress.Parse("169.254.169.254") }),
            _ => Task.FromResult(new[] { IPAddress.Parse("93.184.216.35") }),
        });

        var project = ProjectId.New();
        var baseSha = GitRevision.New();
        var h = CreateHarness(policySource: new StubPolicySource((_, _) => FullPolicyV2Toml), dnsResolver: dns);
        _ = await h.Engine.GetEffectiveAsync(project, baseSha, CancellationToken.None);

        // Add loopback, RFC1918, and link-local hostnames to admin overlay to verify DNS IP blocking fires even when allowlisted.
        await h.Admin.SetOverrideAsync(
            project,
            new AdminPolicyOverride(
                Version: 1,
                OutboundAllowlistAdditions:
                [
                    new OutboundDestination("loop", "https", "loopback.example.com", 443),
                    new OutboundDestination("priv", "https", "rfc1918.example.com", 443),
                    new OutboundDestination("meta", "https", "metadata.example.com", 443),
                ]),
            CancellationToken.None);

        var handlerVersion = HandlerVersionId.New();
        await h.Handlers.RegisterAsync(
            new HandlerManifestRecord(
                handlerVersion,
                HandlerId.New(),
                project,
                new HandlerCapabilityManifest("http-handler", "1", [HandlerCapability.HttpFetch]),
                HandlerProposalOrigin.BotAuthored,
                HandlerActivationStatus.AutoEnabled),
            CancellationToken.None);

        var allowed = await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("https://status.example.com/api/health"), CancellationToken.None);
        Assert.True(allowed.Allowed);
        Assert.Equal(["93.184.216.34"], allowed.ResolvedAddresses);

        Assert.False((await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("https://loopback.example.com/"), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("https://rfc1918.example.com/"), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("https://metadata.example.com/latest/meta-data/"), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("https://unlisted.example.com/"), CancellationToken.None)).Allowed);
        Assert.False((await h.Engine.AuthorizeOutboundAsync(handlerVersion, new Uri("http://status.example.com/api/health"), CancellationToken.None)).Allowed);
    }

    // -------------------------------------------------------------------------
    // 7. Dependency injection registration
    // -------------------------------------------------------------------------

    [Fact]
    public void AddNoePolicy_ResolvesIPolicyEngine()
    {
        var services = new ServiceCollection();
        services.AddNoePolicy(opts => opts.StepUpWindow = TimeSpan.FromMinutes(5));

        using var provider = services.BuildServiceProvider();
        var engine = provider.GetRequiredService<IPolicyEngine>();
        var opts = provider.GetRequiredService<PolicyEngineOptions>();

        Assert.IsType<NoePolicyEngine>(engine);
        Assert.Equal(TimeSpan.FromMinutes(5), opts.StepUpWindow);
    }
}
