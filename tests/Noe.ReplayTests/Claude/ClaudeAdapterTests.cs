using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Compaction.Claude;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Claude;
using Noe.Providers.Claude.Compaction;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests.Claude;

/// <summary>
/// T04 wire tests for the Claude Code <c>stream-json</c> adapter (E06b). Every CLI interaction is replayed through a
/// scripted in-memory transport, except the process tests, which run a tiny shell stand-in for <c>claude</c> on Linux.
/// </summary>
public sealed class ClaudeAdapterTests
{
    private const string CliVersion = "2.1.352";
    private const string SessionA = "5e55a0f0-0000-4000-8000-000000000001";
    private const string SessionB = "5e55a0f0-0000-4000-8000-0000000000b2";
    private const string HostApiKey = "sk-ant-api03-HOSTKEYHOSTKEYHOSTKEYHOSTKEY0123";
    private const string HostOAuth = "sk-ant-oat01-HOSTOAUTHHOSTOAUTHHOSTOAUTH0123";
    private const string HostOpenAi = "sk-proj-HOSTOPENAIHOSTOPENAIHOSTOPENAI";
    private const string HostGitHub = "ghp_HOSTGITHUBHOSTGITHUBHOSTGITHUB01";
    private const string ExplicitApiKey = "sk-ant-api03-EXPLICITEXPLICITEXPLICIT0123456";

    private static readonly DateTimeOffset T0 = new(2026, 12, 18, 10, 0, 0, TimeSpan.Zero);
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(30);
    private static readonly ModelProfileRef Profile = new("claude-opus", 1);
    private static readonly ThreadId Thread = new("thread-claude-01");
    private static readonly OwnerEpoch Epoch = new(7);

    private static readonly string ClaudeFixtures = Path.Combine(FixtureLoader.GetFixturesRoot(), "Claude");
    private static readonly JsonNode Expected = JsonNode.Parse(File.ReadAllText(Path.Combine(ClaudeFixtures, "expected.json")))!;
    private static readonly string CompactionTitle = Expected["_meta"]!["compactionTitle"]!.GetValue<string>();

