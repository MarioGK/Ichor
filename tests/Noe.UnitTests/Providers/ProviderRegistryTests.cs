using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Antigravity;
using Noe.Provider.OpenCode;
using Noe.Provider.Pi;
using Noe.Providers.Codex;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;
using Noe.Providers.Registry;
using NSubstitute;
using ContractsModelProfile = Noe.Contracts.Providers.ModelProfile;
using ContractsSpecialistProfileRef = Noe.Contracts.Providers.SpecialistProfileRef;

namespace Noe.UnitTests.Providers;

public sealed class ProviderRegistryTests
{
    private static INoeProviderAdapter CreateAdapter(
        string instanceId,
        HarnessParity parity,
        string version,
        ProviderCapabilities capabilities,
        ProbeStatus probeStatus = ProbeStatus.Ready)
    {
        var generation = new ProviderGeneration(parity, version);
        var id = new ProviderInstanceId(instanceId);
        var adapter = Substitute.For<INoeProviderAdapter>();
        adapter.InstanceId.Returns(id);
        adapter.Generation.Returns(generation);
        adapter.Capabilities.Returns(capabilities);
        adapter.ProbeAsync(Arg.Any<CancellationToken>()).Returns(
            new ProbeResult(id, probeStatus, generation, capabilities, DateTimeOffset.UtcNow, []));
        return adapter;
    }

