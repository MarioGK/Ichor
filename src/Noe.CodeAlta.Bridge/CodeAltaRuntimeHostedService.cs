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

public sealed record CodeAltaReadiness(bool Started, IReadOnlyList<string> ConfiguredProviders, int ActiveSessionCount);

public sealed class CodeAltaRuntimeHostedService(CodeAltaBridgeOptions options, CodeAltaProviderConfiguration providers)
    : IHostedService, IAsyncDisposable
{
    private readonly SemaphoreSlim _gate = new(1);
    private readonly LoopbackHarnessToolEndpoints _endpoints = new();
    private volatile CodeAltaHost? _host;
    private bool _stopped;

    internal CodeAltaHost? Current => _host;

    public CodeAltaReadiness GetReadiness() => Current is { } host
        ? new(true, host.ModelProviderRegistry.ListProviders().Select(p => p.ProviderId.Value).ToArray(),
            host.RuntimeService.ListOverview().Count)
        : new(false, [], 0);

    public Task StartAsync(CancellationToken cancellationToken) => GetHostAsync(cancellationToken);

    internal async Task<CodeAltaHost> GetHostAsync(CancellationToken ct)
    {
        await _gate.WaitAsync(ct);
        try
        {
            ObjectDisposedException.ThrowIf(_stopped, this);
            if (_host is not null) return _host;

            Directory.CreateDirectory(options.Root);
            Directory.CreateDirectory(options.Workspace);
            var configure = await providers.PrepareAsync(ct);
            _host = await CodeAltaHost.CreateAsync(new()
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
                ConfigurePluginModelProviders = options.EnableCodexCliPlugin ? RegisterCodex : null
            }, ct);
            return _host;
        }
        finally { _gate.Release(); }
    }

    private IReadOnlyList<BuiltInPluginDefinition> Plugins()
    {
        var plugins = new List<BuiltInPluginDefinition>();
        if (options.EnableGitPlugin) Add("git", "Git", () => new GitPlugin());
        if (options.EnableMcpPlugin) Add("mcp", "MCP", () => new McpPlugin(new McpPluginOptions { CodeAltaRoot = options.Root }));
        if (options.EnableCodexCliPlugin) Add(CodexCliPlugin.PluginId, "Codex CLI", () => new CodexCliPlugin());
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

    public Task StopAsync(CancellationToken cancellationToken) => DisposeAsync().AsTask();

    public async ValueTask DisposeAsync()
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
}
