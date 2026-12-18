using System.Collections.Immutable;
using System.Net;
using Microsoft.Extensions.Time.Testing;
using Noe.Contracts.Policy;
using Noe.Policy.Engine;
using Noe.Policy.Service;
using Noe.Primitives;

namespace Noe.UnitTests.Policy;

public sealed class PolicyEngineTests
{
    private sealed class StubDnsResolver(Func<string, Task<IPAddress[]>> handler) : IDnsResolver
    {
        public StubDnsResolver(params IPAddress[] addresses)
            : this(_ => Task.FromResult(addresses))
        {
        }

        public Task<IPAddress[]> ResolveAsync(string host, CancellationToken cancellationToken = default) =>
            handler(host);
    }

    // -------------------------------------------------------------------------
    // 1. ProtectedPathEvaluator (Astra H20)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(".github/workflows/ci.yml", ".github/workflows/**")]
    [InlineData(".github/workflows/sub/release.yaml", ".github/workflows/**")]
    [InlineData(".github/actions/setup/action.yml", ".github/actions/**")]
    [InlineData(".noe/policy.toml", ".noe/policy.toml")]
    [InlineData(".noe/events/on-pr.ts", ".noe/events/**")]
    [InlineData(".noe/agents/coder.md", ".noe/agents/**")]
    [InlineData(".noe/skills/git/SKILL.md", ".noe/skills/**")]
    [InlineData("deploy/prod/k8s.yml", "deploy/**")]
    [InlineData("docker/sandbox-default/Dockerfile", "docker/**")]
    public void ProtectedPaths_DefaultSet_MatchesExpectedPattern(string path, string expectedPattern)
    {
        var evaluator = ProtectedPathEvaluator.Default;

        Assert.True(evaluator.IsProtected(path, out var matched));
        Assert.Equal(expectedPattern, matched);
    }

    [Theory]
    [InlineData("src/Noe.Policy/Engine/ProtectedPathEvaluator.cs")]
    [InlineData("README.md")]
    [InlineData("docs/architecture.md")]
    [InlineData("tests/Noe.UnitTests/SmokeTests.cs")]
    [InlineData(".github/ISSUE_TEMPLATE/bug.md")]
    public void ProtectedPaths_OrdinaryFiles_AreNotProtected(string path)
    {
        var evaluator = ProtectedPathEvaluator.Default;

        Assert.False(evaluator.IsProtected(path, out var matched));
        Assert.Null(matched);
    }

    [Theory]
    [InlineData("./.github/workflows/ci.yml", ".github/workflows/ci.yml", ".github/workflows/**")]
    [InlineData("././.noe/policy.toml", ".noe/policy.toml", ".noe/policy.toml")]
    [InlineData(@".github\workflows\ci.yml", ".github/workflows/ci.yml", ".github/workflows/**")]
    [InlineData(@".\docker\anchor\Dockerfile", "docker/anchor/Dockerfile", "docker/**")]
    [InlineData("src/../.github/workflows/ci.yml", ".github/workflows/ci.yml", ".github/workflows/**")]
    [InlineData("a/b/../../.noe/./events/handler.ts", ".noe/events/handler.ts", ".noe/events/**")]
    [InlineData(".GitHub/Workflows/CI.yml", ".GitHub/Workflows/CI.yml", ".github/workflows/**")]
    [InlineData("deploy/", "deploy", "deploy/**")]
    public void ProtectedPaths_NormalizesSlashesDotsAndInternalTraversal(
        string rawPath,
        string expectedNormalized,
        string expectedPattern)
    {
        var evaluation = ProtectedPathEvaluator.Default.Evaluate([rawPath]);

        Assert.True(evaluation.RequiresOwnerApproval);
        Assert.False(evaluation.HasTraversalEscape);
        var match = Assert.Single(evaluation.Matches);
        Assert.Equal(rawPath, match.OriginalPath);
        Assert.Equal(expectedNormalized, match.NormalizedPath);
        Assert.Equal(expectedPattern, match.MatchedPattern);
    }

    [Theory]
    [InlineData("../.github/workflows/ci.yml")]
    [InlineData("../../etc/passwd")]
    [InlineData("src/../../.noe/policy.toml")]
    [InlineData("/.github/workflows/ci.yml")]
    [InlineData("/etc/shadow")]
    [InlineData(@"C:\Windows\System32\drivers\etc\hosts")]
    [InlineData(".noe/policy.toml\0.txt")]
    public void ProtectedPaths_TraversalEscapeAndAbsolutePaths_FailClosed(string rawPath)
    {
        var evaluation = ProtectedPathEvaluator.Default.Evaluate([rawPath]);

        Assert.True(evaluation.RequiresOwnerApproval);
        Assert.True(evaluation.HasTraversalEscape);
        var match = Assert.Single(evaluation.Matches);
        Assert.Equal(ProtectedPathEvaluator.TraversalEscapePattern, match.MatchedPattern);
    }

