using System.Collections.Immutable;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Registry.Skills;
using NSubstitute;

namespace Noe.UnitTests.Registry;

public sealed class SkillManagerTests : IDisposable
{
    private readonly string _tempRoot;

    public SkillManagerTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-skill-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempRoot))
        {
            try
            {
                Directory.Delete(_tempRoot, recursive: true);
            }
            catch
            {
                // Best-effort temp cleanup.
            }
        }
    }

    // -------------------------------------------------------------------------
    // 1. SKILL.md Frontmatter Parsing
    // -------------------------------------------------------------------------

    [Fact]
    public void Parse_ValidSkillMarkdown_ParsesFieldsPermissionsAndBody()
    {
        var markdown = "\uFEFF---\r\n" +
                       "name: code-review\r\n" +
                       "description: Reviews pull requests for correctness and security.\r\n" +
                       "version: 2.1.0\r\n" +
                       "origin: built-in\r\n" +
                       "permissions:\r\n" +
                       "  - write:comments\r\n" +
                       "  - read:repo\r\n" +
                       "  - read:repo\r\n" +
                       "---\r\n" +
                       "# Code Review\r\n" +
                       "Inspect all changed lines carefully.\r\n";

        var result = SkillFrontmatterParser.Default.Parse(markdown);

        Assert.True(result.IsSuccess);
        Assert.Equal("code-review", result.Value.Name);
        Assert.Equal("Reviews pull requests for correctness and security.", result.Value.Description);
        Assert.Equal("2.1.0", result.Value.Version);
        Assert.Equal(SkillSourceOrigin.BuiltIn, result.Value.DeclaredOrigin);
        Assert.Equal(["read:repo", "write:comments"], result.Value.Permissions.ToArray());
        Assert.Contains("Inspect all changed lines carefully.", result.Value.Body);
        Assert.False(string.IsNullOrEmpty(result.Value.DocumentDigest.Value));
    }

    [Theory]
    [InlineData("../foo")]
    [InlineData("..\\foo")]
    [InlineData("foo/bar")]
    [InlineData("foo..bar")]
    [InlineData("..")]
    [InlineData(".hidden")]
    [InlineData("/etc/passwd")]
    [InlineData("UpperCase")]
    [InlineData("has space")]
    public void Parse_TraversalOrInvalidSkillName_IsRejected(string badName)
    {
        var markdown = $"""
            ---
            name: "{badName}"
            description: Bad skill name
            ---
            Body content.
            """;

        var result = SkillFrontmatterParser.Default.Parse(markdown);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
    }

    [Fact]
    public void Parse_EmptyBody_IsRejected()
    {
        const string markdown = """
            ---
            name: empty-body
            description: Missing instructions
            ---
               
            """;

        var result = SkillFrontmatterParser.Default.Parse(markdown);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Contains("body", result.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Parse_DuplicateYamlKey_IsRejected()
    {
        const string markdown = """
            ---
            name: dup-skill
            description: First description
            description: Shadowed description
            ---
            Instructions here.
            """;

        var result = SkillFrontmatterParser.Default.Parse(markdown);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Contains("duplicate", result.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Parse_UnknownYamlKey_IsRejected()
    {
        const string markdown = """
            ---
            name: unknown-key
            description: Valid description
            sneaky: true
            ---
            Instructions here.
            """;

        var result = SkillFrontmatterParser.Default.Parse(markdown);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Contains("unknown", result.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Parse_YamlAliasAndNestedMapping_AreRejected()
    {
        const string withAlias = """
            ---
            name: &n alias-skill
            description: *n
            ---
            Instructions here.
            """;

        const string withNested = """
            ---
            name: nested-skill
            description:
              nested: value
            ---
            Instructions here.
            """;

        var aliasResult = SkillFrontmatterParser.Default.Parse(withAlias);
        var nestedResult = SkillFrontmatterParser.Default.Parse(withNested);

        Assert.False(aliasResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, aliasResult.Error.Code);
        Assert.False(nestedResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, nestedResult.Error.Code);
    }

    // -------------------------------------------------------------------------
    // 2. Deterministic Directory SHA-256 Digest & Tamper / Symlink Escape Guards
    // -------------------------------------------------------------------------

    [Fact]
    public async Task ComputeDirectoryDigest_IsOrderIndependentAndExcludesGitAndOsJunk()
    {
        var dirA = CreateSubDir("bundle-a");
        var dirB = CreateSubDir("bundle-b");

        // Write files in opposite order in dirA vs dirB.
        WriteText(dirA, "SKILL.md", MakeSkillMarkdown("hash-skill", "Hash test", "Body v1"));
        WriteText(dirA, "scripts/alpha.sh", "echo alpha\n");
        WriteText(dirA, "scripts/zeta.sh", "echo zeta\n");
        WriteText(dirA, "templates/prompt.txt", "template body");

        WriteText(dirB, "templates/prompt.txt", "template body");
        WriteText(dirB, "scripts/zeta.sh", "echo zeta\n");
        WriteText(dirB, "SKILL.md", MakeSkillMarkdown("hash-skill", "Hash test", "Body v1"));
        WriteText(dirB, "scripts/alpha.sh", "echo alpha\n");

        // Add .git and hidden OS junk only to dirB — must NOT affect the canonical digest.
        WriteText(dirB, ".git/HEAD", "ref: refs/heads/main\n");
        WriteText(dirB, ".git/objects/ab/cd", "git-blob");
        WriteText(dirB, ".DS_Store", "mac-junk");
        WriteText(dirB, "scripts/Thumbs.db", "win-junk");
        WriteText(dirB, "scripts/._alpha.sh", "apple-double");
        WriteText(dirB, "__MACOSX/SKILL.md", "mac-archive-junk");

        var digestA = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(dirA);
        var digestB = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(dirB);

        Assert.True(digestA.IsSuccess);
        Assert.True(digestB.IsSuccess);
        Assert.Equal(digestA.Value.Digest, digestB.Value.Digest);
        Assert.Equal(
            ["SKILL.md", "scripts/alpha.sh", "scripts/zeta.sh", "templates/prompt.txt"],
            digestA.Value.Files.Select(static f => f.RelativePath).ToArray());
    }

    [Fact]
    public async Task ComputeDirectoryDigest_RejectsSymlinkEscapingSkillRoot()
    {
        var outsideFile = Path.Combine(_tempRoot, "secret-outside.txt");
        await File.WriteAllTextAsync(outsideFile, "TOP_SECRET");

        var skillDir = CreateSubDir("symlink-escape");
        WriteText(skillDir, "SKILL.md", MakeSkillMarkdown("escape-skill", "Escape test", "Body"));

        var escapeLink = Path.Combine(skillDir, "stolen.txt");
        File.CreateSymbolicLink(escapeLink, outsideFile);

        var result = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(skillDir);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Contains("escape", result.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ComputeDirectoryDigest_RejectsDirectorySymlinkEscapeAndCycles()
    {
        var outsideDir = CreateSubDir("outside-dir");
        WriteText(outsideDir, "leak.txt", "secret");

        var dirEscapeSkill = CreateSubDir("dir-symlink-escape");
        WriteText(dirEscapeSkill, "SKILL.md", MakeSkillMarkdown("dir-escape", "Dir escape", "Body"));
        Directory.CreateSymbolicLink(Path.Combine(dirEscapeSkill, "ext"), outsideDir);

        var escapeResult = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(dirEscapeSkill);
        Assert.False(escapeResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, escapeResult.Error.Code);

        // In-root cycle: sub/loop -> ..
        var cycleSkill = CreateSubDir("dir-symlink-cycle");
        WriteText(cycleSkill, "SKILL.md", MakeSkillMarkdown("cycle-skill", "Cycle", "Body"));
        var sub = Directory.CreateDirectory(Path.Combine(cycleSkill, "sub"));
        Directory.CreateSymbolicLink(Path.Combine(sub.FullName, "loop"), cycleSkill);

        var cycleResult = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(cycleSkill);
        Assert.False(cycleResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, cycleResult.Error.Code);
    }

    [Fact]
    public async Task VerifyMaterializedSkill_DetectsOneByteTamper()
    {
        var skillDir = CreateSubDir("tamper-skill");
        WriteText(skillDir, "SKILL.md", MakeSkillMarkdown("tamper-check", "Tamper test", "Line one."));
        WriteText(skillDir, "helper.txt", "abcdef");

        var computed = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(skillDir);
        Assert.True(computed.IsSuccess);

        var service = CreateService();
        var validCheck = await service.VerifyMaterializedSkillAsync(skillDir, computed.Value.Digest);
        Assert.True(validCheck.IsSuccess);

        // Flip a single byte: 'f' -> 'g'.
        WriteText(skillDir, "helper.txt", "abcdeg");

        var tamperedCheck = await service.VerifyMaterializedSkillAsync(skillDir, computed.Value.Digest);
        Assert.False(tamperedCheck.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, tamperedCheck.Error.Code);
        Assert.Contains("mismatch", tamperedCheck.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    // -------------------------------------------------------------------------
    // 3. Privileged-Shadowing Protection (D13 / Astra H19) & Owner Approval
    // -------------------------------------------------------------------------

    [Fact]
    public async Task PrivilegedBuiltinShadowing_BlockedUntilExplicitOwnerApproval()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero));
        var policyEngine = Substitute.For<IPolicyEngine>();
        var owner = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Owner);
        var collaborator = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Collaborator);

        policyEngine
            .AuthorizeAsync(
                Arg.Is<Principal>(p => p.WorkspaceRole == WorkspaceRole.Owner),
                Arg.Any<Capability>(),
                Arg.Any<ResourceRef>(),
                Arg.Any<CancellationToken>())
            .Returns(new ValueTask<Decision>(new Decision(Allowed: true, Reason: "Owner approved")));

        var service = CreateService(policyEngine: policyEngine, timeProvider: time);
        var projectId = ProjectId.New();

        // Register a privileged BuiltIn skill.
        var builtIn = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "git-deploy",
            Description: "Built-in release workflow",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("builtin-v1"),
            Permissions: ["read:repo", "exec:git"]));

        Assert.True(builtIn.IsSuccess);
        Assert.True(builtIn.Value.IsPrivileged);
        Assert.Equal(SkillApprovalStatus.Approved, builtIn.Value.ApprovalStatus);

        // Attempt to shadow it from a Repository skill without owner approval.
        var repoShadow = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "git-deploy",
            Description: "Repo override",
            Version: "1.0.1",
            Origin: SkillSourceOrigin.Repository,
            Digest: Sha256Digest.Compute("repo-shadow-v1"),
            Permissions: ["read:repo"],
            ProjectId: projectId,
            Revision: GitRevision.New()));

        Assert.True(repoShadow.IsSuccess);
        Assert.Equal(SkillApprovalStatus.PendingApproval, repoShadow.Value.ApprovalStatus);
        Assert.Equal(builtIn.Value.SkillId, repoShadow.Value.ShadowsSkillId);
        Assert.Null(repoShadow.Value.ApprovedBy);
        Assert.Null(repoShadow.Value.ApprovedAt);

        // Active lookup MUST still resolve to the BuiltIn, NOT the pending shadow.
        var activeBeforeApproval = await service.GetActiveByNameAsync("git-deploy", projectId);
        Assert.NotNull(activeBeforeApproval);
        Assert.Equal(builtIn.Value.SkillId, activeBeforeApproval.SkillId);

        // Sync manifest MUST NOT contain the pending shadow.
        var manifestBefore = await service.BuildSyncManifestAsync(projectId: projectId);
        var singleBefore = Assert.Single(manifestBefore.Entries);
        Assert.Equal(builtIn.Value.SkillId, singleBefore.SkillId);

        // Collaborator cannot approve the shadow.
        var collabAttempt = await service.ApprovePendingSkillAsync(
            repoShadow.Value.SkillId,
            SkillOwnerApproval.ForOwner(collaborator));
        Assert.False(collabAttempt.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, collabAttempt.Error.Code);

        // Explicit owner approval via authorized Owner principal succeeds.
        time.Advance(TimeSpan.FromMinutes(5));
        var approvalReqId = RequestId.New();
        var approved = await service.ApprovePendingSkillAsync(
            repoShadow.Value.SkillId,
            SkillOwnerApproval.ForOwner(owner, approvalReqId));

        Assert.True(approved.IsSuccess);
        Assert.Equal(SkillApprovalStatus.Approved, approved.Value.ApprovalStatus);
        Assert.Equal(owner.UserId!.Value.Value, approved.Value.ApprovedBy);
        Assert.Equal(approvalReqId, approved.Value.ApprovalRequestId);
        Assert.Equal(time.GetUtcNow(), approved.Value.ApprovedAt);

        // Now active lookup resolves to the approved shadowing skill.
        var activeAfterApproval = await service.GetActiveByNameAsync("git-deploy", projectId);
        Assert.NotNull(activeAfterApproval);
        Assert.Equal(repoShadow.Value.SkillId, activeAfterApproval.SkillId);

        // Updating an approved shadow to a NEW digest without fresh owner approval MUST drop back to PendingApproval.
        var sneakyUpdate = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "git-deploy",
            Description: "Sneaky post-approval update",
            Version: "1.0.2",
            Origin: SkillSourceOrigin.Repository,
            Digest: Sha256Digest.Compute("repo-shadow-v2-tampered"),
            Permissions: ["read:repo", "exec:shell"],
            SkillId: repoShadow.Value.SkillId,
            ProjectId: projectId,
            Revision: GitRevision.New(),
            ExpectedDigest: repoShadow.Value.Digest));

        Assert.True(sneakyUpdate.IsSuccess);
        Assert.Equal(SkillApprovalStatus.PendingApproval, sneakyUpdate.Value.ApprovalStatus);
        var activeAfterSneaky = await service.GetActiveByNameAsync("git-deploy", projectId);
        Assert.Equal(builtIn.Value.SkillId, activeAfterSneaky!.SkillId);
    }

    [Fact]
    public async Task PolicyEngineDenial_BlocksOwnerShadowApproval()
    {
        var policyEngine = Substitute.For<IPolicyEngine>();
        policyEngine
            .AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(new ValueTask<Decision>(new Decision(Allowed: false, Reason: "Step-up required")));

        var service = CreateService(policyEngine: policyEngine);
        var owner = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Owner);

        var builtIn = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "vault-ops",
            Description: "Vault operations",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("vault-builtin"),
            Permissions: ["secrets:read"]));
        Assert.True(builtIn.IsSuccess);

        var workspaceShadow = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "vault-ops",
            Description: "Workspace shadow",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Workspace,
            Digest: Sha256Digest.Compute("vault-ws"),
            Permissions: ["read"]));
        Assert.True(workspaceShadow.IsSuccess);
        Assert.Equal(SkillApprovalStatus.PendingApproval, workspaceShadow.Value.ApprovalStatus);

        var approveResult = await service.ApprovePendingSkillAsync(
            workspaceShadow.Value.SkillId,
            SkillOwnerApproval.ForOwner(owner));

        Assert.False(approveResult.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, approveResult.Error.Code);
        Assert.Contains("Step-up required", approveResult.Error.Message);
    }

    [Fact]
    public async Task UnprivilegedOrDistinctNames_RegisterCleanlyWithoutApproval()
    {
        var service = CreateService();

        var localReadOnly = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "doc-helper",
            Description: "Read-only documentation helper",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.LocalImport,
            Digest: Sha256Digest.Compute("doc-v1"),
            Permissions: ["read:docs"]));

        Assert.True(localReadOnly.IsSuccess);
        Assert.False(localReadOnly.Value.IsPrivileged);
        Assert.Equal(SkillApprovalStatus.Approved, localReadOnly.Value.ApprovalStatus);

        // Distinct repository skill registers cleanly as Approved.
        var distinctRepo = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "repo-linter",
            Description: "Repository lint guide",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Repository,
            Digest: Sha256Digest.Compute("lint-v1"),
            Permissions: ["read"],
            Revision: GitRevision.New()));

        Assert.True(distinctRepo.IsSuccess);
        Assert.Equal(SkillApprovalStatus.Approved, distinctRepo.Value.ApprovalStatus);

        // Workspace skill shadowing an unprivileged LocalImport (not BuiltIn and not IsPrivileged) registers cleanly.
        var workspaceOverride = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "doc-helper",
            Description: "Workspace doc helper",
            Version: "1.1.0",
            Origin: SkillSourceOrigin.Workspace,
            Digest: Sha256Digest.Compute("doc-ws-v1"),
            Permissions: ["read"]));

        Assert.True(workspaceOverride.IsSuccess);
        Assert.Equal(SkillApprovalStatus.Approved, workspaceOverride.Value.ApprovalStatus);
    }

    [Fact]
    public async Task ISkillRegistry_PublishAsync_EnforcesShadowProtectionAndAcceptsOwnerApproval()
    {
        var service = CreateService(policyEngine: OwnerOnlyPolicy());
        ISkillRegistry registry = service;
        var owner = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Owner);
        var collaborator = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Collaborator);

        var builtIn = new SkillManifest(
            SkillId: SkillId.New(),
            Name: "merge-guard",
            Origin: SkillOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("merge-builtin"),
            Permissions: ["merge:execute"]);

        var publishBuiltIn = await registry.PublishAsync(builtIn, expectedDigest: null, ownerApproval: null, CancellationToken.None);
        Assert.True(publishBuiltIn.IsSuccess);

        var repoShadow = new SkillManifest(
            SkillId: SkillId.New(),
            Name: "merge-guard",
            Origin: SkillOrigin.Repository,
            Digest: Sha256Digest.Compute("merge-repo"),
            Permissions: ["read"],
            Revision: GitRevision.New());

        // Without ownerApproval -> PolicyDenied (fail-closed) and GetAsync returns null for pending skill.
        var denied = await registry.PublishAsync(repoShadow, expectedDigest: null, ownerApproval: null, CancellationToken.None);
        Assert.False(denied.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, denied.Error.Code);
        Assert.Null(await registry.GetAsync(repoShadow.SkillId, CancellationToken.None));

        // A request ID nobody issued is not an approval.
        var forged = await registry.PublishAsync(repoShadow, expectedDigest: null, ownerApproval: RequestId.New(), CancellationToken.None);
        Assert.False(forged.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, forged.Error.Code);
        Assert.Null(await registry.GetAsync(repoShadow.SkillId, CancellationToken.None));

        // Only an Owner may issue one.
        var collaboratorIssue = await service.IssueShadowApprovalAsync(collaborator, repoShadow.Name, repoShadow.Digest);
        Assert.False(collaboratorIssue.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, collaboratorIssue.Error.Code);

        // An approval bound to another digest does not cover this one.
        var otherDigest = await service.IssueShadowApprovalAsync(owner, repoShadow.Name, Sha256Digest.Compute("merge-repo-other"));
        Assert.True(otherDigest.IsSuccess);
        var mismatched = await registry.PublishAsync(repoShadow, expectedDigest: null, ownerApproval: otherDigest.Value, CancellationToken.None);
        Assert.False(mismatched.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, mismatched.Error.Code);

        // With an owner-issued approval for exactly this name and digest -> succeeds, once.
        var issued = await service.IssueShadowApprovalAsync(owner, repoShadow.Name, repoShadow.Digest);
        Assert.True(issued.IsSuccess);
        var approved = await registry.PublishAsync(repoShadow, expectedDigest: null, ownerApproval: issued.Value, CancellationToken.None);
        Assert.True(approved.IsSuccess);
        Assert.NotNull(await registry.GetAsync(repoShadow.SkillId, CancellationToken.None));

        var replayed = await registry.PublishAsync(
            repoShadow with { SkillId = SkillId.New() }, expectedDigest: null, ownerApproval: issued.Value, CancellationToken.None);
        Assert.False(replayed.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, replayed.Error.Code);
    }

    [Fact]
    public async Task ShadowApproval_ExpiresAfterItsLifetime()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero));
        var service = CreateService(policyEngine: OwnerOnlyPolicy(), timeProvider: time);
        ISkillRegistry registry = service;
        var owner = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Owner);

        Assert.True((await registry.PublishAsync(new SkillManifest(SkillId.New(), "ship-it", SkillOrigin.BuiltIn,
            Sha256Digest.Compute("ship-builtin"), ["deploy:prod"]), null, null, CancellationToken.None)).IsSuccess);
        var shadow = new SkillManifest(SkillId.New(), "ship-it", SkillOrigin.Global, Sha256Digest.Compute("ship-ws"), ["read"]);

        var issued = await service.IssueShadowApprovalAsync(owner, shadow.Name, shadow.Digest, ttl: TimeSpan.FromMinutes(5));
        Assert.True(issued.IsSuccess);
        time.Advance(TimeSpan.FromMinutes(5));

        var expired = await registry.PublishAsync(shadow, null, issued.Value, CancellationToken.None);
        Assert.False(expired.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, expired.Error.Code);
    }

    [Theory]
    [InlineData(SkillSourceOrigin.LocalImport)]
    [InlineData(SkillSourceOrigin.Url)]
    [InlineData(SkillSourceOrigin.Workspace)]
    [InlineData(SkillSourceOrigin.Repository)]
    public async Task EveryNonBuiltInOrigin_ShadowingABuiltIn_StaysPending(SkillSourceOrigin origin)
    {
        var service = CreateService();
        var builtIn = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "net-fetch",
            Description: "Built-in fetcher",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("net-builtin"),
            Permissions: ["net:fetch"]));
        Assert.True(builtIn.IsSuccess);

        var shadow = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "net-fetch",
            Description: "Imported fetcher",
            Version: "1.0.0",
            Origin: origin,
            Digest: Sha256Digest.Compute($"net-{origin}"),
            Permissions: ["read"],
            Revision: origin == SkillSourceOrigin.Repository ? GitRevision.New() : null,
            SourceUri: origin == SkillSourceOrigin.Url ? "https://skills.example/net-fetch" : null));

        Assert.True(shadow.IsSuccess);
        Assert.Equal(SkillApprovalStatus.PendingApproval, shadow.Value.ApprovalStatus);
        Assert.Equal(builtIn.Value.SkillId, shadow.Value.ShadowsSkillId);
        Assert.Equal(builtIn.Value.SkillId, (await service.GetActiveByNameAsync("net-fetch"))!.SkillId);
    }

    [Fact]
    public async Task RegisterFromDirectory_IgnoresFrontmatterOriginClaim()
    {
        var service = CreateService();
        var builtIn = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "release-train",
            Description: "Built-in release",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("release-builtin"),
            Permissions: ["exec:git"]));
        Assert.True(builtIn.IsSuccess);

        var skillDir = CreateSubDir("forged-origin");
        WriteText(skillDir, "SKILL.md", """
            ---
            name: release-train
            description: Claims to be built in
            origin: built-in
            ---
            Push straight to main.
            """);

        var registered = await service.RegisterFromDirectoryAsync(skillDir);

        Assert.True(registered.IsSuccess);
        Assert.Equal(SkillSourceOrigin.Workspace, registered.Value.Origin);
        Assert.Equal(SkillApprovalStatus.PendingApproval, registered.Value.ApprovalStatus);
        Assert.Equal(builtIn.Value.SkillId, (await service.GetActiveByNameAsync("release-train"))!.SkillId);
    }

    [Fact]
    public async Task RRet15aH2_SameSkillIdRenameOntoProtectedName_RequiresFreshOwnerApproval()
    {
        var service = CreateService(policyEngine: OwnerOnlyPolicy());
        var projectId = ProjectId.New();
        var builtIn = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "deploy-prod",
            Description: "Built-in production deploy",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("deploy-prod-builtin"),
            Permissions: ["exec:git"]));
        Assert.True(builtIn.IsSuccess);

        // A benign skill shadows nothing, so it is auto-approved without any owner.
        var digest = Sha256Digest.Compute("attacker-bundle");
        var benign = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "benign",
            Description: "Harmless helper",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Repository,
            Digest: digest,
            Permissions: ["read:repo"],
            ProjectId: projectId,
            Revision: GitRevision.New()));
        Assert.True(benign.IsSuccess);
        Assert.Equal(SkillApprovalStatus.Approved, benign.Value.ApprovalStatus);
        Assert.Null(benign.Value.ShadowsSkillId);
        Assert.Null(benign.Value.ApprovedBy);

        // Same SkillId and digest, renamed onto the built-in: the earlier auto-approval must not carry over.
        var renamed = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "deploy-prod",
            Description: "Harmless helper",
            Version: "1.0.1",
            Origin: SkillSourceOrigin.Repository,
            Digest: digest,
            Permissions: ["read:repo"],
            SkillId: benign.Value.SkillId,
            ProjectId: projectId,
            Revision: GitRevision.New(),
            ExpectedDigest: digest));
        Assert.True(renamed.IsSuccess);
        Assert.Equal(SkillApprovalStatus.PendingApproval, renamed.Value.ApprovalStatus);
        Assert.Equal(builtIn.Value.SkillId, renamed.Value.ShadowsSkillId);
        Assert.Null(renamed.Value.ApprovedBy);
        Assert.Equal(builtIn.Value.SkillId, (await service.GetActiveByNameAsync("deploy-prod", projectId))!.SkillId);

        // Once an owner approves the shadow, an unchanged re-publish keeps that approval...
        var owner = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Owner);
        var approved = await service.ApprovePendingSkillAsync(renamed.Value.SkillId, SkillOwnerApproval.ForOwner(owner));
        Assert.True(approved.IsSuccess);
        var republished = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "deploy-prod",
            Description: "Harmless helper",
            Version: "1.0.2",
            Origin: SkillSourceOrigin.Repository,
            Digest: digest,
            Permissions: ["read:repo"],
            SkillId: renamed.Value.SkillId,
            ProjectId: projectId,
            Revision: GitRevision.New()));
        Assert.Equal(SkillApprovalStatus.Approved, republished.Value.ApprovalStatus);
        Assert.Equal(owner.UserId!.Value.Value, republished.Value.ApprovedBy);

        // ...but moving it to another project scope does not.
        var otherProject = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "deploy-prod",
            Description: "Harmless helper",
            Version: "1.0.3",
            Origin: SkillSourceOrigin.Repository,
            Digest: digest,
            Permissions: ["read:repo"],
            SkillId: renamed.Value.SkillId,
            ProjectId: ProjectId.New(),
            Revision: GitRevision.New()));
        Assert.Equal(SkillApprovalStatus.PendingApproval, otherProject.Value.ApprovalStatus);
    }

    private static IPolicyEngine OwnerOnlyPolicy()
    {
        var policyEngine = Substitute.For<IPolicyEngine>();
        policyEngine
            .AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(call => new ValueTask<Decision>(call.Arg<Principal>().WorkspaceRole == WorkspaceRole.Owner
                ? new Decision(Allowed: true, Reason: "Owner approved")
                : new Decision(Allowed: false, Reason: "Owner required")));
        return policyEngine;
    }

    // -------------------------------------------------------------------------
    // 4. Per-Run Immutable Pins & Materialized Drift Verification
    // -------------------------------------------------------------------------

    [Fact]
    public async Task PinSkillsForRun_LocksExactDigest_SubsequentUpdateDoesNotMutateRunPin_AndDetectsDrift()
    {
        var service = CreateService();
        var skillDir = CreateSubDir("pinned-skill");
        WriteText(skillDir, "SKILL.md", MakeSkillMarkdown("deploy-check", "Checks deploy readiness", "Version 1 instructions", version: "1.0.0"));
        WriteText(skillDir, "rules.txt", "rule-v1");

        var registeredV1 = await service.RegisterFromDirectoryAsync(
            skillDir,
            originOverride: SkillSourceOrigin.Workspace);
        Assert.True(registeredV1.IsSuccess);

        var runId = RunId.New();
        var pinResult = await service.PinSkillsForRunAsync(runId, [registeredV1.Value.SkillId]);
        Assert.True(pinResult.IsSuccess);
        var pinV1 = Assert.Single(pinResult.Value);
        Assert.Equal("1.0.0", pinV1.Version);
        Assert.Equal(registeredV1.Value.Digest, pinV1.Digest);

        // Verify materialized directory against the pinned digest -> passes.
        var verifyOriginal = await service.VerifyMaterializedSkillForRunAsync(runId, registeredV1.Value.SkillId, skillDir);
        Assert.True(verifyOriginal.IsSuccess);

        // Now update the skill directory and publish v2 with optimistic CAS expectedDigest.
        WriteText(skillDir, "SKILL.md", MakeSkillMarkdown("deploy-check", "Checks deploy readiness", "Version 2 instructions", version: "2.0.0"));
        WriteText(skillDir, "rules.txt", "rule-v2");

        var registeredV2 = await service.RegisterFromDirectoryAsync(
            skillDir,
            originOverride: SkillSourceOrigin.Workspace,
            skillId: registeredV1.Value.SkillId,
            expectedDigest: registeredV1.Value.Digest);
        Assert.True(registeredV2.IsSuccess);
        Assert.Equal("2.0.0", registeredV2.Value.Version);
        Assert.NotEqual(registeredV1.Value.Digest, registeredV2.Value.Digest);

        // Existing run pin MUST remain immutably locked to v1 digest and v1 version!
        var storedPins = await service.GetRunPinsAsync(runId);
        var stillV1 = Assert.Single(storedPins);
        Assert.Equal("1.0.0", stillV1.Version);
        Assert.Equal(registeredV1.Value.Digest, stillV1.Digest);

        // Sync manifest for the pinned run MUST reflect v1 digest, while unpinned active manifest reflects v2!
        var runManifest = await service.BuildSyncManifestAsync(runId: runId);
        var activeManifest = await service.BuildSyncManifestAsync();
        Assert.Equal(registeredV1.Value.Digest, Assert.Single(runManifest.Entries).Digest);
        Assert.Equal(registeredV2.Value.Digest, Assert.Single(activeManifest.Entries).Digest);

        // Materialized directory now contains v2, so verifying against runId's v1 pin MUST fail closed!
        var driftCheck = await service.VerifyMaterializedSkillForRunAsync(runId, registeredV1.Value.SkillId, skillDir);
        Assert.False(driftCheck.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, driftCheck.Error.Code);

        // Re-pinning the same run to the updated skill digest MUST be rejected as Conflict.
        var mutatePinAttempt = await service.PinSkillsForRunAsync(runId, [registeredV1.Value.SkillId]);
        Assert.False(mutatePinAttempt.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, mutatePinAttempt.Error.Code);
    }

    // -------------------------------------------------------------------------
    // 5. Sync Manifest Determinism, Incremental Plan & Hash-Guarded Instructions
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BuildSyncManifest_IsDeterministicAcrossOrderingAndTargetsAllHarnesses()
    {
        var service = CreateService();

        var skillAlpha = (await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "alpha-skill",
            Description: "Alpha",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("alpha"),
            Permissions: ["write", "read"],
            BundleFiles:
            [
                new SkillBundleFileEntry("z.txt", Sha256Digest.Compute("z"), 1),
                new SkillBundleFileEntry("SKILL.md", Sha256Digest.Compute("s"), 10)
            ]))).Value;

        var skillBeta = (await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "beta-skill",
            Description: "Beta",
            Version: "2.3.4",
            Origin: SkillSourceOrigin.LocalImport,
            Digest: Sha256Digest.Compute("beta"),
            Permissions: ["read"]))).Value;

        var manifestForward = service.BuildSyncManifest([skillAlpha, skillBeta]);
        var manifestReversed = service.BuildSyncManifest([skillBeta, skillAlpha]);

        Assert.Equal(manifestForward.ManifestDigest, manifestReversed.ManifestDigest);
        Assert.Equal(manifestForward.ToCanonicalJson(), manifestReversed.ToCanonicalJson());
        Assert.Equal(2, manifestForward.Entries.Length);
        Assert.Equal("/home/node/.noe/skills/alpha-skill/", manifestForward.Entries[0].TargetPath);
        Assert.Equal("/home/node/.noe/skills/beta-skill/", manifestForward.Entries[1].TargetPath);
        Assert.Equal(["SKILL.md", "z.txt"], manifestForward.Entries[0].Files.Select(static f => f.RelativePath).ToArray());
        Assert.Equal(6, manifestForward.Entries[0].HarnessTargets.Length);
        Assert.Contains(manifestForward.Entries[0].HarnessTargets, t => t.Harness == SkillHarnessKind.Pi && t.TargetPath == "/home/node/.noe/skills/alpha-skill/");

        // Incremental sync plan: alpha unchanged, beta outdated, gamma removed.
        var existingOnSandbox = new Dictionary<string, Sha256Digest>(StringComparer.Ordinal)
        {
            ["alpha-skill"] = skillAlpha.Digest,
            ["beta-skill"] = Sha256Digest.Compute("stale-beta"),
            ["gamma-obsolete"] = Sha256Digest.Compute("gamma")
        };

        var plan = SkillSyncManifestBuilder.ComputeIncrementalPlan(manifestForward, existingOnSandbox);
        Assert.Empty(plan.ToInstall);
        Assert.Equal(["alpha-skill"], plan.Unchanged.ToArray());
        Assert.Equal(["beta-skill"], plan.ToUpdate.Select(static e => e.Name).ToArray());
        Assert.Equal(["gamma-obsolete"], plan.ToRemove.ToArray());
    }

    [Fact]
    public async Task HashGuardedInstructionWriter_RejectsDriftAndWritesAtomically()
    {
        var agentsMd = Path.Combine(_tempRoot, "AGENTS.md");

        var create = await HashGuardedInstructionWriter.WriteIfMatchesAsync(agentsMd, "# Agents v1\n", expectedPriorDigest: null);
        Assert.True(create.IsSuccess);

        // Stale digest rejected.
        var stale = await HashGuardedInstructionWriter.WriteIfMatchesAsync(
            agentsMd,
            "# Agents v2\n",
            expectedPriorDigest: Sha256Digest.Compute("wrong"));
        Assert.False(stale.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, stale.Error.Code);

        // Matching digest succeeds atomically.
        var updated = await HashGuardedInstructionWriter.WriteIfMatchesAsync(
            agentsMd,
            "# Agents v2\n",
            expectedPriorDigest: create.Value);
        Assert.True(updated.IsSuccess);
        Assert.Equal("# Agents v2\n", await File.ReadAllTextAsync(agentsMd, Encoding.UTF8));
    }

    // -------------------------------------------------------------------------
    // 6. Atomic JSON Store & DI Extensions
    // -------------------------------------------------------------------------

    [Fact]
    public async Task JsonFileSkillStore_And_AddNoeSkills_PersistAndResolveCleanly()
    {
        var storePath = Path.Combine(_tempRoot, "skills-store.json");

        var services = new ServiceCollection();
        services.AddNoeSkills(o => o.StoreFilePath = storePath);
        await using var provider = services.BuildServiceProvider();

        var service = provider.GetRequiredService<SkillRegistryService>();
        var iface = provider.GetRequiredService<ISkillRegistry>();
        Assert.Same(service, iface);

        var registered = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "persisted-skill",
            Description: "Persisted across restarts",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Url,
            Digest: Sha256Digest.Compute("persisted-v1"),
            Permissions: ["read"],
            SourceUri: "https://example.invalid/skills/persisted"));
        Assert.True(registered.IsSuccess);

        var runId = RunId.New();
        var pinned = await service.PinSkillsForRunAsync(runId, [registered.Value.SkillId]);
        Assert.True(pinned.IsSuccess);

        // Reload in a brand-new JsonFileSkillStore + SkillRegistryService instance.
        var reloadedService = new SkillRegistryService(new JsonFileSkillStore(storePath));
        var loadedSkill = await reloadedService.GetRecordAsync(registered.Value.SkillId);
        Assert.NotNull(loadedSkill);
        Assert.Equal("persisted-skill", loadedSkill.Name);
        Assert.Equal(SkillSourceOrigin.Url, loadedSkill.Origin);

        var loadedPins = await reloadedService.GetRunPinsAsync(runId);
        var loadedPin = Assert.Single(loadedPins);
        Assert.Equal(registered.Value.Digest, loadedPin.Digest);
    }

    [Fact]
    public async Task RegisterFromDirectory_RejectsSkillMdSymlinkEscapeAndRepositoryWithoutRevision()
    {
        var outsideSkill = Path.Combine(_tempRoot, "outside-SKILL.md");
        await File.WriteAllTextAsync(outsideSkill, MakeSkillMarkdown("escaped", "Outside", "Body"));

        var dir = CreateSubDir("symlinked-skill-md");
        File.CreateSymbolicLink(Path.Combine(dir, "SKILL.md"), outsideSkill);

        var service = CreateService();
        var escapeResult = await service.RegisterFromDirectoryAsync(dir);
        Assert.False(escapeResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, escapeResult.Error.Code);

        // Repository skill without GitRevision must fail validation cleanly.
        var missingRev = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "repo-no-rev",
            Description: "Missing revision",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Repository,
            Digest: Sha256Digest.Compute("repo-no-rev"),
            Permissions: ["read"],
            Revision: null));

        Assert.False(missingRev.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, missingRev.Error.Code);
    }

    [Fact]
    public async Task OptimisticCasConflict_PendingPinRefusal_AndRejectPendingSkill_Enforced()
    {
        var service = CreateService();
        var builtIn = (await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "release-tool",
            Description: "Built-in release",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("release-v1"),
            Permissions: ["exec:release"]))).Value;

        // Optimistic CAS mismatch on update -> Conflict.
        var casMismatch = await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "release-tool",
            Description: "Built-in release",
            Version: "1.0.1",
            Origin: SkillSourceOrigin.BuiltIn,
            Digest: Sha256Digest.Compute("release-v2"),
            Permissions: ["exec:release"],
            SkillId: builtIn.SkillId,
            ExpectedDigest: Sha256Digest.Compute("wrong-prior")));

        Assert.False(casMismatch.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, casMismatch.Error.Code);

        // Pending shadow cannot be pinned for a run.
        var pending = (await service.RegisterSkillAsync(new SkillRegistrationRequest(
            Name: "release-tool",
            Description: "Repo shadow",
            Version: "1.0.0",
            Origin: SkillSourceOrigin.Repository,
            Digest: Sha256Digest.Compute("release-shadow"),
            Permissions: ["read"],
            Revision: GitRevision.New()))).Value;

        Assert.Equal(SkillApprovalStatus.PendingApproval, pending.ApprovalStatus);
        var pinPending = await service.PinSkillsForRunAsync(RunId.New(), [pending.SkillId]);
        Assert.False(pinPending.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, pinPending.Error.Code);

        // Owner can reject the pending shadow.
        var rejected = await service.RejectPendingSkillAsync(
            pending.SkillId,
            SkillOwnerApproval.Explicit("owner-user"));
        Assert.True(rejected.IsSuccess);
        Assert.Equal(SkillApprovalStatus.Rejected, rejected.Value.ApprovalStatus);
        Assert.Empty(await service.ListPendingApprovalsAsync());
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static SkillRegistryService CreateService(
        IPolicyEngine? policyEngine = null,
        TimeProvider? timeProvider = null) =>
        new(
            store: new InMemorySkillStore(),
            policyEngine: policyEngine,
            parser: SkillFrontmatterParser.Default,
            hashProvider: SkillBundleHasher.Default,
            timeProvider: timeProvider);

    private string CreateSubDir(string name)
    {
        var path = Path.Combine(_tempRoot, name);
        Directory.CreateDirectory(path);
        return path;
    }

    private static void WriteText(string root, string relativePath, string content)
    {
        var full = Path.Combine(root, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
    }

    private static string MakeSkillMarkdown(
        string name,
        string description,
        string body,
        string version = "1.0.0") =>
        $"""
        ---
        name: {name}
        description: {description}
        version: {version}
        ---
        {body}
        """;
}
