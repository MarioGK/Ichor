using System.Security.Cryptography;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Identity.Shares;
using Noe.Primitives;

namespace Noe.UnitTests.Identity;

public sealed class ShareSnapshotTests
{
    private static readonly DateTimeOffset BaseTime = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    private static readonly WorkspaceId Workspace = WorkspaceId.New();

    private static Principal Owner(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Owner,
            WorkspaceId: workspaceId ?? Workspace);

    private static Principal Collaborator(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Collaborator,
            WorkspaceId: workspaceId ?? Workspace);

    private static Principal Viewer(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Viewer,
            WorkspaceId: workspaceId ?? Workspace);

    private static (
        ShareSnapshotService Service,
        InMemoryShareSnapshotStore Store,
        InMemoryShareSnapshotContentStore ContentStore,
        InMemoryShareSnapshotAuditSink AuditSink,
        StaticShareSigningKeyProvider KeyProvider,
        FakeTimeProvider TimeProvider,
        ShareSnapshotOptions Options)
        CreateHarness(
            Action<ShareSnapshotOptions>? configure = null,
            ISecretRedactor? redactor = null,
            IShareSnapshotStore? storeOverride = null)
    {
        var options = new ShareSnapshotOptions();
        configure?.Invoke(options);

        var store = new InMemoryShareSnapshotStore();
        var contentStore = new InMemoryShareSnapshotContentStore();
        var auditSink = new InMemoryShareSnapshotAuditSink();
        var keyProvider = new StaticShareSigningKeyProvider(RandomNumberGenerator.GetBytes(32));
        var timeProvider = new FakeTimeProvider(BaseTime);
        // Tests without a redactor opt in explicitly; production fails closed without one.
        var freezer = new ShareSnapshotFreezer(redactor, allowUnredactedForTesting: redactor is null);

        var service = new ShareSnapshotService(
            options,
            storeOverride ?? store,
            contentStore,
            EmptyShareSnapshotSourceProvider.Instance,
            keyProvider,
            freezer,
            auditSink,
            timeProvider);

        return (service, store, contentStore, auditSink, keyProvider, timeProvider, options);
    }