    [Fact]
    public void ProtectedPaths_EmptySet_RejectedWithoutAdminAllowEmpty()
    {
        var evaluator = ProtectedPathEvaluator.Create([], adminAllowEmpty: false);

        Assert.True(evaluator.UsedDefaultFallback);
        Assert.False(evaluator.IsEmpty);
        Assert.True(evaluator.IsProtected(".github/workflows/ci.yml", out var matched));
        Assert.Equal(".github/workflows/**", matched);
    }

    [Fact]
    public void ProtectedPaths_EmptySet_AlwaysRejectedFromRepositoryConfigEvenIfAdminFlagTrue()
    {
        var evaluator = ProtectedPathEvaluator.Create(
            [],
            adminAllowEmpty: true,
            isFromRepositoryConfig: true);

        Assert.True(evaluator.UsedDefaultFallback);
        Assert.False(evaluator.IsEmpty);
        Assert.True(evaluator.IsProtected(".noe/policy.toml", out var matched));
        Assert.Equal(".noe/policy.toml", matched);
    }

    [Fact]
    public void ProtectedPaths_EmptySet_HonoredOnlyForExplicitAdminOverride()
    {
        var evaluator = ProtectedPathEvaluator.Create(
            [],
            adminAllowEmpty: true,
            isFromRepositoryConfig: false);

        Assert.False(evaluator.UsedDefaultFallback);
        Assert.True(evaluator.IsEmpty);
        Assert.False(evaluator.IsProtected(".github/workflows/ci.yml", out _));
        // Traversal escape still fails closed even with an empty protected set.
        Assert.True(evaluator.IsProtected("../secret.txt", out var escapePattern));
        Assert.Equal(ProtectedPathEvaluator.TraversalEscapePattern, escapePattern);
    }

    [Fact]
    public void ProtectedPaths_NonEmptyRepositoryConfig_UnionsWithDefaultsAndCannotStripDefaults()
    {
        var evaluator = ProtectedPathEvaluator.Create(
            ["infra/**", "release/*.sh"],
            isFromRepositoryConfig: true);

        Assert.True(evaluator.IsProtected(".github/workflows/ci.yml", out _));
        Assert.True(evaluator.IsProtected("infra/main.tf", out var infraMatch));
        Assert.Equal("infra/**", infraMatch);
    }

    [Fact]
    public void ProtectedPaths_Evaluate_ReportsExactMatchedSubset()
    {
        var evaluation = ProtectedPathEvaluator.Default.Evaluate(
        [
            "src/App.cs",
            "docker/Dockerfile",
            "README.md",
            ".noe/skills/review/SKILL.md",
        ]);

        Assert.True(evaluation.RequiresOwnerApproval);
        Assert.Equal(2, evaluation.Matches.Length);
        Assert.Contains(evaluation.Matches, m => m.NormalizedPath == "docker/Dockerfile" && m.MatchedPattern == "docker/**");
        Assert.Contains(evaluation.Matches, m => m.NormalizedPath == ".noe/skills/review/SKILL.md" && m.MatchedPattern == ".noe/skills/**");
    }

    // -------------------------------------------------------------------------
    // 2. SsrfOutboundGuard (Astra B07)
    // -------------------------------------------------------------------------

    [Fact]
    public void SsrfGuard_Allowlist_RejectsWildcards()
    {
        Assert.Throws<ArgumentException>(() => new SsrfAllowlistEntry("*"));
        Assert.Throws<ArgumentException>(() => new SsrfAllowlistEntry("*.example.com"));
        Assert.Throws<ArgumentException>(() => new SsrfOutboundGuard(["*.example.com"]));
    }

    [Fact]
    public async Task SsrfGuard_AllowsExactMatchPublicHost()
    {
        var resolver = new StubDnsResolver(IPAddress.Parse("93.184.216.34"));
        var guard = new SsrfOutboundGuard(["api.example.com"], resolver);

        var result = await guard.ValidateAsync(new Uri("https://api.example.com/webhook"));

        Assert.True(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.None, result.Reason);
        Assert.Single(result.ResolvedAddresses);
    }

