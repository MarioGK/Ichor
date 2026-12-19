using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using CodeAlta.Agent;
using CodeAlta.Agent.Harness;
using CodeAlta.Catalog;
using CodeAlta.Hosting;
using CodeAlta.Orchestration.Hosting;
using CodeAlta.Orchestration.NoeBridge;
using CodeAlta.Plugin.CodexCli;
using CodeAlta.Plugin.Git;
using CodeAlta.Plugin.Mcp;
using CodeAlta.Plugins;
using CodeAlta.Plugins.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using WorkspaceId = Noe.Primitives.WorkspaceId;

namespace Noe.CodeAlta.Bridge;

public sealed record CodeAltaTeamReadiness(WorkspaceId TeamId, IReadOnlyList<string> ConfiguredProviders,
    string? DefaultProvider, string? DefaultModel, bool SupportsAudioInput)
{
    public bool ChatReady => DefaultProvider is not null && DefaultModel is not null;
}

/// <summary>One host per workspace. Hold a lease for the whole operation, including streaming.</summary>
public sealed class CodeAltaTeamRuntimePool(CodeAltaBridgeOptions baseOptions, INoeTeamSubscriptionService subscriptions)
    : IAsyncDisposable
{
    private readonly ConcurrentDictionary<WorkspaceId, TeamHostEntry> _entries = new();
    private readonly Lock _lifetime = new();
    private Task? _shutdown;

    private sealed class TeamHostEntry
    {
        internal readonly SemaphoreSlim Gate = new(1);
        internal CodeAltaHost? Host;
        internal LoopbackHarnessToolEndpoints? Endpoints;
        internal string[] ProviderOrder = [];
        internal int Users;
        internal TaskCompletionSource? Drained;
    }

    public sealed class TeamHostLease : IDisposable
    {
        private Action? _release;
        internal TeamHostLease(CodeAltaHost host, Action release) => (Host, _release) = (host, release);
        public CodeAltaHost Host { get; }
        public void Dispose() => Interlocked.Exchange(ref _release, null)?.Invoke();
    }

    // Preserve generated UUIDs. Encode other opaque IDs without traversal or collisions on case-insensitive disks.
    private string TeamRoot(WorkspaceId team)
    {
        var id = team.Value;
        ArgumentException.ThrowIfNullOrEmpty(id);
        var folder = id.Length <= 100 && id.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c is '-' or '_')
            ? id : "~" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
        return Path.Combine(baseOptions.Root, "teams", folder);
    }

    public async Task<TeamHostLease> GetHostAsync(WorkspaceId teamId, CancellationToken ct = default)
    {
        TeamHostEntry entry;
        lock (_lifetime)
        {
            ObjectDisposedException.ThrowIf(_shutdown is not null, this);
            entry = _entries.GetOrAdd(teamId, _ => new());
        }
        await entry.Gate.WaitAsync(ct);
        try
        {
            lock (_lifetime) ObjectDisposedException.ThrowIf(_shutdown is not null, this);
            if (entry.Host is null) await StartAsync(entry, teamId, ct);
            lock (entry)
            {
                if (++entry.Users == 1) entry.Drained = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
            return new(entry.Host!, () =>
            {
                lock (entry)
                {
                    if (--entry.Users == 0) entry.Drained!.TrySetResult();
                }
            });
        }
        finally { entry.Gate.Release(); }
    }

    public Task InvalidateTeamAsync(WorkspaceId teamId) =>
        _entries.TryGetValue(teamId, out var entry) ? StopAsync(entry) : Task.CompletedTask;

    private static async Task StopAsync(TeamHostEntry entry)
    {
        await entry.Gate.WaitAsync();
        try
        {
            if (entry.Host is not { } host) return;
            // Block new leases until the last active turn completes and the state database is closed.
            Task? drained;
            lock (entry) drained = entry.Drained?.Task;
            if (drained is not null) await drained;
            entry.Host = null;
            var endpoints = entry.Endpoints!;
            entry.Endpoints = null;
            try { await host.DisposeAsync(); }
            finally { await endpoints.DisposeAsync(); }
        }
        finally { entry.Gate.Release(); }
    }

    public ValueTask DisposeAsync()
    {
        lock (_lifetime) return new(_shutdown ??= Task.WhenAll(_entries.Values.Select(StopAsync)));
    }

    private async Task StartAsync(TeamHostEntry entry, WorkspaceId team, CancellationToken ct)
    {
        var root = TeamRoot(team);
        var workspace = Path.Combine(root, "workspace");
        var codexHome = Path.Combine(root, "codex");
        var claude = Path.Combine(root, "claude");
        var providers = await subscriptions.ResolveTeamProvidersAsync(team, ct);
        if (providers.Any(p => p.TeamId != team || p.DecryptedSecret?.Contains("${", StringComparison.Ordinal) == true))
            throw new InvalidOperationException("Invalid team provider binding.");
        var codex = providers.Where(p => p.Kind == TeamSubscriptionKind.CodexCli).ToArray();
        var documents = providers.Where(p => p.Kind != TeamSubscriptionKind.CodexCli)
            .Select(p => Document(p, claude)).ToArray();
        Directory.CreateDirectory(workspace);
        if (codex.Length != 0) Directory.CreateDirectory(codexHome);
        if (providers.Any(p => p.Kind == TeamSubscriptionKind.ClaudeCodeCli)) Directory.CreateDirectory(claude);

        var endpoints = new LoopbackHarnessToolEndpoints();
        CodeAltaHost? host = null;
        try
        {
            host = await CodeAltaHost.CreateAsync(new()
            {
                NoeBridge = new NoeOrchestrationBridgeOptions(),
                GlobalRoot = root,
                StateRoot = root,
                ScratchpadRoot = Path.Combine(root, "scratchpad"),
                CurrentProjectPath = workspace,
                IsHeadless = true,
                ReadsUserHome = false,
                RunsQueuesOfDetachedSessions = false,
                PluginFrontend = PluginFrontends.Cli,
                PluginBuiltIns = Plugins(root, codex.Length != 0),
                ConfigureModelProviders = registry =>
                {
                    foreach (var provider in providers)
                        if (provider.DecryptedSecret is { } key) registry.SecretIssued?.Invoke(key);
                    ConfiguredModelProviderRegistryBuilder.RegisterOrReplaceConfiguredProviders(registry, documents, root);
                },
                ConfigurePluginModelProviders = codex.Length == 0 ? null : (registry, plugins) =>
                {
                    var types = new PluginModelProviderTypes(endpoints);
                    types.Attach(plugins.GetModelProviderTypes);
                    foreach (var p in codex)
                    {
                        var settings = new PluginProviderSettings(p.ProviderKey, CodexCliPlugin.PluginId,
                            new Dictionary<string, object?>
                            {
                                ["codex_home"] = codexHome,
                                ["model"] = p.DefaultModelId,
                                ["models_hide"] = new[] { "regex:.*" },
                                ["models_show"] = Show(p),
                                ["env"] = p.DecryptedSecret is null ? null :
                                    new Dictionary<string, object?> { ["CODEX_API_KEY"] = p.DecryptedSecret }
                            });
                        if (types.TryCreateProviderRegistration(settings, root, out var descriptor, out var factory))
                            registry.RegisterOrReplace(descriptor, factory);
                    }
                }
            }, ct);
            var keys = providers.Select(p => p.ProviderKey).ToArray();
            var registered = host.ModelProviderRegistry.ListProviders();
            if (registered.Count != keys.Length || registered.Any(p => !keys.Contains(p.ProviderId.Value)))
                throw new InvalidOperationException("Team provider registration failed.");
            foreach (var p in registered)
            {
                if (p.WaitsFor is null && string.IsNullOrWhiteSpace(p.DefaultModelId) &&
                    !NeedsLogin(p, root) && p.ModelVisibility.Show.Count > 0)
                    await host.ModelProviderInitializationService.GetModelsAsync(p.ProviderId, ct);
            }
            entry.ProviderOrder = keys;
            entry.Endpoints = endpoints;
            entry.Host = host;
        }
        catch
        {
            try { if (host is not null) await host.DisposeAsync(); }
            finally { await endpoints.DisposeAsync(); }
            throw;
        }
    }

    private static List<string> Show(ResolvedTeamProviderConfig provider) =>
        provider.EnabledModelIds.Select(id => "exact:" + id).ToList();

    private static CodeAltaProviderDocument Document(ResolvedTeamProviderConfig p, string claude)
    {
        var doc = new CodeAltaProviderDocument
        {
            ProviderKey = p.ProviderKey, ProviderType = p.ProviderType, Model = p.DefaultModelId,
            ModelsHide = ["regex:.*"], ModelsShow = Show(p)
        };
        if (p.Kind == TeamSubscriptionKind.ClaudeCodeCli)
        {
            doc.ProviderType = "claude-code";
            doc.ConfigDir = claude;
            doc.AnthropicApiKey = "ignore";
            doc.Env = new() { ["CLAUDE_CODE_OAUTH_TOKEN"] = p.DecryptedSecret ?? "", ["ANTHROPIC_AUTH_TOKEN"] = "" };
            return doc;
        }

        // The upstream xai adapter uses browser OAuth. A team API key uses the compatible HTTP adapter.
        doc.ApiUrl = p.ApiBaseUrl;
        doc.ApiKey = p.DecryptedSecret;
        if (p.Kind == TeamSubscriptionKind.OpenAiCompatibleEndpoint)
        {
            if (string.IsNullOrWhiteSpace(doc.ApiUrl)) throw new InvalidOperationException("Missing team API endpoint.");
            if (doc.ProviderType != "openai-responses") doc.ProviderType = "openai-chat";
            doc.ApiKey ??= "no-key";
        }
        else if (p.Kind != TeamSubscriptionKind.ApiKey || string.IsNullOrWhiteSpace(doc.ApiKey) ||
                 doc.ProviderType is not ("openai-chat" or "openai-responses" or "google-genai" or "anthropic" or "mistral" or "xai"))
            throw new InvalidOperationException("Invalid team API provider.");
        if (doc.ProviderType == "xai")
        {
            doc.ProviderType = "openai-chat";
            doc.ApiUrl ??= "https://api.x.ai/v1/";
        }
        return doc;
    }

    private IReadOnlyList<BuiltInPluginDefinition> Plugins(string root, bool codex)
    {
        var plugins = new List<BuiltInPluginDefinition>();
        if (baseOptions.EnableGitPlugin) Add("git", "Git", () => new GitPlugin());
        if (baseOptions.EnableMcpPlugin) Add("mcp", "MCP", () => new McpPlugin(new McpPluginOptions { CodeAltaRoot = root }));
        if (codex) Add(CodexCliPlugin.PluginId, "Codex CLI", () => new CodexCliPlugin());
        return plugins;

        void Add<T>(string id, string name, Func<T> factory) where T : PluginBase =>
            plugins.Add(new() { Id = id, DisplayName = name, PluginType = typeof(T), Factory = factory, Frontends = PluginFrontends.Cli });
    }

    private static bool NeedsLogin(ModelProviderDescriptor provider, string root) =>
        provider.ProviderType == "codex-cli" && !File.Exists(Path.Combine(root, "codex", "auth.json"));

    // Read only the already observed, workspace-local catalog. A UI request never starts a host or contacts a provider.
    public bool? GetAudioSupport(WorkspaceId team, string provider, string model)
    {
        if (!_entries.TryGetValue(team, out var entry) || !entry.Gate.Wait(0)) return null;
        try
        {
            var state = entry.Host?.ModelProviderInitializationService.CurrentStates
                .FirstOrDefault(s => s.ProviderId.Value == provider);
            return AgentAudioInputCapability.Read(state?.Models.FirstOrDefault(m => m.Id == model));
        }
        finally { entry.Gate.Release(); }
    }

    private static readonly string[] AudioPrefixes =
    [
        "gemini-2.5-", "gemini-3", "gpt-4o-audio", "gpt-4o-mini-audio", "gpt-4o-realtime",
        "gpt-4o-mini-realtime", "gpt-realtime", "gpt-audio"
    ];

    private static bool KnownAudio(string id)
    {
        var model = id[(id.LastIndexOf('/') + 1)..];
        return AudioPrefixes.Any(prefix => model.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
    }

    public async Task<CodeAltaTeamReadiness> GetTeamReadinessAsync(WorkspaceId teamId, CancellationToken ct = default)
    {
        using var lease = await GetHostAsync(teamId, ct);
        var states = lease.Host.ModelProviderInitializationService.CurrentStates;
        var keys = _entries[teamId].ProviderOrder;
        foreach (var key in keys)
        {
            var state = states.FirstOrDefault(s => s.ProviderId.Value == key);
            if (state is null || state.Descriptor.WaitsFor is not null || NeedsLogin(state.Descriptor, TeamRoot(teamId)) ||
                state.Availability is ModelProviderAvailability.Disabled or ModelProviderAvailability.Unsupported ||
                state.Availability == ModelProviderAvailability.Failed && state.Descriptor.ProviderType is "codex-cli" or "claude-code")
                continue;
            var model = state.Descriptor.DefaultModelId ?? state.SelectedModelId ?? state.Models.FirstOrDefault()?.Id;
            if (model is null || !state.Descriptor.ModelVisibility.Shows(model)) continue;
            var advertised = AgentAudioInputCapability.Read(state.Models.FirstOrDefault(m => m.Id == model));
            return new(teamId, keys.ToArray(), key, model, advertised ?? KnownAudio(model));
        }
        return new(teamId, keys.ToArray(), null, null, false);
    }
}