    private static ShareSnapshotSourceDocument SampleDocument() =>
        new()
        {
            Title = "PR #42 Verification Summary",
            SourceRef = "thread:42",
            Items =
            [
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Summary,
                    Author = "Project Bot",
                    Body = "All required checks passed.",
                    CreatedAt = BaseTime.AddMinutes(-5),
                    Metadata = new Dictionary<string, string> { ["stage"] = "verified" }
                }
            ]
        };

    [Fact]
    public async Task CreateAndResolve_ValidToken_Succeeds_IncrementsViewCount_AndNeverStoresRawToken()
    {
        var (service, store, _, auditSink, _, timeProvider, _) = CreateHarness();
        var owner = Owner();
        var workspaceId = Workspace;

        var frozen = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Pow, "thread:42"),
            SampleDocument(),
            CancellationToken.None);

        Assert.True(frozen.IsSuccess);
        Assert.Equal(BaseTime.AddDays(14), frozen.Value.ExpiresAt);
        Assert.Equal(0, frozen.Value.ViewCount);

        var tokenResult = await service.CreateTokenAsync(
            owner,
            frozen.Value.SnapshotId,
            BaseTime.AddDays(7),
            CancellationToken.None);

        Assert.True(tokenResult.IsSuccess);
        string rawToken = tokenResult.Value;
        Assert.StartsWith("snap_", rawToken, StringComparison.Ordinal);

        // Verify store holds ONLY the SHA-256 digest and NEVER the raw token.
        var storedToken = Assert.Single(store.GetAllTokens());
        Assert.Equal(Sha256Digest.Compute(rawToken), storedToken.TokenDigest);
        Assert.DoesNotContain(rawToken, storedToken.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(rawToken, storedToken.TokenDigest.Value, StringComparison.Ordinal);

        // Resolve twice on the private mesh listener.
        var first = await service.ResolveAsync(rawToken, publicListener: false, CancellationToken.None);
        var second = await service.ResolveAsync(rawToken, publicListener: false, CancellationToken.None);

        Assert.True(first.IsSuccess);
        Assert.True(second.IsSuccess);
        Assert.Equal(1, first.Value.ViewCount);
        Assert.Equal(2, second.Value.ViewCount);

        var events = auditSink.Snapshot();
        Assert.Equal(2, events.Count(e => e.Action == ShareSnapshotAuditAction.Resolved));
        Assert.Contains(events, e => e.Action == ShareSnapshotAuditAction.Frozen);
        Assert.Contains(events, e => e.Action == ShareSnapshotAuditAction.TokenIssued);

        // Still valid right before expiry.
        timeProvider.Advance(TimeSpan.FromDays(7) - TimeSpan.FromSeconds(1));
        var beforeExpiry = await service.ResolveAsync(rawToken, publicListener: false, CancellationToken.None);
        Assert.True(beforeExpiry.IsSuccess);
        Assert.Equal(3, beforeExpiry.Value.ViewCount);
    }

    [Fact]
    public async Task Resolve_TamperedExpiredRevokedUnknownAndRotatedKey_FailClosedWithUniformError()
    {
        var (service, _, _, _, keyProvider, timeProvider, _) = CreateHarness();
        var owner = Owner();
        var workspaceId = Workspace;

        var frozen = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Report, "report:99"),
            SampleDocument(),
            CancellationToken.None);
        Assert.True(frozen.IsSuccess);

        var tokenResult = await service.CreateTokenAsync(
            owner,
            frozen.Value.SnapshotId,
            BaseTime.AddHours(2),
            CancellationToken.None);
        Assert.True(tokenResult.IsSuccess);
        string validToken = tokenResult.Value;

        // 1. Unknown / malformed tokens.
        var malformed = await service.ResolveAsync("not-a-token", publicListener: false, CancellationToken.None);
        var fabricated = await service.ResolveAsync(
            $"snap_{ShareSnapshotId.New().Value}.1.{BaseTime.AddDays(1).ToUnixTimeMilliseconds()}.{new string('A', 43)}.{new string('B', 43)}",
            publicListener: false,
            CancellationToken.None);

        // 2. Tampered MAC (flip first character for a valid base64url MAC mismatch, plus trailing char).
        string[] macParts = validToken.Split('.');
        char flippedFirst = macParts[4][0] == 'A' ? 'B' : 'A';
        macParts[4] = string.Concat(flippedFirst.ToString(), macParts[4].AsSpan(1));
        var tamperedMacResult = await service.ResolveAsync(string.Join('.', macParts), publicListener: false, CancellationToken.None);
        char flippedLast = validToken[^1] == 'A' ? 'B' : 'A';
        string tamperedTrailingMac = string.Concat(validToken.AsSpan(0, validToken.Length - 1), flippedLast.ToString());
        var tamperedTrailingMacResult = await service.ResolveAsync(tamperedTrailingMac, publicListener: false, CancellationToken.None);

        // 3. Tampered expiry segment.
        string[] parts = validToken.Split('.');
        parts[2] = BaseTime.AddDays(30).ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        string tamperedExpiry = string.Join('.', parts);
        var tamperedExpiryResult = await service.ResolveAsync(tamperedExpiry, publicListener: false, CancellationToken.None);

        // 4. Non-canonical expiry segment.
        string[] canonicalParts = validToken.Split('.');
        canonicalParts[2] = "+" + canonicalParts[2];
        var nonCanonicalResult = await service.ResolveAsync(string.Join('.', canonicalParts), publicListener: false, CancellationToken.None);

        // 5. Revoked token.
        var revokeTokenResult = await service.CreateTokenAsync(
            owner,
            frozen.Value.SnapshotId,
            BaseTime.AddHours(2),
            CancellationToken.None);
        Assert.True(revokeTokenResult.IsSuccess);
        var revoked = await service.RevokeAsync(owner, frozen.Value.SnapshotId, CancellationToken.None);
        Assert.True(revoked.IsSuccess);
        Assert.NotNull(revoked.Value.RevokedAt);
        var revokedResult = await service.ResolveAsync(revokeTokenResult.Value, publicListener: false, CancellationToken.None);

        // 6. Expired token (fresh snapshot).
        var frozenForExpiry = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Page, "page:1"),
            SampleDocument(),
            CancellationToken.None);
        var expiringToken = await service.CreateTokenAsync(
            owner,
            frozenForExpiry.Value.SnapshotId,
            BaseTime.AddMinutes(30),
            CancellationToken.None);
        timeProvider.Advance(TimeSpan.FromMinutes(30));
        var expiredResult = await service.ResolveAsync(expiringToken.Value, publicListener: false, CancellationToken.None);

        // 7. Signing key rotation invalidates previously issued tokens.
        var frozenForRotation = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Page, "page:2"),
            SampleDocument(),
            CancellationToken.None);
        var preRotationToken = await service.CreateTokenAsync(
            owner,
            frozenForRotation.Value.SnapshotId,
            BaseTime.AddDays(1),
            CancellationToken.None);
        keyProvider.Rotate(RandomNumberGenerator.GetBytes(32));
        var postRotationResult = await service.ResolveAsync(preRotationToken.Value, publicListener: false, CancellationToken.None);

        NoeResult<ShareSnapshotRecord>[] failures =
        [
            malformed,
            fabricated,
            tamperedMacResult,
            tamperedTrailingMacResult,
            tamperedExpiryResult,
            nonCanonicalResult,
            revokedResult,
            expiredResult,
            postRotationResult
        ];

        // Uniform error code and message: no oracle distinguishing unknown vs revoked vs tampered vs expired.
        foreach (var failure in failures)
        {
            Assert.False(failure.IsSuccess);
            Assert.Equal(NoeErrorCode.NotFound, failure.Error.Code);
            Assert.Equal(ShareSnapshotService.UniformInvalidTokenMessage, failure.Error.Message);
        }
    }

    [Fact]
    public async Task FreezePipeline_IsImmutable_StripsExcludedEntries_AndMasksSplitSecrets()
    {
        const string secretA = "sk_live_supersecret_9876543210";
        const string secretB = "ghp_ABCDEF1234567890SECRET";

        // Small chunk size (5 chars) proves secrets split across chunk boundaries are still masked.
        var redactor = new StreamingSecretMaskerRedactor([secretA, secretB], chunkSize: 5);
        var (service, _, _, _, _, _, _) = CreateHarness(redactor: redactor);

        var liveMetadata = new Dictionary<string, string> { ["note"] = $"token={secretB}" };
        var liveSource = new ShareSnapshotSourceDocument
        {
            Title = $"Summary with {secretA}",
            SourceRef = $"thread:{secretA}",
            JsonBody = $"{{\"apiKey\":\"{secretA}\"}}",
            Items =
            [
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Message,
                    Author = "Alice",
                    Body = $"Visible message <script>alert(1)</script> leak={secretA}",
                    CreatedAt = BaseTime,
                    Metadata = liveMetadata
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Aside,
                    Author = "Bob",
                    Body = "Internal teammate aside chat — must be stripped.",
                    CreatedAt = BaseTime.AddSeconds(1)
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Message,
                    Author = "Carol",
                    Body = "Flagged aside message — must be stripped.",
                    IsAside = true,
                    CreatedAt = BaseTime.AddSeconds(2)
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.PrivateNote,
                    Author = "Alice",
                    Body = "Private user note — must be stripped.",
                    CreatedAt = BaseTime.AddSeconds(3)
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Message,
                    Author = "Alice",
                    Body = "Flagged private note — must be stripped.",
                    IsPrivate = true,
                    CreatedAt = BaseTime.AddSeconds(4)
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.SecretRequest,
                    Author = "Bot",
                    Body = "Needs you: please provide OPENAI_API_KEY.",
                    CreatedAt = BaseTime.AddSeconds(5)
                },
                new ShareSnapshotSourceItem
                {
                    Kind = ShareSnapshotItemKind.Message,
                    Author = "Bot",
                    Body = "Flagged Needs you secret request.",
                    IsSecretRequest = true,
                    CreatedAt = BaseTime.AddSeconds(6)
                }
            ]
        };

        var frozenResult = await service.FreezeAsync(
            Owner(),
            new ShareSnapshotRequest(Workspace, ShareSnapshotKind.ThreadExcerpt, "thread:live"),
            liveSource,
            CancellationToken.None);

        Assert.True(frozenResult.IsSuccess);
        ShareSnapshotRecord record = frozenResult.Value;

        // Mutate every live reference after freezing.
        liveMetadata["note"] = "MUTATED";
        liveMetadata["added"] = "AFTER_FREEZE";
        liveSource.Items.Add(new ShareSnapshotSourceItem
        {
            Kind = ShareSnapshotItemKind.Message,
            Author = "Eve",
            Body = "Injected after freeze!",
            CreatedAt = BaseTime.AddMinutes(10)
        });

        FrozenShareSnapshotContent? content = await service.GetFrozenContentAsync(record, CancellationToken.None);
        Assert.NotNull(content);

        // Immutability check: only the single visible item remains, metadata unchanged.
        var kept = Assert.Single(content.Items);
        Assert.Equal("Alice", kept.Author);
        Assert.Equal("token=***", kept.Metadata["note"]);
        Assert.False(kept.Metadata.ContainsKey("added"));
        Assert.Equal(record.ContentDigest, content.ContentDigest);

        // Stripping checks.
        Assert.DoesNotContain("aside", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Private user note", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("OPENAI_API_KEY", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Flagged Needs you", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Injected after freeze", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);

        // Secret masking checks across all fields.
        Assert.DoesNotContain(secretA, content.Title, StringComparison.Ordinal);
        Assert.DoesNotContain(secretA, content.SourceRef, StringComparison.Ordinal);
        Assert.DoesNotContain(secretA, record.SourceRef, StringComparison.Ordinal);
        Assert.DoesNotContain(secretA, kept.Body, StringComparison.Ordinal);
        Assert.DoesNotContain(secretA, content.FrozenHtml, StringComparison.Ordinal);
        Assert.DoesNotContain(secretA, content.FrozenJson!, StringComparison.Ordinal);
        Assert.DoesNotContain(secretB, kept.Metadata["note"], StringComparison.Ordinal);
        Assert.Contains("***", content.FrozenHtml, StringComparison.Ordinal);
        Assert.Contains("***", content.FrozenJson!, StringComparison.Ordinal);

        // HTML escaping check.
        Assert.DoesNotContain("<script>", content.FrozenHtml, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("&lt;script&gt;", content.FrozenHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PublicRoute_DefaultFalseRejectsPublicListener_TrueAllowsOnlyPublicEligibleSnapshots()
    {
        var owner = Owner();
        var workspaceId = Workspace;

        // Default config: PublicRouteEnabled == false.
        var (defaultService, _, _, _, _, _, defaultOptions) = CreateHarness();
        Assert.False(defaultOptions.PublicRouteEnabled);
        Assert.Equal(14, defaultOptions.DefaultExpiryDays);

        var pubSnapDefault = await defaultService.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Pow, "thread:pub", PublicRoute: true),
            SampleDocument(),
            CancellationToken.None);
        Assert.True(pubSnapDefault.IsSuccess);

        var pubTokenDefault = await defaultService.CreateTokenAsync(
            owner,
            pubSnapDefault.Value.SnapshotId,
            BaseTime.AddDays(3),
            CancellationToken.None);
        Assert.True(pubTokenDefault.IsSuccess);

        // Public listener rejected when globally disabled.
        var rejectedPublic = await defaultService.ResolveAsync(pubTokenDefault.Value, publicListener: true, CancellationToken.None);
        Assert.False(rejectedPublic.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, rejectedPublic.Error.Code);

        // Mesh-authenticated private listener still works.
        var allowedPrivate = await defaultService.ResolveAsync(pubTokenDefault.Value, publicListener: false, CancellationToken.None);
        Assert.True(allowedPrivate.IsSuccess);

        // Enabled config: PublicRouteEnabled == true.
        var (publicService, _, _, _, _, _, _) = CreateHarness(opts => opts.PublicRouteEnabled = true);

        var privateOnly = await publicService.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Pow, "thread:priv", PublicRoute: false),
            SampleDocument(),
            CancellationToken.None);
        var publicEligible = await publicService.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Pow, "thread:pub2", PublicRoute: true),
            SampleDocument(),
            CancellationToken.None);

        var privateToken = await publicService.CreateTokenAsync(owner, privateOnly.Value.SnapshotId, BaseTime.AddDays(1), CancellationToken.None);
        var publicToken = await publicService.CreateTokenAsync(owner, publicEligible.Value.SnapshotId, BaseTime.AddDays(1), CancellationToken.None);

        var privateOnPublic = await publicService.ResolveAsync(privateToken.Value, publicListener: true, CancellationToken.None);
        Assert.False(privateOnPublic.IsSuccess);
        Assert.Equal(NoeErrorCode.NotFound, privateOnPublic.Error.Code);
        Assert.Equal(ShareSnapshotService.UniformInvalidTokenMessage, privateOnPublic.Error.Message);

        var publicOnPublic = await publicService.ResolveAsync(publicToken.Value, publicListener: true, CancellationToken.None);
        Assert.True(publicOnPublic.IsSuccess);
    }

    [Fact]
    public async Task AuthorizationAndExpiryCaps_AreEnforced()
    {
        var (service, _, _, _, _, _, _) = CreateHarness();
        var workspaceId = Workspace;
        var collaborator = Collaborator();
        var viewer = Viewer();

        // Viewer cannot freeze.
        var viewerFreeze = await service.FreezeAsync(
            viewer,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Page, "page:v"),
            SampleDocument(),
            CancellationToken.None);
        Assert.False(viewerFreeze.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, viewerFreeze.Error.Code);

        // Collaborator cannot opt in to public routing.
        var collabPublic = await service.FreezeAsync(
            collaborator,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Page, "page:c", PublicRoute: true),
            SampleDocument(),
            CancellationToken.None);
        Assert.False(collabPublic.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, collabPublic.Error.Code);

        // Expiry beyond 90 days is capped at freeze time and rejected at token issuance.
        var owner = Owner();
        var capped = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(workspaceId, ShareSnapshotKind.Report, "report:cap", ExpiresAt: BaseTime.AddDays(365)),
            SampleDocument(),
            CancellationToken.None);
        Assert.True(capped.IsSuccess);
        Assert.Equal(BaseTime.AddDays(90), capped.Value.ExpiresAt);

        var tooLongToken = await service.CreateTokenAsync(
            owner,
            capped.Value.SnapshotId,
            BaseTime.AddDays(91),
            CancellationToken.None);
        Assert.False(tooLongToken.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, tooLongToken.Error.Code);

        // Collaborator cannot revoke another user's snapshot; owner can.
        var otherCollabRevoke = await service.RevokeAsync(collaborator, capped.Value.SnapshotId, CancellationToken.None);
        Assert.False(otherCollabRevoke.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, otherCollabRevoke.Error.Code);
    }

    [Fact]
    public async Task CrossWorkspaceActors_CannotFreezeIssueTokensOrRevoke()
    {
        var (service, _, _, _, _, _, _) = CreateHarness();
        var owner = Owner();
        var foreignOwner = Owner(workspaceId: WorkspaceId.New());
        var unscopedOwner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner);

        var frozen = await service.FreezeAsync(
            owner,
            new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Report, "report:ws"),
            SampleDocument(),
            CancellationToken.None);
        Assert.True(frozen.IsSuccess);

        foreach (var outsider in new[] { foreignOwner, unscopedOwner })
        {
            var token = await service.CreateTokenAsync(outsider, frozen.Value.SnapshotId, BaseTime.AddDays(1), CancellationToken.None);
            Assert.False(token.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, token.Error.Code);

            var revoke = await service.RevokeAsync(outsider, frozen.Value.SnapshotId, CancellationToken.None);
            Assert.False(revoke.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, revoke.Error.Code);

            var freeze = await service.FreezeAsync(
                outsider,
                new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Report, "report:foreign"),
                SampleDocument(),
                CancellationToken.None);
            Assert.False(freeze.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, freeze.Error.Code);
        }

        // The snapshot's own workspace owner still can.
        Assert.True((await service.CreateTokenAsync(owner, frozen.Value.SnapshotId, BaseTime.AddDays(1), CancellationToken.None)).IsSuccess);
        Assert.True((await service.RevokeAsync(owner, frozen.Value.SnapshotId, CancellationToken.None)).IsSuccess);
    }

    [Fact]
    public async Task Freeze_IgnoresCallerRenderedBodies_AndRendersFromFilteredItems()
    {
        const string secret = "sk_live_caller_rendered_42";
        var (service, _, _, _, _, _, _) = CreateHarness(redactor: new StreamingSecretMaskerRedactor([secret]));
        var source = new ShareSnapshotSourceDocument
        {
            Title = "Excerpt",
            SourceRef = "thread:render",
            HtmlBody = $"<script>steal()</script><p>Private aside: {secret}</p>",
            JsonBody = $"{{\"aside\":\"Private aside\",\"raw\":\"{secret}\"}}",
            Items =
            [
                new ShareSnapshotSourceItem { Kind = ShareSnapshotItemKind.Message, Author = "Alice", Body = "Visible", CreatedAt = BaseTime },
                new ShareSnapshotSourceItem { Kind = ShareSnapshotItemKind.Aside, Author = "Bob", Body = "Private aside", CreatedAt = BaseTime },
            ]
        };

        var frozen = await service.FreezeAsync(
            Owner(),
            new ShareSnapshotRequest(Workspace, ShareSnapshotKind.ThreadExcerpt, "thread:render"),
            source,
            CancellationToken.None);
        Assert.True(frozen.IsSuccess);
        var content = await service.GetFrozenContentAsync(frozen.Value, CancellationToken.None);
        Assert.NotNull(content);

        foreach (var rendered in new[] { content.FrozenHtml, content.FrozenJson! })
        {
            Assert.Contains("Visible", rendered, StringComparison.Ordinal);
            Assert.DoesNotContain("steal()", rendered, StringComparison.Ordinal);
            Assert.DoesNotContain("Private aside", rendered, StringComparison.Ordinal);
            Assert.DoesNotContain(secret, rendered, StringComparison.Ordinal);
            Assert.DoesNotContain("\"raw\"", rendered, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Freeze_WithoutConfiguredRedactor_FailsClosed()
    {
        Assert.False(NoOpSecretRedactor.Instance.IsConfigured);
        var freezer = new ShareSnapshotFreezer();
        Assert.False(freezer.CanFreeze);
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await freezer.FreezeAsync(
            ShareSnapshotId.New(), Workspace, ShareSnapshotKind.Page, SampleDocument(), BaseTime, CancellationToken.None));

        var service = new ShareSnapshotService(
            new ShareSnapshotOptions(),
            new InMemoryShareSnapshotStore(),
            new InMemoryShareSnapshotContentStore(),
            EmptyShareSnapshotSourceProvider.Instance,
            new StaticShareSigningKeyProvider(RandomNumberGenerator.GetBytes(32)),
            new ShareSnapshotFreezer(NoOpSecretRedactor.Instance),
            new InMemoryShareSnapshotAuditSink(),
            new FakeTimeProvider(BaseTime));
        var result = await service.FreezeAsync(
            Owner(),
            new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Page, "page:unredacted"),
            SampleDocument(),
            CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, result.Error.Code);
    }

    [Fact]
    public async Task ServiceCollectionExtensions_RedactWithRegisteredMasker_AndFailClosedWithoutOne()
    {
        const string secret = "sk_live_registered_masker_7";
        var withMasker = new ServiceCollection();
        withMasker.AddTransient(_ => new Noe.Secrets.Masking.StreamingSecretMasker([secret]));
        withMasker.AddSingleton<TimeProvider>(new FakeTimeProvider(BaseTime));
        withMasker.AddNoeShareSnapshots();
        await using (var provider = withMasker.BuildServiceProvider())
        {
            var redactor = provider.GetRequiredService<ISecretRedactor>();
            Assert.True(redactor.IsConfigured);
            Assert.Equal("key=***", await redactor.RedactAsync($"key={secret}", CancellationToken.None));
            var frozen = await provider.GetRequiredService<ShareSnapshotService>().FreezeAsync(
                Owner(),
                new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Page, "page:di"),
                SampleDocument(),
                CancellationToken.None);
            Assert.True(frozen.IsSuccess);
        }

        var withoutMasker = new ServiceCollection();
        withoutMasker.AddNoeShareSnapshots();
        await using (var provider = withoutMasker.BuildServiceProvider())
        {
            Assert.False(provider.GetRequiredService<ISecretRedactor>().IsConfigured);
            var refused = await provider.GetRequiredService<ShareSnapshotService>().FreezeAsync(
                Owner(),
                new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Page, "page:none"),
                SampleDocument(),
                CancellationToken.None);
            Assert.False(refused.IsSuccess);
            Assert.Equal(NoeErrorCode.CapabilityNotSupported, refused.Error.Code);
        }
    }

    [Fact]
    public void SecurityHeaders_ContainRequiredDirectives()
    {
        var headers = ShareSnapshotSecurityHeaders.GetHeaders();

        Assert.Contains("default-src 'none'", headers["Content-Security-Policy"], StringComparison.Ordinal);
        Assert.Contains("frame-ancestors 'none'", headers["Content-Security-Policy"], StringComparison.Ordinal);
        Assert.Contains("sandbox", headers["Content-Security-Policy"], StringComparison.Ordinal);
        Assert.Contains("style-src 'unsafe-inline'", headers["Content-Security-Policy"], StringComparison.Ordinal);
        Assert.Contains("img-src 'self' data:", headers["Content-Security-Policy"], StringComparison.Ordinal);
        Assert.Equal("nosniff", headers["X-Content-Type-Options"]);
        Assert.Equal("no-referrer", headers["Referrer-Policy"]);
        Assert.Equal("noindex, nofollow", headers["X-Robots-Tag"]);
        Assert.Equal("private, no-store", headers["Cache-Control"]);

        var target = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        ShareSnapshotSecurityHeaders.Apply(target);
        Assert.Equal(headers.Count, target.Count);
    }

    [Fact]
    public async Task FileShareSnapshotStore_PersistsAtomically_AndNeverWritesRawToken()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-share-tests-{Guid.NewGuid():N}");
        string filePath = Path.Combine(tempDir, "shares.json");
        try
        {
            var fileStore = new FileShareSnapshotStore(filePath);
            var (service, _, _, _, _, _, _) = CreateHarness(storeOverride: fileStore);
            var owner = Owner();

            var frozen = await service.FreezeAsync(
                owner,
                new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Pow, "thread:disk"),
                SampleDocument(),
                CancellationToken.None);
            Assert.True(frozen.IsSuccess);

            var token = await service.CreateTokenAsync(
                owner,
                frozen.Value.SnapshotId,
                BaseTime.AddDays(5),
                CancellationToken.None);
            Assert.True(token.IsSuccess);

            string rawJson = await File.ReadAllTextAsync(filePath);
            Assert.DoesNotContain(token.Value, rawJson, StringComparison.Ordinal);
            Assert.Contains(Sha256Digest.Compute(token.Value).Value, rawJson, StringComparison.Ordinal);

            var resolved = await service.ResolveAsync(token.Value, publicListener: false, CancellationToken.None);
            Assert.True(resolved.IsSuccess);
            Assert.Equal(1, resolved.Value.ViewCount);

            var revoked = await service.RevokeAsync(owner, frozen.Value.SnapshotId, CancellationToken.None);
            Assert.True(revoked.IsSuccess);

            var afterRevoke = await service.ResolveAsync(token.Value, publicListener: false, CancellationToken.None);
            Assert.False(afterRevoke.IsSuccess);
            Assert.Equal(NoeErrorCode.NotFound, afterRevoke.Error.Code);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    private sealed class Source(ShareSnapshotSourceDocument document) : IShareSnapshotSourceProvider
    {
        public ValueTask<ShareSnapshotSourceDocument?> LoadAsync(Principal actor, ShareSnapshotRequest request,
            CancellationToken ct) => ValueTask.FromResult<ShareSnapshotSourceDocument?>(document);
    }

    [Fact]
    public async Task FileContentStoreRejectsChangedHtmlAndInvalidAddresses()
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var store = new FileShareSnapshotContentStore(root.FullName);
            var freezer = new ShareSnapshotFreezer(new StreamingSecretMaskerRedactor(["redacted-value"]));
            var frozen = await freezer.FreezeAsync(ShareSnapshotId.New(), Workspace, ShareSnapshotKind.Pow,
                SampleDocument(), BaseTime, default);
            var address = $"cas:sha256:{frozen.ContentDigest.Value}";
            await store.StoreAsync(address, frozen, default);
            await store.StoreAsync(address, frozen, default);
            var path = Assert.Single(root.GetFiles()).FullName;
            File.WriteAllText(path, System.Text.Json.JsonSerializer.Serialize(frozen with { FrozenHtml = "changed" }));
            Assert.Null(await store.GetAsync(address, default));
            await Assert.ThrowsAsync<ArgumentException>(() => store.GetAsync("cas:sha256:../signing.key", default).AsTask());
        }
        finally { root.Delete(recursive: true); }
    }

    [Fact]
    public async Task ProductionSharesSurviveRestartWithRedactionAndDurableRevocation()
    {
        const string secret = "private-token-12345";
        var root = Directory.CreateTempSubdirectory();
        var owner = Owner();
        var source = new Source(new ShareSnapshotSourceDocument
        {
            SourceRef = "thread:42",
            Title = "Summary",
            Items = [new() { Kind = ShareSnapshotItemKind.Message, Body = $"value={secret}", CreatedAt = BaseTime }],
            JsonBody = "requested"
        });
        ServiceProvider Host() => new ServiceCollection()
            .AddSingleton<TimeProvider>(new FakeTimeProvider(BaseTime))
            .AddSingleton<IShareSnapshotSourceProvider>(source)
            .AddSingleton<ISecretRedactor>(new StreamingSecretMaskerRedactor([secret]))
            .AddNoeProductionShareSnapshots(root.FullName)
            .BuildServiceProvider();

        try
        {
            string token;
            using (var first = Host())
            {
                var service = first.GetRequiredService<IShareSnapshotService>();
                var request = new ShareSnapshotRequest(Workspace, ShareSnapshotKind.Pow, "thread:42");
                var firstPage = (await service.FreezeAsync(owner, request, default)).Value;
                var page = (await service.FreezeAsync(owner, request, default)).Value;
                Assert.NotEqual(firstPage.FrozenHtmlRef, page.FrozenHtmlRef);
                token = (await service.CreateTokenAsync(owner, page.SnapshotId, BaseTime.AddDays(1), default)).Value;
            }
            using (var second = Host())
            {
                var service = second.GetRequiredService<ShareSnapshotService>();
                var record = (await service.ResolveAsync(token, false, default)).Value;
                var content = await service.GetFrozenContentAsync(record, default);
                Assert.NotNull(content);
                Assert.Equal(record.SnapshotId, content.SnapshotId);
                Assert.Contains("value=***", content.FrozenHtml);
                Assert.Contains("value=***", content.FrozenJson);
                Assert.True((await service.RevokeAsync(owner, record.SnapshotId, default)).IsSuccess);
            }
            using var third = Host();
            var denied = await third.GetRequiredService<IShareSnapshotService>().ResolveAsync(token, false, default);
            Assert.Equal(NoeErrorCode.NotFound, denied.Error?.Code);
            var shares = Path.Combine(root.FullName, "shares");
            Assert.Equal(32, File.ReadAllBytes(Path.Combine(shares, "signing.key")).Length);
            Assert.Equal(6, File.ReadAllLines(Path.Combine(shares, "audit.jsonl")).Length);
            foreach (var file in Directory.GetFiles(shares, "*", SearchOption.AllDirectories))
            {
                if (!OperatingSystem.IsWindows())
                    Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
                if (file.EndsWith(".key", StringComparison.Ordinal))
                    continue;
                var text = File.ReadAllText(file);
                Assert.DoesNotContain(token, text);
                Assert.DoesNotContain(secret, text);
            }
        }
        finally { root.Delete(recursive: true); }
    }

    [Fact]
    public async Task ServiceCollectionExtensions_RegistersIShareSnapshotService()
    {
        var services = new ServiceCollection();
        services.AddNoeShareSnapshots();

        await using var provider = services.BuildServiceProvider();
        var service = provider.GetRequiredService<IShareSnapshotService>();
        Assert.IsType<ShareSnapshotService>(service);

        var options = provider.GetRequiredService<ShareSnapshotOptions>();
        Assert.False(options.PublicRouteEnabled);
        Assert.Equal(14, options.DefaultExpiryDays);
    }
}