    [Fact]
    public async Task SsrfGuard_RejectsSubdomainNotOnExactAllowlist()
    {
        var resolver = new StubDnsResolver(IPAddress.Parse("93.184.216.34"));
        var guard = new SsrfOutboundGuard(["example.com"], resolver);

        var result = await guard.ValidateAsync(new Uri("https://sub.example.com/hook"));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.HostNotAllowlisted, result.Reason);
    }

    [Theory]
    [InlineData("file:///etc/passwd")]
    [InlineData("ftp://api.example.com/data")]
    [InlineData("gopher://api.example.com/1")]
    [InlineData("ws://api.example.com/socket")]
    public async Task SsrfGuard_RejectsNonHttpSchemes(string rawUri)
    {
        var guard = new SsrfOutboundGuard(["api.example.com"], new StubDnsResolver(IPAddress.Parse("93.184.216.34")));

        var result = await guard.ValidateAsync(new Uri(rawUri));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.DisallowedScheme, result.Reason);
    }

    [Theory]
    [InlineData("https://user:pass@api.example.com/hook")]
    [InlineData("https://token@api.example.com/hook")]
    public async Task SsrfGuard_RejectsUserInfo(string rawUri)
    {
        var guard = new SsrfOutboundGuard(["api.example.com"], new StubDnsResolver(IPAddress.Parse("93.184.216.34")));

        var result = await guard.ValidateAsync(new Uri(rawUri));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.UserInfoForbidden, result.Reason);
    }

    [Theory]
    [InlineData("http://93.184.216.34/")]
    [InlineData("http://127.0.0.1/")]
    [InlineData("http://2130706433/")]
    [InlineData("http://0x7f000001/")]
    [InlineData("http://0177.0.0.1/")]
    [InlineData("http://[::1]/")]
    [InlineData("http://[::ffff:169.254.169.254]/")]
    public async Task SsrfGuard_RejectsRawAndObfuscatedIpsWhenNotAllowlisted(string rawUri)
    {
        var guard = new SsrfOutboundGuard(
            ["93.184.216.34", "127.0.0.1", "2130706433", "0x7f000001", "0177.0.0.1", "::1", "::ffff:169.254.169.254"],
            new StubDnsResolver(IPAddress.Parse("93.184.216.34")));

        var result = await guard.ValidateAsync(new Uri(rawUri));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.RawIpForbidden, result.Reason);
    }

    [Fact]
    public async Task SsrfGuard_RawIpAllowlisted_AllowsPublicButStillBlocksPrivate()
    {
        var guard = new SsrfOutboundGuard(
            [
                new SsrfAllowlistEntry("93.184.216.34", allowRawIp: true),
                new SsrfAllowlistEntry("169.254.169.254", allowRawIp: true),
                new SsrfAllowlistEntry("::ffff:169.254.169.254", allowRawIp: true),
            ],
            new StubDnsResolver());

        Assert.True((await guard.ValidateAsync(new Uri("https://93.184.216.34/ok"))).IsAllowed);

        var metadata = await guard.ValidateAsync(new Uri("http://169.254.169.254/latest/meta-data/"));
        Assert.False(metadata.IsAllowed);
        Assert.Equal(SsrfRejectionReason.LinkLocalMetadataAddress, metadata.Reason);

        var mappedMetadata = await guard.ValidateAsync(new Uri("http://[::ffff:169.254.169.254]/latest/meta-data/"));
        Assert.False(mappedMetadata.IsAllowed);
        Assert.Equal(SsrfRejectionReason.Ipv4MappedBlockedAddress, mappedMetadata.Reason);
    }

    [Theory]
    [InlineData("127.0.0.1", SsrfRejectionReason.LoopbackAddress)]
    [InlineData("127.42.0.1", SsrfRejectionReason.LoopbackAddress)]
    [InlineData("::1", SsrfRejectionReason.LoopbackAddress)]
    [InlineData("10.0.0.1", SsrfRejectionReason.PrivateRfc1918Address)]
    [InlineData("172.16.0.1", SsrfRejectionReason.PrivateRfc1918Address)]
    [InlineData("172.31.255.254", SsrfRejectionReason.PrivateRfc1918Address)]
    [InlineData("192.168.1.10", SsrfRejectionReason.PrivateRfc1918Address)]
    [InlineData("169.254.169.254", SsrfRejectionReason.LinkLocalMetadataAddress)]
    [InlineData("100.64.0.1", SsrfRejectionReason.CgnatAddress)]
    [InlineData("100.127.255.254", SsrfRejectionReason.CgnatAddress)]
    [InlineData("fc00::1", SsrfRejectionReason.Ipv6UniqueLocalAddress)]
    [InlineData("fd12:3456:789a::1", SsrfRejectionReason.Ipv6UniqueLocalAddress)]
    [InlineData("fe80::1", SsrfRejectionReason.Ipv6LinkLocalAddress)]
    [InlineData("::ffff:169.254.169.254", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::ffff:127.0.0.1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::ffff:10.0.0.5", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::ffff:172.16.5.4", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::ffff:192.168.0.1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::ffff:100.64.0.1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("::169.254.169.254", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("0.0.0.0", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    [InlineData("::", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    // NAT64 and 6to4 embed an IPv4 destination that a translator will reach (T15-L4).
    [InlineData("64:ff9b::a9fe:a9fe", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("64:ff9b::7f00:1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("64:ff9b::a00:5", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("64:ff9b:1::a9fe:a9fe", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("2002:a9fe:a9fe::", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("2002:7f00:1::1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    [InlineData("2002:c0a8:101::1", SsrfRejectionReason.Ipv4MappedBlockedAddress)]
    // Teredo, deprecated site-local and the discard prefix are never valid outbound targets.
    [InlineData("2001:0:4136:e378:8000:63bf:3fff:fdd2", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    [InlineData("fec0::1", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    [InlineData("feff::1", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    [InlineData("100::1", SsrfRejectionReason.UnspecifiedOrReservedAddress)]
    public async Task SsrfGuard_BlocksDnsResolvedRestrictedAddresses(string resolvedIp, SsrfRejectionReason expectedReason)
    {
        var guard = new SsrfOutboundGuard(["hooks.example.com"], new StubDnsResolver(IPAddress.Parse(resolvedIp)));

        var result = await guard.ValidateAsync(new Uri("https://hooks.example.com/trigger"));

        Assert.False(result.IsAllowed);
        Assert.Equal(expectedReason, result.Reason);
    }

    [Theory]
    // RFC 8215 local-use NAT64: the operator's prefix length and IPv4 pool are unknown, so even an address whose
    // decoding looks public is blocked (R-RET15A L8).
    [InlineData("64:ff9b:1::5db8:d822")]
    [InlineData("64:ff9b:1:5db8:d8:2200::")]
    [InlineData("64:ff9b:1:ffff:ffff:ffff:ffff:ffff")]
    [InlineData("64:ff9b:1::")]
    public async Task RRet15aL8_SsrfGuard_BlocksTheWholeLocalUseNat64Prefix(string resolvedIp)
    {
        var guard = new SsrfOutboundGuard(["hooks.example.com"], new StubDnsResolver(IPAddress.Parse(resolvedIp)));

        var result = await guard.ValidateAsync(new Uri("https://hooks.example.com/trigger"));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.Ipv4MappedBlockedAddress, result.Reason);
        Assert.True(SsrfOutboundGuard.IsBlockedAddress(IPAddress.Parse(resolvedIp), allowCgnat: true, out _));
    }

    [Theory]
    [InlineData("172.15.255.254")]
    [InlineData("172.32.0.1")]
    [InlineData("100.63.255.254")]
    [InlineData("100.128.0.1")]
    [InlineData("64:ff9b::5db8:d822")]
    [InlineData("2002:5db8:d822::1")]
    [InlineData("2606:4700::1111")]
    public async Task SsrfGuard_AllowsAdjacentPublicAddresses(string resolvedIp)
    {
        var guard = new SsrfOutboundGuard(["hooks.example.com"], new StubDnsResolver(IPAddress.Parse(resolvedIp)));

        var result = await guard.ValidateAsync(new Uri("https://hooks.example.com/trigger"));

        Assert.True(result.IsAllowed);
    }

    [Fact]
    public async Task SsrfGuard_Cgnat_AllowedOnlyWhenExplicitlyPermitted()
    {
        var meshResolver = new StubDnsResolver(IPAddress.Parse("100.64.10.20"));
        var defaultGuard = new SsrfOutboundGuard(["mesh.internal"], meshResolver);
        var meshGuard = new SsrfOutboundGuard(["mesh.internal"], meshResolver, allowCgnat: true);

        Assert.False((await defaultGuard.ValidateAsync(new Uri("https://mesh.internal/api"))).IsAllowed);
        Assert.True((await meshGuard.ValidateAsync(new Uri("https://mesh.internal/api"))).IsAllowed);
    }

    [Fact]
    public async Task SsrfGuard_DualRecordDnsWithOneBlockedIp_FailsClosed()
    {
        var resolver = new StubDnsResolver(
            IPAddress.Parse("93.184.216.34"),
            IPAddress.Parse("::ffff:169.254.169.254"));
        var guard = new SsrfOutboundGuard(["dual.example.com"], resolver);

        var result = await guard.ValidateAsync(new Uri("https://dual.example.com/"));

        Assert.False(result.IsAllowed);
        Assert.Equal(SsrfRejectionReason.Ipv4MappedBlockedAddress, result.Reason);
    }

    [Fact]
    public async Task SsrfGuard_EmptyOrThrowingDns_FailsClosed()
    {
        var emptyGuard = new SsrfOutboundGuard(["api.example.com"], new StubDnsResolver());
        var emptyResult = await emptyGuard.ValidateAsync(new Uri("https://api.example.com/"));
        Assert.False(emptyResult.IsAllowed);
        Assert.Equal(SsrfRejectionReason.EmptyDnsResult, emptyResult.Reason);

        var throwingGuard = new SsrfOutboundGuard(
            ["api.example.com"],
            new StubDnsResolver(_ => Task.FromException<IPAddress[]>(new InvalidOperationException("NXDOMAIN"))));
        var throwingResult = await throwingGuard.ValidateAsync(new Uri("https://api.example.com/"));
        Assert.False(throwingResult.IsAllowed);
        Assert.Equal(SsrfRejectionReason.DnsResolutionFailed, throwingResult.Reason);
    }

    [Fact]
    public async Task SsrfGuard_Redirects_RevalidatedPerHopEnforceCapAndStripCrossOriginSecrets()
    {
        var resolver = new StubDnsResolver(host => host switch
        {
            "a.example.com" => Task.FromResult(new[] { IPAddress.Parse("93.184.216.34") }),
            "b.example.com" => Task.FromResult(new[] { IPAddress.Parse("93.184.216.35") }),
            "evil.example.com" => Task.FromResult(new[] { IPAddress.Parse("169.254.169.254") }),
            _ => Task.FromResult(Array.Empty<IPAddress>()),
        });
        var guard = new SsrfOutboundGuard(["a.example.com", "b.example.com", "evil.example.com"], resolver, maxRedirects: 3);

        var origin = new Uri("https://a.example.com/start");

        var sameOrigin = await guard.ValidateRedirectAsync(origin, new Uri("/next", UriKind.Relative), redirectHop: 1);
        Assert.True(sameOrigin.IsAllowed);
        Assert.False(sameOrigin.StripSecretHeaders);

        var crossOrigin = await guard.ValidateRedirectAsync(origin, new Uri("https://b.example.com/target"), redirectHop: 2);
        Assert.True(crossOrigin.IsAllowed);
        Assert.True(crossOrigin.StripSecretHeaders);

        var ssrfHop = await guard.ValidateRedirectAsync(origin, new Uri("https://evil.example.com/meta"), redirectHop: 1);
        Assert.False(ssrfHop.IsAllowed);
        Assert.Equal(SsrfRejectionReason.LinkLocalMetadataAddress, ssrfHop.Reason);

        var tooMany = await guard.ValidateRedirectAsync(origin, new Uri("https://a.example.com/loop"), redirectHop: 4);
        Assert.False(tooMany.IsAllowed);
        Assert.Equal(SsrfRejectionReason.TooManyRedirects, tooMany.Reason);
    }

    [Fact]
    public async Task SsrfGuard_EnforcesPortAndHttpsAllowlistConstraints()
    {
        var guard = new SsrfOutboundGuard(
            [new SsrfAllowlistEntry("api.example.com", port: 8443, requireHttps: true)],
            new StubDnsResolver(IPAddress.Parse("93.184.216.34")));

        Assert.True((await guard.ValidateAsync(new Uri("https://api.example.com:8443/ok"))).IsAllowed);
        Assert.False((await guard.ValidateAsync(new Uri("http://api.example.com:8443/bad-scheme"))).IsAllowed);
        Assert.False((await guard.ValidateAsync(new Uri("https://api.example.com:443/bad-port"))).IsAllowed);
    }

    // -------------------------------------------------------------------------
    // 3. HandlerCapabilityManifest (Astra B07)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("pr.merged")]
    [InlineData("pr.opened")]
    [InlineData("proof_of_work.verified")]
    [InlineData("thread.migrated")]
    [InlineData("sandbox.deleted")]
    [InlineData("policy.updated")]
    [InlineData("custom.")]
    [InlineData("custom..bad")]
    [InlineData("CUSTOM.upper")]
    [InlineData("custom.bad/slash")]
    [InlineData("custom.bad space")]
    public void HandlerManifest_DeniesNonCustomAndMalformedEventEmissions(string eventType)
    {
        var manifest = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.EmitCustomEvent]);

        var result = manifest.EvaluateEmitEvent(eventType);

        Assert.False(result.IsAllowed);
    }

    [Fact]
    public void HandlerManifest_AllowsCustomEventOnlyWhenCapabilityGranted()
    {
        var withCap = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.EmitCustomEvent]);
        var withoutCap = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.CommentPr]);

        Assert.True(withCap.EvaluateEmitEvent("custom.ci.summary").IsAllowed);
        Assert.False(withoutCap.EvaluateEmitEvent("custom.ci.summary").IsAllowed);
    }

    [Fact]
    public void HandlerManifest_BotAuthoredActivation_AutoEnablesOnlyForSubset()
    {
        ImmutableHashSet<HandlerCapability> authoringGrant =
        [
            HandlerCapability.EmitCustomEvent,
            HandlerCapability.CommentPr,
        ];

        var subset = new HandlerCapabilityManifest("h1", "2", [HandlerCapability.CommentPr]);
        var subsetDecision = HandlerCapabilityManifest.EvaluateActivation(subset, authoringGrant, HandlerProposalOrigin.BotAuthored);
        Assert.Equal(HandlerActivationStatus.AutoEnabled, subsetDecision.Status);
        Assert.Empty(subsetDecision.AddedCapabilities);

        var expanded = new HandlerCapabilityManifest(
            "h1",
            "3",
            [HandlerCapability.CommentPr, HandlerCapability.HttpFetch, HandlerCapability.RequestMerge]);
        var expandedDecision = HandlerCapabilityManifest.EvaluateActivation(expanded, authoringGrant, HandlerProposalOrigin.BotAuthored);
        Assert.Equal(HandlerActivationStatus.RequiresOwnerApproval, expandedDecision.Status);
        Assert.Equal(
            [HandlerCapability.RequestMerge, HandlerCapability.HttpFetch],
            expandedDecision.AddedCapabilities.OrderBy(c => c).ToArray());
    }

    [Fact]
    public void HandlerManifest_MergeOperation_IsRequestMergeOnlyNeverDirectCredential()
    {
        var manifest = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.RequestMerge]);

        var result = manifest.EvaluateOperation("github.mergePr");

        Assert.True(result.IsAllowed);
        Assert.Equal(HandlerCapability.RequestMerge, result.RequiredCapability);
        Assert.False(result.IsDirectMergeCredential);
        Assert.True(result.RequiresDeterministicMergeService);
        Assert.False(manifest.CanGrantDirectMergeCredential());

        var denied = new HandlerCapabilityManifest("h1", "2", [HandlerCapability.CommentPr])
            .EvaluateOperation("github.mergePr");
        Assert.False(denied.IsAllowed);
    }

    [Theory]
    [InlineData(PolicyProposalKind.Policy)]
    [InlineData(PolicyProposalKind.Handler)]
    [InlineData(PolicyProposalKind.Skill)]
    [InlineData(PolicyProposalKind.Specialist)]
    public void HandlerManifest_RepositoryProposedChanges_StayInactiveUntilApproved(PolicyProposalKind kind)
    {
        var proposalDecision = HandlerCapabilityManifest.EvaluateProposal(kind, HandlerProposalOrigin.RepositoryProposed);
        Assert.Equal(HandlerActivationStatus.InactiveUntilApproved, proposalDecision.Status);

        var handlerManifest = new HandlerCapabilityManifest("repo-handler", "1", [HandlerCapability.CommentPr]);
        var activationDecision = HandlerCapabilityManifest.EvaluateActivation(
            handlerManifest,
            [HandlerCapability.CommentPr],
            HandlerProposalOrigin.RepositoryProposed);
        Assert.Equal(HandlerActivationStatus.InactiveUntilApproved, activationDecision.Status);
    }

    [Fact]
    public void HandlerManifest_Digest_IsDeterministicAcrossCapabilityOrder()
    {
        var a = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.CommentPr, HandlerCapability.AskUser]);
        var b = new HandlerCapabilityManifest("h1", "1", [HandlerCapability.AskUser, HandlerCapability.CommentPr]);

        Assert.Equal(a.Digest, b.Digest);
    }

    // -------------------------------------------------------------------------
    // 4. PeerCredentialTierGuard (Astra B06)
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(CredentialKind.VaultMasterKey)]
    [InlineData(CredentialKind.GitHubAppPrivateKey)]
    [InlineData(CredentialKind.Agent37WorkspaceKey)]
    [InlineData(CredentialKind.NetBirdAdminKey)]
    public void PeerTierGuard_DeniesAdminKeysToSandboxAndWorker_AllowsTrustedAdmin(CredentialKind credential)
    {
        Assert.True(PeerCredentialTierGuard.Evaluate(PeerCapabilityTier.TrustedAdmin, credential).IsAllowed);
        Assert.False(PeerCredentialTierGuard.Evaluate(PeerCapabilityTier.Worker, credential).IsAllowed);
        Assert.False(PeerCredentialTierGuard.Evaluate(PeerCapabilityTier.Sandbox, credential).IsAllowed);
    }

    [Fact]
    public void PeerTierGuard_WorkerMayHoldAssignedProjectProviderGrant()
    {
        Assert.True(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Worker,
            CredentialKind.AssignedProjectProviderGrant).IsAllowed);

        Assert.False(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.AssignedProjectProviderGrant).IsAllowed);
    }

    [Fact]
    public void PeerTierGuard_Sandbox_AllowsOnlyScopedShortLivedExecutionGrant()
    {
        var allowed = PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.ShortLivedExecutionGrant,
            projectId: "proj-1",
            providerInstanceId: "prov-1",
            runId: "run-1",
            requestedTtl: TimeSpan.FromHours(1));
        Assert.True(allowed.IsAllowed);

        // Missing scope fields denied
        Assert.False(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.ShortLivedExecutionGrant).IsAllowed);
        Assert.False(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.ShortLivedExecutionGrant,
            projectId: "proj-1",
            providerInstanceId: " ",
            runId: "run-1").IsAllowed);

        // TTL bounds enforced
        Assert.False(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.ShortLivedExecutionGrant,
            projectId: "proj-1",
            providerInstanceId: "prov-1",
            runId: "run-1",
            requestedTtl: TimeSpan.FromHours(13)).IsAllowed);
        Assert.False(PeerCredentialTierGuard.Evaluate(
            PeerCapabilityTier.Sandbox,
            CredentialKind.ShortLivedExecutionGrant,
            projectId: "proj-1",
            providerInstanceId: "prov-1",
            runId: "run-1",
            requestedTtl: TimeSpan.Zero).IsAllowed);
    }

    // -------------------------------------------------------------------------
    // 5. TrustGroupPlacementRule (D8 / Astra B06)
    // -------------------------------------------------------------------------

    [Fact]
    public void TrustGroupPlacement_BlocksPublicAndPrivateWithoutUidIsolation()
    {
        var publicProj = new ProjectPlacementDescriptor("oss-lib", IsPublicRepo: true, TrustGroup: null, GuestSupportsUidIsolation: false);
        var privateProj = new ProjectPlacementDescriptor("core-app", IsPublicRepo: false, TrustGroup: null, GuestSupportsUidIsolation: false);

        Assert.False(TrustGroupPlacementRule.Evaluate(publicProj, privateProj).IsAllowed);
        Assert.False(TrustGroupPlacementRule.Evaluate(privateProj, publicProj).IsAllowed);
    }

    [Fact]
    public void TrustGroupPlacement_BlocksPublicAndPrivateWithDifferentTrustGroups()
    {
        var publicProj = new ProjectPlacementDescriptor("oss-lib", IsPublicRepo: true, TrustGroup: "public", GuestSupportsUidIsolation: false);
        var privateProj = new ProjectPlacementDescriptor("core-app", IsPublicRepo: false, TrustGroup: "sensitive", GuestSupportsUidIsolation: false);

        Assert.False(TrustGroupPlacementRule.Evaluate(publicProj, privateProj).IsAllowed);
    }

    [Fact]
    public void TrustGroupPlacement_AllowsPublicAndPrivateWhenExplicitTrustGroupMatches()
    {
        var publicProj = new ProjectPlacementDescriptor("oss-lib", IsPublicRepo: true, TrustGroup: "Team-A", GuestSupportsUidIsolation: false);
        var privateProj = new ProjectPlacementDescriptor("core-app", IsPublicRepo: false, TrustGroup: " team-a ", GuestSupportsUidIsolation: false);

        Assert.True(TrustGroupPlacementRule.Evaluate(publicProj, privateProj).IsAllowed);
    }

    [Fact]
    public void TrustGroupPlacement_AllowsMixedWhenGuestSupportsUidIsolation()
    {
        var publicProj = new ProjectPlacementDescriptor("oss-lib", IsPublicRepo: true, TrustGroup: null, GuestSupportsUidIsolation: true);
        var privateProj = new ProjectPlacementDescriptor("core-app", IsPublicRepo: false, TrustGroup: null, GuestSupportsUidIsolation: true);

        Assert.True(TrustGroupPlacementRule.Evaluate(publicProj, privateProj).IsAllowed);
    }

    [Fact]
    public void TrustGroupPlacement_FailsClosedIfEitherProjectLacksUidIsolation()
    {
        var isolated = new ProjectPlacementDescriptor("oss-lib", IsPublicRepo: true, TrustGroup: null, GuestSupportsUidIsolation: true);
        var nonIsolated = new ProjectPlacementDescriptor("core-app", IsPublicRepo: false, TrustGroup: null, GuestSupportsUidIsolation: false);

        Assert.False(TrustGroupPlacementRule.Evaluate(isolated, nonIsolated).IsAllowed);
    }

    [Fact]
    public void TrustGroupPlacement_AllowsSameVisibilityWithoutUidIsolation()
    {
        var pubA = new ProjectPlacementDescriptor("oss-a", IsPublicRepo: true, TrustGroup: null, GuestSupportsUidIsolation: false);
        var pubB = new ProjectPlacementDescriptor("oss-b", IsPublicRepo: true, TrustGroup: null, GuestSupportsUidIsolation: false);
        var privA = new ProjectPlacementDescriptor("priv-a", IsPublicRepo: false, TrustGroup: null, GuestSupportsUidIsolation: false);
        var privB = new ProjectPlacementDescriptor("priv-b", IsPublicRepo: false, TrustGroup: null, GuestSupportsUidIsolation: false);

        Assert.True(TrustGroupPlacementRule.Evaluate(pubA, pubB).IsAllowed);
        Assert.True(TrustGroupPlacementRule.Evaluate(privA, privB).IsAllowed);
    }
    // -------------------------------------------------------------------------
    // R-REAUDITLAST H1: qualified or re-cased privileged capabilities keep their step-up and deny rules
    // -------------------------------------------------------------------------

    private static (NoePolicyEngine Engine, FakeTimeProvider Clock) CreatePolicyEngine()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var engine = new NoePolicyEngine(
            new GitTrustedPolicySource(new InMemoryProjectRepositoryLocator()),
            new InMemoryAdminPolicyStore(),
            new InMemoryHandlerManifestStore(),
            new InMemoryRoundPolicyContextStore(),
            new InMemoryPeerTrustResolver(),
            new InMemoryGrantGenerationProvider(),
            new StubDnsResolver(IPAddress.Parse("93.184.216.34")),
            clock);
        return (engine, clock);
    }

    public static TheoryData<string, string?> DisguisedStepUpCapabilities => new()
    {
        { "secret.reveal", "db_password" },
        { "Secret.Reveal", null },
        { "SECRET.REVEAL", "db_password" },
        { " secret.reveal ", null },
        { "secret.reveal:db_password", null },
        { "Peer.Revoke", "peer-1" },
        { "authority.Transfer", null },
        { "Ledger.Resolve", "entry-9" },
    };

    [Theory]
    [MemberData(nameof(DisguisedStepUpCapabilities))]
    public async Task RReauditLastH1_QualifiedOrReCasedStepUpCapabilities_StillRequireStepUp(string name, string? qualifier)
    {
        var (engine, clock) = CreatePolicyEngine();
        var capability = new Capability(name, qualifier);
        var workspace = WorkspaceId.New();
        var resource = new ResourceRef("workspace", "ws-1", WorkspaceId: workspace);
        var owner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(), WorkspaceId: workspace);

        var noStepUp = await engine.AuthorizeAsync(owner, capability, resource, CancellationToken.None);
        Assert.False(noStepUp.Allowed);
        Assert.True(noStepUp.RequiresStepUp);
        Assert.True((await engine.AuthorizeAsync(owner with { StepUpVerifiedAt = clock.GetUtcNow() }, capability, resource,
            CancellationToken.None)).Allowed);

        var trustedAdminPeer = new Principal(PrincipalKind.Peer, PeerId: PeerId.New(), PeerTrustLevel: PeerTrustLevel.TrustedAdmin);
        var peer = await engine.AuthorizeAsync(trustedAdminPeer, capability, resource, CancellationToken.None);
        Assert.False(peer.Allowed);
        Assert.True(peer.RequiresStepUp);

        var system = await engine.AuthorizeAsync(new Principal(PrincipalKind.System), capability, resource, CancellationToken.None);
        Assert.False(system.Allowed);
        Assert.True(system.RequiresStepUp);

        var specialist = new Principal(PrincipalKind.Specialist, RunId: RunId.New(), SpecialistRole: "reviewer");
        Assert.False((await engine.AuthorizeAsync(specialist, capability, resource, CancellationToken.None)).Allowed);
    }

    [Theory]
    [InlineData("Secret.Read", null)]
    [InlineData("VAULT.list", null)]
    [InlineData("Credential.Vault_Key", null)]
    [InlineData("credential.github_app_key", "repo")]
    public async Task RReauditLastH1_ReCasedOrQualifiedSecretCapabilities_StayDeniedToViewersAndSandboxes(string name, string? qualifier)
    {
        var (engine, _) = CreatePolicyEngine();
        var capability = new Capability(name, qualifier);
        var workspace = WorkspaceId.New();
        var resource = new ResourceRef("secret", "s", WorkspaceId: workspace);

        var viewer = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Viewer, SessionId.New(), WorkspaceId: workspace);
        Assert.False((await engine.AuthorizeAsync(viewer, capability, resource, CancellationToken.None)).Allowed);
        var collaborator = viewer with { WorkspaceRole = WorkspaceRole.Collaborator };
        Assert.False((await engine.AuthorizeAsync(collaborator, capability, resource, CancellationToken.None)).Allowed);
        var sandbox = new Principal(PrincipalKind.Peer, PeerId: PeerId.New(), PeerTrustLevel: PeerTrustLevel.Sandbox, RunId: RunId.New());
        Assert.False((await engine.AuthorizeAsync(sandbox, capability, resource, CancellationToken.None)).Allowed);
    }
}