    [Fact]
    public void Register_RejectsDuplicateInstanceId()
    {
        var registry = new ProviderCapabilityRegistry(new FakeTimeProvider());
        var first = CreateAdapter("ds-1", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.Streaming);
        var duplicate = CreateAdapter("ds-1", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.ToolCalls);

        Assert.True(registry.Register(first).IsSuccess);
        var result = registry.Register(duplicate);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, result.Error!.Code);
        Assert.Single(registry.List());
    }

    [Fact]
    public async Task ParityMatrix_CoversAllSevenEntries_WithOpenCodeV1AndV2Distinct()
    {
        var registry = new ProviderCapabilityRegistry(new FakeTimeProvider());
        Assert.True(registry.Register(CreateAdapter("direct-1", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.Streaming | ProviderCapabilities.CacheTelemetry)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("oc-v1", HarnessParity.OpenCodeV1, "1.4.2", ProviderCapabilities.Streaming | ProviderCapabilities.Fork)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("oc-v2", HarnessParity.OpenCodeV2, "2.3.1", ProviderCapabilities.Streaming | ProviderCapabilities.NativeAsyncCompaction)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("codex-1", HarnessParity.Codex, "0.42.0", ProviderCapabilities.Streaming | ProviderCapabilities.Steer)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("claude-1", HarnessParity.ClaudeCode, "2.0.5", ProviderCapabilities.Streaming | ProviderCapabilities.PreparedCompaction)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("agy-1", HarnessParity.Antigravity, "1.5.0", ProviderCapabilities.Streaming | ProviderCapabilities.Elicitation)).IsSuccess);
        Assert.True(registry.Register(CreateAdapter("pi-1", HarnessParity.Pi, "1.3.0", ProviderCapabilities.Streaming | ProviderCapabilities.Fork, ProbeStatus.Degraded)).IsSuccess);

        var probes = await registry.ProbeAllAsync(CancellationToken.None);
        Assert.Equal(7, probes.Count);

        var byParity = registry.ListParityGenerations();
        Assert.Equal(7, byParity.Count);
        Assert.Equal(ProviderGeneration.ParityEntries.Order(), byParity.Keys.Order());
        Assert.Equal("oc-v1", byParity[HarnessParity.OpenCodeV1].Single().InstanceId.Value);
        Assert.Equal("oc-v2", byParity[HarnessParity.OpenCodeV2].Single().InstanceId.Value);
        Assert.NotEqual(byParity[HarnessParity.OpenCodeV1].Single().InstanceId, byParity[HarnessParity.OpenCodeV2].Single().InstanceId);

        var matrix = registry.GetParityMatrix();
        Assert.Equal(7, matrix.Count);
        Assert.All(matrix, entry =>
        {
            Assert.True(entry.Covered);
            Assert.Equal(1, entry.RegisteredCount);
            Assert.Equal(1, entry.UsableCount);
            Assert.Single(entry.ProbeResults);
        });
    }

    [Fact]
    public void ValidateStartupReferences_RejectsUnknownProfileAndMissingInstance()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero));
        var asOf = DateOnly.FromDateTime(clock.GetUtcNow().UtcDateTime);
        var modelProfiles = ModelProfileRegistry.CreateBuiltIn(
            EndpointWireCatalog.CreateDefault(),
            VersionedPricingCatalog.CreateDefault(),
            asOf);

        var registry = new ProviderCapabilityRegistry(clock);
        Assert.True(registry.Register(CreateAdapter("deepseek-direct", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.Streaming)).IsSuccess);

        var badSpecialists = new Dictionary<string, string>
        {
            ["Coding"] = BuiltInModelProfiles.FlashCode,
            ["Legacy"] = "standard", // Astra L06: must fail closed!
        };
        var badBindings = new Dictionary<string, ProviderInstanceId>
        {
            [BuiltInModelProfiles.FlashCode] = new("deepseek-direct"),
            [BuiltInModelProfiles.FlashDefault] = new("unregistered-vertex"),
        };

        var report = registry.ValidateStartupReferences(modelProfiles, badSpecialists, badBindings, strictInstances: true);
        Assert.False(report.IsValid);
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.UnknownProfile && i.Reference == "Legacy");
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.UnknownProvider && i.Reference == BuiltInModelProfiles.FlashDefault);

        // Non-strict mode skips unregistered instance bindings
        var nonStrictReport = registry.ValidateStartupReferences(modelProfiles, new Dictionary<string, string> { ["Coding"] = BuiltInModelProfiles.FlashCode }, badBindings, strictInstances: false);
        Assert.True(nonStrictReport.IsValid);

        // Valid strict startup validation passes
        var okReport = registry.ValidateStartupReferences(
            modelProfiles,
            new Dictionary<string, string> { ["Coding"] = BuiltInModelProfiles.FlashCode, ["PM"] = BuiltInModelProfiles.FlashDefault },
            new Dictionary<string, ProviderInstanceId> { [BuiltInModelProfiles.FlashCode] = new("deepseek-direct") },
            strictInstances: true);
        Assert.True(okReport.IsValid);
    }

    [Fact]
    public void ValidateReferences_ChecksProviderProfileVersionAndCapabilities()
    {
        var registry = new ProviderCapabilityRegistry(new FakeTimeProvider());
        Assert.True(registry.Register(CreateAdapter("ds-1", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.Streaming | ProviderCapabilities.ToolCalls)).IsSuccess);

        var profiles = new[]
        {
            new ContractsModelProfile("flash-code", 1, new("ds-1"), "deepseek-flash", ModelTier.Flash, 128_000, 16_384, "medium", ProviderCapabilities.Streaming),
            new ContractsModelProfile("missing-prov", 1, new("ghost"), "model-x", ModelTier.Flash, null, null, null, ProviderCapabilities.None),
            new ContractsModelProfile("needs-fork", 1, new("ds-1"), "deepseek-flash", ModelTier.Flash, null, null, null, ProviderCapabilities.Fork),
        };
        var specialists = new[]
        {
            new ContractsSpecialistProfileRef("Coding", new("flash-code", 1), ProviderCapabilities.ToolCalls),
            new ContractsSpecialistProfileRef("Legacy", new("standard", 1), ProviderCapabilities.None),
            new ContractsSpecialistProfileRef("WrongVer", new("flash-code", 99), ProviderCapabilities.None),
            new ContractsSpecialistProfileRef("NeedsPrep", new("flash-code", 1), ProviderCapabilities.PreparedCompaction),
        };

        var report = registry.ValidateReferences(profiles, specialists);
        Assert.False(report.IsValid);
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.UnknownProvider && i.Reference == "missing-prov");
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.MissingCapability && i.Reference == "needs-fork");
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.UnknownProfile && i.Reference == "Legacy");
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.ProfileVersionMismatch && i.Reference == "WrongVer");
        Assert.Contains(report.Issues, i => i.Kind == ReferenceIssueKind.MissingCapability && i.Reference == "NeedsPrep");

        var validReport = registry.ValidateReferences([profiles[0]], [specialists[0]]);
        Assert.True(validReport.IsValid);
    }

    [Fact]
    public void AddNoeProviders_RegistersRegistryCatalogsAndDirectApiAdapter()
    {
        var services = new ServiceCollection();
        services.AddSingleton<IApiKeyProvider>(new StaticApiKeyProvider("sk-di-test"));
        services.AddNoeProviders(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("di-direct"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
            },
            effectiveDate: new DateOnly(2026, 12, 18));

        using var provider = services.BuildServiceProvider();
        Assert.NotNull(provider.GetRequiredService<IProviderCapabilityRegistry>());
        Assert.Same(
            provider.GetRequiredService<IProviderCapabilityRegistry>(),
            provider.GetRequiredService<ProviderCapabilityRegistry>());
        Assert.NotNull(provider.GetRequiredService<ModelProfileRegistry>());
        Assert.NotNull(provider.GetRequiredService<EndpointWireCatalog>());
        Assert.NotNull(provider.GetRequiredService<VersionedPricingCatalog>());
        var adapter = provider.GetRequiredService<DirectApiProviderAdapter>();
        Assert.Equal("di-direct", adapter.InstanceId.Value);
        Assert.Same(adapter, provider.GetRequiredKeyedService<INoeProviderAdapter>("direct-api"));
        Assert.Contains(provider.GetServices<INoeProviderAdapter>(), a => ReferenceEquals(a, adapter));
    }

    [Fact]
    public async Task RecordProbe_AndProbeAllAsync_RejectSilentParityFlip()
    {
        var registry = new ProviderCapabilityRegistry(new FakeTimeProvider());
        var flippingAdapter = CreateAdapter("oc-v1", HarnessParity.OpenCodeV1, "1.4.2", ProviderCapabilities.Streaming);
        Assert.True(registry.Register(flippingAdapter).IsSuccess);

        var flippedProbe = new ProbeResult(
            new ProviderInstanceId("oc-v1"),
            ProbeStatus.Ready,
            new ProviderGeneration(HarnessParity.OpenCodeV2, "2.0.0"),
            ProviderCapabilities.Streaming,
            DateTimeOffset.UtcNow,
            []);
        var directRecord = registry.RecordProbe(flippedProbe);
        Assert.False(directRecord.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, directRecord.Error!.Code);
        Assert.Equal(HarnessParity.OpenCodeV1, registry.List().Single().Generation.Parity);

        // ProbeAllAsync must also fail closed when an adapter returns a flipped parity
        flippingAdapter.ProbeAsync(Arg.Any<CancellationToken>()).Returns(flippedProbe);
        var probes = await registry.ProbeAllAsync(CancellationToken.None);
        var recordedProbe = Assert.Single(probes);
        Assert.Equal(ProbeStatus.NotThisProvider, recordedProbe.Status);
        Assert.False(recordedProbe.IsUsable);
        Assert.Equal(HarnessParity.OpenCodeV1, registry.List().Single().Generation.Parity);
        Assert.Equal(ProviderCapabilities.None, registry.List().Single().Capabilities);
    }

    [Fact]
    public void ValidateStartupReferences_SplitsUnknownProfileAndUnknownProviderBindingChecks()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero));
        var asOf = DateOnly.FromDateTime(clock.GetUtcNow().UtcDateTime);
        var modelProfiles = ModelProfileRegistry.CreateBuiltIn(
            EndpointWireCatalog.CreateDefault(),
            VersionedPricingCatalog.CreateDefault(),
            asOf);

        var registry = new ProviderCapabilityRegistry(clock);
        Assert.True(registry.Register(CreateAdapter("deepseek-direct", HarnessParity.DirectApi, "2026-12", ProviderCapabilities.Streaming)).IsSuccess);

        // Unknown profile bound to a REGISTERED instance must still fail with UnknownProfile
        var unknownProfileRegisteredInstance = new Dictionary<string, ProviderInstanceId>
        {
            ["ghost-profile"] = new("deepseek-direct"),
        };
        var report1 = registry.ValidateStartupReferences(modelProfiles, new Dictionary<string, string>(), unknownProfileRegisteredInstance, strictInstances: true);
        Assert.False(report1.IsValid);
        var issue1 = Assert.Single(report1.Issues);
        Assert.Equal(ReferenceIssueKind.UnknownProfile, issue1.Kind);
        Assert.Equal("ghost-profile", issue1.Reference);

        // Unknown profile bound to an UNREGISTERED instance reports BOTH UnknownProfile and UnknownProvider
        var bothBad = new Dictionary<string, ProviderInstanceId>
        {
            ["ghost-profile"] = new("ghost-provider"),
        };
        var report2 = registry.ValidateStartupReferences(modelProfiles, new Dictionary<string, string>(), bothBad, strictInstances: true);
        Assert.False(report2.IsValid);
        Assert.Contains(report2.Issues, i => i.Kind == ReferenceIssueKind.UnknownProfile && i.Reference == "ghost-profile");
        Assert.Contains(report2.Issues, i => i.Kind == ReferenceIssueKind.UnknownProvider && i.Reference == "ghost-profile");
    }

    [Theory]
    [InlineData("direct,codex,pi")]
    [InlineData("direct,pi,codex")]
    [InlineData("codex,direct,pi")]
    [InlineData("codex,pi,direct")]
    [InlineData("pi,direct,codex")]
    [InlineData("pi,codex,direct")]
    public async Task MultiAdapterDi_DirectApiCodexAndPi_YieldThreeDistinctAdaptersRegardlessOfRegistrationOrder(string order)
    {
        var services = new ServiceCollection();
        services.AddSingleton<IApiKeyProvider>(new StaticApiKeyProvider("sk-di-multi"));

        foreach (var entry in order.Split(','))
        {
            switch (entry)
            {
                case "direct":
                    services.AddNoeProviders(
                        new DirectApiOptions
                        {
                            InstanceId = new ProviderInstanceId("di-direct"),
                            BaseAddress = new Uri("https://api.deepseek.com"),
                            EndpointKey = "deepseek",
                            DefaultModel = KnownModels.DeepSeekFlash.Id,
                        },
                        effectiveDate: new DateOnly(2026, 12, 18));
                    break;
                case "codex":
                    services.AddNoeCodexProvider();
                    break;
                case "pi":
                    services.AddNoePiProvider();
                    break;
                default:
                    throw new InvalidOperationException($"Unknown registration entry '{entry}'.");
            }
        }

        await using var provider = services.BuildServiceProvider();
        var adapters = provider.GetServices<INoeProviderAdapter>().ToList();

        Assert.Equal(3, adapters.Count);
        Assert.Equal(3, adapters.Distinct(ReferenceEqualityComparer.Instance).Count());

        var direct = Assert.Single(adapters.OfType<DirectApiProviderAdapter>());
        var codex = Assert.Single(adapters.OfType<CodexProviderAdapter>());
        var pi = Assert.Single(adapters.OfType<PiProviderAdapter>());

        Assert.Same(direct, provider.GetRequiredKeyedService<INoeProviderAdapter>("direct-api"));
        Assert.Same(codex, provider.GetRequiredKeyedService<INoeProviderAdapter>(CodexServiceCollectionExtensions.ProviderKey));
        Assert.Same(pi, provider.GetRequiredKeyedService<INoeProviderAdapter>(NoePiProviderServiceCollectionExtensions.ProviderKey));
    }

    [Theory]
    [InlineData("antigravity,direct,codex,pi")]
    [InlineData("direct,antigravity,codex,pi")]
    [InlineData("direct,codex,pi,antigravity")]
    [InlineData("codex,pi,direct,antigravity,antigravity")]
    public async Task MultiAdapterDi_DirectApiCodexPiAntigravityAndOpenCode_CoexistCleanlyRegardlessOfOrder(string order)
    {
        var services = new ServiceCollection();
        services.AddSingleton<IApiKeyProvider>(new StaticApiKeyProvider("sk-di-all"));

        foreach (var entry in order.Split(','))
        {
            switch (entry)
            {
                case "antigravity":
                    services.AddNoeAntigravityProvider();
                    break;
                case "direct":
                    services.AddNoeProviders(
                        new DirectApiOptions
                        {
                            InstanceId = new ProviderInstanceId("di-direct-all"),
                            BaseAddress = new Uri("https://api.deepseek.com"),
                            EndpointKey = "deepseek",
                            DefaultModel = KnownModels.DeepSeekFlash.Id,
                        },
                        effectiveDate: new DateOnly(2026, 12, 18));
                    break;
                case "codex":
                    services.AddNoeCodexProvider();
                    break;
                case "pi":
                    services.AddNoePiProvider();
                    break;
                default:
                    throw new InvalidOperationException($"Unknown registration entry '{entry}'.");
            }
        }

        services.AddNoeOpenCodeProvider();

        await using var provider = services.BuildServiceProvider();

        var direct = provider.GetRequiredKeyedService<INoeProviderAdapter>("direct-api");
        var codex = provider.GetRequiredKeyedService<INoeProviderAdapter>(CodexServiceCollectionExtensions.ProviderKey);
        var pi = provider.GetRequiredKeyedService<INoeProviderAdapter>(NoePiProviderServiceCollectionExtensions.ProviderKey);
        var antigravity = provider.GetRequiredKeyedService<INoeProviderAdapter>(NoeAntigravityProviderServiceCollectionExtensions.ServiceKey);
        var openCodeFactory = provider.GetRequiredKeyedService<OpenCodeProviderFactory>(NoeOpenCodeProviderServiceCollectionExtensions.ProviderKey);

        Assert.IsType<DirectApiProviderAdapter>(direct);
        Assert.IsType<CodexProviderAdapter>(codex);
        Assert.IsType<PiProviderAdapter>(pi);
        Assert.IsType<AntigravityProviderAdapter>(antigravity);
        Assert.Same(provider.GetRequiredService<OpenCodeProviderFactory>(), openCodeFactory);

        var allAdapters = provider.GetServices<INoeProviderAdapter>().ToList();
        Assert.Equal(4, allAdapters.Count);
        Assert.Equal(4, allAdapters.Distinct(ReferenceEqualityComparer.Instance).Count());
        Assert.Contains(allAdapters, a => ReferenceEquals(a, direct));
        Assert.Contains(allAdapters, a => ReferenceEquals(a, codex));
        Assert.Contains(allAdapters, a => ReferenceEquals(a, pi));
        Assert.Single(allAdapters.OfType<AntigravityProviderAdapter>());
        Assert.Contains(allAdapters, a => ReferenceEquals(a, antigravity));
    }
}
