using CodeAlta.Agent;
using Noe.Primitives;

namespace Noe.CodeAlta.Bridge;

public sealed class CodeAltaAudioCapabilityService(CodeAltaRuntimeHostedService runtime, CodeAltaThreadSessionStore store)
{
    // Synchronous callers only see the current catalog. Never block a UI thread on provider discovery.
    public bool CheckModelSupportsAudio(string? providerKey, string? modelId)
    {
        var host = runtime.Current;
        if (host is null || CodeAltaProviderConfiguration.Canonical(providerKey) is not { } key ||
            string.IsNullOrWhiteSpace(modelId) || !host.ModelProviderRegistry.TryGetProvider(new(key), out var provider) ||
            !provider.IsEnabled || provider.WaitsFor is not null) return false;
        var state = host.ModelProviderInitializationService.CurrentStates.FirstOrDefault(s => s.ProviderId == provider.ProviderId);
        var model = state?.Models.FirstOrDefault(m => m.Id == modelId);
        if (AgentAudioInputCapability.Read(model) != true) return false;
        var transport = host.ModelProviderRegistry.GetOrCreateRuntimeAsync(provider.ProviderId);
        return transport.IsCompletedSuccessfully && transport.Result is IAgentModelProviderRuntime
            { RuntimeDescriptor.Profile.SupportsAudioInput: true };
    }

    public async Task<(string? ProviderId, string? ModelId, bool SupportsAudio)> GetActiveAsync(
        ThreadId? threadId, CancellationToken ct = default)
    {
        var host = await runtime.GetHostAsync(ct);
        var row = threadId is { } thread ? await store.GetAsync(thread, ct) : null;
        var active = row is null ? null : await host.NoeBridge!.GetStateAsync(row.SessionId, ct);
        var defaults = runtime.GetReadiness();
        var key = active?.ProviderKey ?? row?.ProviderId ?? defaults.DefaultProvider;
        var model = active?.ModelId ?? row?.ModelId ?? (key == defaults.DefaultProvider ? defaults.DefaultModel : null);
        if (key is null || !host.ModelProviderRegistry.TryGetProvider(new(key), out var provider) ||
            !provider.IsEnabled || provider.WaitsFor is not null || runtime.NeedsCodexLogin(key)) return (key, model, false);

        model ??= provider.DefaultModelId;
        try
        {
            if (await host.ModelProviderRegistry.GetOrCreateRuntimeAsync(provider.ProviderId, ct)
                is IAgentModelProviderRuntime { RuntimeDescriptor.Profile.SupportsAudioInput: true })
            {
                await host.ModelProviderInitializationService.GetModelsAsync(provider.ProviderId, ct);
                model ??= await runtime.ResolveModelAsync(host, provider, ct);
                return (key, model, CheckModelSupportsAudio(key, model));
            }
        }
        catch (Exception e) when (!ct.IsCancellationRequested && e is not OutOfMemoryException)
        {
            // Discovery may be unavailable while the provider is offline. Leave transcription usable.
        }
        return (key, model, false);
    }
}
