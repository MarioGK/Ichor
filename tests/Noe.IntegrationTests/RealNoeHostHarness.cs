using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

/// <param name="SourcePath">The folder on the host that the project started from. The work goes on in <see cref="RealNoeHostHarness.ProjectFolder"/>.</param>
public sealed record CreatedProjectHandle(
    ProjectId ProjectId,
    string Name,
    string Slug,
    ThreadId BotThreadId,
    string SourcePath);

/// <summary>
/// Boots the real production Noe server (<see cref="NoeServerRunner.CreateProductionApplicationAsync"/>) on an
/// isolated temporary data directory and ephemeral loopback TCP port. Zero mocks, zero fake LLMs, zero fake databases.
/// The host never runs work itself, so onboarding also starts one real worker process (<c>noe worker</c>).
/// </summary>
public sealed class RealNoeHostHarness : IAsyncDisposable
{
    public const string OwnerHandle = "owner";
    public const string OwnerDisplayName = "Noe Owner";
    public const string OwnerPassphrase = "JourneyTestPassphrase!2026";
    public const string WorkspaceName = "Journey Workspace";
    public const string ClaudeProviderKey = "claude";
    public const string CodexProviderKey = "codex";
    public const string HaikuModel = LiveDualModelFactAttribute.ClaudeModel;
    public const string LunaModel = LiveDualModelFactAttribute.CodexModel;

    private const string UserAgent = "NoeIntegrationHarness/1.0";

    private readonly DirectoryInfo _root;
    private readonly CookieContainer _cookies = new();
    private WebApplication? _app;
    private HttpClient? _client;
    private Process? _server;
    private int _port;
    private readonly List<CreatedProjectHandle> _projects = [];
    private readonly Dictionary<string, WorkerServer> _servers = new(StringComparer.Ordinal);

    private readonly List<Process> _finishing = [];

    private sealed record WorkerServer(string Folder) 
    {
        public Process? Process { get; set; }
        public StringBuilder Output { get; } = new();
    }

    private RealNoeHostHarness(DirectoryInfo root)
    {
        _root = root;
        DataDir = Path.Combine(root.FullName, "data");
        ReposDir = Path.Combine(root.FullName, "repos");
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(ReposDir);
        File.WriteAllText(VaultKeyFile, Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
    }

    public string RootDir => _root.FullName;
    public string DataDir { get; }
    public string ReposDir { get; }

    /// <summary>Outside <see cref="DataDir"/>, as on a real installation: a backup refuses a data folder that holds the plain key.</summary>
    private string VaultKeyFile => Path.Combine(_root.FullName, "vault.key");
    public string BaseUrl => $"http://127.0.0.1:{_port}";
    public WebApplication App => _app ?? throw new InvalidOperationException("Host is not started.");
    public IServiceProvider Services => App.Services;
    public HttpClient Client => _client ?? throw new InvalidOperationException("Host is not started.");
    public ViewerContext Viewer { get; private set; } = null!;
    public WorkspaceId WorkspaceId => Viewer.WorkspaceId;

    public static string RepoRoot
    {
        get
        {
            string? dir = AppContext.BaseDirectory;
            while (dir is not null)
            {
                if (File.Exists(Path.Combine(dir, "Noe.slnx")))
                    return dir;
                dir = Directory.GetParent(dir)?.FullName;
            }

            throw new DirectoryNotFoundException("Could not locate Noe.slnx from test output directory.");
        }
    }

    /// <summary>How often this host looks for work that nobody runs any more.</summary>
    private int RecoveryIntervalSeconds { get; init; }

    /// <summary>How long an agent waits for the project's server before the project moves.</summary>
    private int ServerPatienceSeconds { get; init; }

    public static async Task<RealNoeHostHarness> StartAsync(CancellationToken ct = default, int recoveryIntervalSeconds = 30, int serverPatienceSeconds = 120)
    {
        var root = Directory.CreateTempSubdirectory("noe-real-host-");
        var harness = new RealNoeHostHarness(root) { RecoveryIntervalSeconds = recoveryIntervalSeconds, ServerPatienceSeconds = serverPatienceSeconds };
        try
        {
            await harness.StartHostAsync(ct);
            return harness;
        }
        catch
        {
            await harness.DisposeAsync();
            throw;
        }
    }

    private static readonly Lock s_envLock = new();

    private static (string? ClaudeExecutable, string? CodexExecutable, string? DirectNodeDir) ResolveDirectCliTools()
    {
        static string? PickDirect(string name)
        {
            string? pathValue = Environment.GetEnvironmentVariable("PATH");
            if (string.IsNullOrWhiteSpace(pathValue))
                return null;

            string? fallback = null;
            foreach (string rawDir in pathValue.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                string dir = rawDir.Trim().Trim('"');
                if (string.IsNullOrWhiteSpace(dir))
                    continue;
                string candidate = Path.Combine(dir, name);
                if (!File.Exists(candidate))
                    continue;

                // Prefer direct mise-installed binaries over mise shims or NixOS mise wrappers,
                // because Noe isolates HOME per workspace (which breaks mise shims).
                if (dir.Contains("mise/installs", StringComparison.OrdinalIgnoreCase))
                    return candidate;
                fallback ??= candidate;
            }

            return fallback;
        }

        string? claude = Environment.GetEnvironmentVariable("NOE_CLAUDE_EXECUTABLE") is { Length: > 0 } explicitClaude
            ? explicitClaude
            : PickDirect("claude");
        string? codex = Environment.GetEnvironmentVariable("NOE_CODEX_EXECUTABLE") is { Length: > 0 } explicitCodex
            ? explicitCodex
            : PickDirect("codex");
        string? directNode = PickDirect("node");
        string? nodeDir = directNode is not null && directNode.Contains("mise/installs", StringComparison.OrdinalIgnoreCase)
            ? Path.GetDirectoryName(directNode)
            : null;
        return (claude, codex, nodeDir);
    }

    private async Task StartHostAsync(CancellationToken ct)
    {
        lock (s_envLock)
        {
            var (claude, codex, nodeDir) = ResolveDirectCliTools();
            if (!string.IsNullOrWhiteSpace(claude))
                Environment.SetEnvironmentVariable("NOE_CLAUDE_EXECUTABLE", claude);
            if (!string.IsNullOrWhiteSpace(codex))
                Environment.SetEnvironmentVariable("NOE_CODEX_EXECUTABLE", codex);
            if (!string.IsNullOrWhiteSpace(nodeDir))
            {
                string currentPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                if (!currentPath.StartsWith(nodeDir + Path.PathSeparator, StringComparison.Ordinal))
                    Environment.SetEnvironmentVariable("PATH", nodeDir + Path.PathSeparator + currentPath);
            }
        }

        // Restarts keep the address, as in production.
        if (_port == 0) _port = ReserveFreeLoopbackPort();
        var config = new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Name = "noe-integration",
                Role = NoeNodeRole.Anchor,
                DataDir = DataDir,
                ShutdownTimeoutSeconds = 10,
                RecoveryIntervalSeconds = RecoveryIntervalSeconds,
                ServerPatienceSeconds = ServerPatienceSeconds,
            },
            Web = new NoeWebConfig
            {
                PrivateListen = BaseUrl,
                PublicListen = "",
                LoopbackPort = 0,
                Protocols = NoeHttpProtocols.Http1AndHttp2,
            },
            Telemetry = new NoeTelemetryConfig { Enabled = false },
        };