    private static readonly IReadOnlyDictionary<string, string> HostEnvironment = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["PATH"] = "/usr/local/bin:/usr/bin:/bin",
        ["HOME"] = "/home/noe",
        ["LANG"] = "C.UTF-8",
        ["ANTHROPIC_API_KEY"] = HostApiKey,
        ["CLAUDE_CODE_OAUTH_TOKEN"] = HostOAuth,
        ["OPENAI_API_KEY"] = HostOpenAi,
        ["GH_TOKEN"] = HostGitHub,
        ["AWS_SECRET_ACCESS_KEY"] = "HOSTAWSSECRETHOSTAWSSECRET",
        ["CLAUDE_CONFIG_DIR"] = "/home/noe/.claude",
        ["ANTHROPIC_BASE_URL"] = "https://proxy.invalid",
        ["RANDOM_APP_SETTING"] = "1",
    };

    // ---------------------------------------------------------------- full turn

    [Fact]
    public async Task FullStreamJsonTurnNormalizesDeltasThinkingToolsCacheUsageAndResult()
    {
        await using var h = new Harness(o => o.ContextWindowTokens = 200_000, guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) => transport.Emit(prompt == "List the files"
            ? FullTurnScript(SessionA)
            : SimpleTurnScript(SessionA, "msg_03", "Second.", Usage(4, 2, 60_000, 0)));
        Assert.Equal(ProbeStatus.Ready, (await h.Adapter.ProbeAsync(CancellationToken.None)).Status);

        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        Assert.Equal(SessionA, session.NativeSessionId.Value);
        Assert.Equal(SessionA, session.ResumeToken);
        Assert.Equal(ProviderGeneration.ClaudeCode(CliVersion), session.Generation);
        var transport = Assert.Single(h.Factory.Started);
        Assert.Equal(ClaudeStreamProcessRole.LiveSession, transport.Spec.Role);
        Assert.Equal(
            new[] { "--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
                    "--setting-sources", "user", "--include-partial-messages", "--session-id", SessionA,
                    "--strict-mcp-config" },
            transport.Spec.Arguments);

        var run = new RunId("run-claude-full");
        var events = new List<ProviderEvent>();
        var turn = h.Adapter.RunTurnAsync(session, Turn("List the files", run.Value), CancellationToken.None).GetAsyncEnumerator();
        try
        {
            Assert.True(await turn.MoveNextAsync());
            events.Add(turn.Current);
            // Every frame has arrived at T0; the consumer then lags two minutes before reading the rest. Cache anchors
            // must follow arrival (and the submission), never the consumer's processing time.
            await transport.WaitUntilReadAsync().WaitAsync(TestTimeout);
            h.Time.Advance(TimeSpan.FromMinutes(2));
            while (await turn.MoveNextAsync())
                events.Add(turn.Current);
        }
        finally
        {
            await turn.DisposeAsync();
        }

        var prompt = Assert.Single(transport.SentFrames);
        Assert.Equal("user", (string?)prompt["type"]);
        Assert.Equal("user", (string?)prompt["message"]!["role"]);
        Assert.Equal("List the files", (string?)prompt["message"]!["content"]);
        Assert.Equal(SessionA, (string?)prompt["session_id"]);

        AssertStamped(events, h.Adapter.InstanceId, run);
        Assert.Collection(events,
            e => Assert.Equal("Need to list the files first.", Assert.IsType<ProviderEvent.ReasoningDelta>(e).Text),
            e => Assert.Equal("Listing ", Text(e, "msg_01")),
            e => Assert.Equal("files.", Text(e, "msg_01")),
            e =>
            {
                var tool = Assert.IsType<ProviderEvent.ToolCallStarted>(e);
                Assert.Equal("toolu_01", tool.ToolCallId);
                Assert.Equal("Bash", tool.ToolName);
                Assert.Equal("""{"command":"ls"}""", tool.ArgumentsJson);
                Assert.Null(tool.ParentToolCallId);
            },
            e =>
            {
                var usage = Assert.IsType<ProviderEvent.UsageUpdated>(e);
                Assert.Equal(new TokenUsage(10, 42, 50_000, 2_000, 0, 0m), usage.Usage);
                Assert.Equal(52_052, usage.UsedContextTokens);
                Assert.Equal(200_000, usage.ContextWindowTokens);
            },
            e =>
            {
                var done = Assert.IsType<ProviderEvent.ToolCallCompleted>(e);
                Assert.Equal("toolu_01", done.ToolCallId);
                Assert.Equal(ToolCallOutcome.Succeeded, done.Outcome);
                Assert.Equal("README.md\nsrc", done.ResultSummary);
            },
            e => Assert.Equal("Done.", Text(e, "msg_02")),
            e =>
            {
                var usage = Assert.IsType<ProviderEvent.UsageUpdated>(e);
                Assert.Equal(new TokenUsage(5, 3, 52_050, 0, 0, 0m), usage.Usage);
                Assert.Equal(52_058, usage.UsedContextTokens);
            },
            e =>
            {
                var completed = Assert.IsType<ProviderEvent.TurnCompleted>(e);
                Assert.Equal(TurnStopReason.EndTurn, completed.StopReason);
                Assert.Equal(new TokenUsage(15, 45, 102_050, 2_000, 0, 0.0421m), completed.Usage);
            });

        // Both API calls are anchored at T0 (submission, then the tool result's arrival), not at T0+2m.
        var warmth = h.Adapter.GetCacheWarmth(session)!;
        Assert.True(warmth.IsWarm);
        Assert.Equal(T0 + ClaudeCachePolicy.DefaultPromptCacheTtl, warmth.CacheExpiryAtUtc);
        Assert.Equal(TimeSpan.FromMinutes(5), warmth.EffectiveTtl);
        Assert.Equal(TimeSpan.FromMinutes(3) - ClaudeCachePolicy.CompactionSafetyMargin, warmth.RemainingBeforeSafetyMargin);
        h.Time.Advance(TimeSpan.FromMinutes(3) - ClaudeCachePolicy.CompactionSafetyMargin);
        Assert.False(h.Adapter.GetCacheWarmth(session)!.IsWarm);

        // A second turn reuses the same process and reports the context window learned from result.modelUsage.
        var second = await Collect(h.Adapter.RunTurnAsync(session, Turn("again", "run-claude-full-2"), CancellationToken.None));
        Assert.Single(h.Factory.Started);
        Assert.Equal(1_000_000, Assert.Single(second.OfType<ProviderEvent.UsageUpdated>()).ContextWindowTokens);
        Assert.Equal(1, second[0].Sequence);
        Assert.IsType<ProviderEvent.TurnCompleted>(second[^1]);
        Assert.DoesNotContain(events.Concat(second), e => e is ProviderEvent.RawDiagnostic);
    }

    [Fact]
    public async Task LaunchSpecCarriesValidatedFlagsWithoutAShell()
    {
        string mcp = Path.Combine(Path.GetTempPath(), "noe-mcp.json");
        await using var h = new Harness(o =>
        {
            o.Model = "claude-opus-5-5";
            o.AppendSystemPrompt = "Be terse.";
            o.PermissionMode = ClaudePermissionMode.AcceptEdits;
            o.MaxTurns = 8;
            o.McpConfigPath = mcp;
            o.PermissionPromptViaStdio = true;
        }, guids: Sequence(SessionA));
        Assert.Equal(ProbeStatus.Ready, (await h.Adapter.ProbeAsync(CancellationToken.None)).Status);
        Assert.True(h.Adapter.Capabilities.HasFlag(ProviderCapabilities.Mcp));

        await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var spec = Assert.Single(h.Factory.Started).Spec;
        Assert.Equal(
            new[] { "--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
                    "--setting-sources", "user", "--include-partial-messages", "--session-id", SessionA,
                    "--model", "claude-opus-5-5", "--append-system-prompt", "Be terse.", "--permission-mode", "acceptEdits",
                    "--max-turns", "8", "--mcp-config", mcp, "--strict-mcp-config", "--permission-prompt-tool", "stdio" },
            spec.Arguments);

        var start = ProcessClaudeStreamTransport.BuildStartInfo(spec);
        Assert.False(start.UseShellExecute);
        Assert.Equal("claude", start.FileName);
        Assert.Equal(spec.Arguments, start.ArgumentList);
        Assert.Equal(string.Empty, start.Arguments);
        Assert.True(start.RedirectStandardInput && start.RedirectStandardOutput && start.RedirectStandardError);
        Assert.Equal(spec.Environment.Keys.Order(StringComparer.Ordinal),
            start.Environment.Keys.Order(StringComparer.Ordinal));
    }

    // ---------------------------------------------------------------- argument injection

    [Theory]
    [InlineData("--dangerously-skip-permissions")]
    [InlineData("-x")]
    [InlineData("--resume")]
    [InlineData(".hidden")]
    [InlineData("abc def")]
    [InlineData("abc\tdef")]
    [InlineData("abc\ndef")]
    [InlineData("abc\rdef")]
    [InlineData("abc\u0000def")]
    [InlineData("abc\u001b[2J")]
    [InlineData("abc\u2028def")]
    [InlineData("../../etc/passwd")]
    [InlineData("a;rm -rf ~")]
    [InlineData("$(id)")]
    [InlineData("")]
    public async Task ResumeTokenInjectionIsRejectedBeforeAnyProcessStarts(string token)
    {
        await using var h = new Harness();
        await Assert.ThrowsAnyAsync<ArgumentException>(() =>
            h.Adapter.OpenSessionAsync(OpenRequest(resume: token), CancellationToken.None));
        Assert.Empty(h.Factory.Started);
    }

    [Fact]
    public async Task ValidResumeTokenUsesResumeFlag()
    {
        await using var h = new Harness();
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionA), CancellationToken.None);
        Assert.Equal(SessionA, session.NativeSessionId.Value);
        var args = Assert.Single(h.Factory.Started).Spec.Arguments;
        int resume = args.ToList().IndexOf("--resume");
        Assert.True(resume > 0);
        Assert.Equal(SessionA, args[resume + 1]);
        Assert.DoesNotContain("--session-id", args);
    }

    [Theory]
    [InlineData("BinaryPath", "--evil")]
    [InlineData("Model", "-p")]
    [InlineData("Model", "opus haiku")]
    [InlineData("AppendSystemPrompt", "  --dangerously-skip-permissions")]
    [InlineData("AppendSystemPrompt", "bell\u0007")]
    [InlineData("McpConfigPath", "relative/mcp.json")]
    [InlineData("McpConfigPath", "-mcp.json")]
    [InlineData("ConfigDirectory", "relative-config")]
    [InlineData("ApiKey", "sk ant with spaces")]
    [InlineData("VerifiedCompactionCliVersions", "latest")]
    public void UnsafeOptionValuesAreRejected(string option, string value)
    {
        var options = new ClaudeCodeProviderOptions();
        switch (option)
        {
            case "BinaryPath": options.BinaryPath = value; break;
            case "Model": options.Model = value; break;
            case "AppendSystemPrompt": options.AppendSystemPrompt = value; break;
            case "McpConfigPath": options.McpConfigPath = value; break;
            case "ConfigDirectory": options.ConfigDirectory = value; break;
            case "ApiKey": options.ApiKey = value; break;
            default: options.VerifiedCompactionCliVersions = [value]; break;
        }
        Assert.ThrowsAny<ArgumentException>(options.Validate);
        Assert.ThrowsAny<ArgumentException>(() => new ClaudeCodeProviderAdapter(options, new FakeTransportFactory()));
    }

    // ---------------------------------------------------------------- environment isolation

    [Fact]
    public async Task ChildEnvironmentIsIsolatedAndCredentialsAreRedacted()
    {
        var configRoot = Directory.CreateTempSubdirectory("noe-claude-env-");
        string configDir = Path.Combine(configRoot.FullName, "config");
        await using var cleanup = new DeleteOnDispose(configRoot);
        await using var h = new Harness(o =>
        {
            o.ConfigDirectory = configDir;
            o.ApiKey = ExplicitApiKey;
            o.EnvironmentOverrides = new Dictionary<string, string> { ["BASH_DEFAULT_TIMEOUT_MS"] = "60000" };
        });
        await h.Adapter.ProbeAsync(CancellationToken.None);
        await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var spec = Assert.Single(h.Factory.Started).Spec;

        foreach (var env in new[] { spec.Environment, h.Runner.LastEnvironment! })
        {
            Assert.Equal(Path.GetFullPath(configDir), env[ClaudeEnvironmentBuilder.ConfigDirVariable]);
            Assert.Equal(ExplicitApiKey, env["ANTHROPIC_API_KEY"]);
            Assert.Equal("/usr/local/bin:/usr/bin:/bin", env["PATH"]);
            Assert.Equal("/home/noe", env["HOME"]);
            Assert.Equal("C.UTF-8", env["LANG"]);
            Assert.Equal("1", env["DISABLE_AUTOUPDATER"]);
            Assert.Equal("60000", env["BASH_DEFAULT_TIMEOUT_MS"]);
            Assert.Equal(h.Adapter.InstanceId.Value, env["NOE_PROVIDER_INSTANCE_ID"]);
            foreach (var stripped in new[] { "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY",
                         "ANTHROPIC_BASE_URL", "RANDOM_APP_SETTING" })
                Assert.False(env.ContainsKey(stripped), stripped);
            foreach (var secret in new[] { HostApiKey, HostOAuth, HostOpenAi, HostGitHub })
                Assert.DoesNotContain(secret, env.Values);
        }
        Assert.Equal("grant-replay", spec.Environment["NOE_GRANT_REF"]);
        Assert.Equal("env-replay", spec.Environment["NOE_ENVIRONMENT_REF"]);

        string rendered = spec.ToString();
        Assert.DoesNotContain(ExplicitApiKey, rendered);
        Assert.Contains("ANTHROPIC_API_KEY=[redacted]", rendered);
        string options = h.Options.ToString();
        Assert.DoesNotContain(ExplicitApiKey, options);
        Assert.DoesNotContain("60000", options);
        Assert.Contains("ApiKey = [redacted]", options);
        Assert.Contains("OAuthToken = (unset)", options);
        Assert.DoesNotContain(ExplicitApiKey, ClaudeEnvironmentBuilder.Describe(spec.Environment));
    }

    [Fact]
    public void AmbientCredentialsNeverReachTheChildWithoutExplicitOptions()
    {
        // Without an isolated config directory the build fails instead of letting the CLI fall back to ~/.claude.
        Assert.Throws<InvalidOperationException>(() =>
            ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions(), hostEnvironment: HostEnvironment));

        string isolated = Path.Combine(Path.GetTempPath(), "noe-claude-isolated-config");
        var env = ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions(), hostEnvironment: HostEnvironment,
            configDirectory: isolated);
        Assert.False(env.ContainsKey("ANTHROPIC_API_KEY"));
        Assert.False(env.ContainsKey("CLAUDE_CODE_OAUTH_TOKEN"));
        Assert.Equal(Path.GetFullPath(isolated), env[ClaudeEnvironmentBuilder.ConfigDirVariable]);
        Assert.NotEqual(HostEnvironment[ClaudeEnvironmentBuilder.ConfigDirVariable], env[ClaudeEnvironmentBuilder.ConfigDirVariable]);
        Assert.All(env.Keys, key => Assert.True(
            ClaudeEnvironmentBuilder.InheritedHostVariables.Contains(key)
                || key is "DISABLE_AUTOUPDATER" or "NOE_PROVIDER_INSTANCE_ID" or ClaudeEnvironmentBuilder.ConfigDirVariable,
            key));

        var oauthOnly = ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions { OAuthToken = "sk-ant-oat01-EXPLICITOAUTH0123456789" },
            hostEnvironment: HostEnvironment, configDirectory: isolated);
        Assert.Equal("sk-ant-oat01-EXPLICITOAUTH0123456789", oauthOnly["CLAUDE_CODE_OAUTH_TOKEN"]);
        Assert.False(oauthOnly.ContainsKey("ANTHROPIC_API_KEY"));
    }

    [Theory]
    [InlineData("MY_API_KEY", "x")]
    [InlineData("GITHUB_TOKEN", "x")]
    [InlineData("ANTHROPIC_AUTH_TOKEN", "x")]
    [InlineData("DB_PASSWORD", "x")]
    [InlineData("SESSION_COOKIE", "x")]
    [InlineData("CLAUDE_CONFIG_DIR", "/tmp/other")]
    [InlineData("NOE_GRANT_REF", "forged")]
    [InlineData("DISABLE_AUTOUPDATER", "0")]
    [InlineData("1BAD", "x")]
    [InlineData("A-B", "x")]
    [InlineData("SAFE_NAME", "nul\u0000value")]
    public void CredentialShapedOrReservedOverridesAreRejected(string key, string value)
    {
        var options = new ClaudeCodeProviderOptions { EnvironmentOverrides = new Dictionary<string, string> { [key] = value } };
        Assert.ThrowsAny<ArgumentException>(options.Validate);
        Assert.ThrowsAny<ArgumentException>(() => ClaudeEnvironmentBuilder.Build(options, hostEnvironment: HostEnvironment));
    }

    [Fact]
    public void DiagnosticsScrubCredentialsBeforeTruncating()
    {
        string text = "boom " + ExplicitApiKey + " Bearer abcdefghijklmnopqrstuvwxyz " + HostGitHub;
        string scrubbed = ClaudeSecretRedactor.Scrub(text);
        Assert.DoesNotContain("EXPLICIT", scrubbed);
        Assert.DoesNotContain("abcdefghijklmnop", scrubbed);
        Assert.DoesNotContain("HOSTGITHUB", scrubbed);

        // The output cut (12 chars) falls inside where the key was: it is redacted first, so none of it survives.
        Assert.Equal("x [redacted]…", ClaudeSecretRedactor.Scrub("x " + ExplicitApiKey + " and more text", 12));
        Assert.Equal("ab…", ClaudeSecretRedactor.Scrub("ab" + ExplicitApiKey, 2));
    }

    // ---------------------------------------------------------------- version probe

    [Theory]
    [InlineData(true, 0, "2.1.352 (Claude Code)", "", ProbeStatus.Ready, "2.1.352")]
    [InlineData(true, 0, "2.1.352 (Claude Code)\nUpdate available", "", ProbeStatus.Ready, "2.1.352")]
    [InlineData(true, 0, "2.2.0-beta.1 (Claude Code)", "", ProbeStatus.Ready, "2.2.0-beta.1")]
    [InlineData(true, 0, "1.0.128 (Claude Code)", "", ProbeStatus.UnsupportedVersion, null)]
    [InlineData(true, 0, "2.1.352", "", ProbeStatus.NotThisProvider, null)]
    [InlineData(true, 0, "opencode 2.1.352", "", ProbeStatus.NotThisProvider, null)]
    [InlineData(true, 0, "2.1 (Claude Code)", "", ProbeStatus.NotThisProvider, null)]
    [InlineData(true, 0, "", "", ProbeStatus.NotThisProvider, null)]
    [InlineData(false, 1, "", "Invalid API key · Please run /login", ProbeStatus.Unauthenticated, null)]
    [InlineData(false, 127, "", "sh: claude: not found", ProbeStatus.Unreachable, null)]
    public async Task VersionProbeParsesSemverAndFailsClosed(bool succeeded, int exitCode, string stdout, string stderr,
        ProbeStatus expected, string? cliVersion)
    {
        await using var h = new Harness();
        h.Runner.Result = new ClaudeVersionCommandResult(succeeded, exitCode, stdout, stderr);
        var probe = await h.Adapter.ProbeAsync(CancellationToken.None);

        Assert.Equal(expected, probe.Status);
        Assert.Equal(cliVersion, h.Adapter.CliVersion);
        Assert.Null(h.Adapter.PreparedCompaction);
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        if (expected == ProbeStatus.Ready)
        {
            Assert.True(probe.IsUsable);
            Assert.Equal(ProviderGeneration.ClaudeCode(cliVersion!), probe.Generation);
            Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.Streaming | ProviderCapabilities.Interrupt |
                                                   ProviderCapabilities.ToolCalls | ProviderCapabilities.Compact |
                                                   ProviderCapabilities.ResumeBySessionId | ProviderCapabilities.CacheTelemetry));
            Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Steer));
            Assert.Contains(probe.Diagnostics, d => d.Contains($"cli-version-not-allowlisted:{cliVersion}", StringComparison.Ordinal));
        }
        else
        {
            Assert.False(probe.IsUsable);
            Assert.Equal(ProviderCapabilities.None, probe.Capabilities);
            Assert.Equal(ProviderCapabilities.None, h.Adapter.Capabilities);
        }
    }

    [Fact]
    public async Task VersionProbeTreatsARunnerFailureAsUnreachable()
    {
        await using var h = new Harness();
        h.Runner.Throws = new Win32Exception(2, "No such file or directory");
        var probe = await h.Adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Unreachable, probe.Status);
        Assert.Null(probe.Generation);
        Assert.Null(h.Adapter.CliVersion);
    }

    [Fact]
    public void CliVersionsCompareBySemver()
    {
        Assert.True(ClaudeCliVersion.TryParseExact("2.1.352", out var a));
        Assert.True(ClaudeCliVersion.TryParseExact("2.1.40", out var b));
        Assert.True(ClaudeCliVersion.TryParseExact("2.0.0-beta.2", out var beta));
        Assert.True(a > b);
        Assert.True(beta < ClaudeVersionProbe.MinimumSupportedVersion);
        Assert.Equal("2.1.352", a.ToString());
        Assert.False(ClaudeCliVersion.TryParseExact("2.1", out _));
        Assert.False(ClaudeCliVersion.TryParseExact("2.1.352; rm -rf /", out _));
        Assert.False(ClaudeCliVersion.TryParseCliOutput("2.1.352 (Not Claude)", out _));
    }

    // ---------------------------------------------------------------- prompt-cache TTL

    [Fact]
    public void CachePolicyIsConservativeAndExtendedTtlIsOptIn()
    {
        var time = new FakeTimeProvider(T0);
        var cache = new ClaudeCachePolicy(time);
        Assert.Equal(TimeSpan.FromMinutes(5), ClaudeCachePolicy.DefaultPromptCacheTtl);
        Assert.Equal(TimeSpan.FromHours(1), ClaudeCachePolicy.ExtendedPromptCacheTtl);
        Assert.Equal(TimeSpan.FromSeconds(45), ClaudeCachePolicy.CompactionSafetyMargin);
        Assert.False(new ClaudeCodeProviderOptions().UseExtendedPromptCacheTtl);
        Assert.Equal(ClaudeCachePolicy.DefaultPromptCacheTtl, cache.EffectiveTtl);
        Assert.False(cache.IsWarm);
        Assert.Null(cache.CacheExpiryAtUtc);

        cache.RecordCacheActivity(T0, cacheReadTokens: 0, cacheWriteTokens: 0);
        Assert.Null(cache.CacheExpiryAtUtc);

        cache.RecordCacheActivity(T0, cacheReadTokens: 1_000, cacheWriteTokens: 0);
        Assert.Equal(T0 + TimeSpan.FromMinutes(5), cache.CacheExpiryAtUtc);
        var snapshot = cache.Snapshot();
        Assert.True(snapshot.IsWarm);
        Assert.Equal(TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(45), snapshot.RemainingBeforeSafetyMargin);

        // An older anchor never shortens warmth; a future one is clamped to now.
        cache.RecordCacheActivity(T0 - TimeSpan.FromMinutes(1), 1_000, 0);
        Assert.Equal(T0 + TimeSpan.FromMinutes(5), cache.CacheExpiryAtUtc);
        cache.RecordCacheActivity(T0 + TimeSpan.FromHours(2), 0, 500);
        Assert.Equal(T0 + TimeSpan.FromMinutes(5), cache.CacheExpiryAtUtc);

        time.Advance(TimeSpan.FromMinutes(4) + TimeSpan.FromSeconds(14));
        Assert.True(cache.IsWarm);
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.False(cache.IsWarm); // exactly at expiry - margin: no longer warm enough to start a compaction
        Assert.Equal(TimeSpan.Zero, cache.Snapshot().RemainingBeforeSafetyMargin);

        cache.RecordCacheActivity(time.GetUtcNow(), 10, 0);
        Assert.True(cache.IsWarm);
        cache.Invalidate();
        Assert.False(cache.IsWarm);
        Assert.Null(cache.CacheExpiryAtUtc);

        var extended = new ClaudeCachePolicy(time, useExtendedTtl: true);
        extended.RecordCacheActivity(time.GetUtcNow(), 10, 0);
        Assert.Equal(time.GetUtcNow() + TimeSpan.FromHours(1), extended.CacheExpiryAtUtc);
    }

    [Fact]
    public async Task ExtendedTtlIsUsedOnlyWhenOptedIn()
    {
        foreach (bool optIn in new[] { false, true })
        {
            await using var h = new Harness(o => o.UseExtendedPromptCacheTtl = optIn, guids: Sequence(SessionA));
            h.Factory.OnStart = t => t.OnUserMessage = (transport, _) =>
            {
                // The answer arrives 20 s after submission; the request started no later than the submission.
                h.Time.Advance(TimeSpan.FromSeconds(20));
                transport.Emit(SimpleTurnScript(SessionA, "msg_01", "Hi.", Usage(3, 1, 0, 4_000)));
            };
            var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
            await Collect(h.Adapter.RunTurnAsync(session, Turn("hi"), CancellationToken.None));
            var expected = optIn ? ClaudeCachePolicy.ExtendedPromptCacheTtl : ClaudeCachePolicy.DefaultPromptCacheTtl;
            Assert.Equal(T0 + expected, h.Adapter.GetCacheWarmth(session)!.CacheExpiryAtUtc);
        }
    }

    // ---------------------------------------------------------------- compaction

    [Fact]
    public async Task EmptyAllowlistFallsBackToNativeCompactOnAnIdleTurn()
    {
        var seam = new StubSeam([CliVersion]);
        await using var h = new Harness(seam: seam, guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
        {
            if (prompt == "/compact")
                transport.Emit(CompactScript(SessionA, preTokens: 150_000, postTokens: 30_000));
            else
                transport.Emit(SimpleTurnScript(SessionA, "msg_01", "Warm.", Usage(3, 1, 40_000, 0)));
        };
        var probe = await h.Adapter.ProbeAsync(CancellationToken.None);
        Assert.Empty(h.Options.VerifiedCompactionCliVersions);
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        Assert.Null(h.Adapter.PreparedCompaction);

        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var decision = h.Adapter.DecideCompaction(session);
        Assert.Equal(ClaudeCompactionPath.NativeCompact, decision.Path);
        Assert.Equal($"cli-version-not-allowlisted:{CliVersion}", decision.Reason);

        await Collect(h.Adapter.RunTurnAsync(session, Turn("warm up"), CancellationToken.None));
        Assert.True(h.Adapter.GetCacheWarmth(session)!.IsWarm);

        var outcome = await h.Adapter.CompactAsync(session, NativeCompaction(), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(150_000, outcome.TokensBefore);
        Assert.Equal(30_000, outcome.TokensAfter);
        Assert.Equal(1, outcome.ContextBoundaryOrdinal);
        Assert.StartsWith("native /compact", outcome.Reason, StringComparison.Ordinal);
        var transport = Assert.Single(h.Factory.Started);
        Assert.Equal("/compact", (string?)transport.SentFrames.Last()["message"]!["content"]);
        Assert.False(h.Adapter.GetCacheWarmth(session)!.IsWarm); // the compaction rewrote the prompt prefix

        var speculative = await h.Adapter.CompactAsync(session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.FellBackToNative, speculative.Kind);
        Assert.Contains($"cli-version-not-allowlisted:{CliVersion}", speculative.Reason, StringComparison.Ordinal);
        Assert.Equal(2, speculative.ContextBoundaryOrdinal);
        Assert.Empty(seam.Calls);
    }

    [Fact]
    public async Task CompactionAndSecondTurnsAreRefusedMidTurnWithoutWritingToTheCli()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
        {
            if (prompt == "/compact")
                transport.Emit(CompactScript(SessionA, 90_000, 20_000));
            else
                transport.Emit(Init(SessionA), Event(SessionA, """{"type":"message_start","message":{"id":"msg_01","usage":{"input_tokens":1,"output_tokens":1}}}"""),
                    Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Working"}}"""));
        };
        await h.Adapter.ProbeAsync(CancellationToken.None);
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var transport = Assert.Single(h.Factory.Started);

        var turn = h.Adapter.RunTurnAsync(session, Turn("slow work"), CancellationToken.None).GetAsyncEnumerator();
        try
        {
            Assert.True(await turn.MoveNextAsync());
            Assert.Equal("Working", Text(turn.Current, "msg_01"));

            var refused = await h.Adapter.CompactAsync(session, NativeCompaction(), CancellationToken.None);
            Assert.Equal(CompactionOutcomeKind.Skipped, refused.Kind);
            Assert.StartsWith("turn-active", refused.Reason, StringComparison.Ordinal);

            var busy = await Collect(h.Adapter.RunTurnAsync(session, Turn("second", "run-2"), CancellationToken.None));
            var failed = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(busy));
            Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
            Assert.True(failed.Retryable);

            // Nothing but the original prompt reached the CLI.
            Assert.Equal("slow work", (string?)Assert.Single(transport.SentFrames)["message"]!["content"]);

            transport.Emit(Result(SessionA, usage: Usage(1, 5, 0, 0)));
            var rest = new List<ProviderEvent>();
            while (await turn.MoveNextAsync())
                rest.Add(turn.Current);
            Assert.IsType<ProviderEvent.TurnCompleted>(rest[^1]);
        }
        finally
        {
            await turn.DisposeAsync();
        }

        var idle = await h.Adapter.CompactAsync(session, NativeCompaction(), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, idle.Kind);
    }

    [Fact]
    public async Task NativeCompactSurfacesAutoCompactionDuringATurn()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) => transport.Emit(
            Init(SessionA),
            Line($$$"""{"type":"system","subtype":"status","status":"compacting","session_id":"{{{SessionA}}}"}"""),
            Line($$$"""{"type":"system","subtype":"compact_boundary","session_id":"{{{SessionA}}}","uuid":"b0000000-0000-4000-8000-000000000001","compact_metadata":{"trigger":"auto","pre_tokens":180000}}"""),
            Assistant(SessionA, "b0000000-0000-4000-8000-000000000002", "msg_01", """[{"type":"text","text":"Continuing."}]""", Usage(2, 1, 0, 9_000)),
            Result(SessionA, usage: Usage(2, 1, 0, 9_000)));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));
        var compaction = Assert.Single(events.OfType<ProviderEvent.CompactionTriggered>());
        Assert.Equal(CompactionMode.Native, compaction.Mode);
        Assert.Equal(CompactionTrigger.Threshold, compaction.Trigger);
        Assert.Equal(180_000, compaction.TokensBefore);
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
    }

    [Theory]
    [InlineData(null, null, true, 1, ClaudeCompactionPath.NativeCompact, "no-probed-cli-version")]
    [InlineData("2.1.352", null, false, 1, ClaudeCompactionPath.NativeCompact, "cli-version-not-allowlisted:2.1.352")]
    [InlineData("2.1.353", null, true, 1, ClaudeCompactionPath.NativeCompact, "cli-version-not-allowlisted:2.1.353")]
    [InlineData("2.1.352", null, true, 0, ClaudeCompactionPath.NativeCompact, "transcript-seam-not-registered")]
    [InlineData("2.1.352", null, true, 2, ClaudeCompactionPath.NativeCompact, "seam-does-not-verify:2.1.352")]
    [InlineData("2.1.352", "2.1.400", true, 1, ClaudeCompactionPath.NativeCompact, "session-cli-version-mismatch:2.1.400")]
    [InlineData("2.1.352", "2.1.352", true, 1, ClaudeCompactionPath.TranscriptBridge, "verified-cli-version:2.1.352")]
    [InlineData("2.1.352", null, true, 1, ClaudeCompactionPath.TranscriptBridge, "verified-cli-version:2.1.352")]
    public void CompactionPolicyUsesTheBridgeOnlyForVerifiedVersions(string? probed, string? observed, bool allowlisted,
        int seamKind, ClaudeCompactionPath path, string reason)
    {
        IReadOnlyCollection<string> allowlist = allowlisted ? [CliVersion] : [];
        IClaudeTranscriptCompactionSeam? seam = seamKind switch
        {
            0 => null,
            1 => new StubSeam([CliVersion]),
            _ => new StubSeam(["2.0.1"]),
        };
        var decision = ClaudeCompactionPolicy.Decide(probed, observed, allowlist, seam);
        Assert.Equal(path, decision.Path);
        Assert.Equal(reason, decision.Reason);
    }

    [Fact]
    public async Task AllowlistedVersionWithTheRealBridgeStagesTheValidSpliceFixture()
    {
        using var fx = new TranscriptFixture("valid_splice");
        var apply = fx.Spec["apply"]!;
        // The bridge draws re-chained UUIDs for the fork, then for the spliced tail, in that order.
        var uuids = new Queue<Guid>(fx.Streams["copy"].TakeWhile(r => r!["forkedFrom"] is not null).Select(r => Id(r!["uuid"]))
            .Concat(Ids(apply["newUuidSequence"])));
        var bridge = new ClaudeCompactionBridge(fx.Root, [fx.Version], uuids.Dequeue, null, CompactionTitle);
        var seam = new RealBridgeSeam(bridge, [fx.Version]);
        await using var h = new Harness(o => o.VerifiedCompactionCliVersions = [fx.Version], seam: seam, guids: () => fx.Copy);
        string source = fx.Source.ToString("D");
        string copy = fx.Copy.ToString("D");
        h.Factory.OnStart = t =>
        {
            if (t.Spec.Role == ClaudeStreamProcessRole.CompactionHelper)
            {
                t.OnUserMessage = (transport, prompt) =>
                {
                    Assert.Equal("/compact", prompt);
                    fx.WriteCopy(); // what the CLI appends to the fork while compacting it
                    transport.Emit(CompactScript(copy, preTokens: 41_000, postTokens: 6_000));
                };
                return;
            }
            t.OnUserMessage = (transport, _) =>
            {
                fx.WriteSource("source"); // the CLI persists rows 5..8 of the live transcript
                transport.Emit(
                    Init(source),
                    Assistant(source, "a0000000-0000-4000-8000-000000000006", "msg_11",
                        """[{"type":"tool_use","id":"toolu_02","name":"Bash","input":{"command":"dotnet test"}}]""", Usage(6, 9, 30_000, 0)),
                    ToolResult(source, "a0000000-0000-4000-8000-000000000007", "toolu_02", "ok", isError: false),
                    Assistant(source, "a0000000-0000-4000-8000-000000000008", "msg_12",
                        """[{"type":"text","text":"All tests pass."}]""", Usage(4, 5, 30_010, 0)),
                    Result(source, usage: Usage(10, 14, 60_010, 0)));
            };
        };

        fx.WriteSource("source", fx.Spec["prepare"]!["sourcePrefixEntries"]!.GetValue<int>());
        var probe = await h.Adapter.ProbeAsync(CancellationToken.None);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        var prepared = Assert.IsAssignableFrom<IPreparedCompactionSupport>(h.Adapter.PreparedCompaction);
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(resume: source), CancellationToken.None);
        Assert.Equal(ClaudeCompactionPath.TranscriptBridge, h.Adapter.DecideCompaction(session).Path);

        var request = new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, new CommandId("cmd-prep"), null, null);
        var result = await prepared.PrepareAsync(session, request, CancellationToken.None);
        Assert.True(result.IsSuccess, result.Error?.Message);
        var handle = result.Value;
        Assert.Equal(PreparedCompactionState.Ready, handle.State);
        Assert.Equal(source, handle.SourceSessionId.Value);
        Assert.Equal(copy, handle.CopySessionId.Value);

        var helper = h.Factory.Started[1];
        Assert.Equal(ClaudeStreamProcessRole.CompactionHelper, helper.Spec.Role);
        Assert.Equal(copy, helper.Spec.Arguments[helper.Spec.Arguments.ToList().IndexOf("--resume") + 1]);
        Assert.Equal(copy, (string?)Assert.Single(helper.SentFrames)["session_id"]);
        Assert.True(helper.IsClosed);
        Assert.Equal(1, helper.DisposeCalls);

        // The live session keeps working while the copy is ready; then the source is settled at row 8.
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("Now run the tests."), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(PreparedCompactionValidity.Valid,
            await prepared.CheckValidityAsync(handle, 3, Epoch, CancellationToken.None));
        Assert.Equal(PreparedCompactionValidity.StaleEpoch,
            await prepared.CheckValidityAsync(handle, 3, Epoch.Next(), CancellationToken.None));

        var mismatched = Intent(session, handle) with { State = CompactionAdoptionState.Adopted };
        Assert.Equal(CompactionOutcomeKind.Failed, (await prepared.AdoptAsync(session, handle, mismatched, CancellationToken.None)).Kind);

        var live = h.Factory.Started[0];
        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(41_000, outcome.TokensBefore);
        Assert.Equal(6_000, outcome.TokensAfter);
        Assert.Equal(source, outcome.RetiredProviderThreadId?.Value);
        Assert.Contains($"ResumeToken={copy}", outcome.Reason, StringComparison.Ordinal);
        Assert.True(live.IsClosed); // the source writer was closed and its exit confirmed before staging

        var staged = seam.LastStaged!;
        Assert.Equal(Ids(apply["tailSourceUuids"]), staged.Tail.TailSourceUuids);
        Assert.Equal(Id(apply["copyHeadUuid"]), staged.Tail.CopyHeadUuid);
        Assert.Equal(Id(apply["settledCursor"]), staged.Intent.SettledCursor);
        Assert.True(File.Exists(staged.Intent.SplicedPath));
        // Compacted is reported only after the pointer swap committed through the bridge's recovery.
        Assert.Equal(new[] { "StageAsync", "CommitAsync" }, seam.Calls);
        Assert.Equal(ClaudeRecoveryDecision.RollForward, seam.LastCommit);
        Assert.Equal(staged.Intent.SplicedPath, seam.Pointers.Read(Thread, Epoch));
        Assert.Equal(ClaudeAdoptionState.Completed, new JsonClaudeAdoptionStore(fx.Root).Load(fx.Copy)!.State);
        Assert.Contains($"committed intent {fx.Copy:D}", outcome.Reason, StringComparison.Ordinal);
        Assert.Empty(uuids);

        // The retired session takes no more turns, and the handle cannot be adopted twice.
        var after = await Collect(h.Adapter.RunTurnAsync(session, Turn("more", "run-after"), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(after));
        Assert.Equal(PreparedCompactionValidity.NotReady, await prepared.CheckValidityAsync(handle, 3, Epoch, CancellationToken.None));
        Assert.Equal(2, h.Factory.Started.Count);
    }

    [Fact]
    public async Task UnknownSchemaTranscriptsFailClosedToNativeCompact()
    {
        using var fx = new TranscriptFixture("unknown_schema_fail_closed");
        var seam = new RealBridgeSeam(new ClaudeCompactionBridge(fx.Root, [fx.Version], null, null, CompactionTitle), [fx.Version]);
        await using var h = new Harness(o => o.VerifiedCompactionCliVersions = [fx.Version], seam: seam, guids: () => fx.Copy);
        string source = fx.Source.ToString("D");
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
        {
            Assert.Equal("/compact", prompt);
            transport.Emit(CompactScript(source, 70_000, 9_000));
        };
        await h.Adapter.ProbeAsync(CancellationToken.None);
        var prepared = h.Adapter.PreparedCompaction!;
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(resume: source), CancellationToken.None);
        var request = new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null);

        int cases = 0;
        foreach (var (name, spec) in fx.Spec["cases"]!.AsObject())
        {
            cases++;
            Assert.Equal("fallback_native_compact", spec!["noeOutcome"]!.GetValue<string>());
            fx.WriteSource(spec["stream"]!.GetValue<string>());
            var result = await prepared.PrepareAsync(session, request, CancellationToken.None);
            Assert.False(result.IsSuccess, name);
            Assert.Equal(NoeErrorCode.ValidationFailed, result.Error!.Code);
            string reason = name == "unlisted_cli_version" ? nameof(FallbackReason.UnverifiedCliVersion) : nameof(FallbackReason.InvalidTranscript);
            Assert.Equal($"fallback-native-compact: {reason}", result.Error.Message);
            Assert.False(File.Exists(fx.CopyPath), name);
        }
        Assert.True(cases >= 7);
        Assert.Single(h.Factory.Started); // no helper process was ever launched

        var fallback = await h.Adapter.CompactAsync(session, request, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.FellBackToNative, fallback.Kind);
        Assert.Equal(70_000, fallback.TokensBefore);
        Assert.Equal("/compact", (string?)Assert.Single(h.Factory.Started[0].SentFrames)["message"]!["content"]);
    }

    [Fact]
    public async Task SessionReportingAnotherCliVersionDisablesTheBridge()
    {
        var seam = new StubSeam([CliVersion]);
        await using var h = new Harness(o => o.VerifiedCompactionCliVersions = [CliVersion], seam: seam, guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) =>
            transport.Emit(Init(SessionA, version: "2.1.400"), Result(SessionA, usage: Usage(1, 1, 0, 0)));
        await h.Adapter.ProbeAsync(CancellationToken.None);
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        Assert.True(h.Adapter.DecideCompaction(session).UsesBridge);

        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("hello"), CancellationToken.None));
        Assert.Equal("claude.init.version-mismatch", Assert.Single(events.OfType<ProviderEvent.RawDiagnostic>()).Source);
        Assert.Equal("session-cli-version-mismatch:2.1.400", h.Adapter.DecideCompaction(session).Reason);

        var result = await h.Adapter.PreparedCompaction!.PrepareAsync(session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Idle, null, null, null), CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, result.Error!.Code);
        Assert.StartsWith("fallback-native-compact: session-cli-version-mismatch", result.Error.Message, StringComparison.Ordinal);
        Assert.Empty(seam.Calls);
    }

    // ---------------------------------------------------------------- malformed, unknown and oversized frames

    [Fact]
    public async Task MalformedUnknownAndOversizedFramesBecomeBoundedDiagnostics()
    {
        await using var h = new Harness(o => o.MaxLineBytes = 4096, guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) =>
        {
            transport.Emit(
                Init(SessionA),
                Line("this is not json " + ExplicitApiKey),
                Line("[1,2,3]"),
                Line("""{"no_type":true}"""),
                Line("""{"type":"brand_new_frame","x":1}"""),
                Line($$$"""{"type":"system","subtype":"hook_response","session_id":"{{{SessionA}}}"}"""));
            transport.EmitRaw(ClaudeStreamLine.TooLong(9_000_000));
            transport.Emit(
                Line("{\"type\":\"assistant\",\"pad\":\"" + new string('x', 5_000) + "\"}"),
                Assistant(SessionA, "c0000000-0000-4000-8000-000000000001", "msg_01",
                    """[{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}},{"type":"text","text":"Still here."}]""", null),
                Line("""{"type":"control_response","response":{"subtype":"success","request_id":"nobody"}}"""),
                Line("""{"type":"keep_alive"}"""),
                Result(SessionA, usage: Usage(1, 2, 0, 0)));
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));

        Assert.Equal(
            new[] { "claude.stream-json.malformed", "claude.stream-json.malformed", "claude.stream-json.malformed",
                    "claude.unknown.brand_new_frame", "claude.system.hook_response", "claude.stream-json.oversized",
                    "claude.stream-json.oversized", "claude.assistant.block.server_tool_use", "claude.control_response.unmatched" },
            events.OfType<ProviderEvent.RawDiagnostic>().Select(d => d.Source));
        Assert.All(events.OfType<ProviderEvent.RawDiagnostic>(), d =>
        {
            Assert.DoesNotContain("EXPLICIT", d.Payload);
            Assert.True(d.Payload.Length <= 600);
        });
        Assert.Equal("Still here.", Text(Assert.Single(events, e => e is ProviderEvent.TextDelta), "msg_01"));
        Assert.Single(events.OfType<ProviderEvent.Heartbeat>());
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(TurnStopReason.EndTurn, completed.StopReason);
        AssertStamped(events, h.Adapter.InstanceId, new RunId("run-1"));
    }

    [Fact]
    public async Task DiagnosticsPerTurnAreCapped()
    {
        await using var h = new Harness(o => o.MaxDiagnosticsPerTurn = 2, guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) => transport.Emit(
            Line("garbage 1"), Line("garbage 2"), Line("garbage 3"), Line("""{"type":"mystery"}"""), Line("garbage 5"),
            Result(SessionA, usage: Usage(1, 1, 0, 0)));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));
        Assert.Equal(2, events.OfType<ProviderEvent.RawDiagnostic>().Count());
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
    }

    [Fact]
    public void LineSplitterDiscardsOversizedLinesWithoutBufferingThem()
    {
        var splitter = new ClaudeLineSplitter(1024);
        var lines = new List<ClaudeStreamLine>();
        byte[] bytes = Encoding.UTF8.GetBytes(
            "{\"type\":\"a\"}\n" + new string('x', 5_000) + "\n{\"type\":\"b\"}\r\n\n{\"type\":\"é\"}\n{\"type\":\"c\"}");
        foreach (var chunk in bytes.Chunk(7))
            splitter.Push(chunk, lines);
        splitter.Finish(lines);

        Assert.Collection(lines,
            l => Assert.Equal("{\"type\":\"a\"}", l.Text),
            l =>
            {
                Assert.True(l.Oversized);
                Assert.Equal(5_000, l.ByteLength);
                Assert.Empty(l.Text);
            },
            l => Assert.Equal("{\"type\":\"b\"}", l.Text),
            l => Assert.Equal("{\"type\":\"é\"}", l.Text),
            l => Assert.Equal("{\"type\":\"c\"}", l.Text));

        Assert.Equal(ClaudeFrameKind.Oversized, ClaudeStreamFrame.Parse(ClaudeStreamLine.Of(new string('y', 2_000)), 1024).Kind);
        Assert.Equal(ClaudeFrameKind.Malformed, ClaudeStreamFrame.Parse(ClaudeStreamLine.Of("""{"type":3}"""), 1024).Kind);
        var frame = ClaudeStreamFrame.Parse(ClaudeStreamLine.Of("""{"type":"user","parent_tool_use_id":"toolu_9"}"""), 1024);
        Assert.Equal(ClaudeFrameKind.Json, frame.Kind);
        Assert.False(frame.IsMainChain);
    }

    // ---------------------------------------------------------------- results and failures

    [Theory]
    [InlineData("error_during_execution", """["API Error: 429 rate_limit_error"]""", ProviderFailureKind.RateLimited, true)]
    [InlineData("error_during_execution", """["API Error: 529 Overloaded"]""", ProviderFailureKind.Overloaded, true)]
    [InlineData("success", null, ProviderFailureKind.Authentication, false)]
    [InlineData("error_during_execution", """["prompt is too long: 1000001 tokens > 1000000 maximum"]""", ProviderFailureKind.ContextOverflow, false)]
    [InlineData("error_during_execution", """["unexpected sk-ant-api03-LEAKLEAKLEAKLEAKLEAK"]""", ProviderFailureKind.Unknown, false)]
    public async Task ErrorResultsAreClassifiedAndScrubbed(string subtype, string? errorsJson, ProviderFailureKind kind, bool retryable)
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        string errors = errorsJson is null ? string.Empty : $",\"errors\":{errorsJson}";
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) => transport.Emit(Line(
            $$$"""{"type":"result","subtype":"{{{subtype}}}","is_error":true,"duration_ms":5,"result":"Invalid API key · Please run /login","session_id":"{{{SessionA}}}","total_cost_usd":0{{{errors}}}}"""));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var failed = Assert.IsType<ProviderEvent.TurnFailed>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None))));
        Assert.Equal(kind, failed.Failure);
        Assert.Equal(retryable, failed.Retryable);
        Assert.DoesNotContain("LEAKLEAK", failed.Message);
    }

    [Theory]
    [InlineData("error_max_turns", TurnStopReason.ToolLimit)]
    [InlineData("error_max_budget_usd", TurnStopReason.BudgetExhausted)]
    public async Task LimitResultsCompleteTheTurn(string subtype, TurnStopReason stop)
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) => transport.Emit(Line(
            $$$"""{"type":"result","subtype":"{{{subtype}}}","is_error":true,"session_id":"{{{SessionA}}}","total_cost_usd":1.5,"usage":{"input_tokens":7,"output_tokens":8}}"""));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None))));
        Assert.Equal(stop, completed.StopReason);
        Assert.Equal(new TokenUsage(7, 8, 0, 0, 0, 1.5m), completed.Usage);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ToolPermissionPromptsAreAnsweredAndDenyByDefault(bool approve)
    {
        var handler = new RecordingPermissionHandler(approve);
        await using var h = new Harness(o => o.PermissionPromptViaStdio = true, guids: Sequence(SessionA),
            permissions: approve ? handler : null);
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) => transport.Emit(
                Init(SessionA),
                Assistant(SessionA, "d0000000-0000-4000-8000-000000000001", "msg_01",
                    """[{"type":"tool_use","id":"toolu_09","name":"Bash","input":{"command":"ls"}}]""", Usage(1, 1, 0, 0)),
                Line("""{"type":"control_request","request_id":"cli-req-0","request":{"subtype":"hook_callback","callback_id":"x"}}"""),
                Line("""{"type":"control_request","request_id":"cli-req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"tool_use_id":"toolu_09"}}"""));
            t.OnControlResponse = (transport, response) =>
            {
                if ((string?)response["response"]!["request_id"] != "cli-req-1")
                    return;
                bool allowed = (string?)response["response"]!["response"]!["behavior"] == "allow";
                transport.Emit(
                    ToolResult(SessionA, "d0000000-0000-4000-8000-000000000002", "toolu_09",
                        allowed ? "README.md" : "The user doesn't want to proceed with this tool use.", isError: !allowed),
                    Result(SessionA, usage: Usage(1, 1, 0, 0)));
            };
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));

        var done = Assert.Single(events.OfType<ProviderEvent.ToolCallCompleted>());
        Assert.Equal(approve ? ToolCallOutcome.Succeeded : ToolCallOutcome.Denied, done.Outcome);
        var replies = Assert.Single(h.Factory.Started).SentFrames.Where(f => (string?)f["type"] == "control_response").ToList();
        Assert.Equal(2, replies.Count);
        var unsupported = Assert.Single(replies, r => (string?)r["response"]!["request_id"] == "cli-req-0");
        Assert.Equal("error", (string?)unsupported["response"]!["subtype"]);
        var permission = Assert.Single(replies, r => (string?)r["response"]!["request_id"] == "cli-req-1")["response"]!;
        Assert.Equal("success", (string?)permission["subtype"]);
        Assert.Equal(approve ? "allow" : "deny", (string?)permission["response"]!["behavior"]);
        if (approve)
        {
            Assert.Equal("ls", (string?)permission["response"]!["updatedInput"]!["command"]);
            Assert.Equal("Bash", Assert.Single(handler.Requests).ToolName);
        }
    }

    // ---------------------------------------------------------------- exit, cancellation and teardown

    [Fact]
    public async Task UnexpectedExitFailsTheTurnAndTheNextTurnRelaunchesWithResume()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        int launches = 0;
        h.Factory.OnStart = t =>
        {
            if (++launches == 1)
            {
                t.OnUserMessage = (transport, _) =>
                {
                    transport.Emit(Init(SessionA), Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hal"}}"""));
                    transport.Exit(137, "Error: crashed with " + ExplicitApiKey + "\nstack");
                };
            }
            else
            {
                t.OnUserMessage = (transport, _) => transport.Emit(SimpleTurnScript(SessionA, "msg_02", "Back.", Usage(1, 1, 0, 0)));
            }
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events[^1]);
        Assert.Equal(ProviderFailureKind.Transport, failed.Failure);
        Assert.True(failed.Retryable);
        Assert.Contains("exit code 137", failed.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("EXPLICIT", failed.Message);
        var first = h.Factory.Started[0];
        Assert.Equal(1, first.DisposeCalls);

        var retry = await Collect(h.Adapter.RunTurnAsync(session, Turn("again", "run-2"), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(retry[^1]);
        Assert.Equal(2, h.Factory.Started.Count);
        var relaunch = h.Factory.Started[1].Spec.Arguments;
        Assert.Equal(SessionA, relaunch[relaunch.ToList().IndexOf("--resume") + 1]);
    }

    [Fact]
    public async Task CancellationInterruptsAndDrainsTheTurnToItsResult()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) => transport.Emit(Init(SessionA),
                Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Long"}}"""));
            t.OnControlRequest = (transport, id, subtype) =>
            {
                Assert.Equal("interrupt", subtype);
                transport.Emit(ControlOk(id), Line(
                    $$$"""{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"{{{SessionA}}}","usage":{"input_tokens":3,"output_tokens":2}}"""));
            };
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        using var cts = new CancellationTokenSource();
        var events = new List<ProviderEvent>();
        await foreach (var e in h.Adapter.RunTurnAsync(session, Turn("go"), cts.Token))
        {
            events.Add(e);
            if (e is ProviderEvent.TextDelta)
                await cts.CancelAsync();
        }

        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(TurnStopReason.Interrupted, completed.StopReason);
        Assert.Equal(new TokenUsage(3, 2, 0, 0, 0, 0m), completed.Usage);
        var transport = Assert.Single(h.Factory.Started);
        Assert.False(transport.IsClosed); // settled: the process is reused
        Assert.Single(transport.SentFrames, f => (string?)f["type"] == "control_request");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancellationWithoutAResultTearsTheProcessDown(bool acknowledgesInterrupt)
    {
        await using var h = new Harness(o =>
        {
            o.ControlResponseTimeout = TimeSpan.FromMilliseconds(250);
            o.InterruptDrainTimeout = TimeSpan.FromMilliseconds(250);
        }, guids: Sequence(SessionA));
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) => transport.Emit(Init(SessionA),
                Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Stuck"}}"""));
            t.OnControlRequest = (transport, id, _) =>
            {
                if (acknowledgesInterrupt)
                    transport.Emit(ControlOk(id));
            };
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        using var cts = new CancellationTokenSource();
        var events = new List<ProviderEvent>();
        await foreach (var e in h.Adapter.RunTurnAsync(session, Turn("go"), cts.Token))
        {
            events.Add(e);
            if (e is ProviderEvent.TextDelta)
                await cts.CancelAsync();
        }

        Assert.Equal(TurnStopReason.Interrupted, Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]).StopReason);
        var transport = Assert.Single(h.Factory.Started);
        Assert.True(transport.IsClosed);
        Assert.Equal(1, transport.DisposeCalls);
    }

    [Fact]
    public async Task AbandonedEnumerationIsInterruptedAndDrainedBeforeTheNextTurn()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, prompt) =>
            {
                if (prompt == "first")
                    transport.Emit(Init(SessionA), Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"One"}}"""));
                else
                    transport.Emit(SimpleTurnScript(SessionA, "msg_02", "Two.", Usage(1, 1, 0, 0)));
            };
            t.OnControlRequest = (transport, id, _) => transport.Emit(ControlOk(id),
                Line($$$"""{"type":"result","subtype":"error_during_execution","is_error":true,"result":"stale","session_id":"{{{SessionA}}}"}"""));
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        await foreach (var e in h.Adapter.RunTurnAsync(session, Turn("first"), CancellationToken.None))
        {
            Assert.IsType<ProviderEvent.TextDelta>(e);
            break;
        }

        var second = await Collect(h.Adapter.RunTurnAsync(session, Turn("second", "run-2"), CancellationToken.None));
        Assert.Equal("Two.", Text(Assert.Single(second, e => e is ProviderEvent.TextDelta), "msg_02"));
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(second[^1]).StopReason);
        var transport = Assert.Single(h.Factory.Started);
        Assert.Equal(new string?[] { "user", "control_request", "user" }, transport.SentFrames.Select(f => (string?)f["type"]));
    }

    [Fact]
    public async Task ExplicitInterruptEndsTheTurnAsInterrupted()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) => transport.Emit(Init(SessionA),
                Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Go"}}"""));
            t.OnControlRequest = (transport, id, _) => transport.Emit(ControlOk(id),
                Line($$$"""{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"{{{SessionA}}}"}"""));
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        await h.Adapter.InterruptAsync(session, CancellationToken.None); // idle: nothing is sent
        Assert.Empty(h.Factory.Started[0].SentFrames);

        var events = new List<ProviderEvent>();
        await foreach (var e in h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None))
        {
            events.Add(e);
            if (e is ProviderEvent.TextDelta)
                await h.Adapter.InterruptAsync(session, CancellationToken.None);
        }
        Assert.Equal(TurnStopReason.Interrupted, Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]).StopReason);
    }

    [Fact]
    public async Task StaleOwnersAreFencedAndUnsupportedOperationsSayNo()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var stale = session with { OwnerEpoch = new OwnerEpoch(6) };

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(stale, Turn("go"), CancellationToken.None))));
        Assert.Contains("OwnerEpochMismatch", failed.Message, StringComparison.Ordinal);
        await Assert.ThrowsAsync<InvalidOperationException>(() => h.Adapter.CompactAsync(stale, NativeCompaction(), CancellationToken.None));
        await Assert.ThrowsAsync<InvalidOperationException>(() => h.Adapter.InterruptAsync(stale, CancellationToken.None));
        Assert.Null(h.Adapter.GetCacheWarmth(stale));
        Assert.Empty(h.Factory.Started[0].SentFrames);

        var empty = Assert.IsType<ProviderEvent.TurnFailed>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(session, Turn("   "), CancellationToken.None))));
        Assert.Equal(ProviderFailureKind.Protocol, empty.Failure);

        await Assert.ThrowsAsync<NotSupportedException>(() => h.Adapter.SteerAsync(session,
            new SteerRequest(new CommandId("cmd-steer"), "steer", DeliveryMode.Steer, []), CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() => h.Adapter.ForkAsync(session,
            new ForkRequest(null, new ThreadId("thread-fork"), null, null, true), CancellationToken.None));
    }

    [Fact]
    public async Task ClosingSessionsAndDisposingTheAdapterTearDownEveryProcess()
    {
        var h = new Harness(guids: Sequence(SessionA, SessionB));
        var a = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        await h.Adapter.OpenSessionAsync(OpenRequest(thread: new ThreadId("thread-claude-02")), CancellationToken.None);
        Assert.Equal(2, h.Factory.Started.Count);

        await h.Adapter.CloseSessionAsync(a);
        Assert.True(h.Factory.Started[0].IsClosed);
        Assert.False(h.Factory.Started[1].IsClosed);
        Assert.Single(await Collect(h.Adapter.RunTurnAsync(a, Turn("go"), CancellationToken.None)), e => e is ProviderEvent.TurnFailed);

        await h.DisposeAsync();
        Assert.All(h.Factory.Started, t =>
        {
            Assert.True(t.IsClosed);
            Assert.Equal(1, t.DisposeCalls);
        });
    }

    [Fact]
    public async Task FailedLaunchLeavesNoSessionBehind()
    {
        await using var h = new Harness(guids: Sequence(SessionA, SessionA));
        h.Factory.FailNextStart = true;
        await Assert.ThrowsAsync<IOException>(() => h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        Assert.Equal(SessionA, session.NativeSessionId.Value);
    }

    // ---------------------------------------------------------------- real processes (Linux)

    [Fact]
    public async Task ProcessTransportClosesStdinThenKillsTheWholeProcessTree()
    {
        if (!OperatingSystem.IsLinux())
            return;
        var dir = Directory.CreateTempSubdirectory("noe-claude-proc-");
        try
        {
            string script = WriteScript(dir.FullName, "fake-claude", """
                #!/bin/sh
                sleep 300 &
                echo $! > "$1"
                echo "fake claude started" >&2
                while IFS= read -r line; do
                  printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"s"}'
                done
                wait
                """);
            string pidFile = Path.Combine(dir.FullName, "grandchild.pid");
            var spec = new ClaudeStreamLaunchSpec(ClaudeStreamProcessRole.LiveSession, script, [pidFile], dir.FullName,
                ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions(), configDirectory: dir.FullName),
                TimeSpan.FromMilliseconds(200), 64 * 1024, 4096);

            await using var transport = ProcessClaudeStreamTransport.Start(spec);
            var lines = transport.ReadLinesAsync(CancellationToken.None).GetAsyncEnumerator();
            try
            {
                await transport.SendLineAsync("""{"type":"user"}""", CancellationToken.None);
                Assert.True(await lines.MoveNextAsync().AsTask().WaitAsync(TestTimeout));
                Assert.Contains("\"result\"", lines.Current.Text, StringComparison.Ordinal);
                Assert.False(transport.IsClosed);
                await Assert.ThrowsAsync<ArgumentException>(async () => await transport.SendLineAsync("{}\n{}", CancellationToken.None));

                int grandchild = int.Parse(File.ReadAllText(pidFile).Trim(), CultureInfo.InvariantCulture);
                // stdin EOF ends the loop, but `wait` keeps the script alive: the grace period expires and the tree is killed.
                await transport.CloseAsync().WaitAsync(TestTimeout);
                Assert.True(transport.IsClosed);
                Assert.NotNull(transport.ExitCode);
                Assert.True(await IsGoneAsync(grandchild), $"grandchild {grandchild} survived");
                Assert.False(await lines.MoveNextAsync().AsTask().WaitAsync(TestTimeout)); // stdout reached EOF
                Assert.Contains("fake claude started", transport.StderrDiagnostics, StringComparison.Ordinal);
                await Assert.ThrowsAsync<ObjectDisposedException>(async () => await transport.SendLineAsync("{}", CancellationToken.None));
            }
            finally
            {
                await lines.DisposeAsync();
            }
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task ProcessVersionRunnerParsesOutputAndTimesOutHungBinaries()
    {
        if (!OperatingSystem.IsLinux())
            return;
        var dir = Directory.CreateTempSubdirectory("noe-claude-ver-");
        try
        {
            var env = ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions(), configDirectory: dir.FullName);
            var probe = new ClaudeVersionProbe(new ProcessClaudeCliVersionRunner());
            string ok = WriteScript(dir.FullName, "claude-ok", "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo '2.1.352 (Claude Code)'\n");
            var ready = await probe.ProbeAsync(ok, dir.FullName, env, TimeSpan.FromSeconds(10), CancellationToken.None);
            Assert.Equal(ProbeStatus.Ready, ready.Status);
            Assert.Equal("2.1.352", ready.Version?.ToString());

            string hang = WriteScript(dir.FullName, "claude-hang", "#!/bin/sh\nexec sleep 300\n");
            var watch = Stopwatch.StartNew();
            var hung = await probe.ProbeAsync(hang, dir.FullName, env, TimeSpan.FromMilliseconds(300), CancellationToken.None);
            Assert.Equal(ProbeStatus.Unreachable, hung.Status);
            Assert.True(watch.Elapsed < TimeSpan.FromSeconds(10));

            var missing = await probe.ProbeAsync(Path.Combine(dir.FullName, "no-such-claude"), dir.FullName, env,
                TimeSpan.FromSeconds(5), CancellationToken.None);
            Assert.Equal(ProbeStatus.Unreachable, missing.Status);
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    // ---------------------------------------------------------------- DI

    [Fact]
    public async Task DependencyInjectionRegistersOneKeyedAdapterAndPicksUpTheSeam()
    {
        var factory = new FakeTransportFactory();
        var services = new ServiceCollection();
        services.AddSingleton<IClaudeStreamTransportFactory>(factory);
        services.AddSingleton<IClaudeCliVersionRunner>(new FakeVersionRunner());
        services.AddSingleton<TimeProvider>(new FakeTimeProvider(T0));
        services.AddSingleton<IClaudeTranscriptCompactionSeam>(new StubSeam([CliVersion]));
        services.AddNoeClaudeCodeProvider(o =>
        {
            o.InstanceId = new ProviderInstanceId("claude-di");
            o.VerifiedCompactionCliVersions = [CliVersion];
        });
        services.AddNoeClaudeCodeProvider();

        await using var provider = services.BuildServiceProvider();
        var adapter = provider.GetRequiredService<ClaudeCodeProviderAdapter>();
        Assert.Same(adapter, provider.GetRequiredKeyedService<INoeProviderAdapter>(ClaudeCodeServiceCollectionExtensions.ServiceKey));
        Assert.Same(adapter, Assert.Single(provider.GetServices<INoeProviderAdapter>()));
        Assert.Equal("claude-di", adapter.InstanceId.Value);
        Assert.Equal("claude-code", ClaudeCodeServiceCollectionExtensions.ServiceKey);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        Assert.NotNull(adapter.PreparedCompaction);
        await adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        Assert.Single(factory.Started);
    }

    [Fact]
    public void DependencyInjectionValidatesOptions()
    {
        var services = new ServiceCollection();
        services.AddSingleton<IClaudeStreamTransportFactory>(new FakeTransportFactory());
        services.AddNoeClaudeCodeProvider(o => o.BinaryPath = "--evil");
        using var provider = services.BuildServiceProvider();
        Assert.ThrowsAny<ArgumentException>(() => provider.GetRequiredService<ClaudeCodeProviderAdapter>());
    }

    // ================================================================ R-E06B regressions

    private const string CopyC = "c0c0c0c0-0000-4000-8000-0000000000c1";
    private const UnixFileMode OwnerOnlyMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    // ---- H1: owner fencing on close and resume

    [Fact]
    public async Task ResumingAnOpenSessionFencesStaleEpochsAndUpgradesToAHigherOne()
    {
        await using var h = new Harness();
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
            transport.Emit(SimpleTurnScript(SessionA, "msg_" + prompt, prompt, Usage(1, 1, 0, 0)));
        var epoch7 = await h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionA), CancellationToken.None);

        var same = await Assert.ThrowsAsync<ClaudeSessionFenceException>(() =>
            h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionA), CancellationToken.None));
        Assert.Equal(NoeErrorCode.StaleEpoch, same.Error.Code);
        var lower = await Assert.ThrowsAsync<ClaudeSessionFenceException>(() =>
            h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionA) with { OwnerEpoch = new OwnerEpoch(6) }, CancellationToken.None));
        Assert.Equal(NoeErrorCode.StaleEpoch, lower.Error.Code);
        var otherThread = await Assert.ThrowsAsync<ClaudeSessionFenceException>(() => h.Adapter.OpenSessionAsync(
            OpenRequest(resume: SessionA, thread: new ThreadId("thread-other")) with { OwnerEpoch = new OwnerEpoch(9) },
            CancellationToken.None));
        Assert.Equal(NoeErrorCode.Conflict, otherThread.Error.Code);
        var original = Assert.Single(h.Factory.Started);
        Assert.False(original.IsClosed);

        var epoch8 = await h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionA) with { OwnerEpoch = new OwnerEpoch(8) },
            CancellationToken.None);
        Assert.Equal(2, h.Factory.Started.Count);
        Assert.True(original.IsClosed); // the old owner's CLI is gone before the new owner resumes the transcript
        Assert.Equal(1, original.DisposeCalls);
        var args = h.Factory.Started[1].Spec.Arguments;
        Assert.Equal(SessionA, args[args.ToList().IndexOf("--resume") + 1]);

        var stale = Assert.IsType<ProviderEvent.TurnFailed>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(epoch7, Turn("old"), CancellationToken.None))));
        Assert.Contains("OwnerEpochMismatch", stale.Message, StringComparison.Ordinal);

        // A stale owner's close is a no-op: it can never kill the newer owner's session.
        await h.Adapter.CloseSessionAsync(epoch7);
        Assert.False(h.Factory.Started[1].IsClosed);
        var events = await Collect(h.Adapter.RunTurnAsync(epoch8, Turn("new"), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(2, h.Factory.Started.Count);

        await h.Adapter.CloseSessionAsync(epoch8);
        Assert.True(h.Factory.Started[1].IsClosed);
    }

    // ---- H2: a turn waiting on the gate never relaunches a closed or retired session

    [Fact]
    public async Task ATurnWaitingOnTheGateNeverRelaunchesAClosedSession()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        var interruptSeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) => transport.Emit(Init(SessionA),
                Event(SessionA, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Busy"}}"""));
            t.OnControlRequest = (_, _, _) => interruptSeen.TrySetResult(); // never answered
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var first = h.Adapter.RunTurnAsync(session, Turn("first"), CancellationToken.None).GetAsyncEnumerator();
        Assert.True(await first.MoveNextAsync());
        var firstRest = Task.Run(async () =>
        {
            var rest = new List<ProviderEvent>();
            while (await first.MoveNextAsync())
                rest.Add(first.Current);
            return rest;
        });

        var waiting = Collect(h.Adapter.RunTurnAsync(session, Turn("second", "run-2") with { Delivery = DeliveryMode.Interrupt },
            CancellationToken.None));
        await interruptSeen.Task.WaitAsync(TestTimeout);
        await h.Adapter.CloseSessionAsync(session);

        var refused = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(await waiting.WaitAsync(TestTimeout)));
        Assert.False(refused.Retryable);
        Assert.IsType<ProviderEvent.TurnFailed>((await firstRest.WaitAsync(TestTimeout))[^1]);
        await first.DisposeAsync();
        var only = Assert.Single(h.Factory.Started); // zero orphans: nothing was relaunched for the closed session
        Assert.True(only.IsClosed);
    }

    [Fact]
    public async Task ATurnWaitingDuringAdoptionNeverResumesTheSourceTranscript()
    {
        var seam = new ScriptedSeam([CliVersion]);
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        Task<List<ProviderEvent>>? waiting = null;
        seam.DuringStage = async _ =>
        {
            // Passes the fence now and waits for the gate the adoption holds.
            waiting = Collect(h.Adapter.RunTurnAsync(session, Turn("sneak", "run-sneak") with { Delivery = DeliveryMode.Interrupt },
                CancellationToken.None));
            await Task.Delay(100);
        };

        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        var refused = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(await waiting!.WaitAsync(TestTimeout)));
        Assert.False(refused.Retryable);
        Assert.Equal(2, h.Factory.Started.Count); // the live CLI and the helper; never `--resume <source>` again
        Assert.All(h.Factory.Started, t => Assert.True(t.IsClosed));
    }

    // ---- H3: isolated CLAUDE_CONFIG_DIR

    [Fact]
    public async Task WithoutAConfigDirectoryAPrivateOwnerOnlyDirectoryIsUsedAndDeletedOnDispose()
    {
        var h = new Harness(guids: Sequence(SessionA));
        await h.Adapter.ProbeAsync(CancellationToken.None);
        await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var spec = Assert.Single(h.Factory.Started).Spec;
        string dir = spec.Environment[ClaudeEnvironmentBuilder.ConfigDirVariable];
        Assert.Equal(dir, h.Runner.LastEnvironment![ClaudeEnvironmentBuilder.ConfigDirVariable]);
        Assert.NotEqual(HostEnvironment[ClaudeEnvironmentBuilder.ConfigDirVariable], dir);
        Assert.False(dir.StartsWith(HostEnvironment["HOME"], StringComparison.Ordinal), dir);
        Assert.StartsWith(Path.GetFullPath(Path.GetTempPath()), dir, StringComparison.Ordinal);
        Assert.True(Directory.Exists(dir));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(OwnerOnlyMode, File.GetUnixFileMode(dir));
        Assert.Contains("--strict-mcp-config", spec.Arguments); // no ambient MCP server loads, even without --mcp-config
        Assert.DoesNotContain("--mcp-config", spec.Arguments);
        Assert.Contains("ConfigDirectory = (private per-instance)", h.Options.ToString(), StringComparison.Ordinal);

        await h.DisposeAsync();
        Assert.False(Directory.Exists(dir));
    }

    [Fact]
    public async Task ExplicitConfigDirectoryIsCreatedOwnerOnlyAndUnsafeOnesAreRejected()
    {
        if (OperatingSystem.IsWindows())
            return;
        var root = Directory.CreateTempSubdirectory("noe-claude-cfg-");
        await using var cleanup = new DeleteOnDispose(root);

        string fresh = Path.Combine(root.FullName, "fresh", "config");
        await using (var h = new Harness(o => o.ConfigDirectory = fresh, guids: Sequence(SessionA)))
        {
            await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
            Assert.Equal(fresh, Assert.Single(h.Factory.Started).Spec.Environment[ClaudeEnvironmentBuilder.ConfigDirVariable]);
            Assert.Equal(OwnerOnlyMode, File.GetUnixFileMode(fresh));
        }
        Assert.True(Directory.Exists(fresh)); // an explicit directory is never deleted

        string shared = Path.Combine(root.FullName, "shared");
        Directory.CreateDirectory(shared);
        File.SetUnixFileMode(shared, OwnerOnlyMode | UnixFileMode.GroupRead | UnixFileMode.GroupExecute
            | UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
        await using (var h = new Harness(o => o.ConfigDirectory = shared, guids: Sequence(SessionA)))
        {
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None));
            Assert.Contains("0755", refused.Message, StringComparison.Ordinal);
            await Assert.ThrowsAsync<InvalidOperationException>(() => h.Adapter.ProbeAsync(CancellationToken.None));
            Assert.Empty(h.Factory.Started);
        }

        string link = Path.Combine(root.FullName, "link");
        Directory.CreateSymbolicLink(link, fresh);
        await using (var h = new Harness(o => o.ConfigDirectory = link, guids: Sequence(SessionA)))
        {
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None));
            Assert.Contains("symbolic link", refused.Message, StringComparison.Ordinal);
            Assert.Empty(h.Factory.Started);
        }
    }

    // ---- M1: a consumer that stops at TurnCompleted has not abandoned the turn

    [Fact]
    public async Task StoppingAtTurnCompletedNeitherInterruptsNorRelaunchesTheCli()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
            transport.Emit(SimpleTurnScript(SessionA, "msg_" + prompt, prompt, Usage(1, 1, 0, 0)));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        await foreach (var e in h.Adapter.RunTurnAsync(session, Turn("one"), CancellationToken.None))
            if (e is ProviderEvent.TurnCompleted)
                break;

        var second = await Collect(h.Adapter.RunTurnAsync(session, Turn("two", "run-2"), CancellationToken.None));
        Assert.Equal("two", Text(Assert.Single(second, e => e is ProviderEvent.TextDelta), "msg_two"));
        Assert.IsType<ProviderEvent.TurnCompleted>(second[^1]);
        var transport = Assert.Single(h.Factory.Started);
        Assert.Equal(new string?[] { "user", "user" }, transport.SentFrames.Select(f => (string?)f["type"]));
    }

    // ---- M2: a cancelled in-flight prompt never answers into the next turn

    [Fact]
    public async Task ACancelledInFlightPromptNeverAnswersIntoTheNextTurn()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, prompt) => transport.Emit(
                SimpleTurnScript(SessionA, "msg_" + prompt, prompt.ToUpperInvariant(), Usage(1, 1, 0, 0)));
            t.OnControlRequest = (transport, id, _) => transport.Emit(ControlOk(id));
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var cli = Assert.Single(h.Factory.Started);
        cli.HoldNextUserWrite();

        using var cts = new CancellationTokenSource();
        var first = Collect(h.Adapter.RunTurnAsync(session, Turn("one"), cts.Token));
        await cli.HeldWriteStarted.Task.WaitAsync(TestTimeout);
        await cts.CancelAsync();
        await Task.Delay(50);
        cli.ReleaseHeldWrite(); // the prompt reaches the CLI after all

        var firstEvents = await first.WaitAsync(TestTimeout);
        Assert.Equal(TurnStopReason.Interrupted, Assert.IsType<ProviderEvent.TurnCompleted>(firstEvents[^1]).StopReason);

        var second = await Collect(h.Adapter.RunTurnAsync(session, Turn("two", "run-2"), CancellationToken.None));
        Assert.Equal(new[] { "TWO" }, second.OfType<ProviderEvent.TextDelta>().Select(d => d.Text));
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(second[^1]).StopReason);
        Assert.Same(cli, Assert.Single(h.Factory.Started)); // interrupted and drained, never left running unsupervised
        Assert.Equal(new string?[] { "user", "control_request", "user" }, cli.SentFrames.Select(f => (string?)f["type"]));
    }

    // ---- M3: saturating usage

    [Fact]
    public async Task ExtremeWireTokenCountsAndCostsSaturateInsteadOfOverflowing()
    {
        string huge = Usage(long.MaxValue, long.MaxValue, long.MaxValue, long.MaxValue);
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) => transport.Emit(
            Init(SessionA),
            Event(SessionA, $$$"""{"type":"message_start","message":{"id":"msg_01","usage":{{{huge}}}}}"""),
            Assistant(SessionA, Guid.NewGuid().ToString("D"), "msg_01", """[{"type":"text","text":"a"}]""", huge),
            Event(SessionA, """{"type":"message_stop"}"""),
            Event(SessionA, $$$"""{"type":"message_start","message":{"id":"msg_02","usage":{{{huge}}}}}"""),
            Assistant(SessionA, Guid.NewGuid().ToString("D"), "msg_02", """[{"type":"text","text":"b"}]""", huge),
            Event(SessionA, """{"type":"message_stop"}"""),
            Result(SessionA, cost: "79228162514264337593543950335", usage: huge));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);

        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(new TokenUsage(1L << 53, 1L << 53, 1L << 53, 1L << 53, 0, 1_000_000_000m), completed.Usage);
        Assert.Equal(4 * (1L << 53), completed.Usage.Total);
        Assert.True((completed.Usage + completed.Usage).Total > 0); // downstream sums stay far from overflow
        var updates = events.OfType<ProviderEvent.UsageUpdated>().ToList();
        Assert.Equal(2, updates.Count);
        Assert.All(updates, u => Assert.Equal(u.Usage.Total, u.UsedContextTokens));
    }

    // ---- M4: discard and adopt never both win

    [Fact]
    public async Task DiscardAndAdoptionClaimThePreparedCopyExactlyOnce()
    {
        var discardFirst = new ScriptedSeam([CliVersion]);
        var (h1, session1, prepared1, handle1) = await PrepareScriptedAdoptionAsync(discardFirst);
        await using (h1)
        {
            await prepared1.DiscardAsync(handle1, CancellationToken.None);
            var refused = await prepared1.AdoptAsync(session1, handle1, Intent(session1, handle1), CancellationToken.None);
            Assert.Equal(CompactionOutcomeKind.Failed, refused.Kind);
            Assert.Contains("already consumed", refused.Reason, StringComparison.Ordinal);
            Assert.DoesNotContain(nameof(IClaudeTranscriptCompactionSeam.StageAsync), discardFirst.Calls);
            Assert.IsType<ProviderEvent.TurnCompleted>(
                (await Collect(h1.Adapter.RunTurnAsync(session1, Turn("still-live", "run-live"), CancellationToken.None)))[^1]);
        }

        var adoptFirst = new ScriptedSeam([CliVersion]);
        var (h2, session2, prepared2, handle2) = await PrepareScriptedAdoptionAsync(adoptFirst);
        await using (h2)
        {
            // The adoption claimed the copy before staging: a discard racing it is a no-op, not a second winner.
            adoptFirst.DuringStage = ct => prepared2.DiscardAsync(handle2, ct);
            var outcome = await prepared2.AdoptAsync(session2, handle2, Intent(session2, handle2), CancellationToken.None);
            Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
            Assert.Equal(PreparedCompactionValidity.NotReady,
                await prepared2.CheckValidityAsync(handle2, handle2.SourceCursor, Epoch, CancellationToken.None));
        }
    }

    // ---- M5: expanded redaction

    [Theory]
    [InlineData("api_key=abc123xyz", "abc123xyz")]
    [InlineData("{\"apiKey\":\"s3cr3t-value\"}", "s3cr3t-value")]
    [InlineData("{\"access_token\": \"tok-123\"}", "tok-123")]
    [InlineData("refresh_token=rt-xyz&x=1", "rt-xyz")]
    [InlineData("token: tokval", "tokval")]
    [InlineData("password: hunter2", "hunter2")]
    [InlineData("passwd=hunter2", "hunter2")]
    [InlineData("pwd=hunter2", "hunter2")]
    [InlineData("client_secret='cs-abc'", "cs-abc")]
    [InlineData("secret=topsecret", "topsecret")]
    [InlineData("AccountKey=abcDEF==;Endpoint=x", "abcDEF==")]
    [InlineData("private_key: \"-----BEGIN KEY-----\"", "BEGIN KEY")]
    [InlineData("https://user:p4ssw0rd@example.com/repo", "p4ssw0rd")]
    [InlineData("https://:p4ssw0rd@example.com/repo", "p4ssw0rd")]
    [InlineData("Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz")]
    [InlineData("authorization=Token abc123", "abc123")]
    [InlineData("curl -H 'Authorization: Bearer abc.def'", "abc.def")]
    [InlineData("x-api-key: k-123", "k-123")]
    [InlineData("X-Api-Key=k-123", "k-123")]
    [InlineData("Bearer xyz", "xyz")]
    public void SecretRedactorCoversPairsHeadersUrlsAndShortBearerTokens(string text, string secret)
    {
        string scrubbed = ClaudeSecretRedactor.Scrub(text);
        Assert.DoesNotContain(secret, scrubbed);
        Assert.Contains(ClaudeSecretRedactor.Redacted, scrubbed);
    }

    [Fact]
    public void SecretRedactorKeepsKeyNamesAndLeavesUsageFieldsAlone()
    {
        Assert.Equal("api_key=[redacted] next", ClaudeSecretRedactor.Scrub("api_key=abc next"));
        Assert.Equal("https://[redacted]@host/x", ClaudeSecretRedactor.Scrub("https://user:pw@host/x"));
        Assert.Equal("Authorization: [redacted]", ClaudeSecretRedactor.Scrub("Authorization: Basic dXNlcjpwYXNz"));
        const string usage = """{"input_tokens":12,"max_tokens":4096,"cache_read_input_tokens":3,"apiKeySource":"none"}""";
        Assert.Equal(usage, ClaudeSecretRedactor.Scrub(usage));
    }

    // ---- M6: native /compact under cancellation or process loss

    [Fact]
    public async Task NativeCompactKilledBeforeItsResultIsUncertainAndColdensTheCache()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, prompt) =>
        {
            if (prompt == "/compact")
            {
                transport.Emit(Init(SessionA), Line(
                    $$$"""{"type":"system","subtype":"status","status":"compacting","session_id":"{{{SessionA}}}"}"""));
                transport.Exit(137, "Killed");
            }
            else
            {
                transport.Emit(SimpleTurnScript(SessionA, "msg_01", "Warm.", Usage(3, 1, 40_000, 0)));
            }
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        await Collect(h.Adapter.RunTurnAsync(session, Turn("warm up"), CancellationToken.None));
        Assert.True(h.Adapter.GetCacheWarmth(session)!.IsWarm);

        var outcome = await h.Adapter.CompactAsync(session, NativeCompaction(), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Contains("uncertain", outcome.Reason, StringComparison.Ordinal);
        Assert.False(h.Adapter.GetCacheWarmth(session)!.IsWarm);
    }

    [Fact]
    public async Task NativeCompactCancelledAfterItsBoundaryReportsTheCompletedCompaction()
    {
        await using var h = new Harness(o =>
        {
            o.ControlResponseTimeout = TimeSpan.FromMilliseconds(250);
            o.InterruptDrainTimeout = TimeSpan.FromMilliseconds(250);
        }, guids: Sequence(SessionA));
        var boundarySeen = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Factory.OnStart = t =>
        {
            t.OnUserMessage = (transport, _) =>
            {
                transport.Emit(Init(SessionA), Line(
                    $$$"""{"type":"system","subtype":"compact_boundary","session_id":"{{{SessionA}}}","uuid":"{{{Guid.NewGuid():D}}}","compact_metadata":{"trigger":"manual","pre_tokens":120000,"post_tokens":15000}}"""));
                boundarySeen.TrySetResult();
            };
            t.OnControlRequest = (_, _, _) => { }; // the CLI never settles: it is torn down
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        using var cts = new CancellationTokenSource();
        var compact = h.Adapter.CompactAsync(session, NativeCompaction(), cts.Token);
        await boundarySeen.Task.WaitAsync(TestTimeout);
        await h.Factory.Started[0].WaitUntilReadAsync();
        await Task.Delay(50);
        await cts.CancelAsync();

        var outcome = await compact.WaitAsync(TestTimeout);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(120_000, outcome.TokensBefore);
        Assert.Equal(15_000, outcome.TokensAfter);
        Assert.Contains("ended without a result", outcome.Reason, StringComparison.Ordinal);
        Assert.True(h.Factory.Started[0].IsClosed);
    }

    // ---- M7: the pointer swap commits before Compacted

    [Fact]
    public async Task AdoptionCommitsThePointerBeforeReportingCompacted()
    {
        var seam = new ScriptedSeam([CliVersion]);
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);

        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(new[] { "Prepare", "StageAsync", "CommitAsync" }, seam.Calls);
        Assert.Equal(80_000, outcome.TokensBefore);
        Assert.Equal(12_000, outcome.TokensAfter);
        Assert.Equal(SessionA, outcome.RetiredProviderThreadId?.Value);
        Assert.Contains($"committed intent {CopyC}", outcome.Reason, StringComparison.Ordinal);
        Assert.Contains($"ResumeToken={CopyC}", outcome.Reason, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AnUncertainCommitNeverReportsCompactedNorResumesTheSource(bool throws)
    {
        var seam = new ScriptedSeam([CliVersion]);
        if (throws)
            seam.CommitThrows = new IOException("pointer store unreachable");
        else
            seam.Commit = _ => ClaudeSeamResult<ClaudeTranscriptCommitted>.Fail("NeedsYouBlockNativeCompact");
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;

        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Contains("uncertain", outcome.Reason, StringComparison.Ordinal);
        Assert.Contains("recovery", outcome.Reason, StringComparison.Ordinal);
        Assert.Equal("CommitAsync", seam.Calls[^1]);

        // Fail closed: the source is not resumed, by a turn or by a native /compact fallback.
        Assert.IsType<ProviderEvent.TurnFailed>(
            Assert.Single(await Collect(h.Adapter.RunTurnAsync(session, Turn("after"), CancellationToken.None))));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            h.Adapter.CompactAsync(session, NativeCompaction(), CancellationToken.None));
        Assert.Equal(2, h.Factory.Started.Count);
        Assert.All(h.Factory.Started, t => Assert.True(t.IsClosed));
    }

    // ---- L1: a failing process-tree kill never stops close or dispose

    [Fact]
    public void ProcessKillFailuresIncludingAggregateExceptionsAreAbsorbed()
    {
        var tryKill = typeof(ProcessClaudeStreamTransport).GetMethod("TryKill", BindingFlags.NonPublic | BindingFlags.Static)!;
        bool Kill(Action action) => (bool)tryKill.Invoke(null, [action])!;
        Assert.False(Kill(() => throw new AggregateException(new Win32Exception(1, "Operation not permitted"))));
        Assert.False(Kill(() => throw new InvalidOperationException("No process is associated with this object.")));
        Assert.False(Kill(() => throw new Win32Exception(3, "No such process")));
        Assert.True(Kill(() => { }));
        var unrelated = Assert.Throws<TargetInvocationException>(() => Kill(() => throw new ArgumentException("bug")));
        Assert.IsType<ArgumentException>(unrelated.InnerException);
    }

    // ---- L2: a backward clock step never extends warmth past one TTL

    [Fact]
    public void CacheWarmthNeverExceedsOneTtlWhenTheClockStepsBackwards()
    {
        var time = new FakeTimeProvider(T0);
        var cache = new ClaudeCachePolicy(time);
        cache.RecordCacheActivity(T0, 1_000, 0);
        time.Advance(-TimeSpan.FromHours(2));
        var snapshot = cache.Snapshot();
        Assert.True(snapshot.IsWarm);
        Assert.Equal(cache.EffectiveTtl - ClaudeCachePolicy.CompactionSafetyMargin, snapshot.RemainingBeforeSafetyMargin);
    }

    // ================================================================ R-REE06B / FX-E06B2 regressions

    // ---- MED-1: blocked stdin write teardown and adapter disposal

    [Fact]
    public void ProcessStandardInputCloseFailuresAreAbsorbed()
    {
        var tryClose = typeof(ProcessClaudeStreamTransport).GetMethod("TryCloseStandardInput", BindingFlags.NonPublic | BindingFlags.Static)!;
        bool Close(Action action) => (bool)tryClose.Invoke(null, [action])!;
        Assert.False(Close(() => throw new InvalidOperationException("Pipe write in progress.")));
        Assert.False(Close(() => throw new IOException("Broken pipe.")));
        Assert.False(Close(() => throw new ObjectDisposedException("stdin")));
        Assert.True(Close(() => { }));
        var unrelated = Assert.Throws<TargetInvocationException>(() => Close(() => throw new ArgumentException("bug")));
        Assert.IsType<ArgumentException>(unrelated.InnerException);
    }

    [Fact]
    public async Task ProcessTransportClosesAndKillsChildWhenStdinWriteIsBlocked()
    {
        if (!OperatingSystem.IsLinux())
            return;
        var dir = Directory.CreateTempSubdirectory("noe-claude-blocked-stdin-");
        try
        {
            // Never reads stdin so a large write blocks on the full pipe; also ignores stdin EOF.
            string script = WriteScript(dir.FullName, "fake-claude-block", """
                #!/bin/sh
                exec sleep 300
                """);
            var spec = new ClaudeStreamLaunchSpec(ClaudeStreamProcessRole.LiveSession, script, [], dir.FullName,
                ClaudeEnvironmentBuilder.Build(new ClaudeCodeProviderOptions(), configDirectory: dir.FullName),
                TimeSpan.FromMilliseconds(150), 64 * 1024, 4096);

            await using var transport = ProcessClaudeStreamTransport.Start(spec);
            // 2 MiB comfortably exceeds the default Linux pipe buffer (64 KiB) so SendLineAsync stays blocked in WriteAsync.
            string bigPayload = "{\"type\":\"user\",\"data\":\"" + new string('x', 2 * 1024 * 1024) + "\"}";
            var blockedWrite = transport.SendLineAsync(bigPayload, CancellationToken.None).AsTask();
            await Task.Delay(100);

            await transport.CloseAsync().WaitAsync(TestTimeout);
            Assert.True(transport.IsClosed);
            Assert.NotNull(transport.ExitCode);
            // Once the child is killed, the blocked write settles (normally failing on the broken pipe) rather than hanging.
            try
            {
                await blockedWrite.WaitAsync(TestTimeout);
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
            {
            }
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task AdapterDisposeStillDisposesRemainingSessionsWhenOneThrows()
    {
        const string SessionC = "5e55a0f0-0000-4000-8000-0000000000c3";
        var h = new Harness(guids: Sequence(SessionA, SessionB, SessionC));
        await h.Adapter.OpenSessionAsync(OpenRequest(thread: new ThreadId("t1")), CancellationToken.None);
        await h.Adapter.OpenSessionAsync(OpenRequest(thread: new ThreadId("t2")), CancellationToken.None);
        await h.Adapter.OpenSessionAsync(OpenRequest(thread: new ThreadId("t3")), CancellationToken.None);
        string configDir = h.Adapter.EffectiveConfigDirectory;
        Assert.True(Directory.Exists(configDir));

        h.Factory.Started[0].DisposeThrows = new IOException("simulated teardown failure");
        h.Factory.Started[1].DisposeThrows = new InvalidOperationException("second failure");

        await h.DisposeAsync();

        Assert.All(h.Factory.Started, t =>
        {
            Assert.True(t.IsClosed);
            Assert.Equal(1, t.DisposeCalls);
        });
        Assert.False(Directory.Exists(configDir));
    }

    // ---- MED-2: workspace settings isolation

    [Fact]
    public async Task LaunchSpecAlwaysIsolatesWorkspaceSettingsWithSettingSourcesUser()
    {
        var seam = new ScriptedSeam([CliVersion]);
        var (h, _, _, _) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        Assert.Equal(2, h.Factory.Started.Count);
        foreach (var started in h.Factory.Started)
        {
            var args = started.Spec.Arguments.ToList();
            int idx = args.IndexOf("--setting-sources");
            Assert.True(idx >= 0, $"Missing --setting-sources for role {started.Spec.Role}");
            Assert.True(idx + 1 < args.Count);
            Assert.Equal("user", args[idx + 1]);
        }

        // Verify resume also includes --setting-sources user.
        await h.Adapter.OpenSessionAsync(OpenRequest(resume: SessionB, thread: new ThreadId("thread-resume")), CancellationToken.None);
        var resumeArgs = h.Factory.Started[^1].Spec.Arguments.ToList();
        int resumeIdx = resumeArgs.IndexOf("--setting-sources");
        Assert.True(resumeIdx >= 0);
        Assert.Equal("user", resumeArgs[resumeIdx + 1]);
    }

    // ---- LOW-4: effective config directory property

    [Fact]
    public async Task EffectiveConfigDirectoryExposesResolvedPrivateAndExplicitPaths()
    {
        string privateDir;
        await using (var h = new Harness(guids: Sequence(SessionA)))
        {
            privateDir = h.Adapter.EffectiveConfigDirectory;
            Assert.True(Directory.Exists(privateDir));
            await h.Adapter.ProbeAsync(CancellationToken.None);
            await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
            Assert.Equal(privateDir, h.Runner.LastEnvironment![ClaudeEnvironmentBuilder.ConfigDirVariable]);
            Assert.Equal(privateDir, Assert.Single(h.Factory.Started).Spec.Environment[ClaudeEnvironmentBuilder.ConfigDirVariable]);
        }
        Assert.False(Directory.Exists(privateDir));

        var root = Directory.CreateTempSubdirectory("noe-claude-eff-");
        await using var cleanup = new DeleteOnDispose(root);
        string explicitDir = Path.Combine(root.FullName, "nested", "..", "explicit");
        await using (var h = new Harness(o => o.ConfigDirectory = explicitDir, guids: Sequence(SessionA)))
        {
            Assert.Equal(Path.GetFullPath(explicitDir), h.Adapter.EffectiveConfigDirectory);
            Assert.True(Directory.Exists(Path.GetFullPath(explicitDir)));
        }
        Assert.True(Directory.Exists(Path.GetFullPath(explicitDir)));
    }

    // ---- LOW-6: adoption source-exit and IsCurrent race

    [Fact]
    public async Task AdoptionWaitsForConcurrentSourceShutdownBeforeReportingExit()
    {
        var seam = new ScriptedSeam([CliVersion]);
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        var sourceTransport = h.Factory.Started[0];
        var closeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseClose = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        sourceTransport.OnCloseAsync = async _ =>
        {
            closeEntered.TrySetResult();
            await releaseClose.Task;
        };

        using var bridgeDeadline = new CancellationTokenSource();
        seam.CloseToken = bridgeDeadline.Token;
        Task? closeTask = null;
        seam.BeforeSourceClose = async () =>
        {
            // Trigger a concurrent close that removes _connection and starts shutting down sourceTransport,
            // while holding the shutdown open until releaseClose fires.
            closeTask = h.Adapter.CloseSessionAsync(session);
            await closeEntered.Task.WaitAsync(TestTimeout);
        };

        try
        {
            var adoptTask = prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
            await closeEntered.Task.WaitAsync(TestTimeout);
            await Task.Delay(50);
            // The concurrent shutdown has not finished yet, so AdoptAsync must still be waiting (not reporting exited=true).
            Assert.False(adoptTask.IsCompleted);

            // Cancelling the bridge exit deadline while shutdown is still running must return WriterNotExited (false), never true.
            await bridgeDeadline.CancelAsync();
            var outcome = await adoptTask.WaitAsync(TestTimeout);
            Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
            Assert.Contains("exit was not confirmed", outcome.Reason, StringComparison.Ordinal);
            Assert.DoesNotContain(nameof(IClaudeTranscriptCompactionSeam.CommitAsync), seam.Calls);
        }
        finally
        {
            releaseClose.TrySetResult();
            if (closeTask is not null)
                await closeTask.WaitAsync(TestTimeout);
        }
    }

    [Fact]
    public async Task AdoptionRejectsStaleSessionBeforeCommitAsync()
    {
        var seam = new ScriptedSeam([CliVersion]);
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        seam.DuringStage = async _ =>
        {
            // Concurrent close completes cleanly after source exit was confirmed, before CommitAsync runs.
            await h.Adapter.CloseSessionAsync(session);
        };

        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Contains("stale", outcome.Reason, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(nameof(IClaudeTranscriptCompactionSeam.CommitAsync), seam.Calls);
    }

    // ---- LOW-7: non-backtracking redactor and expanded leak patterns

    [Fact]
    public void SecretRedactorHandlesAdversarialInputLinearly()
    {
        _ = ClaudeSecretRedactor.Scrub("warmup api_key=abc");
        string adversarial = string.Concat(Enumerable.Repeat("a-", 2000));
        var sw = Stopwatch.StartNew();
        string result = ClaudeSecretRedactor.Scrub(adversarial, maxChars: 4000);
        sw.Stop();
        Assert.Equal(adversarial, result);
        Assert.True(sw.Elapsed < TimeSpan.FromMilliseconds(20), $"Redactor took {sw.Elapsed.TotalMilliseconds:F2} ms");
    }

    [Theory]
    [InlineData("{\"bearerToken\":\"bt-secret-123\"}", "bt-secret-123")]
    [InlineData("bearerToken=bt-secret-456", "bt-secret-456")]
    [InlineData("Cookie: session=abc; csrf=xyz", "abc")]
    [InlineData("Cookie: session=abc; csrf=xyz", "xyz")]
    [InlineData("Set-Cookie: sid=supersecret; HttpOnly", "supersecret")]
    [InlineData("claude --api-key my-cli-key-999", "my-cli-key-999")]
    [InlineData("https://user:p@ss@example.com/repo", "p@ss")]
    [InlineData("https://user:pa/ss@example.com/repo", "pa/ss")]
    [InlineData("https://user:p/a@ss@example.com/repo", "p/a@ss")]
    public void SecretRedactorCoversAdditionalLeakPatterns(string text, string secret)
    {
        string scrubbed = ClaudeSecretRedactor.Scrub(text);
        Assert.DoesNotContain(secret, scrubbed);
        Assert.Contains(ClaudeSecretRedactor.Redacted, scrubbed);
    }

    [Fact]
    public void SecretRedactorPreservesScopedPathsQueryEmailsAndUsageFields()
    {
        Assert.Equal("https://[redacted]@host/@scope/pkg", ClaudeSecretRedactor.Scrub("https://user:pw@host/@scope/pkg"));
        Assert.Equal("https://[redacted]@host/x?email=a@b.com", ClaudeSecretRedactor.Scrub("https://user:pw@host/x?email=a@b.com"));
        const string usage = """{"input_tokens":12,"output_tokens":34,"max_tokens":4096,"cache_read_input_tokens":3,"apiKeySource":"none"}""";
        Assert.Equal(usage, ClaudeSecretRedactor.Scrub(usage));
    }

    // ---- LOW-8: monotonic warmth elapsed time

    [Fact]
    public void CacheWarmthUsesMonotonicElapsedTimeWhenUtcJumpsBackwards()
    {
        var time = new FakeTimeProvider(T0);
        var cache = new ClaudeCachePolicy(time);
        cache.RecordCacheActivity(T0, 1_000, 0);

        time.Advance(TimeSpan.FromMinutes(2));
        time.JumpUtc(-TimeSpan.FromHours(1));
        var warm = cache.Snapshot();
        Assert.True(warm.IsWarm);
        Assert.Equal(TimeSpan.FromMinutes(3) - ClaudeCachePolicy.CompactionSafetyMargin, warm.RemainingBeforeSafetyMargin);

        time.Advance(TimeSpan.FromMinutes(2) + TimeSpan.FromSeconds(30)); // total monotonic elapsed: 4m30s (cold)
        time.JumpUtc(-TimeSpan.FromHours(2));
        var cold = cache.Snapshot();
        Assert.False(cold.IsWarm);
        Assert.Equal(TimeSpan.Zero, cold.RemainingBeforeSafetyMargin);
    }

    // ---- L3: a directly registered adapter still joins IEnumerable<INoeProviderAdapter>

    [Fact]
    public async Task ADirectlyRegisteredAdapterIsEnumeratedExactlyOnce()
    {
        var factory = new FakeTransportFactory();
        await using var direct = new ClaudeCodeProviderAdapter(new ClaudeCodeProviderOptions(), factory, new FakeVersionRunner());
        var services = new ServiceCollection();
        services.AddSingleton(direct);
        services.AddSingleton<IClaudeStreamTransportFactory>(factory);
        services.AddNoeClaudeCodeProvider();
        services.AddNoeClaudeCodeProvider();

        await using var provider = services.BuildServiceProvider();
        Assert.Same(direct, Assert.Single(provider.GetServices<INoeProviderAdapter>()));
        Assert.Same(direct, provider.GetRequiredKeyedService<INoeProviderAdapter>(ClaudeCodeServiceCollectionExtensions.ServiceKey));
    }

    // ---- L4: session_id drift never rebinds the session

    [Fact]
    public async Task SessionIdDriftIsReportedButNeverRebindsTheSession()
    {
        await using var h = new Harness(guids: Sequence(SessionA));
        int launches = 0;
        h.Factory.OnStart = t => t.OnUserMessage = ++launches == 1
            ? (transport, _) => transport.Emit(SimpleTurnScript(SessionB, "msg_01", "Drift.", Usage(1, 1, 0, 0)))
            : (transport, _) => transport.Emit(SimpleTurnScript(SessionA, "msg_02", "Back.", Usage(1, 1, 0, 0)));
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);

        var events = await Collect(h.Adapter.RunTurnAsync(session, Turn("go"), CancellationToken.None));
        var drift = Assert.Single(events.OfType<ProviderEvent.RawDiagnostic>());
        Assert.Equal("claude.session_id.drift", drift.Source);
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.NotNull(h.Adapter.GetCacheWarmth(session)); // still keyed under the bound session ID

        h.Factory.Started[0].Exit(1);
        var again = await Collect(h.Adapter.RunTurnAsync(session, Turn("again", "run-2"), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(again[^1]);
        var relaunch = h.Factory.Started[1];
        Assert.Equal(SessionA, relaunch.Spec.Arguments[relaunch.Spec.Arguments.ToList().IndexOf("--resume") + 1]);
        Assert.Equal(SessionA, (string?)Assert.Single(relaunch.SentFrames)["session_id"]);
    }

    // ---- L5: credentials are never serialized

    [Fact]
    public void CredentialOptionsAreNeverSerialized()
    {
        foreach (string name in new[] { nameof(ClaudeCodeProviderOptions.ApiKey), nameof(ClaudeCodeProviderOptions.OAuthToken) })
            Assert.NotNull(typeof(ClaudeCodeProviderOptions).GetProperty(name)!.GetCustomAttribute<JsonIgnoreAttribute>());
        var options = new ClaudeCodeProviderOptions { ApiKey = ExplicitApiKey, OAuthToken = "sk-ant-oat01-EXPLICITOAUTH0123456789" };
        string json = JsonSerializer.Serialize(options);
        Assert.DoesNotContain(ExplicitApiKey, json, StringComparison.Ordinal);
        Assert.DoesNotContain("EXPLICITOAUTH", json, StringComparison.Ordinal);
    }

    // ---- L6: the bridge's deadline reaches the source shutdown; the grace period is capped

    [Fact]
    public async Task AdoptionForwardsTheBridgeTokenIntoTheSourceShutdown()
    {
        using var bridgeDeadline = new CancellationTokenSource();
        var seam = new ScriptedSeam([CliVersion]) { CloseToken = bridgeDeadline.Token };
        var (h, session, prepared, handle) = await PrepareScriptedAdoptionAsync(seam);
        await using var scope = h;
        var outcome = await prepared.AdoptAsync(session, handle, Intent(session, handle), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Contains(bridgeDeadline.Token, h.Factory.Started[0].CloseTokens);
    }

    [Fact]
    public void ShutdownGracePeriodIsCapped()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), ClaudeCodeProviderOptions.MaxShutdownGracePeriod);
        new ClaudeCodeProviderOptions { ShutdownGracePeriod = ClaudeCodeProviderOptions.MaxShutdownGracePeriod }.Validate();
        Assert.ThrowsAny<ArgumentException>(() =>
            new ClaudeCodeProviderOptions { ShutdownGracePeriod = TimeSpan.FromSeconds(31) }.Validate());
    }

    // ---- L7: a stalled consumer never buffers unbounded parsed frames

    [Fact]
    public async Task AStalledConsumerBuffersABoundedNumberOfFrames()
    {
        const int heartbeats = 3_000;
        const int capacity = 2_048;
        await using var h = new Harness(guids: Sequence(SessionA));
        h.Factory.OnStart = t => t.OnUserMessage = (transport, _) =>
        {
            transport.Emit(Enumerable.Repeat("""{"type":"keep_alive"}""", heartbeats));
            transport.Emit(Result(SessionA, usage: Usage(1, 1, 0, 0)));
        };
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        var turn = h.Adapter.RunTurnAsync(session, Turn("flood"), CancellationToken.None).GetAsyncEnumerator();
        try
        {
            Assert.True(await turn.MoveNextAsync()); // the consumer now stalls
            var cli = Assert.Single(h.Factory.Started);
            var deadline = DateTime.UtcNow + TestTimeout;
            while (cli.Consumed < capacity && DateTime.UtcNow < deadline)
                await Task.Delay(10);
            await Task.Delay(200);
            Assert.InRange(cli.Consumed, capacity, capacity + 8);

            int seen = 1;
            ProviderEvent last = turn.Current;
            while (await turn.MoveNextAsync())
            {
                last = turn.Current;
                if (last is ProviderEvent.Heartbeat)
                    seen++;
            }
            Assert.Equal(heartbeats, seen);
            Assert.IsType<ProviderEvent.TurnCompleted>(last);
        }
        finally
        {
            await turn.DisposeAsync();
        }
    }

    /// <summary>Probes, opens, settles one turn and prepares a scripted bridge copy ready for adoption.</summary>
    private static async Task<(Harness H, ProviderSession Session, IPreparedCompactionSupport Prepared, PreparedCompactionHandle Handle)>
        PrepareScriptedAdoptionAsync(ScriptedSeam seam)
    {
        var h = new Harness(o => o.VerifiedCompactionCliVersions = [CliVersion], seam: seam, guids: Sequence(SessionA, CopyC));
        h.Factory.OnStart = t =>
        {
            if (t.Spec.Role == ClaudeStreamProcessRole.CompactionHelper)
                t.OnUserMessage = (transport, _) => transport.Emit(CompactScript(CopyC, 80_000, 12_000));
            else
                t.OnUserMessage = (transport, prompt) =>
                    transport.Emit(SimpleTurnScript(SessionA, "msg_" + prompt, prompt, Usage(2, 1, 0, 0)));
        };
        await h.Adapter.ProbeAsync(CancellationToken.None);
        var prepared = h.Adapter.PreparedCompaction!;
        var session = await h.Adapter.OpenSessionAsync(OpenRequest(), CancellationToken.None);
        Assert.IsType<ProviderEvent.TurnCompleted>(
            (await Collect(h.Adapter.RunTurnAsync(session, Turn("settle"), CancellationToken.None)))[^1]);
        var result = await prepared.PrepareAsync(session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null), CancellationToken.None);
        Assert.True(result.IsSuccess, result.Error?.Message);
        return (h, session, prepared, result.Value);
    }

    // ================================================================ helpers

    private static OpenSessionRequest OpenRequest(string? resume = null, ThreadId? thread = null) => new(
        ThreadId: thread ?? Thread,
        OwnerEpoch: Epoch,
        ProjectId: new ProjectId("proj-noe"),
        WorkspacePath: Path.GetTempPath(),
        Profile: Profile,
        SandboxId: null,
        EnvironmentRef: "env-replay",
        GrantRef: new GrantId("grant-replay"),
        McpServers: [],
        Skills: [],
        ResumeToken: resume);

    private static TurnRequest Turn(string prompt, string run = "run-1") => new(
        new RunId(run), new CommandId("cmd-" + run), prompt, [], DeliveryMode.Queue, Profile, TurnBudget.Unbounded, true);

    private static CompactionRequest NativeCompaction() =>
        new(CompactionMode.Native, CompactionTrigger.Manual, new CommandId("cmd-compact"), null, null);

    private static CompactionAdoptionIntent Intent(ProviderSession session, PreparedCompactionHandle handle) => new(
        session.NativeSessionId, handle.CopySessionId, handle.SourceDigest, handle.CopyDigest, session.ThreadId, session.OwnerEpoch,
        CompactionAdoptionState.Adopting, T0, null);

    private static Func<Guid> Sequence(params string[] ids)
    {
        var queue = new Queue<Guid>(ids.Select(Guid.Parse));
        return () => queue.Dequeue();
    }

    private static async Task<List<ProviderEvent>> Collect(IAsyncEnumerable<ProviderEvent> events)
    {
        var list = new List<ProviderEvent>();
        await foreach (var e in events)
            list.Add(e);
        return list;
    }

    private static string Text(ProviderEvent e, string messageId)
    {
        var delta = Assert.IsType<ProviderEvent.TextDelta>(e);
        Assert.Equal(messageId, delta.MessageId);
        return delta.Text;
    }

    private static void AssertStamped(IReadOnlyList<ProviderEvent> events, ProviderInstanceId instance, RunId run)
    {
        for (int i = 0; i < events.Count; i++)
        {
            Assert.Equal(instance, events[i].InstanceId);
            Assert.True(events[i].IsOwnedBy(Thread, Epoch));
            Assert.Equal(run, events[i].RunId);
            Assert.Equal(i + 1, events[i].Sequence);
        }
    }

    private static Guid Id(JsonNode? node) => Guid.Parse(node!.GetValue<string>());

    private static Guid[] Ids(JsonNode? node) => node!.AsArray().Select(Id).ToArray();

    [SupportedOSPlatform("linux")]
    private static string WriteScript(string directory, string name, string body)
    {
        string path = Path.Combine(directory, name);
        File.WriteAllText(path, body.ReplaceLineEndings("\n"));
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return path;
    }

    private static async Task<bool> IsGoneAsync(int pid)
    {
        string stat = $"/proc/{pid}/stat";
        for (int attempt = 0; attempt < 100; attempt++)
        {
            try
            {
                string text = File.ReadAllText(stat);
                int close = text.LastIndexOf(')');
                if (close > 0 && close + 2 < text.Length && text[close + 2] is 'Z' or 'X')
                    return true;
            }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException or IOException)
            {
                return true;
            }
            await Task.Delay(50);
        }
        return false;
    }

    // ---- stream-json frame builders

    private static string Q(string text) => "\"" + JsonEncodedText.Encode(text) + "\"";

    private static string Line(string json) => json;

    private static string Usage(long input, long output, long cacheRead, long cacheWrite) =>
        $$$"""{"input_tokens":{{{input}}},"cache_creation_input_tokens":{{{cacheWrite}}},"cache_read_input_tokens":{{{cacheRead}}},"output_tokens":{{{output}}}}""";

    private static string Init(string session, string version = CliVersion) =>
        $$$"""{"type":"system","subtype":"init","session_id":"{{{session}}}","uuid":"0f000000-0000-4000-8000-000000000001","cwd":"/work/repo","model":"claude-opus-5-5","claude_code_version":"{{{version}}}","tools":["Bash"],"permissionMode":"default","apiKeySource":"none"}""";

    private static string Event(string session, string eventJson) =>
        $$$"""{"type":"stream_event","event":{{{eventJson}}},"session_id":"{{{session}}}","parent_tool_use_id":null,"uuid":"{{{Guid.NewGuid():D}}}"}""";

    private static string Assistant(string session, string uuid, string messageId, string contentJson, string? usageJson)
    {
        string usage = usageJson is null ? string.Empty : ",\"usage\":" + usageJson;
        return $$$"""{"type":"assistant","message":{"id":"{{{messageId}}}","type":"message","role":"assistant","model":"claude-opus-5-5","content":{{{contentJson}}},"stop_reason":null{{{usage}}}},"parent_tool_use_id":null,"session_id":"{{{session}}}","uuid":"{{{uuid}}}"}""";
    }

    private static string ToolResult(string session, string uuid, string toolUseId, string content, bool isError)
    {
        string error = isError ? "true" : "false";
        return $$$"""{"type":"user","message":{"role":"user","content":[{"tool_use_id":"{{{toolUseId}}}","type":"tool_result","content":{{{Q(content)}}},"is_error":{{{error}}}}]},"parent_tool_use_id":null,"session_id":"{{{session}}}","uuid":"{{{uuid}}}"}""";
    }

    private static string Result(string session, string subtype = "success", string text = "Done.", string cost = "0.01",
        string? usage = null, long contextWindow = 1_000_000) =>
        $$$"""{"type":"result","subtype":"{{{subtype}}}","is_error":false,"duration_ms":1234,"duration_api_ms":1100,"num_turns":1,"result":{{{Q(text)}}},"session_id":"{{{session}}}","total_cost_usd":{{{cost}}},"usage":{{{usage ?? Usage(0, 0, 0, 0)}}},"modelUsage":{"claude-opus-5-5":{"inputTokens":1,"outputTokens":1,"contextWindow":{{{contextWindow}}}}},"permission_denials":[],"uuid":"{{{Guid.NewGuid():D}}}"}""";

    private static string ControlOk(string requestId) =>
        $$$"""{"type":"control_response","response":{"subtype":"success","request_id":"{{{requestId}}}"}}""";

    private static string[] CompactScript(string session, long preTokens, long postTokens) =>
    [
        Init(session),
        Line($$$"""{"type":"system","subtype":"status","status":"compacting","session_id":"{{{session}}}","uuid":"{{{Guid.NewGuid():D}}}"}"""),
        Line($$$"""{"type":"system","subtype":"compact_boundary","session_id":"{{{session}}}","uuid":"{{{Guid.NewGuid():D}}}","compact_metadata":{"trigger":"manual","pre_tokens":{{{preTokens}}},"post_tokens":{{{postTokens}}}}}"""),
        Result(session, text: "Compacted", usage: Usage(0, 0, 0, 0)),
    ];

    private static string[] SimpleTurnScript(string session, string messageId, string text, string usage) =>
    [
        Init(session),
        Event(session, $$$"""{"type":"message_start","message":{"id":"{{{messageId}}}","type":"message","role":"assistant","content":[],"usage":{{{usage}}}}}"""),
        Event(session, $$$"""{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":{{{Q(text)}}}}}"""),
        Assistant(session, Guid.NewGuid().ToString("D"), messageId, $$$"""[{"type":"text","text":{{{Q(text)}}}}]""", usage),
        Event(session, """{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}"""),
        Event(session, """{"type":"message_stop"}"""),
        Result(session, text: text, usage: usage),
    ];

    private static string[] FullTurnScript(string s)
    {
        string usage1 = Usage(10, 1, 50_000, 2_000);
        string usage2 = Usage(5, 1, 52_050, 0);
        return
        [
            Init(s),
            Event(s, $$$"""{"type":"message_start","message":{"id":"msg_01","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{{{usage1}}}}}"""),
            Event(s, """{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}"""),
            Event(s, """{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Need to list the files first."}}"""),
            Event(s, """{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"c2ln"}}"""),
            Event(s, """{"type":"content_block_stop","index":0}"""),
            Assistant(s, "a1000000-0000-4000-8000-000000000001", "msg_01",
                """[{"type":"thinking","thinking":"Need to list the files first.","signature":"c2ln"}]""", usage1),
            Event(s, """{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}"""),
            Event(s, """{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Listing "}}"""),
            Event(s, """{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"files."}}"""),
            Event(s, """{"type":"content_block_stop","index":1}"""),
            Assistant(s, "a1000000-0000-4000-8000-000000000002", "msg_01", """[{"type":"text","text":"Listing files."}]""", usage1),
            Event(s, """{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_01","name":"Bash","input":{}}}"""),
            Event(s, """{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"command\":\"ls\"}"}}"""),
            Event(s, """{"type":"content_block_stop","index":2}"""),
            Assistant(s, "a1000000-0000-4000-8000-000000000003", "msg_01",
                """[{"type":"tool_use","id":"toolu_01","name":"Bash","input":{"command":"ls"}}]""", usage1),
            Event(s, """{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":42}}"""),
            Event(s, """{"type":"message_stop"}"""),
            ToolResult(s, "a1000000-0000-4000-8000-000000000004", "toolu_01", "README.md\nsrc", isError: false),
            Event(s, $$$"""{"type":"message_start","message":{"id":"msg_02","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{{{usage2}}}}}"""),
            Event(s, """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"""),
            Event(s, """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}}"""),
            Event(s, """{"type":"content_block_stop","index":0}"""),
            Assistant(s, "a1000000-0000-4000-8000-000000000005", "msg_02", """[{"type":"text","text":"Done."}]""", usage2),
            Event(s, """{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}"""),
            Event(s, """{"type":"message_stop"}"""),
            Result(s, text: "Listing files.Done.", cost: "0.0421", usage: Usage(15, 45, 102_050, 2_000)),
        ];
    }

    // ---- fakes

    private sealed class Harness : IAsyncDisposable
    {
        public Harness(
            Action<ClaudeCodeProviderOptions>? configure = null,
            IClaudeTranscriptCompactionSeam? seam = null,
            Func<Guid>? guids = null,
            IClaudeToolPermissionHandler? permissions = null)
        {
            Options = new ClaudeCodeProviderOptions
            {
                ControlResponseTimeout = TimeSpan.FromSeconds(5),
                InterruptDrainTimeout = TimeSpan.FromSeconds(5),
                ShutdownGracePeriod = TimeSpan.Zero,
            };
            configure?.Invoke(Options);
            Adapter = new ClaudeCodeProviderAdapter(Options, Factory, Runner, Time, seam, permissions, HostEnvironment, guids);
        }

        public FakeTimeProvider Time { get; } = new(T0);
        public FakeTransportFactory Factory { get; } = new();
        public FakeVersionRunner Runner { get; } = new();
        public ClaudeCodeProviderOptions Options { get; }
        public ClaudeCodeProviderAdapter Adapter { get; }

        public ValueTask DisposeAsync() => Adapter.DisposeAsync();
    }

    private sealed class FakeTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private readonly Lock _lock = new();
        private DateTimeOffset _now = start;
        private long _timestamp;

        public override DateTimeOffset GetUtcNow()
        {
            lock (_lock)
                return _now;
        }

        public override long GetTimestamp()
        {
            lock (_lock)
                return _timestamp;
        }

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public void Advance(TimeSpan by)
        {
            lock (_lock)
            {
                _now += by;
                if (by > TimeSpan.Zero)
                    _timestamp += by.Ticks;
            }
        }

        public void JumpUtc(TimeSpan by)
        {
            lock (_lock)
                _now += by;
        }
    }

    private sealed class FakeVersionRunner : IClaudeCliVersionRunner
    {
        public ClaudeVersionCommandResult Result { get; set; } = new(true, 0, CliVersion + " (Claude Code)\n", string.Empty);
        public Exception? Throws { get; set; }
        public IReadOnlyDictionary<string, string>? LastEnvironment { get; private set; }

        public Task<ClaudeVersionCommandResult> GetVersionAsync(string binaryPath, string workingDirectory,
            IReadOnlyDictionary<string, string> environment, TimeSpan timeout, CancellationToken ct)
        {
            LastEnvironment = environment;
            return Throws is { } ex ? Task.FromException<ClaudeVersionCommandResult>(ex) : Task.FromResult(Result);
        }
    }

    private sealed class FakeTransportFactory : IClaudeStreamTransportFactory
    {
        private readonly Lock _lock = new();
        private readonly List<FakeTransport> _started = [];

        public Action<FakeTransport>? OnStart { get; set; }
        public bool FailNextStart { get; set; }

        public IReadOnlyList<FakeTransport> Started
        {
            get
            {
                lock (_lock)
                    return _started.ToArray();
            }
        }

        public Task<IClaudeStreamTransport> StartAsync(ClaudeStreamLaunchSpec spec, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            if (FailNextStart)
            {
                FailNextStart = false;
                return Task.FromException<IClaudeStreamTransport>(new IOException("spawn failed"));
            }
            var transport = new FakeTransport(spec);
            OnStart?.Invoke(transport);
            lock (_lock)
                _started.Add(transport);
            return Task.FromResult<IClaudeStreamTransport>(transport);
        }
    }

    /// <summary>A scripted Claude CLI: reacts to each written frame by emitting stdout lines.</summary>
    private sealed class FakeTransport(ClaudeStreamLaunchSpec spec) : IClaudeStreamTransport
    {
        private readonly Channel<ClaudeStreamLine> _stdout = Channel.CreateUnbounded<ClaudeStreamLine>();
        private readonly TaskCompletionSource _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Lock _lock = new();
        private readonly List<string> _sent = [];
        private readonly List<CancellationToken> _closeTokens = [];
        private readonly SemaphoreSlim _writeLock = new(1, 1);
        private readonly TaskCompletionSource _release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int? _exitCode;
        private int _disposeCalls;
        private int _holdNextUserWrite;
        private long _emitted;
        private long _consumed;

        public ClaudeStreamLaunchSpec Spec { get; } = spec;
        public Action<FakeTransport, string>? OnUserMessage { get; set; }
        public Action<FakeTransport, string, string>? OnControlRequest { get; set; }
        public Action<FakeTransport, JsonNode>? OnControlResponse { get; set; }
        public Func<CancellationToken, Task>? OnCloseAsync { get; set; }
        public Exception? DisposeThrows { get; set; }

        public bool IsClosed => _exited.Task.IsCompleted;

        public int? ExitCode
        {
            get
            {
                lock (_lock)
                    return _exitCode;
            }
        }

        public string StderrDiagnostics { get; private set; } = string.Empty;

        public int DisposeCalls => Volatile.Read(ref _disposeCalls);

        /// <summary>Lines the reader (the adapter's stdout pump) has finished with.</summary>
        public long Consumed => Interlocked.Read(ref _consumed);

        /// <summary>Completes when a held user write began.</summary>
        public TaskCompletionSource HeldWriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public IReadOnlyList<CancellationToken> CloseTokens
        {
            get
            {
                lock (_lock)
                    return _closeTokens.ToArray();
            }
        }

        /// <summary>
        /// Holds the next user frame "in the pipe" until <see cref="ReleaseHeldWrite"/>, keeping the write slot. A writer
        /// whose token is cancelled meanwhile gets an OperationCanceledException, yet the frame is still delivered on
        /// release: exactly a flush cancelled after the bytes reached the CLI.
        /// </summary>
        public void HoldNextUserWrite() => Volatile.Write(ref _holdNextUserWrite, 1);

        public void ReleaseHeldWrite() => _release.TrySetResult();

        public IReadOnlyList<JsonNode> SentFrames
        {
            get
            {
                lock (_lock)
                    return _sent.Select(s => JsonNode.Parse(s)!).ToArray();
            }
        }

        public void Emit(params IEnumerable<string> lines)
        {
            foreach (var line in lines)
                EmitRaw(ClaudeStreamLine.Of(line));
        }

        public void EmitRaw(ClaudeStreamLine line)
        {
            if (_stdout.Writer.TryWrite(line))
                Interlocked.Increment(ref _emitted);
        }

        /// <summary>Completes once the reader (the adapter's stdout pump) has handled every line emitted so far.</summary>
        public async Task WaitUntilReadAsync()
        {
            long target = Interlocked.Read(ref _emitted);
            while (Interlocked.Read(ref _consumed) < target)
                await Task.Delay(5);
        }

        public void Exit(int code, string stderr = "")
        {
            lock (_lock)
                _exitCode ??= code;
            if (stderr.Length > 0)
                StderrDiagnostics = stderr;
            _stdout.Writer.TryComplete();
            _exited.TrySetResult();
        }

        public async ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            if (IsClosed)
                throw new IOException("The fake CLI's stdin is closed.");
            await _writeLock.WaitAsync(ct);
            bool handedOff = false;
            try
            {
                if ((string?)JsonNode.Parse(jsonLine)!["type"] == "user" && Interlocked.Exchange(ref _holdNextUserWrite, 0) == 1)
                {
                    HeldWriteStarted.TrySetResult();
                    var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    using (ct.Register(() => cancelled.TrySetResult()))
                        await Task.WhenAny(_release.Task, cancelled.Task);
                    if (!_release.Task.IsCompleted)
                    {
                        handedOff = true;
                        _ = _release.Task.ContinueWith(_ =>
                        {
                            try
                            {
                                Deliver(jsonLine);
                            }
                            finally
                            {
                                _writeLock.Release();
                            }
                        }, TaskScheduler.Default);
                        throw new OperationCanceledException(ct);
                    }
                }
                Deliver(jsonLine);
            }
            finally
            {
                if (!handedOff)
                    _writeLock.Release();
            }
        }

        private void Deliver(string jsonLine)
        {
            Assert.DoesNotContain('\n', jsonLine);
            lock (_lock)
                _sent.Add(jsonLine);
            var frame = JsonNode.Parse(jsonLine)!;
            switch ((string?)frame["type"])
            {
                case "user":
                    OnUserMessage?.Invoke(this, (string?)frame["message"]!["content"] ?? string.Empty);
                    break;
                case "control_request":
                    string id = (string?)frame["request_id"] ?? string.Empty;
                    string subtype = (string?)frame["request"]!["subtype"] ?? string.Empty;
                    if (OnControlRequest is { } handler)
                        handler(this, id, subtype);
                    else
                        Emit(ControlOk(id));
                    break;
                case "control_response":
                    OnControlResponse?.Invoke(this, frame);
                    break;
            }
        }

        public async IAsyncEnumerable<ClaudeStreamLine> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _stdout.Reader.ReadAllAsync(ct))
            {
                yield return line;
                // Resumed: the pump finished with the previous line and asks for the next one.
                Interlocked.Increment(ref _consumed);
            }
        }

        public async Task<bool> WaitForExitAsync(TimeSpan timeout, CancellationToken ct)
        {
            try
            {
                await _exited.Task.WaitAsync(timeout, ct);
                return true;
            }
            catch (TimeoutException)
            {
                return false;
            }
        }

        public async Task CloseAsync(CancellationToken ct = default)
        {
            lock (_lock)
                _closeTokens.Add(ct);
            if (OnCloseAsync is { } onClose)
                await onClose(ct);
            Exit(0);
        }

        public ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref _disposeCalls);
            Exit(0);
            if (DisposeThrows is { } ex)
                return ValueTask.FromException(ex);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class StubSeam(IReadOnlyCollection<string> versions) : IClaudeTranscriptCompactionSeam
    {
        public List<string> Calls { get; } = [];
        public IReadOnlyCollection<string> VerifiedCliVersions => versions;

        public ClaudeSeamResult<ClaudeTranscriptFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
            Guid sourceSessionId, Guid? copySessionId)
        {
            Calls.Add(nameof(Prepare));
            return ClaudeSeamResult<ClaudeTranscriptFork>.Fail("stub");
        }

        public ClaudeSeamResult<ClaudeTranscriptTail> Preview(Guid copySessionId)
        {
            Calls.Add(nameof(Preview));
            return ClaudeSeamResult<ClaudeTranscriptTail>.Fail("stub");
        }

        public Task<ClaudeSeamResult<ClaudeTranscriptStaged>> StageAsync(Guid copySessionId, Guid settledCursor,
            Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken ct)
        {
            Calls.Add(nameof(StageAsync));
            return Task.FromResult(ClaudeSeamResult<ClaudeTranscriptStaged>.Fail("stub"));
        }

        public Task<ClaudeSeamResult<ClaudeTranscriptCommitted>> CommitAsync(ClaudeTranscriptStaged staged, CancellationToken ct)
        {
            Calls.Add(nameof(CommitAsync));
            return Task.FromResult(ClaudeSeamResult<ClaudeTranscriptCommitted>.Fail("stub"));
        }
    }

    /// <summary>The production seam shape: wraps the real <see cref="ClaudeCompactionBridge"/> from Noe.Compaction.</summary>
    private sealed class RealBridgeSeam(ClaudeCompactionBridge bridge, IReadOnlyCollection<string> versions) : IClaudeTranscriptCompactionSeam
    {
        public ClaudeStagedCopy? LastStaged { get; private set; }
        public ClaudeRecoveryDecision? LastCommit { get; private set; }
        public TestSessionPointers Pointers { get; } = new();
        public List<string> Calls { get; } = [];
        public IReadOnlyCollection<string> VerifiedCliVersions => versions;

        public ClaudeSeamResult<ClaudeTranscriptFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
            Guid sourceSessionId, Guid? copySessionId)
        {
            var result = bridge.Prepare(cliVersion, threadId, ownerEpoch, sourceSessionId, copySessionId);
            return result is { IsSuccess: true, Value: { } fork }
                ? ClaudeSeamResult<ClaudeTranscriptFork>.Ok(new ClaudeTranscriptFork(fork.CopySessionId, fork.SourceSessionId,
                    fork.CliVersion, fork.CutPoint, fork.SourceDigest, fork.ForkDigest))
                : ClaudeSeamResult<ClaudeTranscriptFork>.Fail(result.Reason.ToString());
        }

        public ClaudeSeamResult<ClaudeTranscriptTail> Preview(Guid copySessionId)
        {
            var result = bridge.Preview(copySessionId);
            return result is { IsSuccess: true, Value: { } tail }
                ? ClaudeSeamResult<ClaudeTranscriptTail>.Ok(Tail(tail))
                : ClaudeSeamResult<ClaudeTranscriptTail>.Fail(result.Reason.ToString());
        }

        public async Task<ClaudeSeamResult<ClaudeTranscriptStaged>> StageAsync(Guid copySessionId, Guid settledCursor,
            Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken ct)
        {
            Calls.Add(nameof(StageAsync));
            var result = await bridge.StageAsync(copySessionId, settledCursor, closeAndConfirmExit, ct);
            if (result is not { IsSuccess: true, Value: { } staged })
                return ClaudeSeamResult<ClaudeTranscriptStaged>.Fail(result.Reason.ToString());
            LastStaged = staged;
            var intent = staged.Intent;
            return ClaudeSeamResult<ClaudeTranscriptStaged>.Ok(new ClaudeTranscriptStaged(intent.IntentId, intent.SplicedPath,
                intent.SettledCursor, intent.SourceDigest, intent.CopyDigest, intent.SplicedDigest, Tail(staged.Tail)));
        }

        /// <summary>Commits through the bridge's recovery for IntentId == CopySessionId, as the production seam does.</summary>
        public Task<ClaudeSeamResult<ClaudeTranscriptCommitted>> CommitAsync(ClaudeTranscriptStaged staged, CancellationToken ct)
        {
            Calls.Add(nameof(CommitAsync));
            var intent = LastStaged!.Intent;
            Assert.Equal(intent.IntentId, staged.IntentId);
            Pointers.Initialize(intent.ThreadId, intent.OwnerEpoch, intent.SourcePath);
            var decision = bridge.Recover(staged.IntentId, Pointers);
            LastCommit = decision;
            return Task.FromResult(decision is ClaudeRecoveryDecision.RollForward or ClaudeRecoveryDecision.MarkAdopted
                ? ClaudeSeamResult<ClaudeTranscriptCommitted>.Ok(new ClaudeTranscriptCommitted(staged.IntentId, intent.SplicedPath))
                : ClaudeSeamResult<ClaudeTranscriptCommitted>.Fail(decision.ToString()));
        }

        private static ClaudeTranscriptTail Tail(ClaudeTail tail) => new(tail.TailSourceUuids, tail.CopyHeadUuid);
    }

    /// <summary>In-memory native transcript pointers, fenced by thread and owner epoch.</summary>
    private sealed class TestSessionPointers : IClaudeSessionPointers
    {
        private readonly Dictionary<(ThreadId, OwnerEpoch), string> _pointers = [];

        public void Initialize(ThreadId threadId, OwnerEpoch ownerEpoch, string path) => _pointers.TryAdd((threadId, ownerEpoch), path);

        public string? Read(ThreadId threadId, OwnerEpoch ownerEpoch) => _pointers.GetValueOrDefault((threadId, ownerEpoch));

        public bool TrySwap(ThreadId threadId, OwnerEpoch ownerEpoch, string expectedPath, string newPath)
        {
            if (Read(threadId, ownerEpoch) != expectedPath)
                return false;
            _pointers[(threadId, ownerEpoch)] = newPath;
            return true;
        }

        public bool IsUnused(string path) => true;
    }

    /// <summary>A transcript seam that succeeds by default and records every call; each step can be scripted.</summary>
    private sealed class ScriptedSeam(IReadOnlyCollection<string> versions) : IClaudeTranscriptCompactionSeam
    {
        private readonly Lock _lock = new();
        private readonly List<string> _calls = [];
        private Guid _source;

        public IReadOnlyCollection<string> VerifiedCliVersions => versions;

        public IReadOnlyList<string> Calls
        {
            get
            {
                lock (_lock)
                    return _calls.ToArray();
            }
        }

        /// <summary>Runs inside StageAsync right before calling the source writer's close callback.</summary>
        public Func<Task>? BeforeSourceClose { get; set; }

        /// <summary>Runs inside StageAsync once both writers were closed, before the splice is reported staged.</summary>
        public Func<CancellationToken, Task>? DuringStage { get; set; }

        /// <summary>The token handed to the source writer's close callback (the bridge's exit deadline).</summary>
        public CancellationToken? CloseToken { get; set; }

        public Func<ClaudeTranscriptStaged, ClaudeSeamResult<ClaudeTranscriptCommitted>>? Commit { get; set; }
        public Exception? CommitThrows { get; set; }

        public ClaudeSeamResult<ClaudeTranscriptFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
            Guid sourceSessionId, Guid? copySessionId)
        {
            Record(nameof(Prepare));
            _source = sourceSessionId;
            return ClaudeSeamResult<ClaudeTranscriptFork>.Ok(new ClaudeTranscriptFork(copySessionId ?? Guid.NewGuid(), sourceSessionId,
                cliVersion, Guid.NewGuid(), Sha256Digest.Compute("source"), Sha256Digest.Compute("fork")));
        }

        public ClaudeSeamResult<ClaudeTranscriptTail> Preview(Guid copySessionId)
        {
            Record(nameof(Preview));
            return ClaudeSeamResult<ClaudeTranscriptTail>.Ok(new ClaudeTranscriptTail([], Guid.NewGuid()));
        }

        public async Task<ClaudeSeamResult<ClaudeTranscriptStaged>> StageAsync(Guid copySessionId, Guid settledCursor,
            Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken ct)
        {
            Record(nameof(StageAsync));
            if (!await closeAndConfirmExit(copySessionId, ct))
                return ClaudeSeamResult<ClaudeTranscriptStaged>.Fail("WriterNotExited");
            if (BeforeSourceClose is { } beforeSource)
                await beforeSource();
            if (!await closeAndConfirmExit(_source, CloseToken ?? ct))
                return ClaudeSeamResult<ClaudeTranscriptStaged>.Fail("WriterNotExited");
            if (DuringStage is { } during)
                await during(ct);
            return ClaudeSeamResult<ClaudeTranscriptStaged>.Ok(new ClaudeTranscriptStaged(copySessionId, "/noe/spliced.jsonl",
                settledCursor, Sha256Digest.Compute("source"), Sha256Digest.Compute("copy"), Sha256Digest.Compute("spliced"),
                new ClaudeTranscriptTail([], Guid.NewGuid())));
        }

        public Task<ClaudeSeamResult<ClaudeTranscriptCommitted>> CommitAsync(ClaudeTranscriptStaged staged, CancellationToken ct)
        {
            Record(nameof(CommitAsync));
            if (CommitThrows is { } ex)
                return Task.FromException<ClaudeSeamResult<ClaudeTranscriptCommitted>>(ex);
            return Task.FromResult(Commit?.Invoke(staged)
                ?? ClaudeSeamResult<ClaudeTranscriptCommitted>.Ok(new ClaudeTranscriptCommitted(staged.IntentId, staged.SplicedPath)));
        }

        private void Record(string call)
        {
            lock (_lock)
                _calls.Add(call);
        }
    }

    private sealed class DeleteOnDispose(DirectoryInfo directory) : IAsyncDisposable
    {
        public ValueTask DisposeAsync()
        {
            if (directory.Exists)
                directory.Delete(recursive: true);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class RecordingPermissionHandler(bool allow) : IClaudeToolPermissionHandler
    {
        public List<ClaudeToolPermissionRequest> Requests { get; } = [];

        public ValueTask<ClaudeToolPermissionDecision> DecideAsync(ClaudeToolPermissionRequest request, CancellationToken ct)
        {
            lock (Requests)
                Requests.Add(request);
            return ValueTask.FromResult(allow ? ClaudeToolPermissionDecision.Granted : ClaudeToolPermissionDecision.Deny("no"));
        }
    }

    /// <summary>A copy of one replay fixture in a private session root.</summary>
    private sealed class TranscriptFixture : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-claude-adapter-");

        public TranscriptFixture(string fixture)
        {
            Spec = Expected[fixture + ".jsonl"]!;
            var lines = File.ReadAllLines(Path.Combine(ClaudeFixtures, fixture + ".jsonl"));
            var header = JsonNode.Parse(lines[0])!;
            Assert.Equal(fixture, header["fixture"]!.GetValue<string>());
            Version = header["cliVersion"]!.GetValue<string>();
            Source = Id(header["sourceSessionId"]);
            Copy = Id(header["copySessionId"]);
            Streams = lines.Skip(1).Select(l => JsonNode.Parse(l)!).GroupBy(r => r["stream"]!.GetValue<string>())
                .ToDictionary(g => g.Key, g => g.Select(r => r["entry"]).ToList());
        }

        public JsonNode Spec { get; }
        public string Version { get; }
        public Guid Source { get; }
        public Guid Copy { get; }
        public Dictionary<string, List<JsonNode?>> Streams { get; }
        public string Root => _root.FullName;
        public string SourcePath => Path.Combine(Root, $"{Source}.jsonl");
        public string CopyPath => Path.Combine(Root, $"{Copy}.jsonl");

        public void WriteSource(string stream, int? count = null) =>
            File.WriteAllText(SourcePath, Lines(count is { } n ? Streams[stream].Take(n) : Streams[stream]));

        public void WriteCopy(string stream = "copy") => File.WriteAllText(CopyPath, Lines(Streams[stream]));

        public void Dispose() => _root.Delete(recursive: true);

        private static string Lines(IEnumerable<JsonNode?> rows) =>
            string.Concat(rows.Select(r => (r?.ToJsonString() ?? "null") + "\n"));
    }
}
