using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using NSubstitute;

namespace Noe.CodeAlta.Bridge.Tests;

public sealed class TeamRuntimePoolTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-team-runtime-");
    private readonly INoeTeamSubscriptionService _service = Substitute.For<INoeTeamSubscriptionService>();
    private readonly WorkspaceId _a = new("team-a");
    private readonly WorkspaceId _b = new("team-b");

    private CodeAltaTeamRuntimePool Pool() => new(new()
    {
        DataDir = _directory.FullName, ReadsUserHome = true, EnableCodexCliPlugin = true,
        EnvironmentLookup = _ => throw new InvalidOperationException("Unexpected global setting"),
        ConfigureModelProviders = _ => throw new InvalidOperationException("Unexpected global registration")
    }, _service);

    private void Configure(WorkspaceId team, params ResolvedTeamProviderConfig[] providers) =>
        _service.ResolveTeamProvidersAsync(team, Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<ResolvedTeamProviderConfig>>(providers));

    private static ResolvedTeamProviderConfig Api(WorkspaceId team, string model, string secret) =>
        new("one", team, "api", "openai-responses", TeamSubscriptionKind.ApiKey, secret, null, model, [model]);

    [Fact]
    public async Task HostsAndModelVisibilityAreTeamLocalAndNeverUseGlobalSettings()
    {
        Configure(_a, Api(_a, "gpt-realtime", "team-a-key-sentinel"));
        Configure(_b, Api(_b, "gpt-5", "team-b-key-sentinel"));
        await using var pool = Pool();
        using var a = await pool.GetHostAsync(_a);
        using var b = await pool.GetHostAsync(_b);
        Assert.NotSame(a.Host, b.Host);
        Assert.Equal(Path.Combine(_directory.FullName, "codealta", "teams", "team-a"), a.Host.CatalogOptions.GlobalRoot);
        Assert.Equal(a.Host.CatalogOptions.GlobalRoot, a.Host.CatalogOptions.StateRoot);
        Assert.NotEqual(a.Host.CatalogOptions.StateRoot, b.Host.CatalogOptions.StateRoot);
        var api = Assert.Single(a.Host.ModelProviderRegistry.ListProviders());
        Assert.True(api.ModelVisibility.Shows("gpt-realtime"));
        Assert.False(api.ModelVisibility.Shows("gpt-5"));
        var readyA = await pool.GetTeamReadinessAsync(_a);
        var readyB = await pool.GetTeamReadinessAsync(_b);
        Assert.Equal(["api"], readyA.ConfiguredProviders);
        Assert.True(readyA.SupportsAudioInput);
        Assert.False(readyB.SupportsAudioInput);
        Assert.Equal("gpt-realtime", readyA.DefaultModel);
        Assert.Equal("gpt-5", readyB.DefaultModel);
        foreach (var file in _directory.EnumerateFiles("*.toml", SearchOption.AllDirectories))
            Assert.DoesNotContain("-key-sentinel", await File.ReadAllTextAsync(file.FullName));
    }

    [Fact]
    public async Task ConcurrentLeasesDrainBeforeRotationAndOtherHostStaysLive()
    {
        Configure(_a, Api(_a, "gpt-5", "old-key"));
        Configure(_b);
        await using var pool = Pool();
        var first = pool.GetHostAsync(_a);
        var second = pool.GetHostAsync(_a);
        using var a = await first;
        using var other = await second;
        using var b = await pool.GetHostAsync(_b);
        Assert.Same(a.Host, other.Host);
        Configure(_a, Api(_a, "gpt-audio", "new-key"));
        var invalidation = pool.InvalidateTeamAsync(_a);
        a.Dispose();
        Assert.False(invalidation.IsCompleted);
        other.Dispose();
        await invalidation;
        using var rebuilt = await pool.GetHostAsync(_a);
        Assert.NotSame(a.Host, rebuilt.Host);
        Assert.Equal("gpt-audio", (await pool.GetTeamReadinessAsync(_a)).DefaultModel);
        using var same = await pool.GetHostAsync(_b);
        Assert.Same(b.Host, same.Host);
        Assert.Empty((await pool.GetTeamReadinessAsync(_b)).ConfiguredProviders);
    }

    [Fact]
    public async Task CliRegistrationUsesSeparateHomesAndLoginStateEvenForOpaqueIds()
    {
        var other = new WorkspaceId("../team-a");
        foreach (var team in new[] { _a, other })
            Configure(team, new("codex", team, "codex-cli", "codex-cli", TeamSubscriptionKind.CodexCli,
                    null, null, "gpt-5", ["gpt-5"]),
                new("claude", team, "claude-code", "claude-code", TeamSubscriptionKind.ClaudeCodeCli,
                    null, null, "sonnet", ["sonnet"]));
        await using var pool = Pool();
        using var a = await pool.GetHostAsync(_a);
        using var b = await pool.GetHostAsync(other);
        var root = a.Host.CatalogOptions.GlobalRoot;
        var otherRoot = b.Host.CatalogOptions.GlobalRoot;
        Assert.NotEqual(root, otherRoot);
        Assert.Equal(Path.GetDirectoryName(root), Path.GetDirectoryName(otherRoot));
        Assert.True(Directory.Exists(Path.Combine(root, "claude")));
        Assert.True(Directory.Exists(Path.Combine(otherRoot, "codex")));
        await File.WriteAllTextAsync(Path.Combine(root, "codex", "auth.json"), "{}");
        Assert.Equal("codex-cli", (await pool.GetTeamReadinessAsync(_a)).DefaultProvider);
        Assert.NotEqual("codex-cli", (await pool.GetTeamReadinessAsync(other)).DefaultProvider);
        Assert.False(File.Exists(Path.Combine(otherRoot, "codex", "auth.json")));
    }

    [Fact]
    public async Task ForeignCredentialsAndSecretReferencesAreRejectedBeforeHostCreation()
    {
        await using var pool = Pool();
        Configure(_a, Api(_b, "gpt-5", "foreign-key"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => pool.GetHostAsync(_a));
        Configure(_a, Api(_a, "gpt-5", "${env:OPENAI_API_KEY}"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => pool.GetHostAsync(_a));
        Assert.Empty(_directory.EnumerateDirectories());
        await pool.DisposeAsync();
        await Assert.ThrowsAsync<ObjectDisposedException>(() => pool.GetHostAsync(_a));
    }

    public void Dispose() => _directory.Delete(true);
}