        string? EnvLookup(string name) => name switch
        {
            "NOE_VAULT_KEY_FILE" => VaultKeyFile,
            _ => Environment.GetEnvironmentVariable(name),
        };

        _app = await NoeServerRunner.CreateProductionApplicationAsync(config, EnvLookup, args: null, ct);
        await _app.StartAsync(ct);
        CreateClient();
    }

    private void CreateClient()
    {
        var handler = new HttpClientHandler
        {
            CookieContainer = _cookies,
            AllowAutoRedirect = false,
            UseCookies = true,
        };
        _client = new HttpClient(handler)
        {
            BaseAddress = new Uri(BaseUrl),
            Timeout = TimeSpan.FromMinutes(3),
        };
        _client.DefaultRequestHeaders.UserAgent.ParseAdd(UserAgent);
        _client.DefaultRequestHeaders.Add("Origin", BaseUrl);
        _client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
    }

    public async Task OnboardOwnerAsync(CancellationToken ct = default)
    {
        using var response = await PostJsonRawAsync("/auth/setup", new
        {
            handle = OwnerHandle,
            displayName = OwnerDisplayName,
            workspace = WorkspaceName,
            passphrase = OwnerPassphrase,
        }, ct);

        Assert.True(
            response.StatusCode is HttpStatusCode.Found or HttpStatusCode.Redirect or HttpStatusCode.OK,
            $"Expected setup redirect, got {(int)response.StatusCode}: {await response.Content.ReadAsStringAsync(ct)}");

        await RefreshViewerAsync(ct);
        await StartServerAsync("server-1", ct);
    }

    /// <summary>
    /// Pairs a server like the Fleet page does and starts the real worker process for it. <paramref name="prepare"/> can put
    /// files such as <c>projects.json</c> into the server's folder first.
    /// </summary>
    public async Task StartServerAsync(string name, CancellationToken ct = default, Func<string, Task>? prepare = null,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        if (!_servers.TryGetValue(name, out var server))
        {
            server = _servers[name] = new(Directory.CreateDirectory(Path.Combine(_root.FullName, name)).FullName);
            var fleet = Services.GetRequiredService<WorkspaceFleetServers>();
            var registration = await fleet.AddAsync(Viewer, name, FleetConnectionKind.Tailscale, name + ".example.net", null, 22, ct);
            string key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            await File.WriteAllTextAsync(Path.Combine(server.Folder, "key"), key, ct);
            await fleet.PairAsync(Viewer, registration.Id, Convert.ToHexStringLower(SHA256.HashData(Encoding.ASCII.GetBytes(key))), ct);
        }

        if (prepare is not null) await prepare(server.Folder);
        var start = new ProcessStartInfo(Environment.ProcessPath is { } path && Path.GetFileNameWithoutExtension(path) == "dotnet" ? path : "dotnet")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (string argument in new[]
        {
            Path.Combine(AppContext.BaseDirectory, "noe.dll"), "worker", "--url", BaseUrl,
            "--key-file", Path.Combine(server.Folder, "key"), "--state", Path.Combine(server.Folder, "state"),
            "--repositories", server.Folder,
        })
            start.ArgumentList.Add(argument);
        foreach (var (key, value) in environment ?? new Dictionary<string, string>()) start.Environment[key] = value;
        var output = server.Output;
        server.Process = Process.Start(start) ?? throw new InvalidOperationException("Could not start the worker.");
        server.Process.OutputDataReceived += (_, line) => { lock (output) output.AppendLine(line.Data); };
        server.Process.ErrorDataReceived += (_, line) => { lock (output) output.AppendLine(line.Data); };
        server.Process.BeginOutputReadLine();
        server.Process.BeginErrorReadLine();
        await WaitUntilAsync(() => Task.FromResult(ConnectedServers().Any(s => s.Hostname == name)), $"server '{name}' to connect",
            TimeSpan.FromSeconds(60), ct);
    }

    /// <summary>Ends the worker without warning, like a server that lost power.</summary>
    public async Task KillServerAsync(string name)
    {
        if (_servers[name].Process is not { } process) return;
        _servers[name].Process = null;
        process.Kill(entireProcessTree: true);
        await process.WaitForExitAsync();
        process.Dispose();
    }

    /// <summary>
    /// Updates the worker like <c>noe-worker.py</c> does after a deployment: a new process starts first, and the old one
    /// finishes its running calls next to it.
    /// </summary>
    public async Task UpdateServerAsync(string name)
    {
        var old = _servers[name].Process ?? throw new InvalidOperationException("The server is not running.");
        _finishing.Add(old);
        await StartServerAsync(name);
        await Task.Delay(TimeSpan.FromSeconds(3));
        using var term = Process.Start("kill", ["-TERM", old.Id.ToString(System.Globalization.CultureInfo.InvariantCulture)]);
        await term.WaitForExitAsync();
    }

    public IReadOnlyList<FleetNodeUtilizationDto> ConnectedServers() =>
        Services.GetRequiredService<IThreadServers>().Connected(WorkspaceId);

    public string ServerFolder(string name) => _servers[name].Folder;

    public async Task LoginOwnerAsync(CancellationToken ct = default)
    {
        using var response = await PostJsonRawAsync("/auth/login", new
        {
            handle = OwnerHandle,
            passphrase = OwnerPassphrase,
        }, ct);

        Assert.True(
            response.StatusCode is HttpStatusCode.Found or HttpStatusCode.Redirect or HttpStatusCode.OK,
            $"Expected login redirect, got {(int)response.StatusCode}: {await response.Content.ReadAsStringAsync(ct)}");

        await RefreshViewerAsync(ct);
    }

    public async Task RefreshViewerAsync(CancellationToken ct = default)
    {
        using var teamsResp = await Client.GetAsync("/api/teams", ct);
        string body = await teamsResp.Content.ReadAsStringAsync(ct);
        Assert.True(teamsResp.IsSuccessStatusCode, $"GET /api/teams failed {(int)teamsResp.StatusCode}: {body}");

        var teams = JsonSerializer.Deserialize<TeamSummaryDto[]>(body, JsonSerializerOptions.Web)!;
        var current = Assert.Single(teams, t => t.IsCurrent);

        var identity = Services.GetRequiredService<Noe.Identity.Sessions.IIdentityStore>();
        var user = await identity.ExecuteAsync(
            tx => tx.ListUsers().Single(u => string.Equals(u.Account.Handle, OwnerHandle, StringComparison.OrdinalIgnoreCase)).Account,
            ct);

        Viewer = new ViewerContext(user.UserId, user.DisplayName, user.Handle, current.TeamId, current.MyRole);
    }

    public async Task<TeamModelCatalogSnapshot> ConfigureHaikuAndLunaSubscriptionsAsync(
        string claudeModel = HaikuModel,
        string codexModel = LunaModel,
        CancellationToken ct = default)
    {
        using (var claudeResp = await PostJsonRawAsync("/api/teams/current/subscriptions",
            new UpsertTeamSubscriptionRequest(
                ProviderKey: ClaudeProviderKey,
                ProviderType: "claude-code",
                DisplayName: "Claude Code CLI",
                Kind: TeamSubscriptionKind.ClaudeCodeCli,
                DefaultModelId: claudeModel,
                EnabledModelIds: [claudeModel],
                Enabled: true,
                UseAsFirstDefault: true), ct, JsonSerializerOptions.Web))
        {
            string body = await claudeResp.Content.ReadAsStringAsync(ct);
            Assert.True(claudeResp.IsSuccessStatusCode, $"Claude subscription failed {(int)claudeResp.StatusCode}: {body}");
        }

        using (var codexResp = await PostJsonRawAsync("/api/teams/current/subscriptions",
            new UpsertTeamSubscriptionRequest(
                ProviderKey: CodexProviderKey,
                ProviderType: "codex-cli",
                DisplayName: "Codex CLI",
                Kind: TeamSubscriptionKind.CodexCli,
                DefaultModelId: codexModel,
                EnabledModelIds: [codexModel],
                Enabled: true,
                UseAsFirstDefault: false), ct, JsonSerializerOptions.Web))
        {
            string body = await codexResp.Content.ReadAsStringAsync(ct);
            Assert.True(codexResp.IsSuccessStatusCode, $"Codex subscription failed {(int)codexResp.StatusCode}: {body}");
        }

        using var defaultsResp = await PutJsonRawAsync("/api/teams/current/model-defaults",
            new UpdateTeamModelDefaultsRequest(
                DefaultProviderKey: ClaudeProviderKey,
                DefaultModelId: claudeModel,
                DefaultCodingModelId: codexModel,
                DefaultCompactionModelId: claudeModel), ct, JsonSerializerOptions.Web);
        string defaultsBody = await defaultsResp.Content.ReadAsStringAsync(ct);
        Assert.True(defaultsResp.IsSuccessStatusCode, $"Model defaults failed {(int)defaultsResp.StatusCode}: {defaultsBody}");
        return JsonSerializer.Deserialize<TeamModelCatalogSnapshot>(defaultsBody, JsonSerializerOptions.Web)!;
    }

    /// <summary>
    /// Copies the host user's signed-in CLI credentials read-only into this test's isolated workspace account homes.
    /// Never modifies <c>~/.claude</c> or <c>~/.codex</c>. The refresh tokens are left out: using one here would sign the
    /// host user out, because the providers replace it on every use.
    /// </summary>
    public void SeedIsolatedWorkspaceCliCredentials()
    {
        string? missing = LiveDualModelFactAttribute.EvaluateMissingPrerequisites();
        if (missing is not null)
            throw new InvalidOperationException($"Cannot seed live CLI credentials: {missing}");

        string userHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var homes = Services.GetRequiredService<NativeCliAccountHomes>();

        string claudeHome = homes.Home(WorkspaceId, NativeCliKind.ClaudeCode);
        Directory.CreateDirectory(claudeHome);
        CopySignIn(
            Path.Combine(userHome, ".claude", ".credentials.json"),
            Path.Combine(claudeHome, NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode)),
            "claudeAiOauth", "refreshToken");

        string codexHome = homes.Home(WorkspaceId, NativeCliKind.Codex);
        Directory.CreateDirectory(codexHome);
        CopySignIn(
            Path.Combine(userHome, ".codex", "auth.json"),
            Path.Combine(codexHome, NativeCliAccountHomes.LoginFileName(NativeCliKind.Codex)),
            "tokens", "refresh_token");
    }

    private static void CopySignIn(string from, string to, string section, string refreshToken)
    {
        var login = JsonNode.Parse(File.ReadAllText(from))!.AsObject();
        if (login[section] is JsonObject tokens && tokens.ContainsKey(refreshToken)) tokens[refreshToken] = "";
        File.WriteAllText(to, login.ToJsonString());
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(to, UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }

    public async Task<CreatedProjectHandle> CreateGitProjectAsync(
        string name,
        string slug,
        IReadOnlyDictionary<string, string> initialFiles,
        CancellationToken ct = default)
    {
        string repoPath = Path.Combine(ReposDir, slug);
        Directory.CreateDirectory(repoPath);
        await RunGitAsync(repoPath, ["init", "-b", "main"], ct);
        await RunGitAsync(repoPath, ["config", "user.name", "Noe Journey Test"], ct);
        await RunGitAsync(repoPath, ["config", "user.email", "journey@noe.local"], ct);

        foreach (var (relativePath, content) in initialFiles)
        {
            string fullPath = Path.Combine(repoPath, relativePath);
            Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
            await File.WriteAllTextAsync(fullPath, content, new UTF8Encoding(false), ct);
        }

        await RunGitAsync(repoPath, ["add", "."], ct);
        await RunGitAsync(repoPath, ["commit", "-m", $"Initial commit for {name}"], ct);

        JsonElement created = await PostJsonAsync("/cmd/projects", new
        {
            name,
            slug,
            repoPath,
        }, ct);

        var handle = new CreatedProjectHandle(
            new ProjectId(created.GetProperty("projectId").GetString()!),
            name,
            created.GetProperty("projectSlug").GetString()!,
            new ThreadId(created.GetProperty("threadId").GetString()!),
            repoPath);

        _projects.Add(handle);
        return handle;
    }

    /// <summary>The name of the repository that a project is created with.</summary>
    public const string PrimaryRepository = "primary";

    /// <summary>The project's files on the server that has them now. Null when no server has opened the project yet.</summary>
    public string? FindProjectFolder(CreatedProjectHandle project)
    {
        string copy = Path.Combine(DataDir, "project-copies", project.ProjectId.Value, "copy.json");
        if (!File.Exists(copy)) return null;
        string epoch = Epoch(copy);
        string root = _servers.Values.Select(s => Path.Combine(s.Folder, "projects", project.ProjectId.Value))
            .Single(folder => File.Exists(Path.Combine(folder, "checkout.json")) && Epoch(Path.Combine(folder, "checkout.json")) == epoch);
        return Path.Combine(root, PrimaryRepository);

        static string Epoch(string file) => JsonNode.Parse(File.ReadAllText(file))!["epoch"]!.GetValue<string>();
    }

    public string ProjectFolder(CreatedProjectHandle project) =>
        FindProjectFolder(project) ?? throw new InvalidOperationException($"No server has the files of {project.Name}.");

    public async Task PinProjectBotModelAsync(
        string projectSlug,
        string providerKey,
        string modelId,
        string effort = "low",
        CancellationToken ct = default)
    {
        await using var state = CreateAppState(out var scope);
        await using (scope)
        {
            await state.EnsureInitializedAsync(ct);
            Assert.True(await state.FocusProjectAsync(projectSlug, ct), $"Failed to focus project '{projectSlug}'.");
            var option = Assert.Single(
                state.Catalog!.EnabledModels,
                m => string.Equals(m.ProviderKey, providerKey, StringComparison.OrdinalIgnoreCase)
                     && string.Equals(m.ModelId, modelId, StringComparison.Ordinal));
            Assert.True(
                await state.ChooseBotModelAsync(state.ProjectScope, option, effort, ct),
                $"Failed to pin {projectSlug} bot model to {providerKey}/{modelId}.");
            Assert.Equal(modelId, state.ActiveModel?.ModelId);
            Assert.Equal(providerKey, state.ActiveModel?.ProviderKey);
        }
    }

    public NoeAppState CreateAppState(out AsyncServiceScope scope)
    {
        scope = Services.CreateAsyncScope();
        return new NoeAppState(new ViewerServiceProvider(scope.ServiceProvider, Viewer));
    }

    private sealed class ViewerServiceProvider(IServiceProvider inner, ViewerContext viewer) : IServiceProvider
    {
        private readonly INoeBlazorViewerAccessor _accessor = new FixedViewerAccessor(viewer);

        public object? GetService(Type serviceType) =>
            serviceType == typeof(INoeBlazorViewerAccessor) ? _accessor : inner.GetService(serviceType);
    }

    private sealed class FixedViewerAccessor(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult<ViewerContext?>(viewer);
    }

    public async Task<JsonElement> SendThreadMessageAsync(
        ThreadId threadId,
        string text,
        string? providerId = null,
        string? modelId = null,
        string interactionMode = "build",
        string reasoningEffort = "low",
        bool autoTriage = false,
        string? clientCommandId = null,
        CancellationToken ct = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["text"] = text,
            ["interactionMode"] = interactionMode,
            ["reasoningEffort"] = reasoningEffort,
            ["autoTriage"] = autoTriage,
        };
        if (providerId is not null) payload["providerId"] = providerId;
        if (modelId is not null) payload["modelId"] = modelId;
        if (clientCommandId is not null) payload["clientCommandId"] = clientCommandId;

        return await PostJsonAsync($"/cmd/threads/{threadId.Value}/messages", payload, ct);
    }

    public async Task<ChatPageProjection> WaitForBotIdleWithAssistantReplyAsync(
        CreatedProjectHandle project,
        int minAssistantMessages,
        TimeSpan? timeout = null,
        CancellationToken ct = default)
    {
        var deadline = DateTimeOffset.UtcNow + (timeout ?? TimeSpan.FromMinutes(4));
        var reader = Services.GetRequiredService<INoeProjectionReader>();
        var dispatcher = Services.GetRequiredService<INoeLiveChatDispatcher>();
        ChatPageProjection? latest = null;

        while (DateTimeOffset.UtcNow < deadline)
        {
            ct.ThrowIfCancellationRequested();
            latest = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId, ct: ct);
            if (latest is not null)
            {
                if (latest.Status == ThreadStatus.Failed)
                {
                    string failureDump = string.Join("\n---\n",
                        latest.Blocks.Select(b => $"[{b.AuthorRole} streaming={b.IsStreaming}] {b.ContentMarkdown}"));
                    throw new InvalidOperationException(
                        $"Bot thread '{project.Slug}' entered Failed state. Blocks:\n{failureDump}");
                }

                var errorBlock = latest.Blocks.LastOrDefault(b =>
                    string.Equals(b.AuthorRole, "error", StringComparison.OrdinalIgnoreCase));
                if (errorBlock is not null)
                {
                    throw new InvalidOperationException(
                        $"Bot thread '{project.Slug}' reported an error block: {errorBlock.ContentMarkdown}");
                }

                int completedAssistant = latest.Blocks.Count(b =>
                    string.Equals(b.AuthorRole, "assistant", StringComparison.OrdinalIgnoreCase)
                    && !b.IsStreaming
                    && !string.IsNullOrWhiteSpace(b.ContentMarkdown));

                bool hasActiveRun = dispatcher.HasActiveRun(WorkspaceId, project.BotThreadId);
                if (completedAssistant >= minAssistantMessages
                    && !hasActiveRun
                    && latest.Status != ThreadStatus.Working)
                {
                    return latest;
                }
            }

            await Task.Delay(250, ct);
        }

        string dump = await DescribeChatsAsync();
        throw new TimeoutException(
            $"Timed out waiting for project '{project.Slug}' to reach >= {minAssistantMessages} completed assistant replies. Latest:\n{dump}");
    }

    public async Task WaitUntilAsync(Func<Task<bool>> condition, string description, TimeSpan? timeout = null,
        CancellationToken ct = default, Func<Task<string>>? diagnose = null)
    {
        var deadline = DateTimeOffset.UtcNow + (timeout ?? TimeSpan.FromMinutes(4));
        while (DateTimeOffset.UtcNow < deadline)
        {
            ct.ThrowIfCancellationRequested();
            if (await condition())
                return;
            await Task.Delay(250, ct);
        }

        string state = "\n" + (diagnose is null ? "" : await diagnose() + "\n") + await DescribeChatsAsync();
        throw new TimeoutException($"Timed out waiting for: {description}{state}");
    }

    /// <summary>The bot's status and whole chat as text, for failure messages.</summary>
    public async Task<string> DescribeBotChatAsync(CreatedProjectHandle project)
    {
        var page = await Services.GetRequiredService<INoeProjectionReader>().GetChatPageAsync(project.ProjectId, project.BotThreadId);
        return page is null
            ? $"{project.Slug}: (no chat page)"
            : $"{project.Slug}: status={page.Status}\n" + string.Join("\n---\n",
                page.Blocks.Select(b => $"[{b.AuthorRole} streaming={b.IsStreaming}] {b.ContentMarkdown}"));
    }

    /// <summary>What every project bot said so far, so a failed live run explains itself.</summary>
    public async Task<string> DescribeChatsAsync()
    {
        var text = new StringBuilder();
        foreach (var project in _projects) text.AppendLine(await DescribeBotChatAsync(project));
        foreach (var (name, server) in _servers)
        {
            text.AppendLine($"== {name}: {(server.Process is null ? "stopped" : "running")}");
            lock (server.Output) text.Append(server.Output);
        }
        foreach (var server in ConnectedServers()) text.AppendLine(server.ToString());
        return text.ToString();
    }

    public object? QueryMainDbScalar(string sql)
    {
        string dbPath = Path.Combine(DataDir, "noe.db");
        using var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    /// <param name="whileStopped">Runs between the two hosts, for example to change the stored rows.</param>
    public async Task RestartAsync(CancellationToken ct = default, Action? whileStopped = null)
    {
        await StopHostAsync(ct);
        whileStopped?.Invoke();
        await StartAgainAsync(ct);
    }

    private async Task StartAgainAsync(CancellationToken ct)
    {
        await StartHostAsync(ct);
        await LoginOwnerAsync(ct);
        // The servers kept running and connect again by themselves.
        await WaitUntilAsync(() => Task.FromResult(_servers.Where(s => s.Value.Process is not null)
            .All(s => ConnectedServers().Any(c => c.Hostname == s.Key))), "the servers to connect again", TimeSpan.FromSeconds(60), ct);
    }

    private async Task StopHostAsync(CancellationToken ct)
    {
        _client?.Dispose();
        _client = null;
        if (_app is not null)
        {
            await _app.StopAsync(ct);
            await _app.DisposeAsync();
            _app = null;
        }

        SqliteConnection.ClearAllPools();
    }

    /// <summary>
    /// Continue on the same data in a separate <c>noe</c> process, which <see cref="CrashAsync"/> can kill.
    /// <see cref="Services"/> is not available until then.
    /// </summary>
    public async Task MoveToServerProcessAsync(CancellationToken ct = default)
    {
        await StopHostAsync(ct);
        var start = new ProcessStartInfo("dotnet") { WorkingDirectory = RootDir, UseShellExecute = false };
        foreach (string argument in new[] { Path.Combine(AppContext.BaseDirectory, "noe.dll"), "up", "--foreground", "--data-dir=" + DataDir })
            start.ArgumentList.Add(argument);
        start.Environment["NOE_VAULT_KEY_FILE"] = VaultKeyFile;
        start.Environment["PATH"] = await WatchProgramsAsync(ct) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        start.Environment["NOE_PRIVATE_LISTEN"] = BaseUrl;
        start.Environment["NOE_PUBLIC_LISTEN"] = $"http://127.0.0.1:{ReserveFreeLoopbackPort()}";
        _server = Process.Start(start) ?? throw new InvalidOperationException("Could not start noe.");
        CreateClient();
        await WaitUntilAsync(async () =>
        {
            Assert.False(_server.HasExited, "The noe process ended during startup.");
            try
            {
                using var ready = await Client.GetAsync("/_noe/readyz", ct);
                return ready.IsSuccessStatusCode;
            }
            catch (HttpRequestException) { return false; }
        }, "the noe process to become ready", TimeSpan.FromMinutes(1), ct);
        using var login = await PostJsonRawAsync("/auth/login", new { handle = OwnerHandle, passphrase = OwnerPassphrase }, ct);
        Assert.True(login.StatusCode is HttpStatusCode.Found or HttpStatusCode.OK, $"Login failed: {(int)login.StatusCode}");
    }

    /// <summary>The Git commands and shells that the host process from <see cref="MoveToServerProcessAsync"/> started. It must not start any.</summary>
    public string[] ProgramsOfHost() => File.Exists(HostProgramLog) ? File.ReadAllLines(HostProgramLog) : [];

    private string HostProgramLog => Path.Combine(RootDir, "host-programs.log");

    /// <summary>Programs that write down their call and then run the real one.</summary>
    private async Task<string> WatchProgramsAsync(CancellationToken ct)
    {
        string folder = Directory.CreateDirectory(Path.Combine(RootDir, "watched")).FullName;
        foreach (string name in new[] { "git", "sh", "bash", "python3" })
        {
            string? real = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Select(p => Path.Combine(p, name)).FirstOrDefault(File.Exists);
            if (real is null) continue;
            string file = Path.Combine(folder, name);
            await File.WriteAllTextAsync(file, $"#!/bin/sh\necho \"{name} in $PWD: $*\" >> '{HostProgramLog}'\nexec '{real}' \"$@\"\n", ct);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        return folder;
    }

    /// <summary>Kill the server process without any warning, as a power loss would, and start Noe again on its data.</summary>
    public async Task CrashAsync(CancellationToken ct = default)
    {
        KillServerProcess();
        await StopHostAsync(ct);
        await StartAgainAsync(ct);
    }

    private void KillServerProcess()
    {
        if (_server is null) return;
        using (_server)
        {
            if (!_server.HasExited) _server.Kill(entireProcessTree: true);
            _server.WaitForExit();
        }
        _server = null;
    }

    public async Task<HttpResponseMessage> PostJsonRawAsync(string path, object body, CancellationToken ct = default, JsonSerializerOptions? options = null)
    {
        string json = JsonSerializer.Serialize(body, options ?? NoeJsonConventions.Options);
        return await Client.PostAsync(path, new StringContent(json, Encoding.UTF8, "application/json"), ct);
    }

    public async Task<HttpResponseMessage> PutJsonRawAsync(string path, object body, CancellationToken ct = default, JsonSerializerOptions? options = null)
    {
        string json = JsonSerializer.Serialize(body, options ?? NoeJsonConventions.Options);
        return await Client.PutAsync(path, new StringContent(json, Encoding.UTF8, "application/json"), ct);
    }

    public async Task<JsonElement> PostJsonAsync(string path, object body, CancellationToken ct = default)
    {
        using var response = await PostJsonRawAsync(path, body, ct);
        string text = await response.Content.ReadAsStringAsync(ct);
        Assert.True(response.IsSuccessStatusCode, $"POST {path} failed with {(int)response.StatusCode}: {text}");
        return JsonDocument.Parse(text).RootElement.Clone();
    }

    public async Task<JsonElement> PutJsonAsync(string path, object body, CancellationToken ct = default)
    {
        using var response = await PutJsonRawAsync(path, body, ct);
        string text = await response.Content.ReadAsStringAsync(ct);
        Assert.True(response.IsSuccessStatusCode, $"PUT {path} failed with {(int)response.StatusCode}: {text}");
        return JsonDocument.Parse(text).RootElement.Clone();
    }

    public async Task<JsonElement> GetJsonAsync(string path, CancellationToken ct = default)
    {
        using var response = await Client.GetAsync(path, ct);
        string text = await response.Content.ReadAsStringAsync(ct);
        Assert.True(response.IsSuccessStatusCode, $"GET {path} failed with {(int)response.StatusCode}: {text}");
        return JsonDocument.Parse(text).RootElement.Clone();
    }

    /// <summary>Connects to a terminal of a project like the page does: with a ticket, over the WebSocket.</summary>
    /// <param name="viewer">Another signed-in person. The owner when null.</param>
    public async Task<TerminalPage> OpenTerminalAsync(ThreadId thread, string name, SignedInPerson? viewer = null, CancellationToken ct = default)
    {
        using var issued = await (viewer?.Client ?? Client).PostAsync("/cmd/pty/tickets", new StringContent(
            JsonSerializer.Serialize(new { sandboxId = "server", ptyId = $"{thread.Value}.{name}" }), Encoding.UTF8, "application/json"), ct);
        string body = await issued.Content.ReadAsStringAsync(ct);
        Assert.True(issued.IsSuccessStatusCode, $"No ticket ({(int)issued.StatusCode}): {body}");
        var ticket = JsonDocument.Parse(body).RootElement;
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Cookie", (viewer?.Cookies ?? _cookies).GetCookieHeader(new(BaseUrl)));
        socket.Options.SetRequestHeader("Origin", BaseUrl);
        // A session belongs to one browser.
        socket.Options.SetRequestHeader("User-Agent", UserAgent);
        await socket.ConnectAsync(new($"{BaseUrl.Replace("http", "ws", StringComparison.Ordinal)}{ticket.GetProperty("wsPath").GetString()}" +
            $"?ticket={Uri.EscapeDataString(ticket.GetProperty("ticket").GetString()!)}&cols=120&rows=30"), ct);
        return new(socket, ticket.GetProperty("readOnly").GetBoolean());
    }

    /// <summary>Invites a person, who then signs in with a browser of their own.</summary>
    public async Task<SignedInPerson> InviteAsync(string handle, string role, CancellationToken ct = default)
    {
        var invite = await PostJsonAsync("/cmd/workspace/invite", new { role, target = handle }, ct);
        var cookies = new CookieContainer();
        var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = cookies }) { BaseAddress = new(BaseUrl) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd(UserAgent);
        client.DefaultRequestHeaders.Add("Origin", BaseUrl);
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var joined = await client.PostAsync("/auth/invite", new StringContent(JsonSerializer.Serialize(new
        {
            token = invite.GetProperty("token").GetString(), handle, displayName = handle, passphrase = "correct-horse-battery-staple-9",
        }), Encoding.UTF8, "application/json"), ct);
        Assert.True(joined.StatusCode is HttpStatusCode.Found or HttpStatusCode.Redirect or HttpStatusCode.OK,
            $"{joined.StatusCode}: {await joined.Content.ReadAsStringAsync(ct)}");
        return new(client, cookies);
    }

    public static async Task<string> RunGitAsync(string workingDirectory, IReadOnlyList<string> args, CancellationToken ct = default)
    {
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = workingDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (string arg in args)
            start.ArgumentList.Add(arg);

        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start git.");
        string stdout = await process.StandardOutput.ReadToEndAsync(ct);
        string stderr = await process.StandardError.ReadToEndAsync(ct);
        await process.WaitForExitAsync(ct);
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"git {string.Join(' ', args)} failed ({process.ExitCode}): {stderr}");
        return stdout.Trim();
    }

    private static int ReserveFreeLoopbackPort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    public async ValueTask DisposeAsync()
    {
        foreach (string name in _servers.Keys) await KillServerAsync(name);
        foreach (var process in _finishing)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.Dispose();
        }
        KillServerProcess();
        if (_client is not null)
        {
            _client.Dispose();
            _client = null;
        }

        if (_app is not null)
        {
            try
            {
                await _app.StopAsync();
            }
            catch
            {
                // Best-effort stop during teardown.
            }

            await _app.DisposeAsync();
            _app = null;
        }

        SqliteConnection.ClearAllPools();

        try
        {
            _root.Delete(recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}

public sealed record SignedInPerson(HttpClient Client, CookieContainer Cookies) : IDisposable
{
    public void Dispose() => Client.Dispose();
}

/// <summary>A terminal as a page shows it.</summary>
public sealed class TerminalPage(ClientWebSocket socket, bool readOnly) : IAsyncDisposable
{
    private readonly StringBuilder _text = new();

    public bool ReadOnly => readOnly;

    /// <summary>Everything that the page received.</summary>
    public string Text => _text.ToString();

    public Task TypeAsync(string line) => SendAsync(line + "\r");

    /// <summary>Starts a plain shell, because the login shell differs between machines.</summary>
    public async Task StartBashAsync()
    {
        await TypeAsync("exec env PS1='ready''> ' bash --norc --noprofile");
        await WaitForAsync("ready> ");
    }

    private Task SendAsync(string text) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

    public async Task WaitForAsync(string text, int seconds = 30)
    {
        while (!Text.Contains(text, StringComparison.Ordinal))
            Assert.True(await ReadAsync(seconds), $"The terminal ended ({socket.CloseStatus}) or stayed silent before '{text}':\n{Text}");
    }

    /// <summary>Reads until the server closes the connection.</summary>
    public async Task<WebSocketCloseStatus?> WaitForCloseAsync(int seconds = 30)
    {
        while (await ReadAsync(seconds)) { }
        return socket.CloseStatus;
    }

    private async Task<bool> ReadAsync(int seconds)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        var buffer = new byte[65536];
        try
        {
            var result = await socket.ReceiveAsync(buffer.AsMemory(), limit.Token);
            if (result.MessageType == WebSocketMessageType.Close) return false;
            string text = Encoding.UTF8.GetString(buffer, 0, result.Count);
            _text.Append(text);
            // Some shells ask what the terminal can do and wait for the answer.
            if (text.Contains("\e[c", StringComparison.Ordinal) || text.Contains("\e[0c", StringComparison.Ordinal)) await SendAsync("\e[?62;22c");
            return true;
        }
        catch (OperationCanceledException) { return false; }
    }

    public async ValueTask DisposeAsync()
    {
        try { await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None); }
        catch (WebSocketException) { }
        socket.Dispose();
    }
}
