using CodeAlta.Agent;
using CodeAlta.Agent.Harness;
using CodeAlta.Hosting;
using CodeAlta.Orchestration.Hosting;
using CodeAlta.Orchestration.NoeBridge;
using CodeAlta.Plugin.CodexCli;
using CodeAlta.Plugin.Git;
using CodeAlta.Plugin.Mcp;
using CodeAlta.Plugins;
using CodeAlta.Plugins.Abstractions;
using Microsoft.Extensions.Hosting;

namespace Noe.CodeAlta.Bridge;

public sealed record CodeAltaReadiness(bool Started, IReadOnlyList<string> ConfiguredProviders, int ActiveSessionCount,
    string? DefaultProvider = null, string? DefaultModel = null)
{
    public bool ChatReady => Started && DefaultProvider is not null && !string.IsNullOrWhiteSpace(DefaultModel);
}

public sealed class CodeAltaRuntimeHostedService(CodeAltaBridgeOptions options, CodeAltaProviderConfiguration providers)
    : IHostedService, IAsyncDisposable
{
    private readonly SemaphoreSlim _gate = new(1);
    private readonly LoopbackHarnessToolEndpoints _endpoints = new();
    private volatile CodeAltaHost? _host;
    private volatile bool _stopped;
    private int _disposed;

    internal CodeAltaHost? Current => _host;

    internal bool NeedsCodexLogin(string key) => key == "codex-cli" && options.UseCodexCli &&
        !File.Exists(Path.Combine(options.CodexHome, "auth.json"));

    internal async Task<string?> ResolveModelAsync(CodeAltaHost host, ModelProviderDescriptor provider, CancellationToken ct)
    {
        // Only query a remote API catalog on first use. The upstream service caches the result per registration.
        if (CodeAltaProviderConfiguration.HasApiDefault(provider) && PreferredModel(provider.ProviderId.Value) is null)
            await host.ModelProviderInitializationService.GetModelsAsync(provider.ProviderId, ct);
        return ResolveModel(host, provider);
    }

    private string? PreferredModel(string key) =>
        options.DefaultProvider is null || options.DefaultProvider == key ? options.DefaultModel : null;

    private string? ResolveModel(CodeAltaHost host, ModelProviderDescriptor provider)
    {
        var key = provider.ProviderId.Value;
        if (provider.WaitsFor is not null || NeedsCodexLogin(key)) return null;
        var state = host.ModelProviderInitializationService.CurrentStates.FirstOrDefault(s => s.ProviderId == provider.ProviderId);
        if (state?.Availability is ModelProviderAvailability.Unsupported or ModelProviderAvailability.Disabled) return null;
        // Some API keys allow chat but cannot list models. CLI sign-in failures have no such fallback.
        if (state?.Availability == ModelProviderAvailability.Failed && !CodeAltaProviderConfiguration.HasApiDefault(provider))
            return null;
        if (PreferredModel(key) is { } preferred) return preferred;
        if (state is { Models.Count: > 0 })
            return AgentModelDefaults.ResolveModelId(state.Models, provider.DefaultModelId ?? state.SelectedModelId);
        return provider.DefaultModelId ?? state?.SelectedModelId;
    }

    public CodeAltaReadiness GetReadiness()
    {
        if (Current is not { } host) return new(false, [], 0);
        var registered = host.ModelProviderRegistry.ListProviders();
        var keys = registered.Select(p => p.ProviderId.Value).ToArray();
        foreach (var provider in registered)
        {
            var key = provider.ProviderId.Value;
            if (options.DefaultProvider is { } selected && selected != key) continue;
            if (ResolveModel(host, provider) is { } model && !string.IsNullOrWhiteSpace(model))
                return new(true, keys, host.RuntimeService.ListOverview().Count, key, model);
        }
        // A direct caller may still supply an explicit model for a single provider with an empty catalog.
        return new(true, keys, host.RuntimeService.ListOverview().Count, options.DefaultProvider ?? (keys.Length == 1 ? keys[0] : null));
    }

    public Task StartAsync(CancellationToken cancellationToken) => GetHostAsync(cancellationToken);

    internal async Task<CodeAltaHost> GetHostAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0 || _stopped, this);
        await _gate.WaitAsync(ct);
        try
        {
            ObjectDisposedException.ThrowIf(_stopped, this);
            if (_host is not null) return _host;

            Directory.CreateDirectory(options.Root);
            Directory.CreateDirectory(options.Workspace);
            var configure = await providers.PrepareAsync(ct);
            var host = await CodeAltaHost.CreateAsync(new()
            {
                NoeBridge = new NoeOrchestrationBridgeOptions(),
                GlobalRoot = options.Root,
                StateRoot = options.Root,
                ScratchpadRoot = Path.Combine(options.Root, "scratchpad"),
                CurrentProjectPath = options.Workspace,
                IsHeadless = true,
                ReadsUserHome = options.ReadsUserHome,
                RunsQueuesOfDetachedSessions = false,
                PluginFrontend = PluginFrontends.Cli,
                PluginBuiltIns = Plugins(),
                ConfigureModelProviders = configure,
                ConfigurePluginModelProviders = options.UseCodexCli ? RegisterCodex : null
            }, ct);
            try
            {
                // The hosted service owns discovery. Readiness and first dispatch use the same upstream snapshot.
                foreach (var provider in host.ModelProviderRegistry.ListProviders())
                {
                    if (provider.WaitsFor is not null || NeedsCodexLogin(provider.ProviderId.Value)) continue;
                    if (string.IsNullOrWhiteSpace(provider.DefaultModelId))
                        await host.ModelProviderInitializationService.GetModelsAsync(provider.ProviderId, ct);
                }
                return _host = host;
            }
            catch
            {
                await host.DisposeAsync();
                throw;
            }
        }
        finally { _gate.Release(); }
    }

    private IReadOnlyList<BuiltInPluginDefinition> Plugins()
    {
        var plugins = new List<BuiltInPluginDefinition>();
        if (options.EnableGitPlugin) Add("git", "Git", () => new GitPlugin());
        if (options.EnableMcpPlugin) Add("mcp", "MCP", () => new McpPlugin(new McpPluginOptions { CodeAltaRoot = options.Root }));
        if (options.UseCodexCli) Add(CodexCliPlugin.PluginId, "Codex CLI", () => new CodexCliPlugin());
        return plugins;

        void Add<T>(string id, string name, Func<T> factory) where T : PluginBase =>
            plugins.Add(new() { Id = id, DisplayName = name, PluginType = typeof(T), Factory = factory, Frontends = PluginFrontends.Cli });
    }

    private void RegisterCodex(ModelProviderRegistry registry, PluginRuntimeManager plugins)
    {
        var types = new PluginModelProviderTypes(_endpoints);
        types.Attach(plugins.GetModelProviderTypes);
        var settings = new PluginProviderSettings(CodexCliPlugin.PluginId, CodexCliPlugin.PluginId,
            new Dictionary<string, object?> { ["codex_home"] = options.CodexHome });
        if (types.TryCreateProviderRegistration(settings, options.Root, out var descriptor, out var factory))
            registry.RegisterOrReplace(descriptor, factory);
    }

    public Task StopAsync(CancellationToken cancellationToken) =>
        Volatile.Read(ref _disposed) != 0 ? Task.CompletedTask : StopCoreAsync().AsTask();

    private async ValueTask StopCoreAsync()
    {
        await _gate.WaitAsync();
        try
        {
            if (_stopped) return;
            _stopped = true;
            var host = _host;
            _host = null;
            try { if (host is not null) await host.DisposeAsync(); }
            finally { await _endpoints.DisposeAsync(); }
        }
        finally { _gate.Release(); }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        await StopCoreAsync();
        _gate.Dispose();
    }
}
