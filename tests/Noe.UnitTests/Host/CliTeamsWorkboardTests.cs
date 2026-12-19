using System.Net;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Host.Cli;
using Noe.Host.Cli.Core;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using NSubstitute;
using XenoAtom.CommandLine;

namespace Noe.UnitTests.Host;

[Collection("ConsoleStreams")]
public sealed class CliTeamsWorkboardTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-cli-teams-workboard-");
    private readonly Dictionary<string, string?> _environment = new(StringComparer.Ordinal);
    private readonly FakeTimeProvider _clock = new(new DateTimeOffset(2026, 6, 15, 12, 0, 0, TimeSpan.Zero));

    private string Root => _root.FullName;
    private string DatabasePath => Path.Combine(Root, "noe.db");
    private string IdentityPath => Path.Combine(Root, "identity.json");

    public void Dispose()
    {
        if (_root.Exists)
            _root.Delete(recursive: true);
    }

    private async Task<(int ExitCode, string Out, string Error)> RunAsync(
        string[] args,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken ct = default)
    {
        using var stdout = new StringWriter();
        using var stderr = new StringWriter();
        var context = new NoeCliContext(
            output: stdout,
            error: stderr,
            input: TextReader.Null,
            defaultDataDir: Root,
            environment: _environment,
            timeProvider: _clock,
            userHome: Root);

        var app = new CommandApp(
            "noe",
            "Noe autonomous coding platform CLI.",
            new CommandConfig
            {
                StrictOptionParsing = true,
                EnvironmentVariableResolver = context.GetEnvironmentVariable,
            })
        {
            new CommandUsage(),
            new HelpOption(),
        };

        TeamsAndWorkboardCommands.AddTo(app, context, httpClientFactory, ct);

        var parse = app.Parse(args, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
        if (parse.HasErrors)
        {
            foreach (var err in parse.Errors)
                stderr.WriteLine(err.Message);
            return (NoeCliExitCodes.UsageOrValidation, stdout.ToString(), stderr.ToString());
        }

        // Fresh app per run (matching NoeUnifiedCli.RunAsync).
        var runApp = new CommandApp(
            "noe",
            "Noe autonomous coding platform CLI.",
            new CommandConfig
            {
                StrictOptionParsing = true,
                EnvironmentVariableResolver = context.GetEnvironmentVariable,
            })
        {
            new CommandUsage(),
            new HelpOption(),
        };

        TeamsAndWorkboardCommands.AddTo(runApp, context, httpClientFactory, ct);
        var exitCode = await runApp.RunAsync(args, new CommandRunConfig { Out = stdout, Error = stderr });
        return (exitCode, stdout.ToString(), stderr.ToString());
    }

    private async Task<JsonElement> RunJsonAsync(
        string[] args,
        Func<HttpClient>? httpClientFactory = null)
    {
        var result = await RunAsync([.. args, "--json"], httpClientFactory);
        Assert.True(result.ExitCode == 0, $"Expected exit 0, got {result.ExitCode}. stderr: {result.Error} stdout: {result.Out}");
        Assert.Empty(result.Error);
        using var doc = JsonDocument.Parse(result.Out);
        return doc.RootElement.Clone();
    }

    private async Task<(UserId OwnerId, WorkspaceId DefaultWorkspaceId)> SeedOwnerAsync(
        string handle = "alice",
        string workspaceName = "Core Team")
    {
        var identity = new SharedJsonIdentityStore(IdentityPath);
        var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), _clock);
        var created = await sessions.CreateFirstOwnerAsync(
            "Alice Owner",
            handle,
            workspaceName,
            "super-secure-test-passphrase".AsMemory(),
            CancellationToken.None);
        Assert.True(created.IsSuccess);
        var wsId = await identity.ExecuteAsync(
            tx => tx.ListMemberships(created.Value.UserId).First().WorkspaceId,
            CancellationToken.None);
        return (created.Value.UserId, wsId);
    }

    private ProjectId SeedProject(WorkspaceId workspaceId, string slug, string name, string? repoPath = null)
    {
        var store = new SqliteLiveWorkspaceStore(DatabasePath, _clock);
        _ = store;
        var projectId = ProjectId.New();
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = DatabasePath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
            ForeignKeys = true,
        }.ToString());
        conn.Open();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES($ws,$pid,$slug,$name,$repo,'#3d9cff','active',$now,$now)
            """;
        cmd.Parameters.AddWithValue("$ws", workspaceId.Value);
        cmd.Parameters.AddWithValue("$pid", projectId.Value);
        cmd.Parameters.AddWithValue("$slug", slug);
        cmd.Parameters.AddWithValue("$name", name);
        cmd.Parameters.AddWithValue("$repo", (object?)repoPath ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$now", _clock.GetUtcNow().ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
        SqliteLiveWorkspaceStore.EnsureProjectBots(tx);
        tx.Commit();
        return projectId;
    }

    [Fact]
    public async Task AddTo_CoexistsWithUnifiedCliAndExposesAllCommandGroups()
    {
        using var stdout = new StringWriter();
        using var stderr = new StringWriter();
        var context = new NoeCliContext(stdout, stderr, TextReader.Null, defaultDataDir: Root, environment: _environment, timeProvider: _clock, userHome: Root);
        await using var services = NoeUnifiedCli.CreateServices(context);

        var app = NoeUnifiedCli.BuildApp(services);
        TeamsAndWorkboardCommands.AddTo(app, context);

        var exitCode = await app.RunAsync(["--help"], new CommandRunConfig { Out = stdout, Error = stderr });
        Assert.Equal(0, exitCode);
        var help = stdout.ToString();
        Assert.Contains("team", help);
        Assert.Contains("mission", help);
        Assert.Contains("repo", help);
        Assert.Contains("soul", help);
        Assert.Contains("routine", help);
        Assert.Contains("voice", help);
    }

    [Fact]
    public async Task TeamCommands_EmptyAndCreateAndListAndModels_RoundTripWithoutLeakingSecrets()
    {
        // Fresh directory: list returns empty without creating noe.db; create requires owner.
        var emptyList = await RunJsonAsync(["team", "list"]);
        Assert.Equal(0, emptyList.GetArrayLength());
        Assert.False(File.Exists(DatabasePath));

        var noOwnerCreate = await RunAsync(["team", "create", "Platform"]);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, noOwnerCreate.ExitCode);
        Assert.Contains("team.no_owner", noOwnerCreate.Error);

        // Seed owner + initial team.
        var (ownerId, coreTeamId) = await SeedOwnerAsync("alice", "Core Team");

        var initialList = await RunJsonAsync(["team", "list"]);
        Assert.Equal(1, initialList.GetArrayLength());
        Assert.Equal("Core Team", initialList[0].GetProperty("name").GetString());
        Assert.Equal(coreTeamId.Value, initialList[0].GetProperty("teamId").GetString());

        // Create a second team via CLI with default provider/model.
        var created = await RunJsonAsync(["team", "create", "Platform Eng", "--default-provider", "openai", "--default-model", "gpt-5"]);
        Assert.Equal("Platform Eng", created.GetProperty("name").GetString());
        Assert.Equal("openai", created.GetProperty("defaultProviderKey").GetString());
        Assert.Equal("gpt-5", created.GetProperty("defaultModelId").GetString());

        var platformTeamId = new WorkspaceId(created.GetProperty("teamId").GetString()!);

        // Text list shows both teams.
        var listText = await RunAsync(["team", "list"]);
        Assert.Equal(0, listText.ExitCode);
        Assert.Contains("Core Team", listText.Out);
        Assert.Contains("Platform Eng", listText.Out);

        // Seed a team subscription with a vault-backed credential and verify `noe team models` hides the secret.
        const string secretCredential = "sk-live-super-secret-never-print-987654";
        var vault = Substitute.For<IVaultService>();
        vault.WriteAsync(
                Arg.Any<Principal>(),
                SecretScope.Provider,
                Arg.Any<string?>(),
                Arg.Any<string>(),
                Arg.Any<ReadOnlyMemory<byte>>(),
                Arg.Any<CancellationToken>())
            .Returns(ci =>
            {
                var scopeId = ci.ArgAt<string?>(2);
                var secretName = ci.ArgAt<string>(3);
                var meta = new SecretMetadata(
                    SecretId.New(),
                    SecretScope.Provider,
                    scopeId,
                    secretName,
                    1,
                    new VaultKeyId("k-test-1"),
                    _clock.GetUtcNow());
                return ValueTask.FromResult(NoeResult<SecretMetadata>.Success(meta));
            });

        var identity = new SharedJsonIdentityStore(IdentityPath);
        var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), _clock);
        var teamService = new TeamSubscriptionService(
            new LiveTeamSubscriptionStore(new SqliteLiveWorkspaceStore(DatabasePath, _clock)),
            identity,
            sessions,
            vault);
        var viewer = new ViewerContext(ownerId, "Alice Owner", "alice", platformTeamId, WorkspaceRole.Owner);

        await teamService.UpsertSubscriptionAsync(
            viewer,
            new UpsertTeamSubscriptionRequest(
                ProviderKey: "gemini",
                ProviderType: "google-genai",
                DisplayName: "Google Gemini",
                Kind: TeamSubscriptionKind.ApiKey,
                SecretCredential: secretCredential,
                DefaultModelId: "gemini-2.5-pro",
                EnabledModelIds: ["gemini-2.5-pro", "gemini-2.5-flash"],
                Enabled: true));
        await teamService.UpdateModelDefaultsAsync(
            viewer,
            new UpdateTeamModelDefaultsRequest(
                DefaultProviderKey: "gemini",
                DefaultModelId: "gemini-2.5-pro",
                DefaultCodingModelId: "gemini-2.5-pro",
                DefaultCompactionModelId: "gemini-2.5-flash"));

        var modelsJson = await RunJsonAsync(["team", "models", "--team", "Platform Eng"]);
        Assert.Equal("Platform Eng", modelsJson.GetProperty("teamName").GetString());
        Assert.Equal("gemini", modelsJson.GetProperty("defaultProviderKey").GetString());
        Assert.Equal("gemini-2.5-pro", modelsJson.GetProperty("defaultModelId").GetString());
        Assert.Equal(1, modelsJson.GetProperty("subscriptions").GetArrayLength());
        Assert.Equal(2, modelsJson.GetProperty("enabledModels").GetArrayLength());
        Assert.True(modelsJson.GetProperty("subscriptions")[0].GetProperty("hasCredential").GetBoolean());
        Assert.DoesNotContain(secretCredential, modelsJson.GetRawText(), StringComparison.Ordinal);

        var modelsText = await RunAsync(["team", "models", "--team", platformTeamId.Value]);
        Assert.Equal(0, modelsText.ExitCode);
        Assert.Contains("Google Gemini", modelsText.Out);
        Assert.Contains("gemini/gemini-2.5-pro", modelsText.Out);
        Assert.Contains("[default, coding, audio]", modelsText.Out);
        Assert.DoesNotContain(secretCredential, modelsText.Out, StringComparison.Ordinal);
        Assert.DoesNotContain(secretCredential, modelsText.Error, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissionAndMultiRepoCommands_ListAddAttachAndApprovalGate_PersistInSqlite()
    {
        var (_, teamId) = await SeedOwnerAsync();
        var primaryRepoPath = Directory.CreateDirectory(Path.Combine(Root, "repos", "api")).FullName;
        var webRepoPath = Directory.CreateDirectory(Path.Combine(Root, "repos", "web")).FullName;
        SeedProject(teamId, "atlas", "Atlas", primaryRepoPath);

        // Attach a second repo to the multi-repo project.
        var attached = await RunJsonAsync(["repo", "attach", "atlas", "web", webRepoPath, "--branch", "main"]);
        Assert.Equal("web", attached.GetProperty("alias").GetString());
        Assert.Equal(webRepoPath, attached.GetProperty("localPath").GetString());
        var webRepoId = attached.GetProperty("repoId").GetString()!;

        var listedRepos = await RunJsonAsync(["repo", "list", "atlas"]);
        Assert.Equal(2, listedRepos.GetArrayLength());

        // Add a standard mission item targeting the attached 'web' repo (no auto-spawn -> Inbox).
        var inboxItem = await RunJsonAsync([
            "mission", "add", "atlas", "Build team switcher dropdown",
            "--repo", "web",
            "--mission", "Web Refresh",
            "--step", "1",
            "--no-auto-spawn",
        ]);
        Assert.Equal("Inbox", inboxItem.GetProperty("status").GetString());
        Assert.Equal("Web Refresh", inboxItem.GetProperty("missionTitle").GetString());
        Assert.Equal(1, inboxItem.GetProperty("stepOrder").GetInt32());
        Assert.Equal("web", inboxItem.GetProperty("targetRepoAliases")[0].GetString());

        // Add a risky goal -> automatically gated in NeedsYou with approval reason.
        var riskyItem = await RunJsonAsync(["mission", "add", "atlas", "Deploy production database migration"]);
        Assert.Equal("NeedsYou", riskyItem.GetProperty("status").GetString());
        Assert.True(riskyItem.GetProperty("requiresApproval").GetBoolean());
        Assert.False(string.IsNullOrWhiteSpace(riskyItem.GetProperty("approvalReason").GetString()));

        // Triage a multi-line brain dump into numbered Mission steps (non-risky heading so only riskyItem enters NeedsYou).
        var triaged = await RunJsonAsync([
            "mission", "add", "atlas",
            "Sprint prep:\n1. Update web bundle\n2. Verify api healthcheck",
            "--triage",
        ]);
        Assert.Equal(2, triaged.GetArrayLength());
        Assert.Equal("Sprint prep", triaged[0].GetProperty("missionTitle").GetString());
        Assert.Equal(1, triaged[0].GetProperty("stepOrder").GetInt32());
        Assert.Equal(2, triaged[1].GetProperty("stepOrder").GetInt32());
        Assert.All(triaged.EnumerateArray(), item => Assert.False(item.GetProperty("requiresApproval").GetBoolean()));

        // List full workboard snapshot (JSON and text) and status filter.
        var board = await RunJsonAsync(["mission", "list", "atlas"]);
        Assert.Equal("atlas", board.GetProperty("projectSlug").GetString());
        Assert.Equal(2, board.GetProperty("repositories").GetArrayLength());
        Assert.Equal(4, board.GetProperty("items").GetArrayLength());

        var needsYouOnly = await RunJsonAsync(["mission", "list", "atlas", "--status", "NeedsYou"]);
        Assert.Equal(1, needsYouOnly.GetProperty("items").GetArrayLength());

        var boardText = await RunAsync(["mission", "list", "atlas"]);
        Assert.Equal(0, boardText.ExitCode);
        Assert.Contains("Mission: Web Refresh", boardText.Out);
        Assert.Contains("Needs You:", boardText.Out);
        Assert.Contains("web", boardText.Out);

        // Detach the secondary repo.
        var removed = await RunJsonAsync(["repo", "remove", "atlas", webRepoId]);
        Assert.True(removed.GetProperty("removed").GetBoolean());
        Assert.Equal(1, (await RunJsonAsync(["repo", "list", "atlas"])).GetArrayLength());

        // Invalid status & unknown project return expected exit codes.
        var invalidStatus = await RunAsync(["mission", "list", "atlas", "--status", "NotAStatus"]);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, invalidStatus.ExitCode);
        Assert.Contains("mission.invalid_status", invalidStatus.Error);

        var missingProject = await RunAsync(["mission", "list", "does-not-exist"]);
        Assert.Equal(NoeCliExitCodes.Error, missingProject.ExitCode);
        Assert.Contains("project.not_found", missingProject.Error);
    }

    [Fact]
    public async Task MissionList_DuplicateSlugAcrossTeams_RequiresTeamFlagToDisambiguate()
    {
        var (_, firstTeamId) = await SeedOwnerAsync("alice", "Alpha");
        var second = await RunJsonAsync(["team", "create", "Beta"]);
        var secondTeamId = new WorkspaceId(second.GetProperty("teamId").GetString()!);

        SeedProject(firstTeamId, "shared", "Shared Alpha");
        SeedProject(secondTeamId, "shared", "Shared Beta");

        var ambiguous = await RunAsync(["mission", "list", "shared"]);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, ambiguous.ExitCode);
        Assert.Contains("project.ambiguous", ambiguous.Error);

        var disambiguated = await RunJsonAsync(["mission", "list", "shared", "--team", "Beta"]);
        Assert.Equal("shared", disambiguated.GetProperty("projectSlug").GetString());
    }

    [Fact]
    public async Task SoulCommands_ShowAndAddRule_PersistAndRenderLearnedRulesBlock()
    {
        var (_, teamId) = await SeedOwnerAsync();
        SeedProject(teamId, "nebula", "Nebula");

        // Initial show renders default Soul & Instructions with 0 rules.
        var initial = await RunJsonAsync(["soul", "show", "nebula"]);
        Assert.Equal("nebula", initial.GetProperty("projectSlug").GetString());
        Assert.Contains("# Soul", initial.GetProperty("soulMarkdown").GetString());
        Assert.Contains("# Instructions", initial.GetProperty("instructionsMarkdown").GetString());
        Assert.Equal(0, initial.GetProperty("rules").GetArrayLength());

        // Add a pinned conditional rule via CLI.
        var added = await RunJsonAsync([
            "soul", "add-rule", "nebula",
            "Always run dotnet test -c Release before committing",
            "--trigger", "when finishing a task",
            "--pin",
        ]);
        var ruleId = added.GetProperty("ruleId").GetString()!;
        Assert.False(string.IsNullOrWhiteSpace(ruleId));
        Assert.True(added.GetProperty("pinned").GetBoolean());
        Assert.Equal("Manual", added.GetProperty("source").GetString());

        // Subsequent `noe soul show` reflects the persisted rule and regenerated Learned Rules section.
        var after = await RunJsonAsync(["soul", "show", "nebula"]);
        Assert.Equal(1, after.GetProperty("rules").GetArrayLength());
        Assert.Equal(ruleId, after.GetProperty("rules")[0].GetProperty("ruleId").GetString());
        Assert.Contains(LiveBotSoulStore.LearnedRulesStart, after.GetProperty("instructionsMarkdown").GetString());
        Assert.Contains("Always run dotnet test -c Release before committing", after.GetProperty("instructionsMarkdown").GetString());

        var textRulesOnly = await RunAsync(["soul", "show", "nebula", "--rules-only"]);
        Assert.Equal(0, textRulesOnly.ExitCode);
        Assert.DoesNotContain("# Soul", textRulesOnly.Out);
        Assert.Contains("[pinned]", textRulesOnly.Out);
        Assert.Contains("Always run dotnet test -c Release before committing", textRulesOnly.Out);
    }

    [Fact]
    public async Task RoutineCommands_ListSeedsBuiltInAndRunPersistsOutcome()
    {
        var (_, teamId) = await SeedOwnerAsync();
        SeedProject(teamId, "orbit", "Orbit");

        // `noe routine list` seeds the built-in Auto-Learn Skills & Rules routine.
        var list = await RunJsonAsync(["routine", "list", "orbit"]);
        Assert.Equal(1, list.GetArrayLength());
        var routineId = list[0].GetProperty("routineId").GetString()!;
        Assert.Equal(LiveRoutineStore.AutoLearnName, list[0].GetProperty("name").GetString());
        Assert.True(list[0].GetProperty("autoLearnSkills").GetBoolean());
        Assert.False(list[0].TryGetProperty("lastRunAtUtc", out _));

        // Add a soul rule so running auto-learn distills the project-conventions SKILL.md skill.
        await RunJsonAsync(["soul", "add-rule", "orbit", "Always keep public APIs Native AOT safe"]);

        // `noe routine run <project-slug> <routine-id>` runs immediately and records outcome.
        var ran = await RunJsonAsync(["routine", "run", "orbit", routineId]);
        Assert.Equal(routineId, ran.GetProperty("routineId").GetString());
        Assert.True(ran.TryGetProperty("lastRunAtUtc", out _));
        Assert.Contains("project-conventions", ran.GetProperty("lastOutcome").GetString());

        // Persisted state is visible on a fresh `noe routine list` invocation.
        var textList = await RunAsync(["routine", "list", "orbit"]);
        Assert.Equal(0, textList.ExitCode);
        Assert.Contains(routineId, textList.Out);
        Assert.DoesNotContain("lastRun=never", textList.Out);

        // Unknown routine id returns exit code 1 with routine.not_found.
        var missing = await RunAsync(["routine", "run", "orbit", "rtn-does-not-exist"]);
        Assert.Equal(NoeCliExitCodes.Error, missing.ExitCode);
        Assert.Contains("routine.not_found", missing.Error);
    }

    [Fact]
    public async Task VoiceTestProxy_Unconfigured_ReturnsErrorWithoutNetworkCall()
    {
        var called = false;
        using var handler = new StubHttpMessageHandler((_, _) =>
        {
            called = true;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));
        });

        var result = await RunAsync(["voice", "test-proxy", "--json"], () => new HttpClient(handler, disposeHandler: false));
        Assert.Equal(NoeCliExitCodes.Error, result.ExitCode);
        Assert.False(called);

        using var doc = JsonDocument.Parse(result.Out);
        Assert.False(doc.RootElement.GetProperty("configured").GetBoolean());
        Assert.False(doc.RootElement.GetProperty("healthy").GetBoolean());
        Assert.Equal("proxy_unconfigured", doc.RootElement.GetProperty("error").GetString());
    }

    [Fact]
    public async Task VoiceTestProxy_HealthyAndUnhealthyAndUnreachable_NeverLeaksToken()
    {
        const string proxyToken = "noe-stt-top-secret-token-777111";
        _environment["NOE_STT_PROXY_URL"] = "http://homelab.internal.lan:9443";
        _environment["NOE_STT_PROXY_TOKEN"] = proxyToken;
        _environment["NOE_STT_PROXY_MODEL"] = "whisper-large-v3-turbo";

        // 1. Healthy proxy: verifies /health path, no Authorization header leaked to /health, masked endpoint, no token in output.
        Uri? seenUri = null;
        string? seenAuth = null;
        using var okHandler = new StubHttpMessageHandler((req, _) =>
        {
            seenUri = req.RequestUri;
            seenAuth = req.Headers.Authorization?.ToString();
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));
        });

        var okText = await RunAsync(["voice", "test-proxy"], () => new HttpClient(okHandler, disposeHandler: false));
        Assert.Equal(NoeCliExitCodes.Success, okText.ExitCode);
        Assert.Equal("http://homelab.internal.lan:9443/health", seenUri?.ToString());
        Assert.Null(seenAuth);
        Assert.Contains("HEALTHY", okText.Out);
        Assert.Contains("http://***:9443", okText.Out);
        Assert.DoesNotContain(proxyToken, okText.Out, StringComparison.Ordinal);
        Assert.DoesNotContain(proxyToken, okText.Error, StringComparison.Ordinal);
        Assert.DoesNotContain("homelab.internal.lan", okText.Out, StringComparison.Ordinal);

        var okJson = await RunJsonAsync(["voice", "test-proxy"], () => new HttpClient(okHandler, disposeHandler: false));
        Assert.True(okJson.GetProperty("configured").GetBoolean());
        Assert.True(okJson.GetProperty("healthy").GetBoolean());
        Assert.Equal("http://***:9443", okJson.GetProperty("endpointDisplay").GetString());
        Assert.DoesNotContain(proxyToken, okJson.GetRawText(), StringComparison.Ordinal);

        // 2. Unhealthy proxy (HTTP 503).
        using var failHandler = new StubHttpMessageHandler((_, _) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)));

        var unhealthy = await RunAsync(["voice", "test-proxy", "--json"], () => new HttpClient(failHandler, disposeHandler: false));
        Assert.Equal(NoeCliExitCodes.Error, unhealthy.ExitCode);
        Assert.DoesNotContain(proxyToken, unhealthy.Out, StringComparison.Ordinal);
        Assert.DoesNotContain(proxyToken, unhealthy.Error, StringComparison.Ordinal);
        using (var doc = JsonDocument.Parse(unhealthy.Out))
        {
            Assert.True(doc.RootElement.GetProperty("configured").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("healthy").GetBoolean());
            Assert.Equal("proxy_unhealthy", doc.RootElement.GetProperty("error").GetString());
        }

        // 3. Unreachable proxy throwing HttpRequestException (even if message contains the token).
        using var unreachableHandler = new StubHttpMessageHandler((_, _) =>
            throw new HttpRequestException($"Connection refused while handling {proxyToken}"));

        var unreachable = await RunAsync(["voice", "test-proxy"], () => new HttpClient(unreachableHandler, disposeHandler: false));
        Assert.Equal(NoeCliExitCodes.Error, unreachable.ExitCode);
        Assert.Contains("proxy_unreachable", unreachable.Out);
        Assert.DoesNotContain(proxyToken, unreachable.Out, StringComparison.Ordinal);
        Assert.DoesNotContain(proxyToken, unreachable.Error, StringComparison.Ordinal);

        // 4. Rejects invalid --timeout and forbids --token argv option.
        var badTimeout = await RunAsync(["voice", "test-proxy", "--timeout", "999"]);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, badTimeout.ExitCode);
        Assert.Contains("voice.invalid_timeout", badTimeout.Error);

        var forbiddenTokenFlag = await RunAsync(["voice", "test-proxy", "--token", "should-be-rejected"]);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, forbiddenTokenFlag.ExitCode);
    }

    private sealed class StubHttpMessageHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            responder(request, cancellationToken);
    }
}
